import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import { ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { secretsEqual } from "../auth";
import { CuaBridgeToken } from "../cua/contracts";
import { cuaTools, isCuaReadOnlyTool, isCuaTool } from "../cua/discovery";
import { CuaGrants } from "../cua/grants";
import { TokenVault } from "../shared/crypto";
import { safeText } from "../shared/redact";
import { connectionDigest, digest, jsonBytes, MCP_CONFIG, parseMcpConfig, publicOrigin, serverDigest, setupUrl as checkSetupUrl, validateManagedHeaderNames, type McpServerConfig } from "./config";
import { makeCatalog } from "./schema";

const strict = { additionalProperties: false };
export const ServerId = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" });
const HttpSetup = Type.Object({ id: ServerId, url: Type.String({ minLength: 1, maxLength: 4096 }), auth: Type.Union([Type.Literal("none"), Type.Literal("token"), Type.Literal("oauth")]), headers: Type.Optional(Type.Record(Type.String(), Type.String())), scope: Type.Optional(Type.String({ maxLength: 256 })) }, strict);
export const ServerSetup = Type.Union([HttpSetup, Type.Object({ id: ServerId, transport: Type.Literal("reverse-websocket") }, strict)]);
export type ServerSetupInput = Static<typeof ServerSetup>;
export const ServerSelection = Type.Object({ allow: Type.Array(Type.String(), { uniqueItems: true, maxItems: 1000 }), readOnly: Type.Optional(Type.Array(Type.String(), { uniqueItems: true, maxItems: 1000 })), resourceAllow: Type.Optional(Type.Array(Type.String(), { uniqueItems: true, maxItems: 100 })) }, strict);
export type ServerSelectionInput = Static<typeof ServerSelection>;
type Row = { id: string; config: string; revision: string; discovered: string | null; secret: string | null };
export class McpSetupError extends Error { constructor(readonly code: "invalid" | "not_found" | "conflict" | "probe_required" | "credentials_required") { super("mcp_setup:" + code); } }
export function setupUrl(raw: string): string { try { return checkSetupUrl(raw); } catch { throw new McpSetupError("invalid"); } }

export class McpServerStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly vault: TokenVault, private readonly origin: string) {}
  private get sql() { return this.storage.sql; }
  initialize(): { purgedLegacyAndroid: boolean } {
    this.sql.exec("CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,config TEXT NOT NULL,revision TEXT NOT NULL,discovered TEXT,secret TEXT);CREATE TABLE IF NOT EXISTS mcp_server_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    if (!this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='initialized'").toArray().length) {
      for (const s of MCP_CONFIG.servers) this.sql.exec("INSERT OR IGNORE INTO mcp_servers(id,config,revision) VALUES(?,?,?)", s.id, JSON.stringify(s), crypto.randomUUID());
      this.sql.exec("INSERT INTO mcp_server_meta VALUES('initialized','1')");
    }
    let purgedLegacyAndroid = false;
    if (!this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_android_purged'").toArray().length) { this.sql.exec("DELETE FROM mcp_servers WHERE id='android';INSERT INTO mcp_server_meta VALUES('legacy_android_purged','1')"); purgedLegacyAndroid = true; }
    return { purgedLegacyAndroid };
  }
  async migrateLegacyExternalAccounts(envSecrets: unknown, onCuaChanged?: () => void): Promise<string[]> {
    if (this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_mcp_schema_cleaned'").toArray().length) return [];
    const updates: Array<{ id: string; config: string; revision: string; secret?: string | null; cuaCredChanged?: boolean }> = [], stale: string[] = [], obj = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
    for (const row of this.sql.exec<Row>("SELECT id,config,revision,discovered,secret FROM mcp_servers").toArray()) {
      let parsed: Record<string, unknown> | undefined; try { parsed = obj(JSON.parse(row.config)); } catch { continue; }
      if (!parsed) continue;
      const rawT = obj(parsed.transport), transport = rawT ? { ...rawT } : undefined, tools = obj(parsed.tools) ? { ...obj(parsed.tools)! } : undefined, cred = obj(parsed.credential), secretHeaders = obj(transport?.secretHeaders), isExt = cred?.kind === "external-account";
      if (transport?.secretHeaders === undefined && tools?.eventAllow === undefined && !isExt) continue;
      const prevDigest = rawT?.kind === "reverse-websocket" && cred?.kind === "managed" ? digest([row.id, rawT, cred]) : undefined;
      if (transport) delete transport.secretHeaders; if (tools) delete tools.eventAllow;
      const next: Record<string, unknown> = { ...parsed, ...(transport ? { transport } : {}), ...(tools ? { tools } : {}) }; let nextSecret: string | null | undefined;
      if (isExt) {
        const accountId = typeof cred.accountId === "string" && cred.accountId.trim() ? cred.accountId : "default", credRev = crypto.randomUUID(), resolved: Record<string, string> = {}, entries = Object.entries(secretHeaders ?? {}).filter((e): e is [string, string] => typeof e[0] === "string" && typeof e[1] === "string");
        let ok = entries.length > 0 && this.vault.configured;
        if (ok) for (const [k, vName] of entries) { const val = envSecrets && typeof envSecrets === "object" ? Reflect.get(envSecrets, vName) : undefined; if (typeof val !== "string" || !val.length || val.length > 8192 || /[\u0000-\u001f\u007f]/.test(val)) { ok = false; break; } resolved[k] = val; }
        if (ok) { try { validateManagedHeaderNames([...(obj(transport?.headers) ? Object.keys(obj(transport?.headers)!) : []), ...Object.keys(resolved)]); nextSecret = await this.vault.encrypt(JSON.stringify(resolved), JSON.stringify([row.id, credRev])); } catch { ok = false; } }
        next.credential = { kind: "managed", accountId, revision: credRev }; if (!ok) { next.enabled = false; nextSecret = null; }
      }
      if (prevDigest) { const nt = obj(next.transport); if ((nt?.kind === "reverse-websocket" ? digest([row.id, nt, next.credential]) : undefined) !== prevDigest) stale.push(prevDigest); }
      updates.push({ id: row.id, config: JSON.stringify(next), revision: isExt ? crypto.randomUUID() : row.revision, secret: nextSecret, cuaCredChanged: row.id === "cua" && isExt });
    }
    let migrated = false;
    this.storage.transactionSync(() => {
      if (this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_mcp_schema_cleaned'").toArray().length) return;
      for (const u of updates) u.secret !== undefined ? this.sql.exec("UPDATE mcp_servers SET config=?,revision=?,secret=? WHERE id=?", u.config, u.revision, u.secret, u.id) : this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", u.config, u.revision, u.id);
      if (updates.some(u => u.cuaCredChanged)) {
        if (onCuaChanged) onCuaChanged();
        else if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cua_device_grants'").toArray().length) new CuaGrants(this.storage).purgeDesktopOnCredentialChange();
      }
      this.sql.exec("INSERT INTO mcp_server_meta VALUES('legacy_mcp_schema_cleaned','1')"); migrated = true;
    });
    return migrated ? stale : [];
  }
  private row(id: string, expected?: string): Row {
    const row = this.sql.exec<Row>("SELECT * FROM mcp_servers WHERE id=?", id).toArray()[0];
    if (!row) throw new McpSetupError("not_found");
    if (expected !== undefined && row.revision !== expected) throw new McpSetupError("conflict");
    return row;
  }
  private parse(row: Pick<Row, "config">): McpServerConfig { return parseMcpConfig({ version: 1, enabled: true, servers: [JSON.parse(row.config)] }).servers[0]!; }
  config() { return { ...MCP_CONFIG, servers: this.sql.exec<Pick<Row, "config">>("SELECT config FROM mcp_servers ORDER BY rowid").toArray().map(r => this.parse(r)) }; }
  private discoveredTools(raw: string, budget: { remaining: number }) {
    return ListToolsResultSchema.parse(JSON.parse(raw)).tools.map(tool => {
      const base = { name: safeText(tool.name).slice(0, 256), description: safeText(tool.description ?? tool.name).slice(0, 2_000), readOnlyHint: tool.annotations?.readOnlyHint === true };
      if (budget.remaining <= 0) return { ...base, schemaTruncated: true };
      let decl: string | undefined; try { type S = NonNullable<Parameters<typeof renderToolSignature>[0]["inputSchema"]>; decl = `declare const tools: { ${renderToolSignature({ name: tool.name, inputSchema: tool.inputSchema as S, outputSchema: (tool.outputSchema ?? { type: "unknown" }) as S })} };`; } catch {}
      const take = (rawText: string | undefined, max: number) => { if (rawText === undefined) return { text: undefined, truncated: false }; const clean = safeText(rawText), text = clean.slice(0, Math.min(max, Math.max(0, budget.remaining))); budget.remaining -= text.length; return { text, truncated: clean.length > text.length }; };
      const d = take(decl, 4_000), i = take(JSON.stringify(tool.inputSchema ?? {}, null, 2), 6_000), o = take(tool.outputSchema ? JSON.stringify(tool.outputSchema, null, 2) : undefined, 4_000);
      return { ...base, ...(d.text ? { declaration: d.text } : {}), ...(i.text ? { inputSchema: i.text } : {}), ...(o.text ? { outputSchema: o.text } : {}), ...((d.truncated || i.truncated || o.truncated) ? { schemaTruncated: true } : {}) };
    });
  }
  get(id: string, schemaBudget = { remaining: 96_000 }) { const r = this.row(id); return { server: this.parse(r), revision: r.revision, credentialSet: !!r.secret, discovered: r.discovered ? this.discoveredTools(r.discovered, schemaBudget) : null }; }
  list() { const budget = { remaining: 384_000 }; return this.config().servers.map(s => this.get(s.id, budget)); }
  current(id: string, digestValue: string) { const r = this.sql.exec<Pick<Row, "config">>("SELECT config FROM mcp_servers WHERE id=?", id).toArray()[0]; const s = r && MCP_CONFIG.enabled ? this.parse(r) : undefined; return Boolean(s?.enabled && serverDigest(s) === digestValue); }
  cuaDirectoryToolsJson(expectedDigest: string) {
    const row = this.sql.exec<Pick<Row, "config" | "discovered">>("SELECT config,discovered FROM mcp_servers WHERE id='cua'").toArray()[0];
    if (!row?.discovered) return;
    const server = this.parse(row);
    if (!server.enabled || server.transport.kind !== "reverse-websocket" || serverDigest(server) !== expectedDigest) return;
    return JSON.stringify({ tools: ListToolsResultSchema.parse(JSON.parse(row.discovered)).tools.filter(t => server.tools.allow.includes(t.name) && isCuaTool(t.name)) });
  }
  cuaSetupState() {
    const row = this.sql.exec<{ secretSet: number; pending: number; kind: string }>("SELECT secret IS NOT NULL AS secretSet, json_extract(config,'$.transport.kind') AS kind, (json_extract(config,'$.enabled')=0 AND EXISTS (SELECT 1 FROM mcp_server_meta WHERE key='cua_auto_setup' AND value=json_extract(mcp_servers.config,'$.access.revision'))) AS pending FROM mcp_servers WHERE id='cua'").toArray()[0];
    return !row || (!row.secretSet && row.kind === "reverse-websocket") ? "new" as const : row.pending ? "pending" as const : "managed" as const;
  }
  async setupCua(token: string, onCuaChanged?: () => void) {
    if (!Check(CuaBridgeToken, token)) throw new McpSetupError("invalid");
    const auth = "Bearer " + token; if (this.cuaSetupState() !== "new") { if (await this.reverseRegistration("cua", auth)) return { created: false }; throw new McpSetupError("conflict"); }
    const previous = this.sql.exec<{ revision: string }>("SELECT revision FROM mcp_servers WHERE id='cua'").toArray()[0], revision = crypto.randomUUID(), secret = await this.vault.encrypt(JSON.stringify({ Authorization: auth }), JSON.stringify(["cua", revision]));
    return this.storage.transactionSync(() => { this.writeSetup({ id: "cua", transport: "reverse-websocket" }, previous?.revision ?? "absent", revision, secret); this.sql.exec("INSERT OR REPLACE INTO mcp_server_meta VALUES('cua_auto_setup',?)", revision); onCuaChanged?.(); return { created: true }; });
  }
  finishCuaSetup(expected: string, tools: Tool[], onCuaToggle?: (oldRev: string, newRev: string) => void) {
    try {
      return this.storage.transactionSync(() => {
        if (this.cuaSetupState() !== "pending") return false;
        const prevRev = this.parse(this.row("cua")).access.revision ?? "", discovered = new Set(tools.map(t => t.name));
        if (!["list_spaces", "list_tools", "call_tool"].every(n => discovered.has(n))) throw new McpSetupError("invalid");
        const probed = this.recordProbe("cua", expected, { tools }), result = this.activate("cua", probed.revision, { allow: cuaTools.filter(n => discovered.has(n)) });
        if ("error" in result) throw new McpSetupError("invalid");
        this.sql.exec("DELETE FROM mcp_server_meta WHERE key='cua_auto_setup'"); onCuaToggle?.(prevRev, result.server.access.revision ?? prevRev); return true;
      });
    } catch (e) { if (e instanceof McpSetupError) return false; throw e; }
  }
  put(input: ServerSetupInput, expected: string) { return this.writeSetup(input, expected, crypto.randomUUID(), null); }
  private writeSetup(input: ServerSetupInput, expected: string, revision: string, secret: string | null) {
    if (!Check(ServerSetup, input) || (input.id === "cua" && !("transport" in input))) throw new McpSetupError("invalid");
    const prev = this.sql.exec<Row>("SELECT * FROM mcp_servers WHERE id=?", input.id).toArray()[0];
    if ((prev?.revision ?? "absent") !== expected) throw new McpSetupError("conflict");
    if (!prev && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_servers").one().n >= 64) throw new McpSetupError("invalid");
    const reverse = "transport" in input, url = reverse ? publicOrigin(this.origin) + "/mcp/reverse/" + input.id : setupUrl(input.url);
    const server = parseMcpConfig({ version: 1, enabled: true, servers: [{
      id: input.id, enabled: false, transport: { kind: reverse ? "reverse-websocket" : "streamable-http", url, headers: reverse ? {} : input.headers ?? {} },
      credential: !reverse && input.auth === "none" ? { kind: "none" } : reverse || input.auth === "token" ? { kind: "managed", accountId: "owner-" + input.id, revision } : { kind: "oauth", accountId: "owner-" + input.id, revision, registration: "cimd", clientMetadataUrl: publicOrigin(this.origin) + "/oauth/client-metadata.json", ...(input.scope ? { scope: input.scope } : {}) },
      access: { kind: "owner-private", revision }, tools: { allow: [], readOnly: [] }, replay: "unsafe",
    }] }).servers[0]!;
    this.sql.exec("INSERT INTO mcp_servers(id,config,revision,secret) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config,revision=excluded.revision,secret=excluded.secret,discovered=NULL", input.id, JSON.stringify(server), revision, secret);
    return this.get(input.id);
  }
  recordProbe(id: string, expected: string, value: unknown) {
    this.row(id, expected); const parsed = ListToolsResultSchema.safeParse(value);
    if (!parsed.success || parsed.data.tools.length > MCP_CONFIG.limits.maxTools || jsonBytes(parsed.data) > MCP_CONFIG.limits.catalogBytes) throw new McpSetupError("invalid");
    this.sql.exec("UPDATE mcp_servers SET discovered=?,revision=? WHERE id=?", JSON.stringify(parsed.data), crypto.randomUUID(), id); return this.get(id);
  }
  activate(id: string, expected: string, input: ServerSelectionInput) {
    if (!Check(ServerSelection, input) || input.readOnly?.some(n => !input.allow.includes(n))) throw new McpSetupError("invalid");
    const row = this.row(id, expected), server = this.parse(row);
    if (id === "cua") {
      if (server.transport.kind !== "reverse-websocket" || !row.secret || input.allow.some(t => !isCuaTool(t)) || input.resourceAllow?.length) throw new McpSetupError("invalid");
      const ro = (n: string) => (n === "call_tool" || n === "space_job") && input.readOnly?.includes(n) === true;
      if (server.enabled && (["call_tool", "space_job"].some(n => ro(n) && server.tools.allow.includes(n) && !server.tools.readOnly?.includes(n)) || server.tools.allow.some(t => !input.allow.includes(t)))) server.access.revision = crypto.randomUUID();
      input = { ...input, readOnly: input.allow.filter(n => isCuaReadOnlyTool(n) || ro(n)) };
    }
    if (!row.discovered) throw new McpSetupError("probe_required");
    const tools: Tool[] = ListToolsResultSchema.parse(JSON.parse(row.discovered)).tools;
    if (input.allow.some(n => !tools.some(t => t.name === n))) throw new McpSetupError("invalid");
    const next = parseMcpConfig({ version: 1, enabled: true, servers: [{ ...server, enabled: true, tools: { allow: input.allow, readOnly: input.readOnly ?? [] }, resourceAllow: input.resourceAllow ?? [] }] }).servers[0]!;
    const accepted = makeCatalog(next, tools, MCP_CONFIG.limits);
    if (accepted.rejected) return { error: "tools_rejected" as const, rejected: accepted.rejected, rejectedTools: accepted.rejectedTools, message: "部分所选工具的定义不受支持，未修改服务状态或工具选择。请根据 rejectedTools 调整选择后重试，无需重新填写凭据。" };
    this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", JSON.stringify(next), crypto.randomUUID(), id); return this.get(id);
  }
  disable(id: string, expected: string) {
    const server = this.parse(this.row(id, expected)), revision = crypto.randomUUID();
    if (id === "cua") server.access.revision = revision;
    this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", JSON.stringify({ ...server, enabled: false }), revision, id); return this.get(id);
  }
  remove(id: string, expected: string) { this.row(id, expected); this.sql.exec("DELETE FROM mcp_servers WHERE id=?", id); return { removed: id }; }
  async credentialPut(id: string, expected: string, headers: unknown, onCuaChanged?: () => void) {
    const server = this.parse(this.row(id, expected));
    if (server.credential.kind !== "managed" || !Check(Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 8192, pattern: "^[^\\r\\n]*$" })), headers) || !Object.keys(headers).length) throw new McpSetupError("invalid");
    if (server.transport.kind === "reverse-websocket" && (Object.keys(headers).length !== 1 || !/^Bearer [A-Za-z0-9._~-]{32,256}$/.test(headers.Authorization ?? ""))) throw new McpSetupError("invalid");
    try { validateManagedHeaderNames([...Object.keys(server.transport.headers), ...Object.keys(headers)]); } catch { throw new McpSetupError("invalid"); }
    const revision = crypto.randomUUID(), credential = { ...server.credential, revision }, secret = await this.vault.encrypt(JSON.stringify(headers), JSON.stringify([id, revision]));
    this.storage.transactionSync(() => { this.row(id, expected); this.sql.exec("UPDATE mcp_servers SET secret=?,config=?,revision=?,discovered=NULL WHERE id=?", secret, JSON.stringify({ ...server, credential, access: { ...server.access, revision }, enabled: false }), revision, id); if (id === "cua") onCuaChanged?.(); });
    return this.get(id);
  }
  async reverseRegistration(id: string, bearer: string) {
    const row = this.sql.exec<Pick<Row, "config" | "secret">>("SELECT config,secret FROM mcp_servers WHERE id=?", id).toArray()[0];
    if (!row?.secret || !MCP_CONFIG.enabled) return null;
    const server = this.parse(row);
    if (server.transport.kind !== "reverse-websocket" || server.credential.kind !== "managed") return null;
    const headers = JSON.parse(await this.vault.decrypt(row.secret, JSON.stringify([id, server.credential.revision])));
    return typeof headers.Authorization === "string" && secretsEqual(bearer, headers.Authorization) ? connectionDigest(server) : null;
  }
  async credentialHeaders(id: string, expectedDigest: string): Promise<Record<string, string>> {
    const row = this.row(id), server = this.parse(row);
    if (connectionDigest(server) !== expectedDigest) throw new McpSetupError("conflict");
    if (server.credential.kind !== "managed" || !row.secret) throw new McpSetupError("credentials_required");
    const value: unknown = JSON.parse(await this.vault.decrypt(row.secret, JSON.stringify([id, server.credential.revision])));
    if (!Check(Type.Record(Type.String(), Type.String()), value)) throw new McpSetupError("invalid");
    return value;
  }
}
