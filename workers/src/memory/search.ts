import type { MemoryRow } from "./types";

const ZH_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });

const ZH_STOP_WORDS = new Set([
  "的", "了", "是", "在", "我", "你", "他", "她", "它", "我们", "你们", "他们",
  "这", "那", "这个", "那个", "这些", "那些", "有", "没有", "不", "没", "很",
  "都", "也", "就", "还", "又", "才", "会", "能", "要", "让", "把", "被", "给",
  "和", "与", "或", "但", "因为", "所以", "如果", "什么", "怎么", "怎么样",
  "哪里", "哪儿", "哪个", "谁", "吗", "呢", "吧", "啊", "呀", "哦", "嗯",
  "之前", "以前", "以后", "之后", "请问", "一下", "一个", "一些", "可以",
  "需要", "关于", "有没有", "是否", "怎么说", "为什么", "喜欢", "不喜欢",
]);

const ZH_CLAUSE_SPLIT = /(?:不喜欢|喜欢|不要|不用|不能|不会|不吃|不喝|没有|有没有|是不是|之前|以前|之后|以后|请问|关于|什么|怎么|怎么样|哪里|哪儿|哪个|[的了是在我你他她它们吗呢吧啊呀哦嗯哈和与跟或及但而把被让给对向从到用吃喝])+/gu;

const EN_STOP_WORDS = new Set([
  "the", "and", "for", "you", "are", "with", "this", "that", "not", "but",
  "can", "have", "was", "will", "what", "how", "who", "when", "where", "why",
  "from", "into", "about", "is", "it", "to", "of", "in", "on", "be", "do",
  "a", "an", "or", "my", "me",
]);

const SINGLE_STOP_CHARS = new Set([
  ..."的了是在我你他她它们吗呢吧啊呀哦嗯哈和就也都不没这那有个一么着给把被让要会能说好很还再又才得地之与及或而吃喝用做去来上下里外",
]);

export type SearchToken = { term: string; weight: number };

const normalize = (text: string) => text.normalize("NFKC").trim().toLowerCase();

function collectHanTokens(
  span: string,
  add: (term: string, weight: number) => void,
  multiCharHan: string[],
  singleCharHan: string[],
) {
  if (!span) return;
  if (span.length >= 2 && span.length <= 4 && !ZH_STOP_WORDS.has(span)) {
    multiCharHan.push(span);
    add(span, 1.35 + (span.length - 2) * 0.2);
  }
  for (const part of ZH_SEGMENTER.segment(span)) {
    if (!part.isWordLike) continue;
    const seg = part.segment.trim();
    if (!seg || !/\p{Script=Han}/u.test(seg) || ZH_STOP_WORDS.has(seg)) continue;
    if (seg.length === 1) {
      if (!SINGLE_STOP_CHARS.has(seg)) singleCharHan.push(seg);
      continue;
    }
    multiCharHan.push(seg);
    add(seg, 1.1 + Math.min(0.8, (seg.length - 1) * 0.25));
    if (seg.length >= 4) {
      for (let i = 0; i + 2 <= seg.length; i++) {
        const bi = seg.slice(i, i + 2);
        if (!ZH_STOP_WORDS.has(bi) && !SINGLE_STOP_CHARS.has(bi[0]!) && !SINGLE_STOP_CHARS.has(bi[1]!)) {
          add(bi, 0.65);
        }
      }
    }
  }
}

/**
 * 先剥离中文句式虚词/轻动词边界（防止 ICU 左向右贪心把“吃香菜”误切为“吃香+菜”），
 * 再结合运行时内置 Intl.Segmenter 切分实词与短名词块，零外部依赖。
 */
export function segmentQueryTokens(query: string, maxTokens = 10): SearchToken[] {
  const norm = normalize(query);
  if (!norm) return [];
  const rawTerms = norm.split(/\s+/).filter(Boolean).slice(0, 8);
  const weights = new Map<string, number>();
  const add = (term: string, weight: number) => {
    const t = term.trim();
    if (!t) return;
    const prev = weights.get(t) ?? 0;
    if (weight > prev) weights.set(t, weight);
  };

  for (const raw of rawTerms) {
    if (raw.length <= 16 && (/[^\p{L}\p{N}]/u.test(raw) || /^[a-z0-9_.-]{2,}$/i.test(raw))) {
      if (!EN_STOP_WORDS.has(raw)) add(raw, 1.8);
    } else if (raw.length >= 2 && raw.length <= 6 && /^\p{Script=Han}+$/u.test(raw) && !ZH_STOP_WORDS.has(raw) && !ZH_CLAUSE_SPLIT.test(raw)) {
      ZH_CLAUSE_SPLIT.lastIndex = 0;
      add(raw, 1.5);
    }
    ZH_CLAUSE_SPLIT.lastIndex = 0;
  }

  for (const [ascii] of norm.matchAll(/[a-z0-9][a-z0-9_.-]*/gi)) {
    const cleaned = ascii.replace(/^[._-]+|[._-]+$/g, "");
    if (cleaned.length >= 2 && !EN_STOP_WORDS.has(cleaned)) {
      add(cleaned, 1.25 + Math.min(0.55, cleaned.length * 0.06));
    }
  }

  const multiCharHan: string[] = [];
  const singleCharHan: string[] = [];

  for (const [hanRun] of norm.matchAll(/\p{Script=Han}+/gu)) {
    const chunks = hanRun.split(ZH_CLAUSE_SPLIT).filter(Boolean);
    if (chunks.length) {
      for (const chunk of chunks) collectHanTokens(chunk, add, multiCharHan, singleCharHan);
    } else if (hanRun.length >= 2 && !SINGLE_STOP_CHARS.has(hanRun[0]!)) {
      collectHanTokens(hanRun, add, multiCharHan, singleCharHan);
    }
  }

  for (const ch of singleCharHan) {
    if (!multiCharHan.some(w => w.includes(ch))) add(ch, 0.8);
  }

  if (!weights.size && norm.length > 0) add(norm.slice(0, 24), 1.5);

  return [...weights.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxTokens)
    .map(([term, weight]) => ({ term, weight }));
}

export function rankMemoryCandidates(
  query: string,
  candidates: readonly MemoryRow[],
  limit: number,
): { rows: MemoryRow[]; fallback: boolean } {
  const normQuery = normalize(query);
  if (!normQuery || !candidates.length) return { rows: [], fallback: false };
  const rawTerms = normQuery.split(/\s+/).filter(Boolean).slice(0, 8);
  const tokens = segmentQueryTokens(query, 12);

  const normalizedRows = candidates.map(row => ({
    row,
    text: normalize(row.text),
    subject: normalize(row.subject ?? ""),
  }));

  const df = new Map<string, number>();
  let totalLen = 0;
  for (const item of normalizedRows) {
    totalLen += item.text.length;
    for (const tok of tokens) {
      if (item.text.includes(tok.term) || item.subject.includes(tok.term)) {
        df.set(tok.term, (df.get(tok.term) ?? 0) + 1);
      }
    }
  }
  const avgLen = Math.max(12, totalLen / normalizedRows.length);

  const scored: {
    row: MemoryRow;
    score: number;
    directHit: boolean;
  }[] = [];

  for (const { row, text, subject } of normalizedRows) {
    const exactMatch = text === normQuery || (subject.length > 0 && subject === normQuery);
    const phraseMatch = text.includes(normQuery) || (subject.length > 0 && subject.includes(normQuery));
    const matchedRaw = rawTerms.filter(t => text.includes(t) || subject.includes(t)).length;
    const allRawTerms = rawTerms.length > 0 && matchedRaw === rawTerms.length;

    let tokenScore = 0;
    let matchedTokens = 0;
    for (const tok of tokens) {
      const inSubj = subject.length > 0 && subject.includes(tok.term);
      const inTxt = text.includes(tok.term);
      if (!inSubj && !inTxt) continue;
      matchedTokens++;
      const idf = Math.log(1 + (normalizedRows.length + 1) / ((df.get(tok.term) ?? 0) + 0.5));
      const lenNorm = 1 / (0.65 + 0.35 * (text.length / avgLen));
      tokenScore += tok.weight * idf * (inSubj ? 1.35 : 1.0) * lenNorm;
    }

    if (!exactMatch && !phraseMatch && matchedRaw === 0 && matchedTokens === 0) continue;

    const coverageBonus = tokens.length > 1 ? (matchedTokens / tokens.length) * 2.5 : 0;
    const explicitBonus = row.author !== "extractor" ? 0.4 : 0;
    const score =
      (exactMatch ? 1000 : 0) +
      (phraseMatch ? 500 : 0) +
      (allRawTerms ? 200 : matchedRaw * 25) +
      tokenScore +
      coverageBonus +
      explicitBonus;

    const directHit = exactMatch || phraseMatch || allRawTerms || (rawTerms.length >= 2 && matchedRaw >= 1);
    scored.push({ row, score, directHit });
  }

  scored.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at || b.row.id - a.row.id);
  const top = scored.slice(0, Math.min(20, Math.max(1, limit)));
  const fallback = top.length > 0 && !top.some(item => item.directHit);
  return { rows: top.map(item => item.row), fallback };
}
