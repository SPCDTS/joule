import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const WORKERS_DIR = fileURLToPath(new URL("..", import.meta.url));
const bundleCache = new Map();
let bundleImportSeq = 0;

export async function bundleModule(entry, mocks = {}) {
  const sortedMocks = Object.entries(mocks).sort(([a], [b]) => a.localeCompare(b));
  const entryKey = typeof entry === "string" ? { entry } : { contents: entry?.contents ?? "" };
  const cacheKey = JSON.stringify({ entry: entryKey, mocks: sortedMocks });

  let b64Promise = bundleCache.get(cacheKey);
  if (!b64Promise) {
    b64Promise = (async () => {
      const plugins = sortedMocks.length ? [{
        name: "browser-test-boundaries",
        setup(b) {
          for (const [specifier, contents] of sortedMocks) {
            const filter = new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
            const namespace = `test-mock:${specifier}`;
            b.onResolve({ filter }, args => ({ path: args.path, namespace }));
            b.onLoad({ filter: /.*/, namespace }, () => ({ contents, resolveDir: WORKERS_DIR }));
          }
        },
      }] : [];
      const target = typeof entry === "string"
        ? { entryPoints: [entry] }
        : { stdin: { contents: entry.contents, resolveDir: WORKERS_DIR } };
      const result = await build({
        absWorkingDir: WORKERS_DIR,
        ...target,
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        plugins,
      });
      return Buffer.from(result.outputFiles[0].text).toString("base64");
    })();
    bundleCache.set(cacheKey, b64Promise);
    b64Promise.catch(() => {
      if (bundleCache.get(cacheKey) === b64Promise) bundleCache.delete(cacheKey);
    });
  }

  const b64 = await b64Promise;
  return import(`data:text/javascript;base64,${b64}#v=${++bundleImportSeq}`);
}
