import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const codexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");

// 只读 CLI 管理的文件凭据。刷新令牌始终由 Codex 自己管理。
export async function localSubscription(dir = codexHome()) {
  let raw;
  try {
    raw = await readFile(join(dir, "auth.json"), "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw Error("无法读取本地 Codex 登录，请检查 CODEX_HOME 与文件权限");
  }
  let auth;
  try {
    auth = JSON.parse(raw);
  } catch {
    throw Error("本地 Codex 登录文件格式无效");
  }
  if (!auth || typeof auth !== "object") throw Error("本地 Codex 登录文件格式无效");
  if (auth.auth_mode && auth.auth_mode !== "chatgpt") return null;
  const token = auth.tokens?.access_token, account = auth.tokens?.account_id;
  if (!token && !auth.auth_mode) return null;
  if (typeof token !== "string" || typeof account !== "string" || !account) {
    throw Error("本地 Codex 订阅登录不完整，请通过 Codex 更新登录");
  }
  let expiry;
  try {
    expiry = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).exp;
  } catch {}
  if (!Number.isFinite(expiry) || expiry * 1000 <= Date.now()) {
    throw Error("本地 Codex 订阅登录已过期或无效，请通过 Codex 更新登录");
  }
  return { token, account };
}

export async function codexCatalogModel(slug, dir = codexHome()) {
  let entry;
  const select = (data) => (data.models ?? data).find((m) => m.slug === slug && m.visibility === "list");
  try {
    entry = select(JSON.parse(await readFile(join(dir, "models_cache.json"), "utf8")));
  } catch {}
  if (!entry) {
    try {
      const raw = execFileSync("codex", ["debug", "models"], {
        env: { ...process.env, CODEX_HOME: dir },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16 << 20,
        timeout: 20000,
      });
      entry = select(JSON.parse(raw));
    } catch {
      throw Error("无法获取本地 Codex 模型目录，请检查 codex login status 和 codex debug models");
    }
  }
  if (!entry) throw Error("本地 Codex 模型目录中没有可用的 " + slug);
  const { display_name, visibility, context_window, max_output_tokens, input_modalities, supported_reasoning_levels } =
    entry;
  return {
    slug,
    display_name,
    visibility,
    context_window,
    max_output_tokens,
    input_modalities,
    supported_reasoning_levels: supported_reasoning_levels?.map(({ effort }) => ({ effort })),
  };
}

// 保留历史清单中 DeepSeek 的 live 标识。显式离线和 CI 默认路径不读取登录。
export async function resolveProfile({ profile, model, ci, deepseekKey }, subscription = localSubscription) {
  if (profile === "deepseek") return "live";
  if (profile && profile !== "live" && profile !== "codex") return profile;
  if (profile !== "codex" && model?.startsWith("deepseek-")) return "live";
  if (!profile && ci && !model) return "scripted";
  if (await subscription()) return "codex";
  if (profile === "codex" || model) {
    throw Error("需要本地 Codex 的 ChatGPT 文件登录，请检查 CODEX_HOME 与 codex login status");
  }
  if (profile === "live") {
    if (deepseekKey) return "live";
    throw Error("真实评测需要本地 Codex 订阅登录或 EVAL_DEEPSEEK_KEY");
  }
  return "scripted";
}
