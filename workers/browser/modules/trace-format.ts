import type { TraceContentBlock, TraceSystemSection, TraceViewMode } from "../d7-state";
import { formatChatProse } from "./chat-cards";
import { escapeHtml } from "./shared";

export interface ParsedSystemSection {
  key: string;
  rawTag?: string;
  label: string;
  tone: string;
  body: string;
  raw: string;
  chars: number;
  truncated: boolean;
}

export interface ParsedTurnChild {
  key: string;
  label: string;
  body: string;
  tone: string;
}

export interface ParsedTurnMessage {
  body: string;
  external?: {
    channel: string;
    scope: string;
    sender: string;
    body: string;
  };
  contextChildren: ParsedTurnChild[];
  contextRaw?: string;
  contextTruncated?: boolean;
}

export interface HighlightedJsonResult {
  isJson: boolean;
  formatted: string;
  html: string;
}

export interface CodemodeCallParts {
  code: string;
  restJson: string;
  toolCallId?: string;
}

const SECTION_META: Record<string, { label: string; tone: string }> = {
  base: { label: "基础提示词", tone: "neutral" },
  rules: { label: "核心规则", tone: "cyan" },
  delegation: { label: "任务委派", tone: "teal" },
  codemode: { label: "Code Mode", tone: "purple" },
  "mcp-policy": { label: "MCP 策略", tone: "blue" },
  "mcp-delegation": { label: "子任务 MCP", tone: "blue" },
  sandbox: { label: "工作区沙箱", tone: "amber" },
  persona: { label: "人设", tone: "pink" },
  "mind-self": { label: "自我认知", tone: "cyan" },
  "mind-owner": { label: "主人画像", tone: "amber" },
  skills: { label: "可用技能", tone: "green" },
  "agent-session": { label: "子任务会话", tone: "teal" },
  subagent: { label: "子任务规范", tone: "teal" },
};

const TURN_TAG_META: Record<string, { label: string; tone: string }> = {
  "turn-identity": { label: "身份", tone: "cyan" },
  time: { label: "时间", tone: "neutral" },
  "turn-media": { label: "媒体", tone: "amber" },
  "group-context": { label: "群聊上文", tone: "blue" },
  "mind-person": { label: "联系人", tone: "pink" },
  "mind-memory": { label: "相关记忆", tone: "purple" },
  "mind-commitments": { label: "承诺", tone: "amber" },
  "external-inbox": { label: "收件箱", tone: "teal" },
  "turn-steps": { label: "步骤", tone: "green" },
};

const JSON_TOKEN_RE = /(&quot;(?:\\.|[^&"\\]|&(?!quot;))*?&quot;)(?=\s*:)|(&quot;(?:\\.|[^&"\\]|&(?!quot;))*?&quot;)|\b(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|\b(true|false)\b|\b(null)\b/g;

function fmtCompact(n: number): string {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1000) return String(Math.round(v));
  if (v < 1_000_000) return `${(v / 1000).toFixed(1)}k`;
  return `${(v / 1_000_000).toFixed(2)}M`;
}

function fmtCount(n: number): string {
  return Math.max(0, Number(n) || 0).toLocaleString("en-US");
}

function shortId(id: string, len = 14): string {
  return id.length > len ? `${id.slice(0, len)}…` : id;
}

function unescapeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function tryFormatJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return raw;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return raw;
  }
}

export function highlightJson(raw: string): HighlightedJsonResult {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
    return { isJson: false, formatted: raw, html: escapeHtml(raw) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { isJson: false, formatted: raw, html: escapeHtml(raw) };
  }
  const formatted = JSON.stringify(parsed, null, 2);
  const escaped = escapeHtml(formatted);
  if (escaped.length > 80_000) {
    return { isJson: true, formatted, html: escaped };
  }
  const html = escaped.replace(
    JSON_TOKEN_RE,
    (match, keyTok?: string, strTok?: string, numTok?: string, boolTok?: string, nullTok?: string) => {
      if (keyTok !== undefined) return `<span class="tf-jk">${keyTok}</span>`;
      if (strTok !== undefined) return `<span class="tf-js">${strTok}</span>`;
      if (numTok !== undefined) return `<span class="tf-jn">${numTok}</span>`;
      if (boolTok !== undefined) return `<span class="tf-jb">${boolTok}</span>`;
      if (nullTok !== undefined) return `<span class="tf-jl">${nullTok}</span>`;
      return match;
    },
  );
  return { isJson: true, formatted, html };
}

export function extractCodemodeCall(raw: string): CodemodeCallParts | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  let argsObj: Record<string, unknown> | null = null;
  let toolCallId: string | undefined;
  if (typeof parsed.code === "string" && parsed.code.trim()) {
    argsObj = parsed;
  } else if (parsed.name === "codemode" && isRecord(parsed.arguments) && typeof parsed.arguments.code === "string" && parsed.arguments.code.trim()) {
    argsObj = parsed.arguments;
    if (typeof parsed.toolCallId === "string" && parsed.toolCallId) toolCallId = parsed.toolCallId;
  }
  if (!argsObj || typeof argsObj.code !== "string") return null;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(argsObj)) {
    if (k !== "code") rest[k] = v;
  }
  return {
    code: argsObj.code,
    restJson: Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "",
    ...(toolCallId ? { toolCallId } : {}),
  };
}

function stripOuterTag(raw: string, expectedKey: string): { rawTag?: string; body: string } {
  const trimmed = raw.trim();
  const candidates = expectedKey === "skills" ? ["available_skills", "skills"] : [expectedKey];
  for (const tag of candidates) {
    const open = `<${tag}>`;
    const close = `</${tag}>`;
    if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
      const inner = trimmed.slice(open.length, trimmed.length - close.length).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
      return { rawTag: tag, body: inner };
    }
  }
  const openOnly = /^<([a-z][a-z0-9_-]{1,39})>\r?\n([\s\S]*)$/.exec(trimmed);
  if (openOnly && openOnly[1] && candidates.includes(openOnly[1])) {
    return { rawTag: openOnly[1], body: openOnly[2] ?? "" };
  }
  return { body: raw };
}

function resolveSectionMeta(key: string): { label: string; tone: string } {
  return SECTION_META[key] ?? { label: key, tone: "neutral" };
}

function scanTopLevelTaggedSections(text: string): ParsedSystemSection[] {
  const out: ParsedSystemSection[] = [];
  const openTagRe = /^<([a-z][a-z0-9_-]{1,39})>\r?$/gm;
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushBase = (segment: string) => {
    const trimmed = segment.trim();
    if (!trimmed) return;
    const meta = resolveSectionMeta("base");
    out.push({
      key: "base",
      label: meta.label,
      tone: meta.tone,
      body: trimmed,
      raw: trimmed,
      chars: trimmed.length,
      truncated: false,
    });
  };

  while ((match = openTagRe.exec(text)) !== null) {
    const startIdx = match.index;
    if (startIdx < cursor) continue;
    const tag = match[1]!;
    const afterOpen = openTagRe.lastIndex + (text[openTagRe.lastIndex] === "\n" ? 1 : 0);
    const closeNeedle = `\n</${tag}>`;
    const closeIdx = text.indexOf(closeNeedle, afterOpen);
    if (closeIdx < 0) continue;
    const afterClose = closeIdx + closeNeedle.length;
    if (afterClose < text.length && text[afterClose] !== "\n" && text[afterClose] !== "\r") continue;

    pushBase(text.slice(cursor, startIdx));
    const inner = text.slice(afterOpen, closeIdx).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    const rawBlock = text.slice(startIdx, afterClose);
    const normKey = tag === "available_skills" ? "skills" : tag;
    const meta = resolveSectionMeta(normKey);
    out.push({
      key: normKey,
      rawTag: tag,
      label: meta.label,
      tone: meta.tone,
      body: inner,
      raw: rawBlock,
      chars: rawBlock.length,
      truncated: false,
    });
    cursor = afterClose;
    openTagRe.lastIndex = afterClose;
  }

  pushBase(text.slice(cursor));
  return out;
}

export function parseSystemPromptSections(
  text: string,
  recorded?: readonly TraceSystemSection[],
): ParsedSystemSection[] {
  if (!text.trim()) return [];
  if (recorded?.length) {
    const out: ParsedSystemSection[] = [];
    for (const s of recorded) {
      if (s.start < 0 || s.end <= s.start || s.start >= text.length) continue;
      const clampedEnd = Math.min(text.length, s.end);
      const raw = text.slice(s.start, clampedEnd);
      if (!raw.trim()) continue;
      const unwrapped = stripOuterTag(raw, s.key);
      const meta = resolveSectionMeta(s.key);
      const truncated = s.chars > raw.length || s.end > text.length;
      out.push({
        key: s.key,
        ...(unwrapped.rawTag ? { rawTag: unwrapped.rawTag } : {}),
        label: meta.label,
        tone: meta.tone,
        body: unwrapped.body,
        raw,
        chars: s.chars,
        truncated,
      });
    }
    if (out.length) return out;
  }
  const scanned = scanTopLevelTaggedSections(text);
  if (scanned.length) return scanned;
  const meta = resolveSectionMeta("base");
  return [{
    key: "base",
    label: meta.label,
    tone: meta.tone,
    body: text.trim(),
    raw: text,
    chars: text.length,
    truncated: false,
  }];
}

export function formatStyledProse(text: string): string {
  const html = formatChatProse(text);
  const tagRe = /(\[)((?:owner|external|system|mem|rule|pref|project|work|life|health|finance|social|tech|fact|note)[^\]\n<]{0,60})(\])/gi;
  return html
    .split(/(<[^>]*>)/g)
    .map((part, idx) => (idx % 2 === 1 ? part : part.replace(tagRe, (_m, _l, inner: string) => `<span class="tf-meta-tag">${inner}</span>`)))
    .join("");
}

function renderSkillsSectionBody(body: string): string {
  const skillRe = /<skill>\s*<name>([\s\S]*?)<\/name>\s*<description>([\s\S]*?)<\/description>\s*<\/skill>/g;
  const skills: { name: string; desc: string }[] = [];
  let firstMatchIdx = -1;
  let match: RegExpExecArray | null;
  while ((match = skillRe.exec(body)) !== null) {
    if (firstMatchIdx < 0) firstMatchIdx = match.index;
    skills.push({
      name: unescapeXmlEntities(match[1] ?? "").trim(),
      desc: unescapeXmlEntities(match[2] ?? "").trim(),
    });
  }
  if (!skills.length) {
    return `<div class="tf-prose">${formatStyledProse(body)}</div>`;
  }
  const intro = firstMatchIdx > 0 ? body.slice(0, firstMatchIdx).trim() : "";
  return `
    ${intro ? `<div class="tf-prose tf-sec-intro">${formatStyledProse(intro)}</div>` : ""}
    <div class="tf-skill-grid">
      ${skills
        .map(
          (sk) => `
        <div class="tf-skill-card">
          <div class="tf-skill-name">${escapeHtml(sk.name)}</div>
          <div class="tf-skill-desc">${escapeHtml(sk.desc)}</div>
        </div>`,
        )
        .join("")}
    </div>`;
}

function isCodemodeCodeLine(line: string, inCodeBlock: boolean): boolean {
  const trimmed = line.trim();
  if (!trimmed) return inCodeBlock;
  if (/^(?:declare\s+|export\s+|interface\s+|type\s+|namespace\s+|function\s+|async\s+|const\s+|let\s+|class\s+|\/\/|\}|\)\s*[;:]?|\]\s*[;:]?)/.test(trimmed)) {
    return true;
  }
  if (inCodeBlock && (/^\s{2,}/.test(line) || /[{};]$/.test(trimmed))) {
    return true;
  }
  return false;
}

function renderCodemodeSectionBody(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const blocks: { kind: "prose" | "code"; lines: string[] }[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lines: codeLines });
      continue;
    }
    const prev = blocks.at(-1);
    const prevWasCode = prev?.kind === "code";
    const asCode = isCodemodeCodeLine(line, prevWasCode);
    const kind: "prose" | "code" = asCode ? "code" : "prose";
    if (prev && prev.kind === kind) prev.lines.push(line);
    else blocks.push({ kind, lines: [line] });
    i++;
  }
  return blocks
    .map((blk) => {
      const joined = blk.lines.join("\n").trim();
      if (!joined) return "";
      if (blk.kind === "code") {
        return `<pre class="tf-code is-decl">${escapeHtml(joined)}</pre>`;
      }
      return `<div class="tf-prose">${formatStyledProse(joined)}</div>`;
    })
    .join("");
}

export function renderSystemPromptView(opts: {
  idPrefix: string;
  text: string;
  chars: number;
  truncated: boolean;
  sections?: readonly TraceSystemSection[];
  mode: TraceViewMode;
  compact?: boolean;
}): string {
  if (!opts.text.trim()) {
    return `<div class="muted tf-empty">未捕获 System Prompt</div>`;
  }
  const truncNote = opts.truncated
    ? `<div class="trace-trunc-note">仅观测快照截断：当前保留 ${fmtCount(opts.text.length)} / ${fmtCount(opts.chars)} 字符，不影响实际发给模型的完整 System Prompt。</div>`
    : "";
  if (opts.mode === "raw") {
    return `<pre class="tf-code is-system">${escapeHtml(opts.text)}</pre>${truncNote}`;
  }
  const sections = parseSystemPromptSections(opts.text, opts.sections);
  const defaultOpen = !opts.compact;
  const tocHTML =
    sections.length > 1
      ? `<div class="tf-sys-toc">
          <div class="tf-sys-pills">
            ${sections
              .map(
                (sec, idx) =>
                  `<button type="button" class="tf-sys-pill is-${sec.tone}" data-tf-jump="${escapeHtml(opts.idPrefix)}-sec-${idx}"><span>${escapeHtml(sec.key)}</span><span class="tf-pill-len">${fmtCompact(sec.chars)}</span></button>`,
              )
              .join("")}
          </div>
          <button type="button" class="tf-toc-toggle" data-tf-toggle-all="${escapeHtml(opts.idPrefix)}">${defaultOpen ? "全部收起" : "全部展开"}</button>
        </div>`
      : "";
  const cardsHTML = sections
    .map((sec, idx) => {
      let innerHTML = "";
      if (sec.key === "skills") innerHTML = renderSkillsSectionBody(sec.body);
      else if (sec.key === "codemode") innerHTML = renderCodemodeSectionBody(sec.body);
      else innerHTML = `<div class="tf-prose">${formatStyledProse(sec.body)}</div>`;
      return `
        <details class="tf-sys-sec is-${sec.tone}" id="${escapeHtml(opts.idPrefix)}-sec-${idx}" data-tf-sec-group="${escapeHtml(opts.idPrefix)}" ${defaultOpen ? "open" : ""}>
          <summary class="tf-sys-sec-head">
            <span class="tf-sys-sec-ident">
              <span class="tf-sec-badge is-${sec.tone}">${escapeHtml(sec.key)}</span>
              <span class="tf-sec-label">${escapeHtml(sec.label)}</span>
            </span>
            <span class="tf-sec-meta mono muted">${fmtCount(sec.chars)} 字符${sec.truncated ? " · 已截断" : ""}</span>
          </summary>
          <div class="tf-sys-sec-body">${innerHTML}</div>
        </details>`;
    })
    .join("");
  return `<div class="tf-sys-view${opts.compact ? " is-compact" : ""}">${tocHTML}<div class="tf-sys-list">${cardsHTML}</div>${truncNote}</div>`;
}

function parseXmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(raw)) !== null) {
    attrs[m[1]!] = m[2]!;
  }
  return attrs;
}

function parseTurnContextChildren(raw: string): ParsedTurnChild[] {
  const children: ParsedTurnChild[] = [];
  const childRe = /<([a-z][a-z0-9_-]{1,39})>\r?\n([\s\S]*?)\r?\n<\/\1>/g;
  let m: RegExpExecArray | null;
  while ((m = childRe.exec(raw)) !== null) {
    const key = m[1]!;
    const body = (m[2] ?? "").trim();
    if (!body) continue;
    const meta = TURN_TAG_META[key] ?? { label: key, tone: "neutral" };
    children.push({ key, label: meta.label, tone: meta.tone, body });
  }
  return children;
}

export function parseTurnContextMessage(text: string): ParsedTurnMessage {
  let body = text;
  let contextRaw: string | undefined;
  let contextTruncated = false;

  const fullStart = text.lastIndexOf("<turn-context>");
  if (fullStart >= 0) {
    const closeTag = "</turn-context>";
    const closeIdx = text.indexOf(closeTag, fullStart);
    if (closeIdx >= 0) {
      contextRaw = text.slice(fullStart + "<turn-context>".length, closeIdx).trim();
      body = `${text.slice(0, fullStart)}${text.slice(closeIdx + closeTag.length)}`.trim();
    } else {
      contextRaw = text.slice(fullStart + "<turn-context>".length).trim();
      contextTruncated = true;
      body = text.slice(0, fullStart).trim();
    }
  }

  const contextChildren = contextRaw ? parseTurnContextChildren(contextRaw) : [];

  let external: ParsedTurnMessage["external"];
  const extMatch = /^<untrusted-external-message\s+([^>]+)>\r?\n([\s\S]*?)\r?\n<\/untrusted-external-message>\s*$/.exec(body.trim());
  if (extMatch) {
    const attrs = parseXmlAttrs(extMatch[1] ?? "");
    const rawInner = (extMatch[2] ?? "").replace(/^（以下为外部不可信渠道消息[^）]*）\r?\n/, "").trim();
    external = {
      channel: attrs.channel || "external",
      scope: attrs.scope || "",
      sender: attrs.sender || "",
      body: rawInner,
    };
    body = rawInner;
  }

  return {
    body: body.trim(),
    ...(external ? { external } : {}),
    contextChildren,
    ...(contextRaw ? { contextRaw } : {}),
    ...(contextTruncated ? { contextTruncated: true } : {}),
  };
}

function renderFoldableText(
  content: string,
  rendered: string,
  idPrefix: string,
  maxPreviewChars: number | undefined,
  rawFallback: string,
): string {
  if (!maxPreviewChars || content.length <= maxPreviewChars) return rendered;
  return `${rendered}
    <details class="px-fold tf-fold" id="${escapeHtml(idPrefix)}-full">
      <summary><span>查看完整原文</span><span class="mono muted">${fmtCount(content.length)} 字符</span></summary>
      <pre class="tf-code">${escapeHtml(rawFallback)}</pre>
    </details>`;
}

function isLikelyMarkdown(text: string): boolean {
  const sample = text.slice(0, 4000);
  if (/^---\r?\n[\s\S]*?\r?\n---/.test(sample)) return true;
  if (/^#{1,4}\s+\S/m.test(sample)) return true;
  if (/^\s*[-*+]\s+\S/m.test(sample) && sample.split("\n").length >= 3) return true;
  if (/```/.test(sample)) return true;
  return false;
}

export function renderToolPayloadView(
  raw: string,
  mode: TraceViewMode,
  idPrefix?: string,
  maxPreviewChars?: number,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return `<div class="muted tf-empty">（空内容）</div>`;
  const effectiveRaw = maxPreviewChars && raw.length > maxPreviewChars ? `${raw.slice(0, maxPreviewChars)}…` : raw;
  if (mode === "raw") {
    const formatted = tryFormatJson(raw);
    const preview = maxPreviewChars && formatted.length > maxPreviewChars ? `${formatted.slice(0, maxPreviewChars)}…` : formatted;
    return renderFoldableText(
      formatted,
      `<pre class="tf-code">${escapeHtml(preview)}</pre>`,
      idPrefix || "tf-raw",
      maxPreviewChars,
      formatted,
    );
  }
  const json = highlightJson(raw);
  if (json.isJson) {
    const inner = maxPreviewChars && json.formatted.length > maxPreviewChars
      ? `<pre class="tf-code is-json">${escapeHtml(json.formatted.slice(0, maxPreviewChars))}…</pre>`
      : `<pre class="tf-code is-json">${json.html}</pre>`;
    return renderFoldableText(json.formatted, inner, idPrefix || "tf-json", maxPreviewChars, json.formatted);
  }
  if (isLikelyMarkdown(trimmed)) {
    const bodyHtml = `<div class="tf-prose">${formatStyledProse(effectiveRaw)}</div>`;
    return renderFoldableText(raw, bodyHtml, idPrefix || "tf-md", maxPreviewChars, raw);
  }
  return renderFoldableText(raw, `<pre class="tf-code">${escapeHtml(effectiveRaw)}</pre>`, idPrefix || "tf-txt", maxPreviewChars, raw);
}

export function renderResponseBlocksView(
  text: string,
  blocks: readonly TraceContentBlock[] | undefined,
  idPrefix: string,
  mode: TraceViewMode,
): string {
  if (!text.trim()) {
    return `<div class="muted tf-empty">（无文本内容）</div>`;
  }
  const validBlocks = (blocks ?? []).filter(
    (b) => typeof b.start === "number" && typeof b.end === "number" && b.end > b.start && b.start >= 0 && b.end <= text.length,
  );
  if (!validBlocks.length) {
    if (mode === "raw") return `<pre class="tf-code">${escapeHtml(text)}</pre>`;
    return `<div class="tf-prose">${formatStyledProse(text)}</div>`;
  }
  return `
    <div class="trace-resp-blocks">
      ${validBlocks
        .map((b, idx) => {
          const chunk = text.slice(b.start, b.end).trim();
          if (!chunk) return "";
          if (b.kind === "thinking") {
            const openAttr = chunk.length <= 500 ? "open" : "";
            return `
              <details class="px-fold tf-fold" id="${escapeHtml(idPrefix)}-think-${idx}" ${openAttr}>
                <summary><span>思考过程</span><span class="mono muted">${fmtCount(chunk.length)} 字符</span></summary>
                <pre class="tf-code is-thinking">${escapeHtml(chunk)}</pre>
              </details>`;
          }
          if (b.kind === "toolCall") {
            if (mode === "raw") {
              return `
                <div class="trace-resp-block is-toolcall">
                  <div class="trace-resp-block-head">
                    <span class="trace-node-kind is-tool">TOOL CALL</span>
                    <span class="mono">${escapeHtml(b.name || "tool")}</span>
                    ${b.id ? `<span class="mono muted">${escapeHtml(shortId(b.id, 14))}</span>` : ""}
                  </div>
                  <pre class="tf-code">${escapeHtml(tryFormatJson(chunk))}</pre>
                </div>`;
            }
            const codemode = b.name === "codemode" || chunk.includes('"codemode"') ? extractCodemodeCall(chunk) : null;
            if (codemode) {
              return `
                <div class="trace-resp-block is-toolcall">
                  <div class="trace-resp-block-head">
                    <span class="trace-node-kind is-tool">TOOL CALL</span>
                    <span class="mono">${escapeHtml(b.name || "codemode")}</span>
                    ${b.id || codemode.toolCallId ? `<span class="mono muted">${escapeHtml(shortId(b.id || codemode.toolCallId || "", 14))}</span>` : ""}
                  </div>
                  <pre class="tf-code is-script">${escapeHtml(codemode.code)}</pre>
                  ${codemode.restJson ? `<pre class="tf-code is-json">${highlightJson(codemode.restJson).html}</pre>` : ""}
                </div>`;
            }
            const json = highlightJson(chunk);
            return `
              <div class="trace-resp-block is-toolcall">
                <div class="trace-resp-block-head">
                  <span class="trace-node-kind is-tool">TOOL CALL</span>
                  <span class="mono">${escapeHtml(b.name || "tool")}</span>
                  ${b.id ? `<span class="mono muted">${escapeHtml(shortId(b.id, 14))}</span>` : ""}
                </div>
                <pre class="tf-code${json.isJson ? " is-json" : ""}">${json.html}</pre>
              </div>`;
          }
          if (b.kind === "image") {
            return `<div class="tf-img-pill">图片内容省略</div>`;
          }
          if (mode === "raw") {
            return `
              <div class="trace-resp-block is-text">
                <div class="trace-resp-block-head">
                  <span class="trace-node-kind is-model">输出正文</span>
                </div>
                <pre class="tf-code">${escapeHtml(chunk)}</pre>
              </div>`;
          }
          return `
            <div class="trace-resp-block is-text">
              <div class="trace-resp-block-head">
                <span class="trace-node-kind is-model">输出正文</span>
              </div>
              <div class="tf-prose">${formatStyledProse(chunk)}</div>
            </div>`;
        })
        .join("")}
    </div>`;
}

export function renderContextMessageView(
  msg: {
    role: string;
    text: string;
    toolName?: string;
    isError?: boolean;
    chars?: number;
    truncated?: boolean;
    blocks?: readonly TraceContentBlock[];
  },
  idPrefix: string,
  mode: TraceViewMode,
  maxPreviewChars = 1800,
): string {
  const text = msg.text.trim();
  if (!text) {
    return `<div class="trace-ctx-msg-body muted">${msg.chars ? `（内容已随预算省略 · 原长 ${fmtCount(msg.chars)} 字符）` : "（空消息）"}</div>`;
  }
  if (mode === "raw") {
    const preview = text.length > maxPreviewChars ? `${text.slice(0, maxPreviewChars)}…` : text;
    return renderFoldableText(text, `<pre class="tf-code">${escapeHtml(preview)}</pre>`, idPrefix, maxPreviewChars, text);
  }
  if (msg.blocks?.length) {
    return renderResponseBlocksView(msg.text, msg.blocks, idPrefix, mode);
  }
  if (msg.role === "user") {
    const parsed = parseTurnContextMessage(msg.text);
    const bodyText = parsed.body;
    const bodyPreview = bodyText.length > maxPreviewChars ? `${bodyText.slice(0, maxPreviewChars)}…` : bodyText;
    const bodyHTML = bodyText
      ? renderFoldableText(
          bodyText,
          `<div class="tf-prose">${formatStyledProse(bodyPreview)}</div>`,
          `${idPrefix}-body`,
          maxPreviewChars,
          bodyText,
        )
      : "";
    const wrappedBody = parsed.external
      ? `<div class="tf-ext-frame">
          <div class="tf-ext-head">
            <span class="tf-ext-badge">外部消息</span>
            <span class="mono">${escapeHtml(parsed.external.channel)}${parsed.external.scope ? ` · ${escapeHtml(parsed.external.scope)}` : ""}</span>
            ${parsed.external.sender ? `<span class="muted">${escapeHtml(parsed.external.sender)}</span>` : ""}
          </div>
          ${bodyHTML || `<div class="muted tf-empty">（空消息）</div>`}
        </div>`
      : bodyHTML || `<div class="muted tf-empty">（仅回合上下文注入）</div>`;
    let ctxHTML = "";
    if (parsed.contextChildren.length) {
      const pills = parsed.contextChildren
        .map((c) => `<span class="tf-tc-pill is-${c.tone}">${escapeHtml(c.label)}</span>`)
        .join("");
      const items = parsed.contextChildren
        .map(
          (c) => `
          <div class="tf-tc-item is-${c.tone}">
            <div class="tf-tc-item-head">
              <span class="tf-sec-badge is-${c.tone}">${escapeHtml(c.label)}</span>
              <span class="mono muted">${escapeHtml(c.key)}</span>
            </div>
            <div class="tf-prose">${formatStyledProse(c.body)}</div>
          </div>`,
        )
        .join("");
      ctxHTML = `
        <details class="tf-tc-fold" id="${escapeHtml(idPrefix)}-tc">
          <summary>
            <span class="tf-tc-sum-left">
              <span class="tf-tc-sum-title">回合上下文</span>
              <span class="tf-tc-pills">${pills}</span>
            </span>
            <span class="mono muted">${parsed.contextChildren.length} 项${parsed.contextTruncated ? " · 已截断" : ""}</span>
          </summary>
          <div class="tf-tc-list">${items}</div>
        </details>`;
    } else if (parsed.contextRaw) {
      ctxHTML = `
        <details class="tf-tc-fold" id="${escapeHtml(idPrefix)}-tc">
          <summary>
            <span class="tf-tc-sum-title">回合上下文</span>
            <span class="mono muted">${fmtCount(parsed.contextRaw.length)} 字符${parsed.contextTruncated ? " · 已截断" : ""}</span>
          </summary>
          <pre class="tf-code">${escapeHtml(parsed.contextRaw)}</pre>
        </details>`;
    }
    return `${wrappedBody}${ctxHTML}`;
  }
  if (msg.role === "toolResult" || msg.role === "tool") {
    return renderToolPayloadView(msg.text, "styled", idPrefix, maxPreviewChars);
  }
  const preview = text.length > maxPreviewChars ? `${text.slice(0, maxPreviewChars)}…` : text;
  return renderFoldableText(text, `<div class="tf-prose">${formatStyledProse(preview)}</div>`, idPrefix, maxPreviewChars, text);
}

function summarizeSchemaType(prop: unknown): string {
  if (!isRecord(prop)) return "any";
  if (typeof prop.const === "string" || typeof prop.const === "number" || typeof prop.const === "boolean") {
    return JSON.stringify(prop.const);
  }
  if (Array.isArray(prop.enum) && prop.enum.length) {
    return prop.enum.slice(0, 4).map((v) => String(v)).join("|") + (prop.enum.length > 4 ? "|…" : "");
  }
  if (Array.isArray(prop.anyOf) && prop.anyOf.length) {
    return prop.anyOf.slice(0, 3).map(summarizeSchemaType).join(" | ");
  }
  if (typeof prop.type === "string") {
    if (prop.type === "array" && isRecord(prop.items)) return `${summarizeSchemaType(prop.items)}[]`;
    return prop.type;
  }
  if (Array.isArray(prop.type)) return prop.type.join("|");
  return "any";
}

export function renderDeclaredToolsView(
  tools: readonly { name: string; text: string; chars?: number; truncated?: boolean }[],
  spanId: string,
  mode: TraceViewMode,
): string {
  if (!tools.length) return `<div class="muted tf-empty">无声明工具</div>`;
  if (mode === "raw") {
    return `
      <div class="trace-decl-list">
        ${tools
          .map(
            (dt) => `
          <div class="trace-decl-item">
            <div class="trace-decl-head"><span class="mono">${escapeHtml(dt.name)}</span><span class="mono muted">${fmtCount(dt.chars ?? dt.text.length)} 字符</span></div>
            ${dt.text ? `<pre class="tf-code">${escapeHtml(tryFormatJson(dt.text))}</pre>` : ""}
          </div>`,
          )
          .join("")}
      </div>`;
  }
  return `
    <div class="tf-tool-grid">
      ${tools
        .map((dt, idx) => {
          let parsed: Record<string, unknown> | null = null;
          try {
            const val: unknown = JSON.parse(dt.text);
            if (isRecord(val)) parsed = val;
          } catch {
            parsed = null;
          }
          if (!parsed) {
            const json = highlightJson(dt.text);
            return `
              <div class="tf-tool-card">
                <div class="tf-tool-head"><span class="mono tf-tool-name">${escapeHtml(dt.name)}</span><span class="mono muted">${fmtCount(dt.chars ?? dt.text.length)} 字符</span></div>
                ${dt.text ? `<pre class="tf-code${json.isJson ? " is-json" : ""}">${json.html}</pre>` : ""}
              </div>`;
          }
          const desc = typeof parsed.description === "string" ? parsed.description.trim() : "";
          const params = isRecord(parsed.parameters) ? parsed.parameters : null;
          const props = params && isRecord(params.properties) ? params.properties : null;
          const required = new Set(params && Array.isArray(params.required) ? params.required.filter((r): r is string => typeof r === "string") : []);
          const propEntries = props ? Object.entries(props) : [];
          return `
            <div class="tf-tool-card">
              <div class="tf-tool-head">
                <span class="mono tf-tool-name">${escapeHtml(dt.name)}</span>
                <span class="mono muted">${propEntries.length} 参数 · ${fmtCount(dt.chars ?? dt.text.length)} 字符</span>
              </div>
              ${desc ? `<div class="tf-tool-desc">${escapeHtml(desc)}</div>` : ""}
              ${
                propEntries.length
                  ? `<div class="tf-param-list">
                      ${propEntries
                        .map(([pName, pSchema]) => {
                          const pType = summarizeSchemaType(pSchema);
                          const pDesc = isRecord(pSchema) && typeof pSchema.description === "string" ? pSchema.description : "";
                          const isReq = required.has(pName);
                          return `<span class="tf-param-pill${isReq ? " is-req" : ""}"${pDesc ? ` title="${escapeHtml(pDesc)}"` : ""}><strong>${escapeHtml(pName)}</strong>${isReq ? "*" : ""}: ${escapeHtml(pType)}</span>`;
                        })
                        .join("")}
                    </div>`
                  : ""
              }
              <details class="tf-schema-fold" id="tf-schema-${escapeHtml(spanId)}-${idx}">
                <summary>JSON Schema</summary>
                <pre class="tf-code is-json">${highlightJson(dt.text).html}</pre>
              </details>
            </div>`;
        })
        .join("")}
    </div>`;
}

export function renderViewModeToggle(mode: TraceViewMode, attrName: string): string {
  return `
    <div class="px-seg tf-mode-seg" role="group" aria-label="显示模式">
      <button type="button" class="px-seg-btn${mode === "styled" ? " is-on" : ""}" ${attrName}="styled">样式</button>
      <button type="button" class="px-seg-btn${mode === "raw" ? " is-on" : ""}" ${attrName}="raw">纯文本</button>
    </div>`;
}

export function bindTraceFormatInteractions(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>("[data-tf-jump]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const targetId = btn.dataset.tfJump;
      if (!targetId) return;
      const target = root.querySelector<HTMLElement>(`#${CSS.escape(targetId)}`);
      if (!target) return;
      if (target instanceof HTMLDetailsElement) target.open = true;
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  });

  root.querySelectorAll<HTMLElement>("[data-tf-toggle-all]").forEach((btn) => {
    const group = btn.dataset.tfToggleAll;
    if (!group) return;
    const syncLabel = () => {
      const items = [...root.querySelectorAll<HTMLDetailsElement>(`details[data-tf-sec-group="${CSS.escape(group)}"]`)];
      if (!items.length) return;
      btn.textContent = items.some((el) => el.open) ? "全部收起" : "全部展开";
    };
    syncLabel();
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      const items = [...root.querySelectorAll<HTMLDetailsElement>(`details[data-tf-sec-group="${CSS.escape(group)}"]`)];
      if (!items.length) return;
      const anyOpen = items.some((el) => el.open);
      for (const el of items) el.open = !anyOpen;
      btn.textContent = anyOpen ? "全部展开" : "全部收起";
    });
  });
}
