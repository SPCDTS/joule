import { describe, expect, it } from "vitest";
import { rankMemoryCandidates, segmentQueryTokens } from "../src/memory/search";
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
    last_recalled_at: null,
    recall_count: 0,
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
});
