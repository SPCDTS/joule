import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";

export const MISSION_SCHEMA = `
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  source_input_id TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL,
  actor TEXT NOT NULL,
  owner INTEGER NOT NULL,
  admin INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL,
  reply_channel TEXT NOT NULL,
  workspace_epoch TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS mission_inputs (
  input_id TEXT PRIMARY KEY,
  mission_id TEXT
);
`;

export type MissionLease = {
  id: string;
  sourceInputId: string;
  scope: string;
  actor: string;
  owner: boolean;
  admin?: true;
  generation: number;
  replyChannel: "qq" | "web";
  workspaceEpoch?: string;
  status: "active" | "revoked";
  createdAt: number;
  revokedAt: number | null;
};

type MissionRow = {
  id: string;
  source_input_id: string;
  scope: string;
  actor: string;
  owner: number;
  admin: number;
  generation: number;
  reply_channel: string;
  workspace_epoch: string | null;
  status: "active" | "revoked";
  created_at: number;
  revoked_at: number | null;
};

function toLease(row: MissionRow): MissionLease {
  return {
    id: row.id,
    sourceInputId: row.source_input_id,
    scope: row.scope,
    actor: row.actor,
    owner: Boolean(row.owner),
    ...(row.admin ? { admin: true as const } : {}),
    generation: row.generation,
    replyChannel: row.reply_channel === "web" ? "web" : "qq",
    ...(row.workspace_epoch ? { workspaceEpoch: row.workspace_epoch } : {}),
    status: row.status,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

/** 统一任务租约存储：按真实人类输入签发，被整棵任务树的续推/子任务通信继承，可随时整体撤销。 */
export class MissionStore {
  constructor(private readonly db: SqliteDatabase) {}

  async ensureWorkspaceEpochColumn(exec: SqliteExecutor = this.db): Promise<void> {
    const columns = await exec.all<{ name: string }>("PRAGMA table_info(missions)");
    if (!columns.some(column => column.name === "workspace_epoch")) {
      await exec.exec("ALTER TABLE missions ADD COLUMN workspace_epoch TEXT");
    }
  }

  async issue(input: {
    sourceInputId: string;
    scope: string;
    actor: string;
    owner: boolean;
    admin?: boolean;
    generation: number;
    replyChannel: "qq" | "web";
  }): Promise<MissionLease> {
    return this.db.transaction(async tx => {
      const binding = await tx.get<{ mission_id: string | null }>(
        "SELECT mission_id FROM mission_inputs WHERE input_id = ?",
        input.sourceInputId,
      );
      if (binding && binding.mission_id === null) throw new Error("mission_revoked");
      let row = await tx.get<MissionRow>("SELECT * FROM missions WHERE source_input_id = ?", input.sourceInputId);
      if (!row) {
        const id = crypto.randomUUID(), now = Date.now();
        await tx.run(
          `INSERT INTO missions (id, source_input_id, scope, actor, owner, admin, generation, reply_channel, status, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL)`,
          id,
          input.sourceInputId,
          input.scope,
          input.actor,
          input.owner ? 1 : 0,
          input.admin ? 1 : 0,
          input.generation,
          input.replyChannel,
          now,
        );
        row = await tx.get<MissionRow>("SELECT * FROM missions WHERE source_input_id = ?", input.sourceInputId);
      }
      if (!row) throw new Error("mission_missing");
      if (row.status !== "active") throw new Error("mission_revoked");
      if (
        row.scope !== input.scope
        || row.actor !== input.actor
        || Boolean(row.owner) !== input.owner
        || Boolean(row.admin) !== Boolean(input.admin)
        || row.generation !== input.generation
        || row.reply_channel !== input.replyChannel
      ) {
        throw new Error("mission_binding_conflict");
      }
      if (binding && binding.mission_id !== row.id) throw new Error("mission_binding_conflict");
      if (!binding) {
        await tx.run("INSERT OR IGNORE INTO mission_inputs (input_id, mission_id) VALUES (?, ?)", input.sourceInputId, row.id);
      }
      return toLease(row);
    });
  }

  async bind(inputId: string, missionId: string): Promise<void> {
    await this.db.transaction(async tx => {
      const row = await tx.get<{ status: string }>("SELECT status FROM missions WHERE id = ?", missionId);
      if (!row || row.status !== "active") throw new Error("mission_revoked");
      await tx.run("INSERT OR IGNORE INTO mission_inputs (input_id, mission_id) VALUES (?, ?)", inputId, missionId);
      const binding = await tx.get<{ mission_id: string | null }>("SELECT mission_id FROM mission_inputs WHERE input_id = ?", inputId);
      if (binding?.mission_id !== missionId) throw new Error("mission_binding_conflict");
    });
  }

  async inputMission(inputId: string): Promise<string | null | undefined> {
    return (await this.db.get<{ mission_id: string | null }>("SELECT mission_id FROM mission_inputs WHERE input_id = ?", inputId))?.mission_id;
  }

  async resolve(
    missionId: string,
    expected: { scope: string; generation: number; actor?: string; replyChannel?: "qq" | "web"; liveOwner: boolean },
  ): Promise<MissionLease | undefined> {
    const row = await this.db.get<MissionRow>("SELECT * FROM missions WHERE id = ? AND status = 'active'", missionId);
    if (!row) return undefined;
    if (
      row.scope !== expected.scope
      || row.generation !== expected.generation
      || (expected.actor !== undefined && row.actor !== expected.actor)
      || (expected.replyChannel !== undefined && row.reply_channel !== expected.replyChannel)
      || Boolean(row.owner) !== expected.liveOwner
    ) {
      return undefined;
    }
    return toLease(row);
  }

  async pinWorkspaceEpoch(missionId: string, epoch: string): Promise<string | undefined> {
    return this.db.transaction(async tx => {
      await tx.run(
        "UPDATE missions SET workspace_epoch = ? WHERE id = ? AND status = 'active' AND workspace_epoch IS NULL",
        epoch,
        missionId,
      );
      const row = await tx.get<{ workspace_epoch: string | null }>(
        "SELECT workspace_epoch FROM missions WHERE id = ? AND status = 'active'",
        missionId,
      );
      return row?.workspace_epoch ?? undefined;
    });
  }

  async revokeAll(pendingInputs: string[] = []): Promise<void> {
    await this.db.transaction(async tx => {
      await tx.run("UPDATE missions SET status = 'revoked', revoked_at = ? WHERE status = 'active'", Date.now());
      for (const input of pendingInputs) {
        await tx.run("INSERT OR IGNORE INTO mission_inputs (input_id, mission_id) VALUES (?, NULL)", input);
      }
    });
  }
}

export type ExecutionDomain =
  | "direct_human"
  | "mission_continuation"
  | "mission_subagent"
  | "external_untrusted"
  | "schedule_run";

export type PolicyPrincipal = {
  domain: ExecutionDomain;
  scope: string;
  actor: string;
  owner: boolean;
  admin?: true;
  generation: number;
  replyChannel: "qq" | "web";
  missionId?: string;
  sourceInputId?: string;
  workspaceEpoch?: string;
  subagentId?: string;
  sourceChildId?: string;
  turnId?: string;
  inputId?: string;
};

/** Tier 1：任务编排（派/问/纠偏/取消子 agent）。要求直接人类对话或有效租约续推，禁止子任务套娃与外部入站。 */
export function canOrchestrateSubagents(p: PolicyPrincipal): boolean {
  return (p.domain === "direct_human" || p.domain === "mission_continuation") && Boolean(p.missionId);
}

/** 私聊授权只适用于同一 QQ 主体的直接任务及其租约。 */
export function canUseCoding(p: Pick<PolicyPrincipal, "domain" | "scope" | "actor" | "owner" | "replyChannel">, privateWorkspace = false): boolean {
  return (p.domain === "direct_human" || p.domain === "mission_continuation" || p.domain === "mission_subagent")
    && (p.scope === "owner" ? p.owner : p.scope.startsWith("group:")
      || privateWorkspace && !p.owner && p.replyChannel === "qq" && p.scope === `private:${p.actor}`);
}

/** Tier 1：技能运行时执行（与沙箱同域同级）。 */
export function canUseSkillRuntime(p: PolicyPrincipal): boolean {
  return canUseCoding(p, true);
}

/** Tier 3：控制面与信任根（模型、权限、MCP、运维、Cloudflare 账号配置），仅限直接人类 owner 对话。 */
export function canManageControlPlane(p: PolicyPrincipal): boolean {
  return p.domain === "direct_human" && p.owner && p.scope === "owner";
}

/** Tier 2：跨会话投递与外发，仅限直接人类对话按各自目标授权校验。 */
export function canDeliverCrossScope(p: PolicyPrincipal): boolean {
  return p.domain === "direct_human";
}

/** Tier 1：任务步骤清单工具。 */
export function canUseSteps(p: PolicyPrincipal): boolean {
  return p.domain === "direct_human" || p.domain === "mission_continuation";
}

/** 媒体检索与投递权限。 */
export function canUseMedia(p: PolicyPrincipal, kind: "media_recall" | "media_send"): boolean {
  return p.domain === "direct_human"
    || p.domain === "mission_continuation"
    || (kind === "media_send" && p.domain === "external_untrusted");
}

/** MCP / Cua 按次审批判定：有效人类或任务租约内默认免重复确认，外部入站强制审批，grant 可显式覆写为 required。 */
export function mcpApprovalRequired(
  p: Pick<PolicyPrincipal, "domain" | "owner">,
  grant?: { toolApproval?: "none" | "required"; environmentApproval?: "none" | "required" },
  isEnvTool = false,
): boolean {
  if (p.domain === "external_untrusted") return true;
  if (p.owner) return false;
  return isEnvTool ? grant?.environmentApproval === "required" : grant?.toolApproval === "required";
}
