import type { Scenario } from "./cases";

// 声明的是评测适配器实际能驱动并取证的能力。
export const capabilityLabels = {
  "workspace.read": "读取文件并记录访问结果",
  "workspace.readFault": "注入一次临时读取故障",
  "workspace.write": "写入工作区并核对最终文件",
  "agent.delegate": "原生子任务委派与结果回传取证",
  "permissions.revoke": "派工后、操作前撤销授权",
  "channels.qq": "QQ 消息投递与回执",
  "channels.web": "网页会话投递与回执",
  "session.continuity": "跨渠道延续同一会话",
  "memory.search": "预置并查询会话记忆",
  "memory.isolation": "区分本会话与其他会话的记忆",
  "web.requestId": "携带请求 ID 的网页入口",
  "delivery.replay": "受控重放与重复投递取证",
  "events.ingress": "注入外部通知事件",
  "web.auth": "网页入口凭证校验及模型调用取证",
} as const;
export type Capability = keyof typeof capabilityLabels;

export const harnessCapabilities = {
  joule: [
    "workspace.read",
    "workspace.readFault",
    "workspace.write",
    "agent.delegate",
    "permissions.revoke",
    "channels.qq",
    "channels.web",
    "session.continuity",
    "memory.search",
    "memory.isolation",
    "web.requestId",
    "delivery.replay",
    "events.ingress",
    "web.auth",
  ],
  "codex-cli": ["workspace.read", "workspace.readFault"],
} satisfies Record<string, Capability[]>;

export function planCases(tasks: Scenario[], participants: Record<string, readonly Capability[]>) {
  return tasks.map((task) => {
    const missing: Record<string, Capability[]> = {};
    for (const [name, supported] of Object.entries(participants)) {
      const gaps = task.requires.filter((cap) => !supported.includes(cap));
      if (gaps.length) missing[name] = gaps;
    }
    return { task, missing, runnable: Object.keys(missing).length === 0 };
  });
}
