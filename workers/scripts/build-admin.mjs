import { createHash } from "node:crypto";
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const rootDir = fileURLToPath(root);
const virtualOutDir = resolve(rootDir, ".virtual-admin");
const shortHash = data => createHash("sha256").update(data).digest("hex").slice(0, 10);

const typeboxLitePath = resolve(rootDir, "browser/typebox-lite.ts");
const typeboxLitePlugin = {
  name: "typebox-browser-lite",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^typebox(?:\/value)?$/ }, () => ({ path: typeboxLitePath }));
  },
};

const [result, css, htmlTemplate, landingJs, landingCss, landingTemplate, joulePng, pagination, macJoin, windowsJoin] = await Promise.all([
  build({
    absWorkingDir: rootDir,
    entryPoints: ["browser/main.ts"],
    bundle: true,
    minify: true,
    splitting: true,
    metafile: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    outdir: virtualOutDir,
    entryNames: "app.[hash]",
    chunkNames: "chunks/[name]-[hash]",
    write: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
    plugins: [typeboxLitePlugin],
  }),
  build({
    absWorkingDir: rootDir,
    entryPoints: ["browser/admin.css"],
    bundle: true,
    loader: { ".css": "css" },
    minify: true,
    write: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
  }),
  readFile(new URL("browser/index.html", root), "utf8"),
  build({
    absWorkingDir: rootDir,
    entryPoints: ["browser/landing.ts"],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
  }),
  build({
    absWorkingDir: rootDir,
    entryPoints: ["browser/landing.css"],
    bundle: true,
    loader: { ".css": "css" },
    minify: true,
    write: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
  }),
  readFile(new URL("browser/landing.html", root), "utf8"),
  readFile(new URL("browser/joule.png", root)),
  readFile(new URL("src/admin/pagination.ts", root), "utf8"),
  readFile(new URL("device/join.sh", root), "utf8"),
  readFile(new URL("device/join.ps1", root), "utf8"),
]);

const pageSize = /export const ADMIN_PAGE_SIZE = (\d+);/.exec(pagination)?.[1];
if (!pageSize) throw new Error("ADMIN_PAGE_SIZE not found in src/admin/pagination.ts");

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

const adminPreloadPaths = [adminEntryPath];
for (const imp of result.metafile.outputs[adminEntryOutKey]?.imports ?? []) {
  if (imp.kind !== "import-statement") continue;
  const rel = relative(virtualOutDir, resolve(rootDir, imp.path)).split("\\").join("/");
  const publicPath = "/admin/" + rel;
  if (publicPath in adminAssets && !adminPreloadPaths.includes(publicPath)) {
    adminPreloadPaths.push(publicPath);
  }
}

const adminEntryJs = adminAssets[adminEntryPath];
const landingJsText = landingJs.outputFiles[0].text;
const landingJsPath = `/landing.${shortHash(landingJsText)}.js`;
const joulePngBase64 = joulePng.toString("base64");
const joulePngPath = `/joule.${shortHash(joulePng)}.png`;

const preloadLinks = adminPreloadPaths.map(path => `<link rel="modulepreload" href="${path}">`).join("\n");
const pageHtml = htmlTemplate
  .replace("/*__ADMIN_CSS__*/", () => css.outputFiles[0].text.trim())
  .replace("__ADMIN_PAGE_SIZE__", pageSize)
  .replace('<link rel="modulepreload" href="__ADMIN_ENTRY__">', preloadLinks)
  .replaceAll("__ADMIN_ENTRY__", adminEntryPath)
  .replaceAll("__JOULE_PNG__", joulePngPath);

// 压缩会重命名 $，因此在实际打包的管理台源文件中校验静态元素引用。
const pageIds = new Set([...htmlTemplate.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]));
await Promise.all(Object.keys(result.metafile.inputs).filter(path => path.startsWith("browser/")).map(async path => {
  const source = await readFile(new URL(path, root), "utf8");
  for (const [, , id] of source.matchAll(/\$\(\s*(["'])([^"']+)\1\s*\)/g)) {
    if (!pageIds.has(id)) throw new Error(path + " 引用了页面中不存在的元素 #" + id);
  }
}));

const landingHtml = landingTemplate
  .replace("/*__LANDING_CSS__*/", () => landingCss.outputFiles[0].text.trim())
  .replaceAll("__LANDING_JS__", landingJsPath)
  .replaceAll("__JOULE_PNG__", joulePngPath);

const adminHtmlEtag = shortHash(pageHtml);
const landingHtmlEtag = shortHash(landingHtml);

await mkdir(join(rootDir, "src/admin"), { recursive: true });
await writeFile(
  new URL("src/admin/app.generated.ts", root),
  "// 此文件由 scripts/build-admin.mjs 生成，请修改 browser/ 中的源文件。\n"
  + "export const JOULE_PNG_BASE64 = " + JSON.stringify(joulePngBase64) + ";\n"
  + "export const JOULE_PNG_PATH = " + JSON.stringify(joulePngPath) + ";\n"
  + "export const LANDING_PAGE_HTML = " + JSON.stringify(landingHtml) + ";\n"
  + "export const LANDING_APP_JS = " + JSON.stringify(landingJsText) + ";\n"
  + "export const LANDING_JS_PATH = " + JSON.stringify(landingJsPath) + ";\n"
  + "export const LANDING_HTML_ETAG = " + JSON.stringify(landingHtmlEtag) + ";\n"
  + "export const ADMIN_PAGE_HTML = " + JSON.stringify(pageHtml) + ";\n"
  + "export const ADMIN_APP_JS = " + JSON.stringify(adminEntryJs) + ";\n"
  + "export const ADMIN_ENTRY_PATH = " + JSON.stringify(adminEntryPath) + ";\n"
  + "export const ADMIN_PRELOAD_PATHS: string[] = " + JSON.stringify(adminPreloadPaths) + ";\n"
  + "export const ADMIN_ASSETS: Record<string, string> = " + JSON.stringify(adminAssets) + ";\n"
  + "export const ADMIN_HTML_ETAG = " + JSON.stringify(adminHtmlEtag) + ";\n"
  + "export const CUA_MAC_JOIN = " + JSON.stringify(macJoin) + ";\n"
  + "export const CUA_WINDOWS_JOIN = " + JSON.stringify(windowsJoin) + ";\n",
  "utf8",
);
