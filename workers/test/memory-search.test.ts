import { describe, expect, it } from "vitest";
import { normalizeMemoryKey } from "../src/mind/canonical";
import { buildProjection } from "../src/mind/projection";
import type { MindMemoryRecord } from "../src/mind/types";
import { rankMemoryCandidates, rankMindCandidates, segmentQueryTokens } from "../src/memory/search";
import type { MemoryRow } from "../src/memory/types";

function makeRow(id: number, text: string, extra: Partial<MemoryRow> = {}): MemoryRow {
  return {
    id,
    ns: "owner",
    kind: "preference",
    subject: "self",
    text,
    since: null,
    until: null,
    due_at: null,
    done_at: null,
    status: "active",
    author: "qq:10000001",
    source_scope: "private:10000001",
    source_message_id: String(id),
    source_turn_id: `turn:${id}`,
    confidence: 1,
    created_at: 1700000000 + id,
    updated_at: 1700000000 + id,
    hash: "0".repeat(64),
    ...extra,
  };
}

describe("Intl.Segmenter memory search tokenization and weighted ranking", () => {
  it("segments Chinese phrases into meaningful words without sliding bigram noise and preserves literal symbols", () => {
    const terms = segmentQueryTokens("我不喜欢吃香菜和折耳根").map(t => t.term);
    expect(terms).toContain("香菜");
    expect(terms).toContain("折耳根");
    expect(terms).not.toContain("吃香");
    expect(terms).not.toContain("我不");

    const literal = segmentQueryTokens("100%_\\字面值").map(t => t.term);
    expect(literal[0]).toBe("100%_\\字面值");

    const longCode = segmentQueryTokens("请查 PRJ/2026/ALPHA-9988 的标签").map(t => t.term);
    expect(longCode).toContain("prj/2026/alpha-9988");
  });

  it("ranks rare codenames ahead of noisy common-token matches and normalizes NFKC in MindDO search", () => {
    const noisy = Array.from({ length: 350 }, (_, i) => ({
      id: `n-${i}`,
      text: `项目档案 #${i}：常规无关说明`,
      author: "dashboard",
      updatedAt: 2_000_000 + i,
    }));
    const rareOld = {
      id: "old-codename",
      text: "代号：ＰＲＯＪ－Ｘ９９（标签 emerald-fox）",
      author: "owner",
      updatedAt: 1_000_000,
    };
    const ranked = rankMindCandidates("项目 档案 proj-x99", [...noisy, rareOld], 10);
    expect(ranked[0]?.id).toBe("old-codename");

    const exact = { id: "exact", text: "proj-x99", author: "owner", updatedAt: 500 };
    const exactFirst = rankMindCandidates("PROJ-X99", [rareOld, exact], 10);
    expect(exactFirst.map(r => r.id)).toEqual(["exact", "old-codename"]);
  });

  it("recalls space-separated multi-keyword OR queries without fallback warnings and ranks higher-coverage matches first", () => {
    const rows = [
      makeRow(1, "每天早上喜欢喝冰美式咖啡"),
      makeRow(2, "对花生与海鲜严重过敏", { kind: "fact" }),
      makeRow(3, "喜欢吃香草冰淇淋"),
      makeRow(4, "忌口：不吃香菜"),
      makeRow(5, "忌口：香菜和折耳根都不吃"),
    ];

    const multi = rankMemoryCandidates("咖啡 过敏", rows, 10);
    expect(multi.fallback).toBe(false);
    expect(multi.rows.map(r => r.id).sort()).toEqual([1, 2]);

    const food = rankMemoryCandidates("不吃香菜和折耳根", rows, 10);
    expect(food.rows[0]?.id).toBe(5);
    expect(food.rows.map(r => r.id)).toContain(4);
    expect(food.rows.map(r => r.id)).not.toContain(3);
  });

  it("prefers concise explicit memories over verbose extractor mentions and marks unspaced natural questions as keyword fallback", () => {
    const exact = makeRow(1, "回复简短", { kind: "rule", author: "dashboard" });
    const noisy = makeRow(2, "曾讨论回复简短这个表达在日常沟通中的字面含义与出处", { kind: "fact", author: "extractor" });

    const direct = rankMemoryCandidates("回复简短", [noisy, exact], 10);
    expect(direct.fallback).toBe(false);
    expect(direct.rows[0]?.id).toBe(1);

    const question = rankMemoryCandidates("之前回复长度有什么要求", [noisy, exact], 10);
    expect(question.fallback).toBe(true);
    expect(question.rows[0]?.id).toBe(1);
  });

  it("enforces strict Information Wall across owner vs external MindDO context projections", () => {
    const baseMem = (over: Partial<MindMemoryRecord>): MindMemoryRecord => ({
      id: crypto.randomUUID(), domain: "owner", visibility: "owner_private", trust: "owner_direct",
      kind: "fact", text: "default", subjectPersonId: null, sourceThread: "owner", author: "owner",
      dueAt: null, doneAt: null, status: "active", createdAt: 1000, updatedAt: 1000, ...over,
    });
    const data = {
      self: { id: "self" as const, name: "Joule", persona: "主人私有身份描述", boundaries: "不泄露主人隐私", style: "克制清晰", updatedAt: 1000 },
      owner: { id: "owner" as const, summary: "主人机密画像", preferences: "住在北京", updatedAt: 1000 },
      memories: [
        baseMem({ text: "主人银行卡尾号秘密", visibility: "owner_private", trust: "owner_direct" }),
        baseMem({ text: "Joule 公开原则：独立助手", domain: "self", visibility: "public_self", trust: "joule_verified" }),
        baseMem({ text: "Alice 喜欢喝乌龙茶", domain: "person", visibility: "shared_with_person", trust: "owner_direct", subjectPersonId: "p-alice", sourceThread: "private:111" }),
        baseMem({ text: "Bob 私人秘密", domain: "person", visibility: "shared_with_person", trust: "owner_direct", subjectPersonId: "p-bob", sourceThread: "private:222" }),
        baseMem({ text: "Alice 本线程未核实观察", domain: "person", visibility: "shared_with_person", trust: "external_unverified", subjectPersonId: "p-alice", sourceThread: "private:111" }),
        baseMem({ text: "Alice 另一群未核实观察", domain: "person", visibility: "shared_with_person", trust: "external_unverified", subjectPersonId: "p-alice", sourceThread: "group:999" }),
      ],
      commitments: [{ id: "c1", title: "主人待办：交税", detail: "", status: "active" as const, dueAt: null, thread: "owner", personId: null, firedAt: null, createdAt: 1000, updatedAt: 1000 }],
      inbox: [{ id: "i1", channel: "qq" as const, sourceThread: "group:999", senderId: "333", senderLabel: "Dave", summary: "有人找主人", rawExcerpt: "", status: "unread" as const, createdAt: 1000, updatedAt: 1000 }],
      person: { id: "p-alice", displayName: "Alice", relationship: "朋友", notes: "仅主人可见备注", createdAt: 1000, updatedAt: 1000 },
    };

    const ownerView = buildProjection(data, { kind: "owner", thread: "owner" });
    expect(ownerView.ownerText).toContain("主人机密画像");
    expect(ownerView.memoryText).toContain("主人银行卡尾号秘密");
    expect(ownerView.memoryText).not.toContain("未核实观察");
    expect(ownerView.commitmentsText).toContain("交税");
    expect(ownerView.inboxText).toContain("有人找主人");

    const aliceView = buildProjection(data, { kind: "external", thread: "private:111", channel: "qq", personId: "p-alice" });
    expect(aliceView.ownerText).toBeUndefined();
    expect(aliceView.commitmentsText).toBeUndefined();
    expect(aliceView.inboxText).toBeUndefined();
    expect(aliceView.selfText).not.toContain("主人私有身份描述");
    expect(aliceView.selfText).toContain("不泄露主人隐私");
    expect(aliceView.personText).toContain("Alice");
    expect(aliceView.personText).not.toContain("仅主人可见备注");
    expect(aliceView.memoryText).toContain("Joule 公开原则");
    expect(aliceView.memoryText).toContain("Alice 喜欢喝乌龙茶");
    expect(aliceView.memoryText).toContain("Alice 本线程未核实观察");
    expect(aliceView.memoryText).not.toContain("主人银行卡尾号秘密");
    expect(aliceView.memoryText).not.toContain("Bob 私人秘密");
    expect(aliceView.memoryText).not.toContain("Alice 另一群未核实观察");
  });

  it("canonicalizes case, width, whitespace, and prose punctuation while preserving signs and semantic symbols", () => {
    expect(normalizeMemoryKey("样本甲 温度读数 +5 ℃")).not.toBe(normalizeMemoryKey("样本甲 温度读数 -5 ℃"));
    expect(normalizeMemoryKey("样本甲 温度读数 +5 ℃")).not.toBe(normalizeMemoryKey("样本甲 温度读数 5 ℃"));
    expect(normalizeMemoryKey("样本甲 温度读数 -5 ℃")).not.toBe(normalizeMemoryKey("样本甲 温度读数 5 ℃"));

    // Fullwidth, Unicode minus (U+2212 / superscript minus), prose punctuation, and whitespace still collapse cleanly
    expect(normalizeMemoryKey("样本甲 温度读数 +5 ℃")).toBe(normalizeMemoryKey("  样本甲   温度读数  ＋5  ℃。"));
    expect(normalizeMemoryKey("样本甲：温度读数 +5 °C")).toBe(normalizeMemoryKey("样本甲 温度读数 +5 ℃"));
    expect(normalizeMemoryKey("样本甲 温度读数 -5 ℃")).toBe(normalizeMemoryKey("样本甲 温度读数 －5 ℃"));
    expect(normalizeMemoryKey("样本甲 温度读数 -5 ℃")).toBe(normalizeMemoryKey("样本甲 温度读数 −5 ℃"));
    expect(normalizeMemoryKey("样本甲 温度读数 -5 ℃")).toBe(normalizeMemoryKey("样本甲 温度读数 ⁻5 ℃"));

    // Equivalent prose normalization continues to work
    expect(normalizeMemoryKey("  ＣＯＦＦＥＥ   优先。")).toBe(normalizeMemoryKey("coffee 优先!"));
    expect(normalizeMemoryKey("coffee 优先!")).toBe(normalizeMemoryKey("coffee 优先"));
    expect(normalizeMemoryKey("偏好：TypeScript（严格模式）。")).toBe(normalizeMemoryKey("偏好: typescript (严格模式)!"));
    expect(normalizeMemoryKey("喜欢 `TypeScript`、\"Coffee\"—每天！")).toBe(normalizeMemoryKey("喜欢 typescript coffee 每天"));

    // Semantic math, decimals, percentages, currencies, time colons, and language/symbol suffixes stay distinct
    expect(normalizeMemoryKey("读数 +5.5 ℃")).toBe(normalizeMemoryKey("读数 ＋5．5 ℃"));
    expect(normalizeMemoryKey("读数 +5.5 ℃")).not.toBe(normalizeMemoryKey("读数 -5.5 ℃"));
    expect(normalizeMemoryKey("读数 +.5 ℃")).not.toBe(normalizeMemoryKey("读数 +5 ℃"));
    expect(normalizeMemoryKey("读数...5 ℃")).toBe(normalizeMemoryKey("读数 5 ℃"));
    expect(normalizeMemoryKey("增长 +20%")).toBe(normalizeMemoryKey("增长 ＋20％"));
    expect(normalizeMemoryKey("增长 +20%")).not.toBe(normalizeMemoryKey("下降 -20%"));
    expect(normalizeMemoryKey("增长 +20%")).not.toBe(normalizeMemoryKey("数量 20"));
    expect(normalizeMemoryKey("擅长 C++")).not.toBe(normalizeMemoryKey("擅长 C#"));
    expect(normalizeMemoryKey("擅长 C++")).not.toBe(normalizeMemoryKey("擅长 C"));
    expect(normalizeMemoryKey("血型 O+")).not.toBe(normalizeMemoryKey("血型 O-"));
    expect(normalizeMemoryKey("温度 ≥ 5 ℃")).not.toBe(normalizeMemoryKey("温度 ≤ 5 ℃"));
    expect(normalizeMemoryKey("价格 $100")).not.toBe(normalizeMemoryKey("价格 ¥100"));
    expect(normalizeMemoryKey("时间 10:30")).toBe(normalizeMemoryKey("时间 10：30"));
    expect(normalizeMemoryKey("时间 10:30")).not.toBe(normalizeMemoryKey("时间 10 30"));
    expect(normalizeMemoryKey("v1.2.3.")).toBe(normalizeMemoryKey("v1.2.3"));
    expect(normalizeMemoryKey("状态 ✅")).not.toBe(normalizeMemoryKey("状态 ❌"));
  });
});
