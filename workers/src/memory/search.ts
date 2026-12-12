import type { MemoryRow } from "./types";

const ZH_SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });
const ZH_STOP = new Set(["的", "了", "是", "在", "我", "你", "他", "她", "它", "我们", "你们", "他们", "这", "那", "这个", "那个", "这些", "那些", "有", "没有", "不", "没", "很", "都", "也", "就", "还", "又", "才", "会", "能", "要", "让", "把", "被", "给", "和", "与", "或", "但", "因为", "所以", "如果", "什么", "怎么", "怎么样", "哪里", "哪儿", "哪个", "谁", "吗", "呢", "吧", "啊", "呀", "哦", "嗯", "之前", "以前", "以后", "之后", "请问", "一下", "一个", "一些", "可以", "需要", "关于", "有没有", "是否", "怎么说", "为什么", "喜欢", "不喜欢"]);
const ZH_SPLIT = /(?:不喜欢|喜欢|不要|不用|不能|不会|不吃|不喝|没有|有没有|是不是|之前|以前|之后|以后|请问|关于|什么|怎么|怎么样|哪里|哪儿|哪个|[的了是在我你他她它们吗呢吧啊呀哦嗯哈和与跟或及但而把被让给对向从到用吃喝])+/gu;
const EN_STOP = new Set(["the", "and", "for", "you", "are", "with", "this", "that", "not", "but", "can", "have", "was", "will", "what", "how", "who", "when", "where", "why", "from", "into", "about", "is", "it", "to", "of", "in", "on", "be", "do", "a", "an", "or", "my", "me"]);
const CHAR_STOP = new Set([..."的了是在我你他她它们吗呢吧啊呀哦嗯哈和就也都不没这那有个一么着给把被让要会能说好很还再又才得地之与及或而吃喝用做去来上下里外"]);
type SearchToken = { term: string; weight: number };
export const normalizeMemorySearchText = (text: string) =>
  text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

export function extractHanContentSpans(text: string): string[] {
  const q = normalizeMemorySearchText(text);
  const out: string[] = [];
  for (const [run] of q.matchAll(/\p{Script=Han}+/gu)) {
    const spans = run.split(ZH_SPLIT).filter(Boolean);
    out.push(...(spans.length ? spans : (run.length >= 2 && !CHAR_STOP.has(run[0]!) ? [run] : [])));
  }
  return out;
}

export function segmentQueryTokens(query: string, maxTokens = 10): SearchToken[] {
  const q = normalizeMemorySearchText(query); if (!q) return [];
  const weights = new Map<string, number>();
  const add = (term: string, w: number) => { const t = term.trim(); if (t && w > (weights.get(t) ?? 0)) weights.set(t, w); };
  for (const raw of q.split(/\s+/).filter(Boolean).slice(0, 8)) {
    if ((raw.length <= 16 && (/[^\p{L}\p{N}]/u.test(raw) || /^[a-z0-9_.-]{2,}$/i.test(raw))) || /^[a-z0-9_.:/@#+-]{2,64}$/i.test(raw)) {
      if (!EN_STOP.has(raw)) add(raw, 1.8);
    }
    else if (raw.length >= 2 && raw.length <= 6 && /^\p{Script=Han}+$/u.test(raw) && !ZH_STOP.has(raw) && !ZH_SPLIT.test(raw)) add(raw, 1.5);
    ZH_SPLIT.lastIndex = 0;
  }
  for (const [ascii] of q.matchAll(/[a-z0-9][a-z0-9_.-]*/gi)) { const c = ascii.replace(/^[._-]+|[._-]+$/g, ""); if (c.length >= 2 && !EN_STOP.has(c)) add(c, 1.25 + Math.min(0.55, c.length * 0.06)); }
  const multi: string[] = [], single: string[] = [];
  for (const span of extractHanContentSpans(q)) {
    if (span.length >= 2 && span.length <= 4 && !ZH_STOP.has(span)) { multi.push(span); add(span, 1.35 + (span.length - 2) * 0.2); }
    for (const p of ZH_SEGMENTER.segment(span)) {
      const seg = p.isWordLike ? p.segment.trim() : ""; if (!seg || !/\p{Script=Han}/u.test(seg) || ZH_STOP.has(seg)) continue;
      if (seg.length === 1) { if (!CHAR_STOP.has(seg)) single.push(seg); continue; }
      multi.push(seg); add(seg, 1.1 + Math.min(0.8, (seg.length - 1) * 0.25));
      for (let i = 0; seg.length >= 4 && i + 2 <= seg.length; i++) { const bi = seg.slice(i, i + 2); if (!ZH_STOP.has(bi) && !CHAR_STOP.has(bi[0]!) && !CHAR_STOP.has(bi[1]!)) add(bi, 0.65); }
    }
  }
  for (const ch of single) if (!multi.some(w => w.includes(ch))) add(ch, 0.8);
  if (!weights.size) add(q.slice(0, 24), 1.5);
  return [...weights.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxTokens).map(([term, weight]) => ({ term, weight }));
}

export interface MindSearchCandidate {
  id: string;
  text: string;
  textNorm?: string;
  author: string;
  updatedAt: number;
}

export interface MindSearchStats {
  totalDocs: number;
  termDf?: ReadonlyMap<string, number>;
}

/** 对 MindDO 候选记忆按精确命中、短语覆盖、IDF 加权词频与显式来源进行综合排序。 */
export function rankMindCandidates<T extends MindSearchCandidate>(
  query: string,
  candidates: readonly T[],
  limit: number,
  stats?: MindSearchStats,
): T[] {
  const q = normalizeMemorySearchText(query);
  if (!q || !candidates.length) return [];
  const rawTerms = q.split(/\s+/).filter(Boolean).slice(0, 8);
  const tokens = segmentQueryTokens(q, 12);
  const rows = candidates.map(row => ({
    row,
    text: row.textNorm && row.textNorm.length > 0 ? row.textNorm : normalizeMemorySearchText(row.text),
  }));
  const localDf = new Map<string, number>();
  let totalLen = 0;
  for (const item of rows) {
    totalLen += item.text.length;
    for (const tok of tokens) {
      if (item.text.includes(tok.term)) localDf.set(tok.term, (localDf.get(tok.term) ?? 0) + 1);
    }
  }
  const totalDocs = Math.max(rows.length, stats?.totalDocs ?? rows.length);
  const avgLen = Math.max(12, totalLen / rows.length);
  const scored: Array<{ row: T; score: number }> = [];
  for (const { row, text } of rows) {
    const exact = text === q;
    const phrase = text.includes(q);
    const matchedRaw = rawTerms.filter(t => text.includes(t)).length;
    let tokScore = 0;
    let matchedTok = 0;
    for (const tok of tokens) {
      if (!text.includes(tok.term)) continue;
      matchedTok++;
      const df = Math.max(localDf.get(tok.term) ?? 0, stats?.termDf?.get(tok.term) ?? 0);
      const idf = Math.log(1 + (totalDocs + 1) / (df + 0.5));
      const lenNorm = 0.65 + 0.35 * Math.min(3, Math.max(0.5, text.length / avgLen));
      tokScore += (tok.weight * 10 * idf) / lenNorm;
    }
    if (!exact && !phrase && matchedRaw === 0 && matchedTok === 0) continue;
    const allRawBonus = rawTerms.length >= 2 && matchedRaw === rawTerms.length ? 200 : 0;
    const rawFallback = tokScore === 0 && matchedRaw > 0 ? matchedRaw * 5 : 0;
    const coverageBonus = tokens.length > 1 ? (matchedTok / tokens.length) * 5 : 0;
    const authorBonus = row.author !== "extractor" ? 0.5 : 0;
    const score = (exact ? 1000 : 0) + (phrase ? 500 : 0) + allRawBonus + tokScore + rawFallback + coverageBonus + authorBonus;
    scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt || b.row.id.localeCompare(a.row.id));
  return scored.slice(0, Math.min(100, Math.max(1, limit))).map(x => x.row);
}

export function rankMemoryCandidates(query: string, candidates: readonly MemoryRow[], limit: number): { rows: MemoryRow[]; fallback: boolean } {
  const q = normalizeMemorySearchText(query); if (!q || !candidates.length) return { rows: [], fallback: false };
  const rawTerms = q.split(/\s+/).filter(Boolean).slice(0, 8), tokens = segmentQueryTokens(query, 12);
  const rows = candidates.map(row => ({ row, text: normalizeMemorySearchText(row.text), subject: normalizeMemorySearchText(row.subject ?? "") }));
  const df = new Map<string, number>(); let totalLen = 0;
  for (const item of rows) { totalLen += item.text.length; for (const tok of tokens) if (item.text.includes(tok.term) || item.subject.includes(tok.term)) df.set(tok.term, (df.get(tok.term) ?? 0) + 1); }
  const avgLen = Math.max(12, totalLen / rows.length), scored: { row: MemoryRow; score: number; directHit: boolean }[] = [];
  for (const { row, text, subject } of rows) {
    const exact = text === q || (subject.length > 0 && subject === q), phrase = text.includes(q) || (subject.length > 0 && subject.includes(q));
    const matchedRaw = rawTerms.filter(t => text.includes(t) || subject.includes(t)).length;
    let tokScore = 0, matchedTok = 0;
    for (const tok of tokens) {
      const inSubj = subject.length > 0 && subject.includes(tok.term); if (!inSubj && !text.includes(tok.term)) continue;
      matchedTok++;
      tokScore += tok.weight * Math.log(1 + (rows.length + 1) / ((df.get(tok.term) ?? 0) + 0.5)) * (inSubj ? 1.35 : 1) / (0.65 + 0.35 * (text.length / avgLen));
    }
    if (!exact && !phrase && matchedRaw === 0 && matchedTok === 0) continue;
    const score = (exact ? 1000 : 0) + (phrase ? 500 : 0) + (matchedRaw === rawTerms.length ? 200 : matchedRaw * 25) + tokScore + (tokens.length > 1 ? (matchedTok / tokens.length) * 2.5 : 0) + (row.author !== "extractor" ? 0.4 : 0);
    scored.push({ row, score, directHit: exact || phrase || matchedRaw === rawTerms.length || (rawTerms.length >= 2 && matchedRaw >= 1) });
  }
  scored.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at || b.row.id - a.row.id);
  const top = scored.slice(0, Math.min(20, Math.max(1, limit)));
  return { rows: top.map(x => x.row), fallback: top.length > 0 && !top.some(x => x.directHit) };
}
