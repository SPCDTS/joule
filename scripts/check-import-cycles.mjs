import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_ROOTS = ["workers/src", "workers/browser", "site", "runner/src"];
const SOURCE_EXTS = new Set([".ts", ".tsx", ".js", ".mjs"]);
const RESOLVE_EXTS = [".ts", ".tsx", ".js", ".mjs"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.js", "index.mjs"];
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".wrangler"]);
const REGEX_AFTER_WORDS = new Set(["return", "throw", "case", "default", "typeof", "void", "delete", "await", "yield", "in", "of", "instanceof", "else", "do", "new", "export"]);
const isIdentStart = ch => (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
const isIdentContinue = ch => isIdentStart(ch) || (ch >= "0" && ch <= "9");

function tokenize(source) {
  const tokens = [], len = source.length, braceStack = [];
  let i = 0, expectRegex = true;
  const readString = quote => {
    let value = ""; i++;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") { if (i + 1 < len) { value += source[i + 1]; i += 2; } else i++; continue; }
      if (ch === quote) { i++; break; }
      if (ch === "\n" || ch === "\r") break;
      value += ch; i++;
    }
    return value;
  };
  const readRegex = () => {
    i++; let inClass = false;
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "[" && !inClass) inClass = true;
      else if (ch === "]" && inClass) inClass = false;
      else if (ch === "/" && !inClass) { i++; while (i < len && isIdentStart(source[i])) i++; break; }
      else if (ch === "\n" || ch === "\r") break;
      i++;
    }
  };
  const skipTemplateBody = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "`") { i++; expectRegex = false; return; }
      if (ch === "$" && source[i + 1] === "{") { i += 2; braceStack.push("template"); expectRegex = true; return; }
      i++;
    }
  };
  while (i < len) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\v" || ch === "\f") { i++; continue; }
    if (ch === "/" && source[i + 1] === "/") { i += 2; while (i < len && source[i] !== "\n") i++; continue; }
    if (ch === "/" && source[i + 1] === "*") { i += 2; while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i++; i += 2; continue; }
    if (ch === "/" && expectRegex) { readRegex(); tokens.push({ type: "regex", value: "" }); expectRegex = false; continue; }
    if (ch === "'" || ch === '"') { tokens.push({ type: "string", value: readString(ch) }); expectRegex = false; continue; }
    if (ch === "`") { i++; tokens.push({ type: "template", value: "" }); skipTemplateBody(); continue; }
    if (ch === "{") { braceStack.push("block"); tokens.push({ type: "punct", value: ch }); i++; expectRegex = true; continue; }
    if (ch === "}") {
      const kind = braceStack.pop(); tokens.push({ type: "punct", value: ch }); i++;
      if (kind === "template") skipTemplateBody(); else expectRegex = false;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i++; while (i < len && isIdentContinue(source[i])) i++;
      const value = source.slice(start, i); tokens.push({ type: "word", value }); expectRegex = REGEX_AFTER_WORDS.has(value); continue;
    }
    if (ch >= "0" && ch <= "9") { while (i < len && (isIdentContinue(source[i]) || source[i] === ".")) i++; tokens.push({ type: "number", value: "" }); expectRegex = false; continue; }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) { tokens.push({ type: "punct", value: ch + source[i + 1] }); i += 2; continue; }
    if (ch === "!" && source[i + 1] !== "=") { tokens.push({ type: "punct", value: ch }); i++; continue; }
    tokens.push({ type: "punct", value: ch }); expectRegex = ch !== ")" && ch !== "]"; i++;
  }
  return tokens;
}

export function extractImportSpecifiers(source) {
  const tokens = tokenize(source), specs = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i], prev = i > 0 ? tokens[i - 1] : undefined;
    if (tok.type !== "word" || prev?.value === ".") continue;
    if (tok.value === "import") {
      const next = tokens[i + 1]; if (!next || next.value === ".") continue;
      if (next.value === "(" && tokens[i + 2]?.type === "string") { specs.push(tokens[i + 2].value); continue; }
      if (next.type === "string") { specs.push(next.value); continue; }
      let j = i + 1; if (tokens[j]?.type === "word" && tokens[j].value === "type") j++;
      if (!tokens[j] || (tokens[j].type !== "word" && tokens[j].value !== "{" && tokens[j].value !== "*")) continue;
      for (let brace = 0; j < tokens.length; j++) {
        const cur = tokens[j];
        if (cur.value === "{") brace++; else if (cur.value === "}") brace = Math.max(0, brace - 1);
        else if (brace === 0) {
          if (cur.value === ";" || cur.value === "=" || cur.value === "(") break;
          if (cur.type === "word" && cur.value === "from" && tokens[j + 1]?.type === "string") { specs.push(tokens[j + 1].value); break; }
          if (cur.type === "word" && ["function", "class", "const", "let", "var", "import", "export"].includes(cur.value)) break;
        }
      }
      continue;
    }
    if (tok.value === "export") {
      let j = i + 1; if (tokens[j]?.type === "word" && tokens[j].value === "type") j++;
      if (!tokens[j] || (tokens[j].value !== "*" && tokens[j].value !== "{")) continue;
      for (let brace = 0; j < tokens.length; j++) {
        const cur = tokens[j];
        if (cur.value === "{") brace++; else if (cur.value === "}") brace = Math.max(0, brace - 1);
        else if (brace === 0) {
          if (cur.value === ";" || cur.value === "=") break;
          if (cur.type === "word" && cur.value === "from" && tokens[j + 1]?.type === "string") { specs.push(tokens[j + 1].value); break; }
        }
      }
    }
  }
  return specs;
}

const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
function resolveRelativeImport(fromFile, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../") && spec !== "." && spec !== "..") return undefined;
  const base = path.resolve(path.dirname(fromFile), spec);
  if (isFile(base)) return base;
  if (/\.(?:js|jsx|mjs)$/.test(base)) {
    const stem = base.replace(/\.(?:js|jsx|mjs)$/, "");
    for (const ext of [".ts", ".tsx"]) if (isFile(stem + ext)) return stem + ext;
  }
  for (const ext of RESOLVE_EXTS) if (isFile(base + ext)) return base + ext;
  for (const idx of INDEX_FILES) { const cand = path.join(base, idx); if (isFile(cand)) return cand; }
  return undefined;
}
function walkSourceFiles(dir, out) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkSourceFiles(full, out);
    else if (e.isFile() && SOURCE_EXTS.has(path.extname(e.name)) && !e.name.endsWith(".d.ts")) out.push(full);
  }
}
function canonicalCycleKey(cycleNodes) {
  const ring = cycleNodes.slice(0, -1); let best = ring;
  for (let i = 1; i < ring.length; i++) { const r = [...ring.slice(i), ...ring.slice(0, i)]; if (r.join("\0") < best.join("\0")) best = r; }
  return best.join("\0");
}

export function findImportCycles(roots = DEFAULT_ROOTS, baseDir = process.cwd()) {
  const files = []; for (const root of roots) walkSourceFiles(path.resolve(baseDir, root), files);
  files.sort();
  const fileSet = new Set(files), graph = new Map();
  for (const file of files) {
    const deps = [], seen = new Set();
    for (const spec of extractImportSpecifiers(fs.readFileSync(file, "utf8"))) {
      const resolved = resolveRelativeImport(file, spec);
      if (resolved && !seen.has(resolved)) { seen.add(resolved); deps.push(resolved); if (!fileSet.has(resolved) && !graph.has(resolved)) graph.set(resolved, []); }
    }
    graph.set(file, deps);
  }
  const state = new Map(), stack = [], seenCycles = new Set(), cycles = [];
  const dfs = node => {
    state.set(node, 1); stack.push(node);
    for (const dep of graph.get(node) ?? []) {
      const depState = state.get(dep) ?? 0;
      if (depState === 1) {
        const start = stack.indexOf(dep);
        if (start >= 0) {
          const cycle = [...stack.slice(start), dep].map(f => path.relative(baseDir, f).replaceAll(path.sep, "/")), key = canonicalCycleKey(cycle);
          if (!seenCycles.has(key)) { seenCycles.add(key); cycles.push(cycle); }
        }
      } else if (depState === 0 && fileSet.has(dep)) dfs(dep);
    }
    stack.pop(); state.set(node, 2);
  };
  for (const file of files) if ((state.get(file) ?? 0) === 0) dfs(file);
  return cycles;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const roots = process.argv.slice(2), cycles = findImportCycles(roots.length ? roots : DEFAULT_ROOTS);
  if (cycles.length) { console.error(`Import cycles detected (${cycles.length}):`); for (const c of cycles) console.error("  - " + c.join(" -> ")); process.exit(1); }
  console.log(`Zero import cycles across ${(roots.length ? roots : DEFAULT_ROOTS).join(", ")}.`);
}
