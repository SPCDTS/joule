import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import { renderToolSample, toCodemodeIdentifier } from "@earendil-works/pi-codemode/declarations";
import {
  codemodeSection as renderDiscoverySection,
  offeredToolsLine,
  type DiscoveryCatalog,
  type DiscoveryTool,
} from "@earendil-works/pi-codemode/discovery";
import type { CodemodeJsonSchema } from "@earendil-works/pi-codemode/portable";
import {
  section,
  type Agent,
  type Extension,
  type PromptSection,
  type ToolNamespace,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { namespacesOf } from "@earendil-works/pi-durable/codemode";

export const CODEMODE_RANK_DECAY = 0.85;
export const CODEMODE_DAILY_CALL_CAP = 6;
export const CODEMODE_EXTERNAL_DAILY_CALL_CAP = 2;
export const CODEMODE_MIN_SCORE = 0.05;
export const CODEMODE_RANK_INLINE_BUDGET = 3000;
export const CODEMODE_NEW_MCP_TOOL_CAP = 200;
export const CODEMODE_NEW_MCP_TOTAL_CAP = 400;
export const CODEMODE_MAX_TRACKED_TOOLS = 256;
export const CODEMODE_MAX_KEY_CHARS = 200;
export const CODEMODE_PINNED_TOOLS: ReadonlySet<string> = new Set(["sleep"]);

export const CODEMODE_RANK_SCHEMA = `CREATE TABLE IF NOT EXISTS codemode_tool_usage (
  tool_key TEXT PRIMARY KEY,
  score REAL NOT NULL DEFAULT 0,
  pending_calls INTEGER NOT NULL DEFAULT 0,
  pending_external_calls INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS codemode_rank_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  weights_json TEXT NOT NULL,
  settled_at INTEGER NOT NULL
);`;

export type CodemodeUsageTrust = "trusted" | "external";

export type CodemodeWeights = Readonly<Record<string, number>>;

export type CodemodeUsageRow = {
  tool_key: string;
  score: number;
  pending_calls: number;
  pending_external_calls: number;
  last_used_at: number;
  updated_at: number;
};

export type CodemodeRankReport = {
  kind: "codemode_rank";
  ranked: number;
  settledAt: number;
};

export type CodemodeUsageDelta = {
  toolKey: string;
  calls: number;
  lastUsedAt: number;
};

export type CodemodeRankDbTx = Pick<SqliteExecutor, "all" | "run">;

export type CodemodeRankDb = {
  transaction<T>(fn: (tx: CodemodeRankDbTx) => Promise<T>): Promise<T>;
};

const DYNAMIC_MCP_SUFFIX = /^(mcp_.+)_[0-9a-f]{12}$/;
const DYNAMIC_MCP_EXT_PREFIX = "cs.mcp.server.";
const SUBAGENT_DYNAMIC_MCP_EXT_PREFIX = "cs.subagent.mcp.";
const SUBAGENT_MCP_RESOURCES_EXT = "cs.subagent.mcp.resources";
const CODEMODE_INTERNAL_PREFIX = "pi.codemode.";
const CHARS_PER_TOKEN = 4;
const DAY_MS = 86_400_000;
const TEXT_OUTPUT_SCHEMA = { type: "string" } as const;
const MAX_USAGE_BATCH_CALLS = 1000;

const utcDayOf = (timestampMs: number): number => Math.floor(timestampMs / DAY_MS);

function normalizeValidToolKey(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > CODEMODE_MAX_KEY_CHARS || trimmed.startsWith(CODEMODE_INTERNAL_PREFIX)) {
    return undefined;
  }
  return normalizeCodemodeToolKey(trimmed);
}

export function normalizeCodemodeToolKey(name: string): string {
  const match = DYNAMIC_MCP_SUFFIX.exec(name);
  return match ? match[1]! : name;
}

export function sanitizeCodemodeWeights(weights: CodemodeWeights | undefined | null): Record<string, number> {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) return {};
  const merged = new Map<string, number>();
  for (const rawKey of Object.keys(weights)) {
    const key = normalizeValidToolKey(rawKey);
    if (!key) continue;
    const value = weights[rawKey];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      const prev = merged.get(key);
      if (prev === undefined || value > prev) merged.set(key, value);
    }
  }
  const entries = [...merged.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, CODEMODE_MAX_TRACKED_TOOLS)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const out: Record<string, number> = {};
  for (const [k, v] of entries) out[k] = v;
  return out;
}

export async function migrateCodemodeRankSchema(
  tx: Pick<SqliteExecutor, "all" | "exec">,
): Promise<void> {
  const columns = await tx.all<{ name: string }>("PRAGMA table_info(codemode_tool_usage)");
  if (columns.length > 0 && !columns.some((column) => column.name === "pending_external_calls")) {
    await tx.exec(
      "ALTER TABLE codemode_tool_usage ADD COLUMN pending_external_calls INTEGER NOT NULL DEFAULT 0",
    );
  }
}

export async function recordCodemodeToolUsageBatch(
  db: Pick<CodemodeRankDbTx, "run">,
  entries: readonly CodemodeUsageDelta[],
  now: number,
  trust: CodemodeUsageTrust = "trusted",
): Promise<void> {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) return;
  if (trust !== "trusted" && trust !== "external") return;
  const safeNow = Math.trunc(now);
  const merged = new Map<string, { calls: number; lastUsedAt: number }>();
  for (const entry of entries) {
    if (!entry) continue;
    const key = normalizeValidToolKey(entry.toolKey);
    if (!key) continue;
    if (typeof entry.calls !== "number" || !Number.isFinite(entry.calls)) continue;
    const calls = Math.min(MAX_USAGE_BATCH_CALLS, Math.trunc(entry.calls));
    if (calls <= 0) continue;
    const lastUsedAt =
      typeof entry.lastUsedAt === "number" && Number.isFinite(entry.lastUsedAt) && entry.lastUsedAt >= 0
        ? Math.trunc(entry.lastUsedAt)
        : safeNow;
    const prev = merged.get(key);
    if (prev) {
      prev.calls = Math.min(MAX_USAGE_BATCH_CALLS, prev.calls + calls);
      prev.lastUsedAt = Math.max(prev.lastUsedAt, lastUsedAt);
    } else {
      if (merged.size >= CODEMODE_MAX_TRACKED_TOOLS) continue;
      merged.set(key, { calls, lastUsedAt });
    }
  }
  if (merged.size === 0) return;
  const isExternal = trust === "external";
  for (const [toolKey, item] of merged) {
    await db.run(
      `INSERT INTO codemode_tool_usage (tool_key, score, pending_calls, pending_external_calls, last_used_at, updated_at)
       VALUES (?, 0, ?, ?, ?, ?)
       ON CONFLICT(tool_key) DO UPDATE SET
         pending_calls = codemode_tool_usage.pending_calls + excluded.pending_calls,
         pending_external_calls = codemode_tool_usage.pending_external_calls + excluded.pending_external_calls,
         last_used_at = MAX(codemode_tool_usage.last_used_at, excluded.last_used_at),
         updated_at = MAX(codemode_tool_usage.updated_at, excluded.updated_at)`,
      toolKey,
      isExternal ? 0 : item.calls,
      isExternal ? item.calls : 0,
      item.lastUsedAt,
      safeNow,
    );
  }
  await db.run(
    `DELETE FROM codemode_tool_usage
     WHERE tool_key IN (
       SELECT tool_key FROM codemode_tool_usage
       ORDER BY score DESC, (pending_calls + pending_external_calls) DESC, pending_calls DESC, last_used_at DESC, tool_key ASC
       LIMIT -1 OFFSET ?
     )`,
    CODEMODE_MAX_TRACKED_TOOLS,
  );
}

export async function recordCodemodeToolUsage(
  db: Pick<CodemodeRankDbTx, "run">,
  toolName: string,
  now: number,
  trust: CodemodeUsageTrust = "trusted",
): Promise<void> {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) return;
  if (trust !== "trusted" && trust !== "external") return;
  if (!normalizeValidToolKey(toolName)) return;
  await recordCodemodeToolUsageBatch(db, [{ toolKey: toolName, calls: 1, lastUsedAt: now }], now, trust);
}

export async function recordSubagentCodemodeUsage(
  db: Pick<CodemodeRankDbTx, "run">,
  toolName: string,
  now: number,
): Promise<void> {
  if (typeof now !== "number" || !Number.isFinite(now) || now < 0) return;
  const toolKey = normalizeValidToolKey(toolName);
  if (!toolKey) return;
  const safeNow = Math.trunc(now);
  await db.run(
    `INSERT INTO codemode_usage_buffer (tool_key, calls, last_used_at)
     VALUES (?, 1, ?)
     ON CONFLICT(tool_key) DO UPDATE SET
       calls = codemode_usage_buffer.calls + 1,
       last_used_at = MAX(codemode_usage_buffer.last_used_at, excluded.last_used_at)`,
    toolKey,
    safeNow,
  );
  await db.run(
    `DELETE FROM codemode_usage_buffer
     WHERE tool_key IN (
       SELECT tool_key FROM codemode_usage_buffer
       ORDER BY calls DESC, last_used_at DESC, tool_key ASC
       LIMIT -1 OFFSET ?
     )`,
    CODEMODE_MAX_TRACKED_TOOLS,
  );
}

export function parseCodemodeWeightsJson(raw: string | undefined | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return sanitizeCodemodeWeights(parsed as CodemodeWeights);
  } catch {
    return {};
  }
}

const sanitizePendingCalls = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

export function computeCodemodeRankSettlement(
  rows: readonly (Pick<CodemodeUsageRow, "tool_key" | "score" | "pending_calls"> & {
    pending_external_calls?: number;
    last_used_at?: number;
  })[],
  now: number,
  maxTrackedTools = CODEMODE_MAX_TRACKED_TOOLS,
): {
  updates: Array<{ toolKey: string; score: number }>;
  deletes: string[];
  weights: Record<string, number>;
  report: CodemodeRankReport;
} {
  const safeNow = typeof now === "number" && Number.isFinite(now) && now > 0 ? Math.trunc(now) : 0;
  const cap = Math.max(1, Math.trunc(maxTrackedTools));
  const candidates: Array<{ toolKey: string; score: number; lastUsedAt: number }> = [];
  const deleteSet = new Set<string>();
  for (const row of rows) {
    const rawKey = typeof row.tool_key === "string" ? row.tool_key : "";
    const trimmed = rawKey.trim();
    if (!trimmed || trimmed.length > CODEMODE_MAX_KEY_CHARS || trimmed.startsWith(CODEMODE_INTERNAL_PREFIX) || trimmed !== rawKey) {
      if (rawKey) deleteSet.add(rawKey);
      continue;
    }
    const baseScore = typeof row.score === "number" && Number.isFinite(row.score) && row.score > 0 ? row.score : 0;
    const rawTrustedPending = sanitizePendingCalls(row.pending_calls);
    const rawExternalPending = sanitizePendingCalls(row.pending_external_calls);
    const trustedCapped = Math.min(rawTrustedPending, CODEMODE_DAILY_CALL_CAP);
    const externalCapped = Math.min(rawExternalPending, CODEMODE_EXTERNAL_DAILY_CALL_CAP);
    const cappedCalls = Math.min(CODEMODE_DAILY_CALL_CAP, trustedCapped + externalCapped);
    const nextScore = Math.round((baseScore * CODEMODE_RANK_DECAY + cappedCalls) * 10000) / 10000;
    if (!Number.isFinite(nextScore) || nextScore < CODEMODE_MIN_SCORE) {
      deleteSet.add(rawKey);
    } else {
      const lastUsedAt =
        typeof row.last_used_at === "number" && Number.isFinite(row.last_used_at) && row.last_used_at > 0
          ? row.last_used_at
          : 0;
      candidates.push({ toolKey: trimmed, score: nextScore, lastUsedAt });
    }
  }
  if (candidates.length > cap) {
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        b.lastUsedAt - a.lastUsedAt ||
        (a.toolKey < b.toolKey ? -1 : a.toolKey > b.toolKey ? 1 : 0),
    );
    for (const evicted of candidates.splice(cap)) {
      deleteSet.add(evicted.toolKey);
    }
  }
  const updates = candidates
    .map(({ toolKey, score }) => ({ toolKey, score }))
    .sort((a, b) => (a.toolKey < b.toolKey ? -1 : a.toolKey > b.toolKey ? 1 : 0));
  const deletes = [...deleteSet].sort();
  const weights: Record<string, number> = {};
  for (const item of updates) {
    weights[item.toolKey] = item.score;
  }
  return {
    updates,
    deletes,
    weights,
    report: {
      kind: "codemode_rank",
      ranked: updates.length,
      settledAt: safeNow,
    },
  };
}

export async function settleCodemodeRank(
  db: CodemodeRankDb,
  now: number,
): Promise<{ weights: Record<string, number>; report: CodemodeRankReport }> {
  return db.transaction(async (tx) => {
    const existingRows = await tx.all<{ weights_json: string; settled_at: number }>(
      "SELECT weights_json, settled_at FROM codemode_rank_snapshot WHERE id = 1",
    );
    const existing = existingRows[0];
    const existingSettledAt =
      existing && typeof existing.settled_at === "number" && Number.isFinite(existing.settled_at) && existing.settled_at > 0
        ? Math.trunc(existing.settled_at)
        : 0;
    if (typeof now !== "number" || !Number.isFinite(now) || now <= 0) {
      const weights = parseCodemodeWeightsJson(existing?.weights_json);
      return {
        weights,
        report: {
          kind: "codemode_rank",
          ranked: Object.keys(weights).length,
          settledAt: existingSettledAt,
        },
      };
    }
    const safeNow = Math.trunc(now);
    if (
      existingSettledAt > 0 &&
      (safeNow <= existingSettledAt || utcDayOf(safeNow) === utcDayOf(existingSettledAt))
    ) {
      const weights = parseCodemodeWeightsJson(existing?.weights_json);
      return {
        weights,
        report: {
          kind: "codemode_rank",
          ranked: Object.keys(weights).length,
          settledAt: existingSettledAt,
        },
      };
    }
    const rows = await tx.all<CodemodeUsageRow>(
      "SELECT tool_key, score, pending_calls, pending_external_calls, last_used_at, updated_at FROM codemode_tool_usage",
    );
    const plan = computeCodemodeRankSettlement(rows, safeNow);
    for (const key of plan.deletes) {
      await tx.run("DELETE FROM codemode_tool_usage WHERE tool_key = ?", key);
    }
    for (const item of plan.updates) {
      await tx.run(
        "UPDATE codemode_tool_usage SET score = ?, pending_calls = 0, pending_external_calls = 0, updated_at = ? WHERE tool_key = ?",
        item.score,
        safeNow,
        item.toolKey,
      );
    }
    await tx.run(
      `INSERT INTO codemode_rank_snapshot (id, weights_json, settled_at)
       VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         weights_json = excluded.weights_json,
         settled_at = excluded.settled_at`,
      JSON.stringify(plan.weights),
      safeNow,
    );
    return { weights: plan.weights, report: plan.report };
  });
}

export function declarationOfTool(tool: ToolRegistration): DiscoveryTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as CodemodeJsonSchema,
    outputSchema: (tool.structuredOutputSchema ?? TEXT_OUTPUT_SCHEMA) as CodemodeJsonSchema,
  };
}

export function declaredNamespacesOf(extensions: readonly Extension[]): ToolNamespace[] {
  const byName = new Map<string, ToolNamespace>();
  const declare = (namespace: ToolNamespace | undefined) => {
    if (namespace !== undefined && !byName.has(namespace.name)) byName.set(namespace.name, namespace);
  };
  for (const { namespace, namespaces, tools } of extensions) {
    declare(namespace);
    for (const declared of namespaces ?? []) declare(declared);
    for (const tool of tools ?? []) declare(tool.namespace);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function isDynamicMcpExtensionName(name: string): boolean {
  return (
    name.startsWith(DYNAMIC_MCP_EXT_PREFIX) ||
    name === "cs.cua.android" ||
    name === "cs.cua.desktop" ||
    name === "cs.subagent.cua.android" ||
    name === "cs.subagent.cua.desktop" ||
    (name.startsWith(SUBAGENT_DYNAMIC_MCP_EXT_PREFIX) && name !== SUBAGENT_MCP_RESOURCES_EXT)
  );
}

export function dynamicMcpNamespacesOf(extensions: readonly Extension[]): Set<string> {
  const names = new Set<string>();
  for (const ext of extensions) {
    if (isDynamicMcpExtensionName(ext.name)) {
      if (ext.namespace !== undefined) names.add(ext.namespace.name);
      for (const ns of ext.namespaces ?? []) names.add(ns.name);
      for (const tool of ext.tools ?? []) {
        if (tool.namespace !== undefined) names.add(tool.namespace.name);
      }
    }
    if (ext.namespace?.name.startsWith(DYNAMIC_MCP_EXT_PREFIX)) names.add(ext.namespace.name);
    for (const ns of ext.namespaces ?? []) {
      if (ns.name.startsWith(DYNAMIC_MCP_EXT_PREFIX)) names.add(ns.name);
    }
    for (const tool of ext.tools ?? []) {
      if (tool.namespace?.name.startsWith(DYNAMIC_MCP_EXT_PREFIX)) names.add(tool.namespace.name);
    }
  }
  return names;
}

export function codemodeToolBlockText(tool: DiscoveryTool): string {
  const id = toCodemodeIdentifier(tool.name);
  const heading = id === tool.name ? `### \`${id}\`` : `### \`${id}\` (\`${tool.name}\`)`;
  return `${heading}\n${renderToolSample(tool).trim()}`;
}

export function codemodeToolBlockCost(tool: DiscoveryTool): number {
  return Math.ceil(codemodeToolBlockText(tool).length / CHARS_PER_TOKEN);
}

type RankedToolEntry = {
  name: string;
  cost: number;
  weight: number;
};

function selectRoundRobin(
  groups: readonly (readonly RankedToolEntry[])[],
  budget: number,
  tieBreakByName = false,
): { selected: Set<string>; spent: number } {
  const cap = Math.max(0, budget);
  const queues = groups.map((entries) =>
    [...entries].sort((a, b) => a.cost - b.cost || (tieBreakByName ? a.name.localeCompare(b.name) : 0)),
  );
  const selected = new Set<string>();
  let remaining = cap;
  let active = queues.filter((queue) => queue.length > 0);
  while (active.length > 0) {
    active = active.filter((queue) => {
      const next = queue[0]!;
      if (next.cost > remaining) return false;
      remaining -= next.cost;
      selected.add(next.name);
      queue.shift();
      return queue.length > 0;
    });
  }
  return { selected, spent: cap - remaining };
}

export function selectRankedCodemodeTools(
  catalog: DiscoveryCatalog,
  inlineBudget: number,
  weights: CodemodeWeights,
  dynamicMcpNamespaces: ReadonlySet<string> = new Set(),
): { selected: Set<string>; totalCost: number } {
  const budget = Math.max(0, inlineBudget);
  const namespaces = [...catalog.namespaces].sort((a, b) => a.name.localeCompare(b.name));
  const ungrouped: RankedToolEntry[] = [];
  const groups = new Map<string, RankedToolEntry[]>(namespaces.map((ns) => [ns.name, []]));
  const weightOf = (name: string): number => {
    const raw = weights[normalizeCodemodeToolKey(name)] ?? weights[name] ?? 0;
    return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : 0;
  };
  for (const tool of catalog.tools) {
    const group = (tool.namespace === undefined ? undefined : groups.get(tool.namespace)) ?? ungrouped;
    group.push({
      name: tool.name,
      cost: codemodeToolBlockCost(tool),
      weight: weightOf(tool.name),
    });
  }
  const allGroups: RankedToolEntry[][] = [ungrouped, ...namespaces.map((ns) => groups.get(ns.name)!)];
  const selected = new Set<string>();
  let remaining = budget;

  const pinned = allGroups
    .flat()
    .filter((entry) => CODEMODE_PINNED_TOOLS.has(entry.name))
    .sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name));
  for (const entry of pinned) {
    if (entry.cost > remaining) continue;
    selected.add(entry.name);
    remaining -= entry.cost;
  }

  if (Object.keys(weights).length === 0) {
    const remainingGroups = allGroups.map((group) => group.filter((entry) => !selected.has(entry.name)));
    const rr = selectRoundRobin(remainingGroups, remaining);
    for (const name of rr.selected) selected.add(name);
    return { selected, totalCost: budget - (remaining - rr.spent) };
  }

  let preselectedCost = 0;

  for (const ns of namespaces) {
    const isDynamicMcp = dynamicMcpNamespaces.has(ns.name) || ns.name.startsWith(DYNAMIC_MCP_EXT_PREFIX);
    if (!isDynamicMcp) continue;
    const entries = groups.get(ns.name) ?? [];
    if (entries.length === 0 || !entries.every((e) => e.weight === 0)) continue;
    const cheapest = [...entries].sort((a, b) => a.cost - b.cost || a.name.localeCompare(b.name))[0]!;
    if (
      cheapest.cost <= CODEMODE_NEW_MCP_TOOL_CAP &&
      preselectedCost + cheapest.cost <= CODEMODE_NEW_MCP_TOTAL_CAP &&
      cheapest.cost <= remaining
    ) {
      selected.add(cheapest.name);
      preselectedCost += cheapest.cost;
      remaining -= cheapest.cost;
    }
  }

  const positive = allGroups
    .flat()
    .filter((entry) => entry.weight > 0 && !selected.has(entry.name))
    .sort((a, b) => b.weight - a.weight || a.cost - b.cost || a.name.localeCompare(b.name));
  for (const entry of positive) {
    if (entry.cost > remaining) continue;
    selected.add(entry.name);
    remaining -= entry.cost;
  }

  if (remaining > 0) {
    const zeroSelectedGroups: RankedToolEntry[][] = [];
    const representedGroups: RankedToolEntry[][] = [];
    for (const group of allGroups) {
      const hasSelected = group.some((entry) => selected.has(entry.name));
      const unselected = group.filter((entry) => !selected.has(entry.name));
      if (unselected.length === 0) continue;
      if (!hasSelected) {
        zeroSelectedGroups.push(unselected);
      } else {
        representedGroups.push(unselected);
      }
    }
    const leftover = selectRoundRobin([...zeroSelectedGroups, ...representedGroups], remaining, true);
    for (const name of leftover.selected) selected.add(name);
    remaining -= leftover.spent;
  }

  return { selected, totalCost: budget - remaining };
}

export function renderRankedCodemodeCatalog(
  catalog: DiscoveryCatalog,
  inlineBudget: number,
  weights: CodemodeWeights,
  options?: {
    offered?: readonly Pick<DiscoveryTool, "name" | "outputSchema">[];
    dynamicMcpNamespaces?: ReadonlySet<string>;
  },
): string | undefined {
  const budget = Math.max(0, inlineBudget);
  const hasPinned = catalog.tools.some((tool) => CODEMODE_PINNED_TOOLS.has(tool.name));
  const body =
    Object.keys(weights).length === 0 && !hasPinned
      ? renderDiscoverySection(catalog, budget)
      : renderDiscoverySection(
          catalog,
          0,
          selectRankedCodemodeTools(catalog, budget, weights, options?.dynamicMcpNamespaces).selected,
        );
  const offeredLine = options?.offered ? offeredToolsLine(options.offered) : undefined;
  const parts = [offeredLine, body].filter((part): part is string => part !== undefined);
  return parts.length === 0 ? undefined : parts.join("\n");
}

export function renderRankedCodemodeForAgent(
  agent: Pick<Agent, "callable" | "tools" | "extensions">,
  inlineBudget: number,
  weights: CodemodeWeights,
): string | undefined {
  const callable = agent.callable.filter(
    (tool) => !tool.name.startsWith(CODEMODE_INTERNAL_PREFIX) && tool.deferred !== true,
  );
  const offered = callable.filter((tool) => agent.tools.some((candidate) => candidate.name === tool.name));
  const tools = callable.filter((tool) => !offered.includes(tool));
  const namespaces = namespacesOf(agent.extensions);
  const catalog: DiscoveryCatalog = {
    tools: tools.map((tool) => ({ ...declarationOfTool(tool), namespace: namespaces.get(tool.name)?.name })),
    namespaces: declaredNamespacesOf(agent.extensions),
  };
  return renderRankedCodemodeCatalog(catalog, inlineBudget, weights, {
    offered: offered.map(declarationOfTool),
    dynamicMcpNamespaces: dynamicMcpNamespacesOf(agent.extensions),
  });
}

export function createRankedCodemodeSection(
  inlineBudget: number,
  getWeights: () => CodemodeWeights | Promise<CodemodeWeights>,
): PromptSection {
  return section("codemode", async (input) =>
    renderRankedCodemodeForAgent(input.agent, inlineBudget, await getWeights()),
  );
}
