import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractImportSpecifiers, findImportCycles } from "./check-import-cycles.mjs";

function withTempTree(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "import-cycles-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("passes acyclic DAG including re-exports and index resolution", () => {
  withTempTree({
    "src/a.ts": "import { b } from './b'; export const a = b;\n",
    "src/b.ts": "export { c } from './nested';\nexport const b = 1;\n",
    "src/nested/index.ts": "export const c = 2;\n",
  }, dir => {
    assert.deepEqual(findImportCycles(["src"], dir), []);
  });
});

test("fails static import cycle", () => {
  withTempTree({
    "src/a.ts": "import { b } from './b'; export const a = b + 1;\n",
    "src/b.ts": "import { a } from './a'; export const b = a + 1;\n",
  }, dir => {
    const cycles = findImportCycles(["src"], dir);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ["src/a.ts", "src/b.ts", "src/a.ts"]);
  });
});

test("fails import type cycle", () => {
  withTempTree({
    "src/a.ts": "import type { B } from './b'; export type A = B | string;\n",
    "src/b.ts": "import type { A } from './a'; export interface B { ref?: A }\n",
  }, dir => {
    const cycles = findImportCycles(["src"], dir);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ["src/a.ts", "src/b.ts", "src/a.ts"]);
  });
});

test("fails dynamic import() cycle", () => {
  withTempTree({
    "src/a.ts": "export async function go() { return (await import('./b')).b; }\n",
    "src/b.ts": "import { go } from './a'; export const b = typeof go;\n",
  }, dir => {
    const cycles = findImportCycles(["src"], dir);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ["src/a.ts", "src/b.ts", "src/a.ts"]);
  });
});

test("ignores import text inside comments, string literals, template literals, and regexes", () => {
  const bSource = [
    "// import { a } from './a';",
    "/* export { a } from './a'; import('./a'); */",
    "export const s1 = \"import { a } from './a'\";",
    "export const s2 = 'export * from \"./a\"';",
    "export const s3 = `import('./a'); import a from './a'`;",
    "export const re = /import\\s+from\\s+'\\.\\/a'/;",
    "export const b = 42;",
  ].join("\n");
  assert.deepEqual(extractImportSpecifiers(bSource), []);
  withTempTree({
    "src/a.ts": "import { b } from './b'; export const a = b;\n",
    "src/b.ts": bSource,
  }, dir => {
    assert.deepEqual(findImportCycles(["src"], dir), []);
  });
});

test("handles division after postfix !, ++, -- inside templates without swallowing real imports", () => {
  const source = [
    "export const check = !/foo/.test('bar');",
    "export const msg = `${a! / b} ${x++ / 2} ${y-- / 2}`;",
    "export async function load() { return import('./a'); }",
  ].join("\n");
  assert.deepEqual(extractImportSpecifiers(source), ["./a"]);

  withTempTree({
    "src/a.ts": "import { load } from './b'; export const a = load;\n",
    "src/b.ts": source,
  }, dir => {
    const cycles = findImportCycles(["src"], dir);
    assert.equal(cycles.length, 1);
    assert.deepEqual(cycles[0], ["src/a.ts", "src/b.ts", "src/a.ts"]);
  });
});
