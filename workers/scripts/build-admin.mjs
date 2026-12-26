import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const rootDir = fileURLToPath(root);
const virtualOutDir = resolve(rootDir, ".virtual-admin");
const shortHash = (data) => createHash("sha256").update(data).digest("hex").slice(0, 10);
const commit = (process.env.JOULE_COMMIT || "dev").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 7) || "dev";
const cachePath = join(rootDir, "node_modules/.cache/joule-build-admin.json");

async function collectFiles(dir, out) {
  const entries = await readdir(dir, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await collectFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }));
}

async function computeManifestHash() {
  const inputFiles = [
    join(rootDir, "src/shared/model-key.ts"),
    join(rootDir, "src/shared/page-size.ts"),
    join(rootDir, "scripts/build-admin.mjs"),
  ];
  await Promise.all([
    collectFiles(join(rootDir, "browser"), inputFiles),
    collectFiles(resolve(rootDir, "../site"), inputFiles),
    collectFiles(join(rootDir, "device"), inputFiles),
  ]);
  const sorted = inputFiles
    .map((abs) => ({ abs, rel: relative(rootDir, abs).split("\\").join("/") }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const contents = await Promise.all(sorted.map((item) => readFile(item.abs)));
  const hash = createHash("sha256");
  hash.update(`commit:${commit}\0`);
  for (let i = 0; i < sorted.length; i++) {
    hash.update(sorted[i].rel);
    hash.update("\0");
    hash.update(contents[i]);
    hash.update("\0");
  }
  return hash.digest("hex");
}

const manifestHash = await computeManifestHash();
const forceRebuild = process.argv.includes("--force");

if (!forceRebuild) {
  try {
    const rawStamp = await readFile(cachePath, "utf8");
    const stamp = JSON.parse(rawStamp);
    if (stamp?.version === 1 && stamp?.manifest === manifestHash && Array.isArray(stamp?.outputs)) {
      const required = [
        join(rootDir, "public/index.html"),
        join(rootDir, "public/_headers"),
        join(rootDir, "src/admin/app.generated.ts"),
        ...stamp.outputs.map((rel) => join(rootDir, rel)),
      ];
      await Promise.all(required.map((p) => access(p)));
      process.exit(0);
    }
  } catch {
    // Cache miss or missing output file: proceed with full build.
  }
}

const { build } = await import("esbuild");
const common = { absWorkingDir: rootDir, bundle: true, minify: true, write: false, legalComments: "none", charset: "utf8", logLevel: "warning" };
const [result, css, modulesCss, htmlTemplate, landingJs, landingCss, landingTemplate, joulePng, pagination, macJoin, windowsJoin] = await Promise.all([
  build({
    ...common, entryPoints: ["browser/main.ts"], splitting: true, metafile: true,
    format: "esm", platform: "browser", target: "es2022", outdir: virtualOutDir,
    entryNames: "app.[hash]", chunkNames: "chunks/[name]-[hash]",
  }),
  build({ ...common, entryPoints: ["browser/admin.css"], loader: { ".css": "css" } }),
  build({ ...common, entryPoints: ["browser/modules.css"], loader: { ".css": "css" } }),
  readFile(new URL("browser/index.html", root), "utf8"),
  build({ ...common, entryPoints: ["../site/landing.ts"], format: "iife", platform: "browser", target: "es2022" }),
  build({ ...common, entryPoints: ["../site/landing.css"], loader: { ".css": "css" } }),
  readFile(new URL("../site/index.html", root), "utf8"),
  readFile(new URL("../site/joule.png", root)),
  readFile(new URL("src/shared/page-size.ts", root), "utf8"),
  readFile(new URL("device/join.sh", root), "utf8"),
  readFile(new URL("device/join.ps1", root), "utf8"),
]);

const pageSize = /export const ADMIN_PAGE_SIZE = (\d+);/.exec(pagination)?.[1];
if (!pageSize) throw new Error("ADMIN_PAGE_SIZE not found in src/shared/page-size.ts");

const adminAssets = {};
let adminEntryPath = "";
let adminEntryOutKey = "";
for (const file of result.outputFiles) {
  const rel = relative(virtualOutDir, file.path).split("\\").join("/");
  const publicPath = "/admin/" + rel;
  adminAssets[publicPath] = file.text;
}
for (const [outKey, meta] of Object.entries(result.metafile.outputs)) {
  if (meta.entryPoint === "browser/main.ts") {
    const rel = relative(virtualOutDir, resolve(rootDir, outKey)).split("\\").join("/");
    adminEntryPath = "/admin/" + rel;
    adminEntryOutKey = outKey;
    break;
  }
}
if (!adminEntryPath || !(adminEntryPath in adminAssets)) {
  throw new Error("Failed to resolve hashed admin entry chunk from esbuild metafile");
}

const UNAUTH_PRELOAD_BUDGET = 80 * 1024;
const outKeyToPublicPath = (outKey) => "/admin/" + relative(virtualOutDir, resolve(rootDir, outKey)).split("\\").join("/");
const collectStaticPreloads = (outKey, outList, seen) => {
  if (!outKey || seen.has(outKey)) return;
  seen.add(outKey);
  const meta = result.metafile.outputs[outKey];
  if (!meta) return;
  const publicPath = outKeyToPublicPath(outKey);
  if (publicPath in adminAssets && !outList.includes(publicPath)) {
    outList.push(publicPath);
  }
  for (const imp of meta.imports ?? []) {
    if (imp.kind !== "import-statement") continue;
    collectStaticPreloads(imp.path, outList, seen);
  }
};

const adminPreloadPaths = [];
const adminAuthPreloadPaths = [];
const preloadSeen = new Set();
collectStaticPreloads(adminEntryOutKey, adminPreloadPaths, preloadSeen);
for (const imp of result.metafile.outputs[adminEntryOutKey]?.imports ?? []) {
  if (imp.kind !== "dynamic-import") continue;
  const targetEntry = result.metafile.outputs[imp.path]?.entryPoint;
  if (targetEntry === "browser/d7-pixel.ts") {
    const pixelSeen = new Set(preloadSeen);
    const pixelPaths = [];
    collectStaticPreloads(imp.path, pixelPaths, pixelSeen);
    const nextBytes = [...adminPreloadPaths, ...pixelPaths].reduce((sum, p) => sum + Buffer.byteLength(adminAssets[p] ?? "", "utf8"), 0);
    if (nextBytes < UNAUTH_PRELOAD_BUDGET) {
      for (const k of pixelSeen) preloadSeen.add(k);
      adminPreloadPaths.push(...pixelPaths);
    } else {
      collectStaticPreloads(imp.path, adminAuthPreloadPaths, preloadSeen);
    }
  } else {
    collectStaticPreloads(imp.path, adminAuthPreloadPaths, preloadSeen);
  }
}

const modulesCssText = modulesCss.outputFiles[0].text.trim();
const modulesCssPath = `/admin/modules.${shortHash(modulesCssText)}.css`;
adminAssets[modulesCssPath] = modulesCssText;

const landingJsText = landingJs.outputFiles[0].text;
const landingJsPath = `/landing.${shortHash(landingJsText)}.js`;
const joulePngPath = `/joule.${shortHash(joulePng)}.png`;

const preloadLinks = adminPreloadPaths.map((path) => `<link rel="modulepreload" href="${path}">`).join("\n");
const pageHtml = htmlTemplate
  .replace("/*__ADMIN_CSS__*/", () => css.outputFiles[0].text.trim())
  .replace("__ADMIN_PAGE_SIZE__", pageSize)
  .replace('<link rel="modulepreload" href="__ADMIN_ENTRY__">', preloadLinks)
  .replaceAll("__ADMIN_MODULES_CSS__", modulesCssPath)
  .replaceAll("__ADMIN_ENTRY__", adminEntryPath)
  .replaceAll("__JOULE_PNG__", joulePngPath);

// 压缩会重命名 $，因此在实际打包的管理台源文件中校验静态元素引用。
const pageIds = new Set([...htmlTemplate.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
await Promise.all(Object.keys(result.metafile.inputs).filter((path) => path.startsWith("browser/")).map(async (path) => {
  const source = await readFile(new URL(path, root), "utf8");
  for (const [, , id] of source.matchAll(/(?:^|[^A-Za-z0-9_.])(?:\$|input|btn|dlg|frm|det|inp|sel|area)\(\s*(["'])([^"']+)\1\s*\)/g)) {
    if (!pageIds.has(id)) throw new Error(path + " 引用了页面中不存在的元素 #" + id);
  }
}));

const landingHtml = landingTemplate
  .replace("/*__LANDING_CSS__*/", () => landingCss.outputFiles[0].text.trim())
  .replaceAll("__LANDING_JS__", landingJsPath)
  .replaceAll("__JOULE_PNG__", joulePngPath)
  .replaceAll("__JOULE_COMMIT__", commit);

const adminHtmlEtag = shortHash(pageHtml + "\n" + adminAuthPreloadPaths.join(","));
const adminAssetPaths = Object.keys(adminAssets);
const publicDir = join(rootDir, "public");
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const headersFile = [
  "/",
  "  Cache-Control: public, max-age=60, stale-while-revalidate=3600",
  `  Content-Security-Policy: ${CSP}`,
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  `  Link: <${landingJsPath}>; rel=preload; as=script, <${joulePngPath}>; rel=preload; as=image`,
  "",
  landingJsPath,
  "  Cache-Control: public, max-age=31536000, immutable",
  `  Content-Security-Policy: ${CSP}`,
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "",
  "/admin/app.*.js",
  "  Cache-Control: public, max-age=31536000, immutable",
  `  Content-Security-Policy: ${CSP}`,
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "",
  "/admin/chunks/*.js",
  "  Cache-Control: public, max-age=31536000, immutable",
  `  Content-Security-Policy: ${CSP}`,
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "",
  "/admin/modules.*.css",
  "  Cache-Control: public, max-age=31536000, immutable",
  `  Content-Security-Policy: ${CSP}`,
  "  Referrer-Policy: no-referrer",
  "  X-Content-Type-Options: nosniff",
  "",
  joulePngPath,
  "  Cache-Control: public, max-age=31536000, immutable",
  "  X-Content-Type-Options: nosniff",
  "",
  "/favicon.ico",
  "  Cache-Control: public, max-age=3600",
  "  X-Content-Type-Options: nosniff",
  "  Content-Type: image/png",
  "",
].join("\n");

await rm(publicDir, { recursive: true, force: true });
await mkdir(publicDir, { recursive: true });
await Promise.all([
  writeFile(join(publicDir, "index.html"), landingHtml, "utf8"),
  writeFile(join(publicDir, landingJsPath.slice(1)), landingJsText, "utf8"),
  writeFile(join(publicDir, joulePngPath.slice(1)), joulePng),
  writeFile(join(publicDir, "favicon.ico"), joulePng),
  writeFile(join(publicDir, "_headers"), headersFile, "utf8"),
  ...Object.entries(adminAssets).map(async ([publicPath, assetCode]) => {
    const outPath = join(publicDir, publicPath.slice(1));
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, assetCode, "utf8");
  }),
]);

await mkdir(join(rootDir, "src/admin"), { recursive: true });
await writeFile(
  new URL("src/admin/app.generated.ts", root),
  "// 此文件由 scripts/build-admin.mjs 生成，请修改 browser/ 与 ../site/ 中的源文件。\n"
  + "export const JOULE_PNG_PATH = " + JSON.stringify(joulePngPath) + ";\n"
  + "export const LANDING_JS_PATH = " + JSON.stringify(landingJsPath) + ";\n"
  + "export const ADMIN_PAGE_HTML = " + JSON.stringify(pageHtml) + ";\n"
  + "export const ADMIN_ENTRY_PATH = " + JSON.stringify(adminEntryPath) + ";\n"
  + "export const ADMIN_MODULES_CSS_PATH = " + JSON.stringify(modulesCssPath) + ";\n"
  + "export const ADMIN_PRELOAD_PATHS: string[] = " + JSON.stringify(adminPreloadPaths) + ";\n"
  + "export const ADMIN_AUTH_PRELOAD_PATHS: string[] = " + JSON.stringify(adminAuthPreloadPaths) + ";\n"
  + "export const ADMIN_ASSET_PATHS: string[] = " + JSON.stringify(adminAssetPaths) + ";\n"
  + "export const ADMIN_HTML_ETAG = " + JSON.stringify(adminHtmlEtag) + ";\n"
  + "export const CUA_MAC_JOIN = " + JSON.stringify(macJoin) + ";\n"
  + "export const CUA_WINDOWS_JOIN = " + JSON.stringify(windowsJoin) + ";\n",
  "utf8",
);

const outputs = [
  "public/index.html",
  `public/${landingJsPath.slice(1)}`,
  `public/${joulePngPath.slice(1)}`,
  "public/favicon.ico",
  "public/_headers",
  ...adminAssetPaths.map((p) => `public/${p.slice(1)}`),
];
await mkdir(dirname(cachePath), { recursive: true });
await writeFile(cachePath, JSON.stringify({ version: 1, manifest: manifestHash, outputs }), "utf8");
