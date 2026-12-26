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
export const CODEMODE_MIN_SCORE = 0.05;
export const CODEMODE_RANK_INLINE_BUDGET = 3000;
export const CODEMODE_NEW_MCP_TOOL_CAP = 200;
export const CODEMODE_NEW_MCP_TOTAL_CAP = 400;

export const CODEMODE_RANK_SCHEMA = `CREATE TABLE IF NOT EXISTS codemode_tool_usage (
  tool_key TEXT PRIMARY KEY,
  score REAL NOT NULL DEFAULT 0,
  pending_calls INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS codemode_rank_snapshot (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  weights_json TEXT NOT NULL,
  settled_at INTEGER NOT NULL
);`;

export type CodemodeWeights = Readonly<Record<string, number>>;

export type CodemodeUsageRow = {
  tool_key: string;
  score: number;
  pending_calls: number;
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
const TEXT_OUTPUT_SCHEMA = { type: "string" } as const;
const MAX_USAGE_BATCH_ENTRIES = 128;
const MAX_USAGE_KEY_CHARS = 200;
const MAX_USAGE_BATCH_CALLS = 1000;

export function normalizeCodemodeToolKey(name: string): string {
  const match = DYNAMIC_MCP_SUFFIX.exec(name);
  return match ? match[1]! : name;
}

export function sanitizeCodemodeWeights(weights: CodemodeWeights | undefined | null): Record<string, number> {
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) return {};
  const out: Record<string, number> = {};
  for (const key of Object.keys(weights).sort()) {
    const value = weights[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      out[normalizeCodemodeToolKey(key)] = value;
    }
  }
  return out;
}

export async function recordCodemodeToolUsageBatch(
  db: Pick<CodemodeRankDbTx, "run">,
  entries: readonly CodemodeUsageDelta[],
  now: number,
): Promise<void> {
  const merged = new Map<string, { calls: number; lastUsedAt: number }>();
  for (const entry of entries) {
    if (!entry || typeof entry.toolKey !== "string") continue;
    const trimmed = entry.toolKey.trim();
    if (!trimmed || trimmed.length > MAX_USAGE_KEY_CHARS) continue;
    if (typeof entry.calls !== "number" || !Number.isFinite(entry.calls)) continue;
    const calls = Math.min(MAX_USAGE_BATCH_CALLS, Math.trunc(entry.calls));
    if (calls <= 0) continue;
    const lastUsedAt =
      typeof entry.lastUsedAt === "number" && Number.isFinite(entry.lastUsedAt) && entry.lastUsedAt >= 0
        ? Math.trunc(entry.lastUsedAt)
        : now;
    const key = normalizeCodemodeToolKey(trimmed);
    const prev = merged.get(key);
    if (prev) {
      prev.calls = Math.min(MAX_USAGE_BATCH_CALLS, prev.calls + calls);
      prev.lastUsedAt = Math.max(prev.lastUsedAt, lastUsedAt);
    } else {
      if (merged.size >= MAX_USAGE_BATCH_ENTRIES) continue;
      merged.set(key, { calls, lastUsedAt });
    }
  }
  for (const [toolKey, item] of merged) {
    await db.run(
      `INSERT INTO codemode_tool_usage (tool_key, score, pending_calls, last_used_at, updated_at)
       VALUES (?, 0, ?, ?, ?)
       ON CONFLICT(tool_key) DO UPDATE SET
         pending_calls = codemode_tool_usage.pending_calls + excluded.pending_calls,
         last_used_at = MAX(codemode_tool_usage.last_used_at, excluded.last_used_at),
         updated_at = MAX(codemode_tool_usage.updated_at, excluded.updated_at)`,
      toolKey,
      item.calls,
      item.lastUsedAt,
      now,
    );
  }
}

export async function recordCodemodeToolUsage(
  db: Pick<CodemodeRankDbTx, "run">,
  toolName: string,
  now: number,
): Promise<void> {
  await recordCodemodeToolUsageBatch(db, [{ toolKey: toolName, calls: 1, lastUsedAt: now }], now);
}

export function parseCodemodeWeightsJson(raw: string | undefined | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const key of Object.keys(parsed).sort()) {
      const value = (parsed as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function computeCodemodeRankSettlement(
  rows: readonly Pick<CodemodeUsageRow, "tool_key" | "score" | "pending_calls">[],
  now: number,
): {
  updates: Array<{ toolKey: string; score: number }>;
  deletes: string[];
  weights: Record<string, number>;
  report: CodemodeRankReport;
} {
  const updates: Array<{ toolKey: string; score: number }> = [];
  const deletes: string[] = [];
  for (const row of rows) {
    const cappedCalls = Math.max(0, Math.min(row.pending_calls, CODEMODE_DAILY_CALL_CAP));
    const nextScore = Math.round((row.score * CODEMODE_RANK_DECAY + cappedCalls) * 10000) / 10000;
    if (nextScore < CODEMODE_MIN_SCORE) {
      deletes.push(row.tool_key);
    } else {
      updates.push({ toolKey: row.tool_key, score: nextScore });
    }
  }
  updates.sort((a, b) => (a.toolKey < b.toolKey ? -1 : a.toolKey > b.toolKey ? 1 : 0));
  deletes.sort();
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
      settledAt: now,
    },
  };
}

export async function settleCodemodeRank(
  db: CodemodeRankDb,
  now: number,
): Promise<{ weights: Record<string, number>; report: CodemodeRankReport }> {
  return db.transaction(async (tx) => {
    const rows = await tx.all<CodemodeUsageRow>(
      "SELECT tool_key, score, pending_calls, last_used_at, updated_at FROM codemode_tool_usage",
    );
    const plan = computeCodemodeRankSettlement(rows, now);
    for (const key of plan.deletes) {
      await tx.run("DELETE FROM codemode_tool_usage WHERE tool_key = ?", key);
    }
    for (const item of plan.updates) {
      await tx.run(
        "UPDATE codemode_tool_usage SET score = ?, pending_calls = 0, updated_at = ? WHERE tool_key = ?",
        item.score,
        now,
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
      now,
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
): { selected: Set<string>; spent: number } {
  const cap = Math.max(0, budget);
  const queues = groups.map((entries) => [...entries].sort((a, b) => a.cost - b.cost));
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
  if (Object.keys(weights).length === 0) {
    const rr = selectRoundRobin(allGroups, budget);
    return { selected: rr.selected, totalCost: rr.spent };
  }

  const selected = new Set<string>();
  let remaining = budget;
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
    const leftover = selectRoundRobin([...zeroSelectedGroups, ...representedGroups], remaining);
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
  const body =
    Object.keys(weights).length === 0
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
