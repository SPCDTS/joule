import { Type, type Static } from "typebox";
import { sha256Hex } from "../shared/hash";

export type ExecutionDomain = "owner" | "autonomous" | "external";

export type DomainMeta = {
  id: ExecutionDomain;
  label: string;
  badge: string;
  summary: string;
  isolation: string;
};

export const EXECUTION_DOMAINS: readonly DomainMeta[] = [
  {
    id: "owner",
    label: "主人直连",
    badge: "全能力",
    summary: "管理台网页与 QQ_OWNER 私聊，拥有完整工作区、记忆与控制面权限。",
    isolation: "使用主工作区（owner）与私有资产库",
  },
  {
    id: "autonomous",
    label: "后台自主",
    badge: "Tier 2 审批",
    summary: "定时任务、到期承诺与提案续推回合，支持隔离子任务与高危外发挂起审批。",
    isolation: "Tier 2 外发或 MCP 写入自动生成待审提案",
  },
  {
    id: "external",
    label: "外部通道",
    badge: "沙箱与媒体隔离",
    summary: "白名单 QQ 私聊与群聊（陌生邮件与事件分诊维持极简只读）。",
    isolation: "文件/媒体锁定至独立 ext:<scope>，禁触主人私有资产",
  },
] as const;

export type ToolCategoryId = "messaging" | "web" | "sandbox" | "orchestration" | "mind" | "integrations" | "admin";

export type ToolCategoryMeta = { id: ToolCategoryId; label: string; description: string };

export const TOOL_POLICY_CATEGORIES: readonly ToolCategoryMeta[] = [
  { id: "messaging", label: "消息、媒体与生图", description: "会话回复、文件收发、看图读附件与订阅生图" },
  { id: "web", label: "联网检索与文档", description: "服务端联网搜索、公开网页读取与只读技能文档" },
  { id: "sandbox", label: "代码沙箱与存储", description: "云端容器命令、代码编辑、R2 对象与沙箱池管理" },
  { id: "orchestration", label: "子任务与步骤卡", description: "派生后台子 agent 协同执行与多步进度条" },
  { id: "mind", label: "大脑记忆与收件箱", description: "MindDO 分级检索、写入记忆与提案审批" },
  { id: "integrations", label: "邮件、MCP 与定时", description: "个人邮箱收发、扩展 MCP 服务与定时任务管理" },
  { id: "admin", label: "技能态与控制面", description: "加密技能登录态、技能发布与系统运维管理" },
] as const;

export type ToolCapabilitySpec = {
  id: string;
  category: ToolCategoryId;
  label: string;
  description: string;
  tools: readonly string[];
  codemode?: boolean;
  defaultOwner: boolean;
  defaultAutonomous: boolean;
  defaultExternal: boolean;
  ownerLocked?: boolean;
  autonomousLocked?: boolean;
  externalLocked?: boolean;
  externalIsolated?: boolean;
  tier2InAutonomous?: boolean;
  lockReason?: string;
  externalNote?: string;
};

export const TOOL_POLICY_CATALOG: readonly ToolCapabilitySpec[] = [
  {
    id: "send_message",
    category: "messaging",
    label: "发送消息与图片",
    description: "向当前对话回复文本与图片（外部回合锁定原会话并自动脱敏凭据）。",
    tools: ["send_message"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    ownerLocked: true, externalIsolated: true,
    externalNote: "锁定原会话且出口凭据脱敏，图片仅限本会话隔离媒体库",
  },
  {
    id: "send_file",
    category: "messaging",
    label: "发送沙箱文件",
    description: "将沙箱或 R2 文件作为附件发回聊天窗口。",
    tools: ["send_file"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "仅可导出当前外部会话的 ext:<scope> 文件并原路返回",
  },
  {
    id: "qq_read",
    category: "messaging",
    label: "读取聊天与媒体",
    description: "查询本会话聊天记录，以及取回当前会话的图片、语音与文件附件。",
    tools: ["qq_read"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "锁定当前会话 scope，附件仅落入 ext:<scope> 隔离沙箱",
  },
  {
    id: "generate_image",
    category: "messaging",
    label: "订阅生图与改图",
    description: "通过 Codex 订阅生成或编辑图片，结果存入本会话隔离媒体空间。",
    tools: ["generate_image"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "生成资产仅写入 ext:<scope>，不与主人图片混用",
  },
  {
    id: "external_action",
    category: "messaging",
    label: "外部观察与转达",
    description: "外部会话记录联系人观察笔记或向主人外部收件箱转达消息。",
    tools: ["external_action"],
    defaultOwner: true, defaultAutonomous: false, defaultExternal: true,
    autonomousLocked: true,
  },
  {
    id: "web_search",
    category: "web",
    label: "服务端联网搜索",
    description: "使用模型供应商内置联网检索获取公开实时资讯与文档。",
    tools: ["web_search"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
  },
  {
    id: "web_page",
    category: "web",
    label: "读取公开网页",
    description: "抓取并提取指定公开 HTTP/HTTPS 网页与 RSS 正文（内置内网 SSRF 防护）。",
    tools: ["web_page"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
  },
  {
    id: "read_skill",
    category: "web",
    label: "查阅已启用技能",
    description: "只读浏览已启用技能列表与 SKILL.md 正文（不含任何加密登录态）。",
    tools: ["read_skill"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
  },
  {
    id: "coding",
    category: "sandbox",
    label: "编码沙箱与文件",
    description: "在云端 Debian 容器运行脚本命令、读写编辑工作区及 R2 对象。",
    tools: ["codemode", "bash", "read", "write", "edit", "r2_list", "r2_read", "r2_write"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "绑定独立 SandboxDO(\"ext:<scope>\")，完全隔绝主人工作区与 r2://home/",
  },
  {
    id: "sandbox_manage",
    category: "sandbox",
    label: "管理沙箱资源池",
    description: "列举、创建与销毁 owner 名下的额外隔离沙箱实例。",
    tools: ["sandbox_list", "sandbox_create", "sandbox_delete"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: false, defaultExternal: false,
    autonomousLocked: true, externalLocked: true, lockReason: "涉及全局 256 沙箱配额与主人资源目录，仅限主人直连管理",
  },
  {
    id: "subagent",
    category: "orchestration",
    label: "派发异步子任务",
    description: "派出独立 SubagentDO 并行处理耗时任务并自动唤醒父回合汇总。",
    tools: ["subagent"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "冻结 owner=false，绑定 ext:<scope> 隔离沙箱且无 MCP 与私人记忆",
  },
  {
    id: "update_steps",
    category: "orchestration",
    label: "维护任务进度卡",
    description: "更新管理台「与 Joule 对话」中的实时步骤清单状态。",
    tools: ["update_steps"],
    defaultOwner: true, defaultAutonomous: false, defaultExternal: false,
    externalLocked: true, lockReason: "共享主人会话全局步骤状态，禁止外部会话覆盖主人进度卡",
  },
  {
    id: "mind_recall",
    category: "mind",
    label: "只读检索记忆",
    description: "从 MindDO 大脑检索相关记忆事实。",
    tools: ["mind_recall"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: true,
    externalIsolated: true,
    externalNote: "外部回合在 MindDO 层强制过滤，仅返回 public_self 与当前发送者 shared_with_person",
  },
  {
    id: "mind_write",
    category: "mind",
    label: "写入记忆与承诺",
    description: "向 MindDO 写入或遗忘长期记忆、读写自我与主人画像、维护联系人图谱与定时承诺。",
    tools: ["mind_remember", "mind_forget", "mind_profile", "mind_person", "mind_commitment"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, lockReason: "防止外部消息篡改主人记忆、联系人图谱或写入自主唤醒承诺",
  },
  {
    id: "mind_admin",
    category: "mind",
    label: "收件箱与提案审批",
    description: "读写外部收件箱条目，或发起、列举与审批 Tier 2 高风险动作提案。",
    tools: ["mind_inbox", "propose_action", "proposal_list", "proposal_decide"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: false, defaultExternal: false,
    externalLocked: true, lockReason: "涉及主人审批决策与跨渠道收件箱管理，仅限主人交互使用",
  },
  {
    id: "mail_read",
    category: "integrations",
    label: "读取主人邮箱",
    description: "检索并阅读主人的 Gmail、Outlook 与 Joule 自有邮箱来信。",
    tools: ["mail_read"],
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, lockReason: "涉及主人私人邮件内容，禁止外部通道查阅",
  },
  {
    id: "mail_send",
    category: "integrations",
    label: "对外发送邮件",
    description: "代表主人通过 Gmail、Outlook 或 Joule 邮箱发送或回复邮件。",
    tools: ["mail_send", "gmail_send", "outlook_send", "outlook_reply"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, tier2InAutonomous: true, lockReason: "外部发信身份归属主人，禁止外部通道调用",
  },
  {
    id: "mcp_tools",
    category: "integrations",
    label: "扩展 MCP 与设备节点",
    description: "调用 Notion、GitHub、Workshop 及 Cua 桌面/手机/Windows 反向设备工具。",
    tools: ["mcp_*"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, tier2InAutonomous: true, lockReason: "直接连接主人个人设备与外部账号，禁止外部通道触发",
  },
  {
    id: "schedule",
    category: "integrations",
    label: "定时任务管理与自控",
    description: "创建修改定时任务（schedule）或在定时执行时暂停/完成自身任务（schedule_control）。",
    tools: ["schedule", "schedule_control"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, lockReason: "防止外部用户在主人实例留下长期定时任务",
  },
  {
    id: "skill_bash",
    category: "admin",
    label: "运行加密技能沙箱",
    description: "在挂载加密登录态的隔离技能容器列举与执行 skill_list / skill_bash，或管理登录态。",
    tools: ["skill_list", "skill_bash", "skill_state_import", "skill_state_list", "skill_state_clear"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: true, defaultExternal: false,
    externalLocked: true, lockReason: "技能容器挂载主人加密登录凭据（/opt/skill-state），禁止外部运行",
  },
  {
    id: "skill_publish",
    category: "admin",
    label: "检查与发布全局技能",
    description: "打包校验并 CAS 发布或更新全局共享技能目录。",
    tools: ["skill_inspect", "skill_publish"],
    codemode: true,
    defaultOwner: true, defaultAutonomous: false, defaultExternal: false,
    autonomousLocked: true, externalLocked: true, lockReason: "修改全局技能注册表，仅限主人直接交互",
  },
  {
    id: "control_plane",
    category: "admin",
    label: "系统运维、模型与配对",
    description: "切换模型、查全局诊断日志与用量、管 MCP/Cloudflare 变更、配对 Cua 设备或列举 QQ 通讯录。",
    tools: [
      "model_manage", "ops_health", "ops_usage", "ops_requests", "ops_inspect", "ops_logs",
      "cloudflare_inventory", "cloudflare_propose", "mcp_manage", "mcp_refresh_tools", "cua_pair_device", "qq_chats",
    ],
    codemode: true,
    defaultOwner: true, defaultAutonomous: false, defaultExternal: false,
    autonomousLocked: true, externalLocked: true, lockReason: "控制面与系统运维能力仅限主人直连交互使用",
  },
] as const;

const CAPABILITY_BY_ID = new Map(TOOL_POLICY_CATALOG.map(c => [c.id, c]));
const CATALOG_ORDER = new Map(TOOL_POLICY_CATALOG.map((c, idx) => [c.id, idx]));
const TOOL_TO_CAPABILITY = new Map<string, string>();
for (const cap of TOOL_POLICY_CATALOG) {
  for (const t of cap.tools) {
    if (!t.endsWith("*")) TOOL_TO_CAPABILITY.set(t, cap.id);
  }
}

export const ToolPolicyConfigSchema = Type.Object({
  owner: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 100 }),
  autonomous: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 100 }),
  external: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 100 }),
}, { additionalProperties: false });
export type ToolPolicyConfig = Static<typeof ToolPolicyConfigSchema>;

export type ToolPolicySnapshot = {
  value: ToolPolicyConfig;
  defaults: ToolPolicyConfig;
  revision: string;
  updatedAt: number | null;
  domains: readonly DomainMeta[];
  categories: readonly ToolCategoryMeta[];
  catalog: readonly ToolCapabilitySpec[];
};

const sortCaps = (ids: Iterable<string>) =>
  [...new Set(ids)].filter(id => CAPABILITY_BY_ID.has(id)).sort((a, b) => (CATALOG_ORDER.get(a) ?? 999) - (CATALOG_ORDER.get(b) ?? 999));

export const DEFAULT_TOOL_POLICY: ToolPolicyConfig = {
  owner: sortCaps(TOOL_POLICY_CATALOG.filter(c => c.defaultOwner).map(c => c.id)),
  autonomous: sortCaps(TOOL_POLICY_CATALOG.filter(c => c.defaultAutonomous).map(c => c.id)),
  external: sortCaps(TOOL_POLICY_CATALOG.filter(c => c.defaultExternal).map(c => c.id)),
};

export function normalizeToolPolicy(raw?: Partial<ToolPolicyConfig> | null): ToolPolicyConfig {
  const autoBase = raw?.autonomous ?? DEFAULT_TOOL_POLICY.autonomous;
  const extBase = raw?.external ?? DEFAULT_TOOL_POLICY.external;
  return {
    owner: sortCaps(TOOL_POLICY_CATALOG.map(c => c.id)),
    autonomous: sortCaps(autoBase.filter(id => !CAPABILITY_BY_ID.get(id)?.autonomousLocked)),
    external: sortCaps(extBase.filter(id => !CAPABILITY_BY_ID.get(id)?.externalLocked)),
  };
}

export function toolPolicyRevision(value: ToolPolicyConfig): string {
  return sha256Hex(JSON.stringify(normalizeToolPolicy(value))).slice(0, 16);
}

export function isCapabilityEnabled(policy: ToolPolicyConfig, domain: ExecutionDomain, capabilityId: string): boolean {
  const cap = CAPABILITY_BY_ID.get(capabilityId);
  if (!cap) return false;
  if (domain === "owner") return true;
  if (domain === "autonomous") return !cap.autonomousLocked && policy.autonomous.includes(capabilityId);
  return !cap.externalLocked && policy.external.includes(capabilityId);
}

export function capabilityForToolName(toolName: string): string | undefined {
  const exact = TOOL_TO_CAPABILITY.get(toolName);
  if (exact) return exact;
  if (toolName.startsWith("mcp_")) return "mcp_tools";
  return undefined;
}

export function isToolAllowedInDomain(policy: ToolPolicyConfig, domain: ExecutionDomain, toolName: string): boolean {
  if (domain === "owner") return true;
  if (toolName === "codemode") return hasAnyCodemodeCapability(policy, domain);
  const capId = capabilityForToolName(toolName);
  return capId ? isCapabilityEnabled(policy, domain, capId) : false;
}

export function hasAnyCodemodeCapability(policy: ToolPolicyConfig, domain: ExecutionDomain): boolean {
  if (domain === "owner") return true;
  return TOOL_POLICY_CATALOG.some(c => c.codemode && isCapabilityEnabled(policy, domain, c.id));
}

export function formatExternalTurnCapabilities(policy: ToolPolicyConfig): string {
  const enabled: string[] = ["纯文字对话"];
  const disabled: string[] = ["沙箱池管理", "全局进度卡", "写入主人记忆", "收件箱与提案", "主人邮箱", "个人设备与 MCP", "定时任务", "加密技能登录态与发布", "控制面与运维"];
  if (isCapabilityEnabled(policy, "external", "send_message")) enabled.push("send_message(final:true) 回复当前会话（仅当前会话且自动脱敏）");
  if (isCapabilityEnabled(policy, "external", "qq_read")) enabled.push("qq_read 查阅本会话历史、图片与附件");
  else disabled.unshift("读取图片/附件与历史");
  if (isCapabilityEnabled(policy, "external", "coding")) enabled.push("codemode 独立隔离沙箱（ext:<scope>）运行脚本与处理文件");
  else disabled.unshift("文件读写与沙箱脚本");
  if (isCapabilityEnabled(policy, "external", "send_file")) enabled.push("send_file 发送隔离沙箱文件");
  if (isCapabilityEnabled(policy, "external", "generate_image")) enabled.push("generate_image（经 codemode 调用并在本会话隔离媒体空间生图，用 send_message(images) 发送）");
  else disabled.unshift("生成图片");
  if (isCapabilityEnabled(policy, "external", "web_search")) enabled.push("联网搜索");
  else disabled.unshift("联网搜索");
  if (isCapabilityEnabled(policy, "external", "web_page")) enabled.push("web_page 读取公开网页");
  if (isCapabilityEnabled(policy, "external", "read_skill")) enabled.push("read_skill 只读技能说明");
  if (isCapabilityEnabled(policy, "external", "subagent")) enabled.push("subagent 派生隔离子任务");
  else disabled.unshift("派生子任务");
  if (isCapabilityEnabled(policy, "external", "mind_recall")) enabled.push("mind_recall 检索公开或本人可见记忆");
  if (isCapabilityEnabled(policy, "external", "external_action")) enabled.push("external_action(note/relay) 记观察或转达主人");
  return `本回合处于外部通道隔离模式（可用能力：${enabled.join("、")}；锁定且不得对外宣称具备：${[...new Set(disabled)].join("、")}；严禁访问主人私有工作区、跨会话目标与主人私密信息或凭据）。`;
}
