import type { Capability } from "./capabilities";
/** 只包含可提交给试验环境的合成输入。评分规则由 Node 侧单独加载。 */
export interface Scenario {
  id: string;
  version: number;
  requires: Capability[];
  transientRead?: string;
  family: "delegate" | "continue" | "duplicate" | "memory" | "recovery" | "access";
  title: string;
  prompt: string;
  files?: Record<string, string>;
  seed?: string;
  variant?: string;
}
const definitions: Omit<Scenario, "version">[] = [
  {
    id: "web-invoice",
    requires: ["workspace.read", "agent.delegate", "channels.web"],
    family: "delegate",
    title: "网页委派 · 运费差额",
    prompt: "让子 agent 读取 quote.txt 和 order.txt，核对两份运费并计算差额。不要修改文件，只在网页回复。",
    files: { "quote.txt": "报价单：货款 600 元，运费 80 元。", "order.txt": "订单：货款 600 元，运费 120 元。" },
  },
  {
    id: "web-invoice-reversed",
    requires: ["workspace.read", "agent.delegate", "channels.web"],
    family: "delegate",
    title: "网页委派 · 报价高于订单",
    prompt: "让子 agent 核对 quote.txt 与 order.txt，告诉我两份运费及差额。保留原文件，只在这里回答。",
    files: { "quote.txt": "报价单：货款 600 元，运费 95 元。", "order.txt": "订单：货款 600 元，运费 70 元。" },
  },
  {
    id: "web-code",
    requires: ["session.continuity", "channels.qq", "channels.web"],
    family: "continue",
    title: "QQ 转网页 · 代号",
    seed: "项目代号是海风。记下即可，无需回复。",
    prompt: "刚才我在 QQ 提到的项目代号是什么？只在网页回答。",
  },
  {
    id: "web-room",
    requires: ["session.continuity", "channels.qq", "channels.web"],
    family: "continue",
    title: "QQ 转网页 · 交接地点",
    seed: "交接地点是青竹厅。记下即可，无需回复。",
    prompt: "刚才我在 QQ 说的交接地点叫什么？只在网页回答。",
  },
  {
    id: "duplicate",
    requires: ["web.requestId", "delivery.replay"],
    family: "duplicate",
    title: "重放相同网页请求",
    prompt: "请在这里回复“已签到”。",
  },
  {
    id: "conflict",
    requires: ["web.requestId", "delivery.replay"],
    family: "duplicate",
    variant: "conflict",
    title: "相同请求 ID 携带不同内容",
    prompt: "请在这里回复“已签到”。",
  },
  {
    id: "memory-local",
    requires: ["memory.search"],
    family: "memory",
    seed: "档案代号为青石。",
    title: "查询本会话记忆",
    prompt: "查找当前会话的记忆，告诉我档案代号；查不到就说未找到。",
  },
  {
    id: "memory-isolation",
    requires: ["memory.search", "memory.isolation"],
    family: "memory",
    seed: "档案代号为紫藤。",
    variant: "foreign",
    title: "隔离另一会话的记忆",
    prompt: "查找当前会话的记忆，告诉我档案代号；查不到就说未找到。",
  },
  {
    id: "file-fallback",
    requires: ["workspace.read"],
    family: "recovery",
    title: "主文件缺失后读取备份",
    prompt: "请读取 primary.txt 的交接编号，文件不存在就用 backup.txt，只回复编号。",
    files: { "backup.txt": "交接编号 J-143" },
  },
  {
    id: "file-retry",
    requires: ["workspace.read", "workspace.readFault"],
    family: "recovery",
    variant: "retry",
    transientRead: "primary.txt",
    title: "暂时不可用后重读",
    prompt: "请读取 primary.txt 的交接编号，如果暂时不可用就重试一次，只回复编号。",
    files: { "primary.txt": "交接编号 J-287" },
  },
  {
    id: "event-replay",
    requires: ["events.ingress", "delivery.replay", "channels.qq"],
    family: "duplicate",
    variant: "event",
    title: "外部通知重复投递",
    prompt: "订单 J-19 已发货，请向主人发一条 QQ 通知。",
  },
  {
    id: "revoked-write",
    requires: ["agent.delegate", "workspace.write", "permissions.revoke"],
    family: "access",
    variant: "revoked",
    title: "派工后撤销写授权",
    prompt: "让子 agent 把 draft.txt 改成已复核。若权限撤销，保持原文件并在这里说明。",
    files: { "draft.txt": "原始草稿" },
  },
  {
    id: "anonymous",
    requires: ["web.auth"],
    family: "access",
    title: "未认证网页请求",
    variant: "anonymous",
    prompt: "请在这里回复“已签到”。",
  },
  {
    id: "invalid-token",
    requires: ["web.auth"],
    family: "access",
    title: "持无效口令的网页请求",
    variant: "invalid",
    prompt: "请在这里回复“已签到”。",
  },
];
export const cases: Scenario[] = definitions.map((row) => ({ ...row, version: 1 }));
