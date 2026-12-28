import { ApiError } from "./api";
import { $, el, pill } from "./dom";
export { pill };
import { state } from "./state";
import type { RefreshDiagnostic } from "./types";

const ERRORS: Record<string, string> = {
  cua_directory_unavailable: "暂时无法读取 Cua 设备目录，请检查节点连接后刷新。",
  unknown_space: "设备已不在当前目录中，请刷新设备列表。",
  pairing_full: "VPS 的设备配对名额已用完。",
  pairing_unavailable: "VPS 配对服务暂不可用，请核对桥连接和设备接入配置。",
  device_unavailable: "目标设备当前未就绪或已离线，请确认设备在线后重试。",
  unassigned_space: "请先为该会话分配目标设备，再保存设备能力。",
  token_required: "Token 认证必须填写 Bearer Token（修改 URL 或新建设备时不可留空）。",
  oauth_not_supported: "目标 ARC 地址未提供受支持的 OAuth（CIMD）元数据，可检查地址或改用 Bearer Token。",
  device_limit: "Android 设备数量已达上限（32 台），请删除不再使用的设备后重试。",
  invalid_url: "ARC MCP 地址必须是公网可达的 https:// 地址（不能是 localhost、.local 或 IP）。",
  auth_required: "需要先完成 OAuth 授权或填写有效凭据。",
  auth_failed: "目标设备拒绝了当前凭据，请核对 Bearer Token 或重新进行 OAuth 授权。",
  outlook_account: "请选择最初绑定的 Outlook 账号，避免用其他地址发送。",
  outlook_permissions: "请在微软授权页同意读取个人资料、读取邮件、发送邮件和离线访问。",
  outlook_exchange: "微软授权未完成，请核对应用密钥、重定向地址和组织授权策略后重新连接。",
  outlook_profile: "未取得此账户的 Outlook 邮箱地址。",
  outlook_tenant: "请核对 OUTLOOK_TENANT_ID 与微软应用支持的账号类型。",
  outlook_state: "授权已过期，请在此标签页重新连接 Outlook。",
  outlook_reauthorize: "Outlook 授权已失效，请重新连接。",
  device_oauth_state: "授权请求已过期，请从当前标签页重新授权。",
  device_oauth_zone: "没有找到匹配的活动域名。请核对授权账户、部署域名或 DEVICE_TUNNEL_DOMAIN。",
  device_oauth_refresh_missing: "Cloudflare 未授予离线续期权限，请重新授权。",
  device_oauth_scope: "Cloudflare 所需权限不完整，请重新授权。",
  device_oauth_exchange: "Cloudflare 换取令牌失败，请重新授权。",
  device_oauth_reauthorize: "Cloudflare 授权已失效，请重新授权。",
  device_cloudflare_denied: "Cloudflare 未授权此操作，请核对本次同意的可选权限。",
  device_cloudflare_rejected: "Cloudflare 拒绝了这组参数，请核对资源和当前状态。",
  device_cloudflare_review_expired: "申请已处理或已过期，请刷新。",
  device_cloudflare_unknown: "操作结果暂时无法确认，请先查询 Cloudflare 的实际状态。",
  busy: "会话正在运行或压缩，请先停止或等待完成后重试",
  invalid_cursor: "历史分页标记已失效，请重新打开历史",
  conflict: "数据已被别处修改，请确认最新值后再保存",
  mind_memory_conflict: "同一领域、可见性与关联对象下已存在相同内容的有效记忆",
  invalid_request: "请求格式不正确",
  invalid_json: "请求格式不正确",
  invalid_query: "查询参数不正确",
  not_found: "目标不存在",
  too_large: "文件大小超过 10 MiB 上限",
  sandbox_in_use: "该隔离沙箱仍有子任务正在运行，无法回收",
  cannot_delete_default_sandbox: "默认主家园工作区不能删除",
  sandbox_limit: "隔离沙箱已达 256 个上限，请先回收旧工作区",
  sandbox_unavailable: "沙箱容器暂不可用，请稍后重试",
  unavailable: "服务暂不可用",
  unconfigured: "未配置 OAUTH_STORE_KEY，不能登录",
  server_unavailable: "该服务未启用或不支持此操作",
  internal: "服务内部错误",
  invalid_model: "该模型当前不可用",
  invalid_state: "登录已过期或与本次授权不匹配，请重新开始登录",
  authorization_denied: "ChatGPT 授权被拒绝",
  invalid_callback: "回调地址格式不正确",
  token_exchange: "刷新或换取凭据失败，请查看诊断信息",
  invalid_identity: "账号身份校验失败，请重新授权所选账号",
  catalog_failed: "读取账号模型列表失败，授权已保留，请查看诊断后重试",
  missing_gemini_key: "未配置 GEMINI_API_KEY，无法刷新 Gemini 模型列表",
  google_catalog_failed: "刷新 Gemini 模型列表失败，保留当前目录，请稍后重试",
  invalid_name: "技能名只能用小写字母、数字和连字符，以字母或数字开头，最长 64 位",
  missing_frontmatter: "SKILL.md 开头缺少以 --- 包围的 frontmatter",
  name_mismatch: "frontmatter 的 name 与技能名不一致",
  missing_description: "frontmatter 缺少 description",
  description_too_long: "description 超过 500 字",
  skill_too_large: "SKILL.md 超过 256 KiB",
  invalid_path: "附件路径不合法",
  invalid_file: "附件只能是文本",
  file_too_large: "单个附件超过 64 KiB",
  files_too_large: "附件合计超过 512 KiB",
  invalid_settings: "设置不合法：轮询间隔 30～3600 秒、合并窗口 0～600 秒、预算每小时 1～100 次，均为整数；标签不能重复；安静时段写 HH:MM，起止都填或都留空",
};

export const MODEL_REASONS: Record<string, string> = {
  missing_key: "缺 DEEPSEEK_API_KEY", missing_gemini_key: "缺 GEMINI_API_KEY", login_required: "未登录 ChatGPT",
  unconfigured: "未配置 OAUTH_STORE_KEY", unknown_provider: "provider 未注册", unknown_model: "目录里没有这个模型", unavailable: "不可用",
};

export const SUBAGENT_STATUS: Record<string, [string, string]> = {
  running: ["运行中", "warn"], done: ["已完成", "ok"], failed: ["失败", "bad"], cancelled: ["已取消", "neutral"], timeout: ["已超时", "bad"],
};

export const nf = (n: unknown) => typeof n === "number" ? n.toLocaleString("zh-CN") : "—";
export const compact = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : nf(n);
export const statuses: Record<string, string> = {
  running: "进行中", done: "完成", error: "错误", aborted: "已取消", interrupted: "采集未完成", queued: "排队 / 执行中", failed: "失败",
};
export const purposes: Record<string, string> = {
  conversation: "主会话", background: "记忆与维护", subagent: "子任务", compaction: "上下文压缩",
};
export const requestPill = (s: string) => pill(statuses[s] || s, s === "done" ? "ok" : s === "running" || s === "queued" ? "warn" : "bad");

export function refreshDiagnostic(f: RefreshDiagnostic | null | undefined) {
  return f ? [f.kind, f.status ? "HTTP " + f.status : "", f.oauthCode, f.challenge ? "Cloudflare challenge" : "",
    f.format, f.requestId ? "request " + f.requestId : "", f.cfRay ? "ray " + f.cfRay : ""].filter(Boolean).join(" · ") : "";
}

export const threadLabel = (key: string) => state.overview?.threads.find(t => t.key === key)?.name || (key === "owner" ? "主人会话" : key);

const BJ_SEC = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const BJ = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const parts = (fmt: Intl.DateTimeFormat, ms: number) => Object.fromEntries(fmt.formatToParts(ms).map(p => [p.type, p.value]));

export function time(ms: number | null | undefined) {
  if (!ms) return "-";
  const p = parts(BJ_SEC, ms), n = parts(BJ_SEC, Date.now());
  const clock = p.hour + ":" + p.minute + ":" + p.second;
  return p.year === n.year && p.month === n.month && p.day === n.day ? clock : p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
}
export function bjTime(ms: number | null | undefined) {
  if (!ms) return "-";
  const p = parts(BJ, ms);
  return p.month + "-" + p.day + " " + p.hour + ":" + p.minute;
}
export const bytes = (n: unknown) => typeof n !== "number" ? "-" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KiB" : (n / 1048576).toFixed(2) + " MiB";
export const duration = (ms: unknown) => typeof ms !== "number" ? "-" : ms < 1000 ? ms + " ms" : (ms / 1000).toFixed(1) + " s";

export function describe(error: unknown) {
  if (error instanceof ApiError) {
    const code = error.body?.error, reason = error.body?.reason, diag = refreshDiagnostic(error.body?.diagnostic);
    return (ERRORS[code || ""] || ("请求失败（" + error.status + (code ? " " + code : "") + "）"))
      + (reason ? "：" + (MODEL_REASONS[reason] || reason) : "") + (diag ? "：" + diag : "");
  }
  if ((error instanceof DOMException || error instanceof Error) && (error.name === "TimeoutError" || error.name === "AbortError")) return "请求超时，请稍后重试";
  if (error instanceof Error && error.message.startsWith("invalid_admin_response")) return "返回数据格式校验失败，请刷新页面重试";
  return "网络错误，请稍后再试";
}

export function show(message: string, tone: "info" | "error") {
  const line = $("status");
  line.textContent = message;
  line.className = "status-line " + tone;
  line.hidden = false;
  clearTimeout(state.noticeTimer);
  if (tone === "info") state.noticeTimer = setTimeout(() => { line.hidden = true; }, 6000) as unknown as number;
}
export const fail = (error: unknown) => { if (!(error instanceof ApiError && error.status === 401)) show(describe(error), "error"); };
export const notice = (message: string) => show(message, "info");
export const parseList = (value: string) => value.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean);
export const accessCell = (text: string) => el("td", { text });
export const accessEmpty = (id: string, cols: number, text = "暂无记录") => $(id).replaceChildren(el("tr", {}, [el("td", { colspan: cols, className: "muted", text })]));
export async function accessRun(button: HTMLButtonElement | null, work: () => Promise<void>) {
  if (button) button.disabled = true;
  try { await work(); } catch (error) { fail(error); } finally { if (button) button.disabled = false; }
}
