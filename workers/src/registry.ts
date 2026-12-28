import { DurableObject } from "cloudflare:workers";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Credential } from "@earendil-works/pi-ai";
import type { Env } from "./env";
import { isPrivilegedThread } from "./agency/policy";
import { ownerIds } from "./policy";
import { AlertStore, type AlertInput, type TurnReport } from "./alerts";
import { DEFAULT_TOOL_POLICY, normalizeToolPolicy, POLICY_SCOPES, TOOL_POLICY_CATALOG, TOOL_POLICY_CATEGORIES, toolPolicyRevision, type RawToolPolicyConfig, type ToolPolicyConfig, type ToolPolicySnapshot } from "./auth/tool-policy";
import { CloudflareGrant, type Change, type CloudflareInventory } from "./cloudflare/cloudflare";
import { CloudflareManagement } from "./cloudflare/cloudflare-management";
import { CUA_ANDROID_BASE_TOOLS, AndroidDeviceStore, arcServerConfig, arcServerId, arcSpaceFromServerId, normalizeAndroidSpace, virtualCuaServer, type AndroidDevicePutInput } from "./cua/android";
import { CuaDriverCatalogStore, emptyMergedCuaDriverCatalog, type CuaDriverCatalogBundle, type CuaDriverKind } from "./cua/driver-catalog";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { CuaNameInput } from "./cua/contracts";
import { CuaGrants } from "./cua/grants";
import { MCP_CONFIG, connectionDigest, isOAuthServer, publicOrigin, type McpConfig, type OAuthServer } from "./mcp/config";
import { AgentPeerStore, peerMcpConfigSnippet, type AgentPeerCreateInput, type AgentPeerUpdateInput } from "./mcp/peers";
import { DiscoverySchema, OAuthFailure, discover, exchange, oauthErrorCode, TokenRejected, type OAuthTokens } from "./mcp/oauth";
import { McpServerStore, type ServerSelectionInput, type ServerSetupInput } from "./mcp/servers";
import { MODEL_CREDENTIALS_SCHEMA, SqlCredentialStore, openModels, providerStatuses, selectionProblem, type CredentialLease, type ProviderStatus } from "./models";
import { CODEX_PROVIDER, accountCodexCatalog, fetchCatalog, refreshNeedsReauth, type RefreshFailure } from "./models/providers/codex";
import { CHATGPT_SCHEMA, ChatGPTAccounts, type ChatGPTView } from "./models/providers/codex/accounts";
import { GOOGLE_PROVIDER, GoogleCatalogError, GoogleCatalogSchema, fetchGoogleCatalog, googleModel, type GoogleCatalogEntry } from "./models/providers/google";
import { defaultOpsSettings, defaultSettings, effectiveSandboxLifecyclePolicy, effectiveSettings, normalizeStoredOpsSettings, opsSettingsRevision, OpsSettingsSchema, ModelSelectionSchema, settingsRevision, type ModelSelection, type OpsSettings, type OpsSettingsSnapshot, type Settings, type SettingsSnapshot } from "./settings";
import { notifyAdmin } from "./requests/live-hub";
import { R2TransferStore, type R2TransferDirection, type R2TransferIssueInput } from "./sandbox/r2-transfer";
import { TokenVault, randomSecret } from "./shared/crypto";
import { createDiagRecord } from "./shared/diagnostics";
import { sha256Bytes, sha256Hex } from "./shared/hash";
import { SKILLS_SCHEMA, SkillNameSchema, hasNpmLockFiles, parseSkill, type Skill, type SkillInput, type SkillRuntimeSnapshot, type SkillSummary } from "./skills";

type TokenRow = { server_id: string; account_id: string; revision: string; issuer: string; access_token: string; refresh_token: string | null; scope: string | null; expires_at: number | null; updated_at: number };
type LoginRow = { state: string; server_id: string; verifier: string; nonce_hash: string; created_at: number; expires_at: number };
type McpStatus = { server: string; enabled: boolean; credential: "none" | "static" | "oauth"; login: "ok" | "needed" | "error" | "unconfigured" };
const Pending = Type.Object({ verifier: Type.String(), config: Type.String(), discovery: DiscoverySchema }, { additionalProperties: false });
const identity = (server: OAuthServer, field: string) => JSON.stringify([server.id, server.credential.accountId, server.credential.revision, field]);
export type ModelView = { current: ModelSelection; subagent?: ModelSelection; background?: ModelSelection; revision: string; providers: ProviderStatus[]; codex: ChatGPTView };
type ModelStatus = (ModelSelection & { subagentModel?: ModelSelection; backgroundModel?: ModelSelection; codexLoggedIn: boolean }) | { unavailable: string };
type PutSettingsResult = { ok: true; current: SettingsSnapshot } | { ok: false; error: "conflict"; current: SettingsSnapshot } | { ok: false; error: "invalid_model"; reason: string };

export class RegistryDO extends DurableObject<Env> {
  private readonly alertStore = new AlertStore(this.ctx.storage);
  private readonly r2Transfers = new R2TransferStore(this.ctx.storage);
  private readonly vault = new TokenVault(this.env.OAUTH_STORE_KEY); private readonly mcpServers = new McpServerStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN);
  private readonly androidDevices = new AndroidDeviceStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN); private readonly cuaDriverCatalog = new CuaDriverCatalogStore(this.ctx.storage); private readonly cuaGrants = new CuaGrants(this.ctx.storage); private readonly agentPeers = new AgentPeerStore(this.ctx.storage); private readonly cloudflare = new CloudflareGrant(this.ctx.storage.sql, this.vault, this.env);
  private readonly cloudManager = new CloudflareManagement(this.ctx.storage.sql, scope => this.lock("cf:grant", async () => {
    if (!this.cloudflare.status().domain) throw new Error("device_cloudflare_denied");
    const s = await this.cloudflare.settings(); if (!this.cloudflare.status().scopes.includes(scope)) throw new Error("device_cloudflare_denied"); return s;
  }));
  private readonly locks = new Map<string, Promise<unknown>>(); private readonly access = new Map<string, Promise<string | undefined>>(); private readonly catalogCommands: (() => Promise<void>)[] = [];
  private alertDrain?: Promise<void>; private readonly mcpMigration: Promise<void>;
  private readonly credentials = new SqlCredentialStore(
    this.ctx.storage.sql, this.vault,
    (provider, failure, expectedUpdatedAt) => {
      const status = "status" in failure ? failure.status : undefined, oauthCode = "oauthCode" in failure ? failure.oauthCode : undefined, requestId = "requestId" in failure ? failure.requestId : undefined;
      const { record, dropped } = createDiagRecord({ event: "model_oauth_refresh_failed", subsystem: "model", code: oauthCode ?? failure.kind, ...(status !== undefined ? { status } : {}), detail: { provider, ...(oauthCode ? { oauthCode } : {}), ...(requestId ? { requestId } : {}) } });
      if (!dropped) this.ctx.waitUntil(this.env.REQUESTS.getByName("main").recordDiag(record).catch(() => {}));
      if (refreshNeedsReauth(failure) || status === 401 || status === 403) { this.alertStore.record({ kind: "model_auth", scope: provider, origin: "qq", episode: `${expectedUpdatedAt ?? 0}:${oauthCode ?? failure.kind}`, message: `${provider} 模型凭据刷新失败，请在管理面板检查模型登录与凭据。` }); this.notifyAlertChange(); this.ctx.waitUntil(this.opsTick().catch(() => {})); }
    },
    provider => { this.resolveAlert("model_auth", provider, "qq"); this.resolveAlert("model_auth", provider, "web"); },
  );
  private readonly chatgpt = new ChatGPTAccounts(this.ctx.storage.sql, this.vault, this.credentials, c => this.catalogOnAlarm(() => fetchCatalog(c)));
  private readonly models = openModels(this.env, this.chatgpt.store, undefined, () => ({ [GOOGLE_PROVIDER]: this.googleCatalog().map(googleModel) }));

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (server_id TEXT NOT NULL, account_id TEXT NOT NULL, revision TEXT NOT NULL, issuer TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT, scope TEXT, expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(server_id, account_id, revision));
      CREATE TABLE IF NOT EXISTS mcp_oauth_logins (state TEXT PRIMARY KEY, server_id TEXT NOT NULL, verifier TEXT NOT NULL, nonce_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS mcp_oauth_nonce ON mcp_oauth_logins(nonce_hash);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_catalogs (provider_id TEXT PRIMARY KEY, entries_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
      ${MODEL_CREDENTIALS_SCHEMA}; ${CHATGPT_SCHEMA} ${SKILLS_SCHEMA};`);
    ctx.storage.transactionSync(() => {
      if (this.mcpServers.initialize().purgedLegacyAndroid) this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id='android'; DELETE FROM mcp_oauth_logins WHERE server_id='android';");
      this.androidDevices.initialize(); this.cuaDriverCatalog.initialize(); this.cuaGrants.initialize(); this.agentPeers.initialize(); this.cloudflare.initialize(); this.cloudManager.initialize(); this.r2Transfers.initialize();
      this.ctx.storage.sql.exec("DROP TABLE IF EXISTS grants; DROP TABLE IF EXISTS agent_edges; DROP TABLE IF EXISTS agent_edge_audit; DROP TABLE IF EXISTS skill_runtime_grants; DROP TABLE IF EXISTS cua_device_grants; DELETE FROM settings WHERE key='persona';");
    });
    this.mcpMigration = ctx.blockConcurrencyWhile(async () => this.evictReverseBridges(await this.mcpServers.migrateLegacyExternalAccounts(this.env)));
  }
  private evictReverseBridges(digests: readonly string[]): void { const u = [...new Set(digests.filter(Boolean))]; if (u.length) this.ctx.waitUntil(Promise.allSettled(u.map(d => this.env.BRIDGE.getByName("mcp-reverse:" + d).reverseDisconnect()))); }
  private reverseDigest(id: string): string | undefined { try { const s = this.mcpServers.get(id).server; return s.transport.kind === "reverse-websocket" ? connectionDigest(s) : undefined; } catch { return undefined; } }
  cloudflareStart() { return this.cloudflare.start(); }
  cloudflareComplete(state: string, code: string) { return this.lock("cf:grant", async () => { const st = await this.cloudflare.complete(state, code); this.cloudManager.invalidate(); return st; }); }
  cloudflareInventory(kind: Static<typeof CloudflareInventory>["resource"], page?: number) { return this.cloudManager.inventory(kind, page); }
  cloudflarePropose(input: Change) { return this.cloudManager.propose(input); }
  cloudflareChanges() { return this.cloudManager.list(); }
  cloudflareReview(id: string, approve: boolean) { return this.cloudManager.review(id, approve); }
  cloudflareStatus() { return this.cloudflare.status(); }

  private depsHashFor(files: Record<string, string>, installNpmDeps: boolean) { return installNpmDeps ? sha256Hex((files["package.json"] ?? "") + "\0" + (files["package-lock.json"] ?? "")) : ""; }
  skillRuntimeList(scope: string) {
    return isPrivilegedThread(scope)
      ? this.skillsList().map(s => ({ skill: s.name, enabled: s.enabled, description: s.description, deps: hasNpmLockFiles(this.skillGet(s.name)?.files ?? {}) ? "npm" : null }))
      : [];
  }
  skillRuntimeSnapshot(scope: string): SkillRuntimeSnapshot {
    return { scope, grants: isPrivilegedThread(scope) ? this.skillsList().filter(s => s.enabled).map(s => ({ skill: s.name, revision: this.skillRevision(s.name) ?? "1" })) : [] };
  }
  skillRuntimeListForSnapshot(scope: string, snapshot: SkillRuntimeSnapshot) {
    if (!isPrivilegedThread(scope) || snapshot.scope !== scope) return [];
    const bySkill = new Map(snapshot.grants.map(g => [g.skill, g]));
    return this.skillsList().flatMap(s => { const snap = s.enabled ? bySkill.get(s.name) : undefined; if (!snap) return []; const live = this.skillRevision(s.name) ?? "1"; return snap.revision === live ? [{ skill: s.name, description: s.description }] : []; });
  }
  skillRuntimeResolve(scope: string, skillName: string, snapshot?: SkillRuntimeSnapshot) {
    if (!isPrivilegedThread(scope)) throw new Error("skill_denied");
    const skill = this.skillGet(skillName); if (!skill) throw new Error("skill_not_found");
    if (snapshot !== undefined && !skill.enabled) throw new Error("skill_denied");
    const skillRevision = this.skillRevision(skillName) ?? "1";
    if (snapshot) { const snap = snapshot.grants.find(g => g.skill === skillName); if (snapshot.scope !== scope || !snap || snap.revision !== skillRevision) throw new Error("skill_denied"); }
    const installNpmDeps = hasNpmLockFiles(skill.files);
    return { skill: skillName, revision: skillRevision, files: { "SKILL.md": skill.body, ...skill.files }, installNpmDeps, depsHash: this.depsHashFor(skill.files, installNpmDeps) };
  }
  skillRuntimeAdminOverview() { return this.skillsList().map(s => ({ skill: s.name, description: s.description, enabled: s.enabled, updatedAt: s.updatedAt, deps: hasNpmLockFiles(this.skillGet(s.name)?.files ?? {}) ? "npm" : null })); }

  mcpConfig(_scope?: string): McpConfig {
    const config = this.mcpServers.config(), desktop = config.servers.find(r => r.id === "cua" && r.enabled && r.transport.kind === "reverse-websocket"), android = config.enabled ? this.androidDevices.listEnabledSync() : { revision: "empty", devices: [] };
    config.cuaDesktop = Boolean(config.enabled && desktop);
    if (android.devices.length) { config.cuaAndroid = android; if (!desktop) { config.servers = config.servers.filter(r => r.id !== "cua"); config.servers.push(virtualCuaServer("android", this.env.PUBLIC_ORIGIN)); } }
    return config;
  }
  cuaDirectoryToolsJson(scope: string, _rev: string, digestValue: string) {
    if (!isPrivilegedThread(scope) || !MCP_CONFIG.enabled) return;
    return this.mcpServers.cuaDirectoryToolsJson(digestValue) ?? (this.androidDevices.listEnabledSync().devices.length > 0 ? JSON.stringify({ tools: CUA_ANDROID_BASE_TOOLS }) : undefined);
  }
  cuaDriverCatalogSave(kind: CuaDriverKind, spaceId: string, tools: readonly Tool[]) {
    return this.cuaDriverCatalog.save(kind, spaceId, tools, MCP_CONFIG.limits);
  }
  cuaDriverCatalogJson(scope: string): string | undefined {
    if (!isPrivilegedThread(scope) || !MCP_CONFIG.enabled) return;
    const config = this.mcpServers.config();
    if (!config.enabled) return;
    const desktop = config.servers.find(r => r.id === "cua" && r.enabled && r.transport.kind === "reverse-websocket");
    const enabledAndroid = this.androidDevices.listEnabledSync().devices.map(d => d.space);
    const bundle: CuaDriverCatalogBundle = {
      android: this.cuaDriverCatalog.merged("android", enabledAndroid),
      desktop: desktop ? this.cuaDriverCatalog.merged("desktop") : emptyMergedCuaDriverCatalog(),
    };
    return JSON.stringify(bundle);
  }
  cuaRevision() { return this.cuaGrants.revision(); }
  private async disconnectPeerWatch(id: string, reason: string): Promise<void> {
    await Promise.race([
      this.env.BRIDGE.getByName("peer-watch:" + id).peerWatchDisconnect(reason).catch(() => {}),
      new Promise<void>(resolve => setTimeout(resolve, 3_000)),
    ]);
  }
  async agentPeersList() {
    const peers = this.agentPeers.listWithWatchKeys();
    const pending = this.agentPeers.pendingCounts();
    const online = await Promise.all(
      peers.map(p => p.enabled && p.trust === "trusted"
        ? this.env.BRIDGE.getByName("peer-watch:" + p.id).peerWatchOnline(p.watchKey).catch(() => false)
        : Promise.resolve(false)),
    );
    return {
      peers: peers.map(({ watchKey: _watchKey, ...p }, i) => ({ ...p, online: online[i]!, pendingCount: pending[p.id] ?? 0 })),
      endpoint: publicOrigin(this.env.PUBLIC_ORIGIN) + "/mcp/peer",
    };
  }
  agentPeerCreate(input: AgentPeerCreateInput) {
    const endpoint = publicOrigin(this.env.PUBLIC_ORIGIN) + "/mcp/peer";
    const res = this.agentPeers.create(input);
    return { ...res, endpoint, config: peerMcpConfigSnippet(endpoint, res.token) };
  }
  async agentPeerUpdate(id: string, input: AgentPeerUpdateInput) {
    const endpoint = publicOrigin(this.env.PUBLIC_ORIGIN) + "/mcp/peer";
    const res = this.agentPeers.update(id, input);
    if (!res.peer.enabled || Boolean(res.token) || res.peer.trust !== "trusted") {
      await this.disconnectPeerWatch(id, "credentials_changed");
    }
    return { ...res, endpoint, ...(res.token ? { config: peerMcpConfigSnippet(endpoint, res.token) } : {}) };
  }
  async agentPeerDelete(id: string) {
    const res = this.agentPeers.delete(id);
    await this.disconnectPeerWatch(id, "deleted");
    return res;
  }
  agentPeerAuthenticate(token: string) {
    return this.agentPeers.authenticate(token);
  }
  agentPeerAuthenticateWatch(token: string) {
    return this.agentPeers.authenticateWatch(token);
  }
  agentPeerWatchCheck(peerId: string, watchKey: string, limit?: number) {
    return this.agentPeers.checkWatchAccess(peerId, watchKey, limit);
  }
  agentPeerInbox(peerId: string, limit?: number) {
    const messages = this.agentPeers.listInbox(peerId, { limit });
    const pendingCount = this.agentPeers.pendingCounts()[peerId] ?? 0;
    return { messages, pendingCount };
  }
  agentPeerAck(peerId: string, messageId: string) {
    return this.agentPeers.ackMessage(peerId, messageId);
  }
  async agentPeerSend(peerId: string, message: string, senderTurnId?: string) {
    const { peer, message: msg, watchKey } = this.agentPeers.enqueueMessage(peerId, message, senderTurnId);
    const pendingCount = this.agentPeers.pendingCounts()[peerId] ?? 1;
    const delivered = await this.env.BRIDGE.getByName("peer-watch:" + peerId).peerWatchNotify(msg, pendingCount, watchKey).catch(() => 0);
    return {
      ok: true as const,
      id: msg.id,
      peerId: peer.id,
      peerName: peer.name,
      delivered: delivered > 0,
      online: delivered > 0,
      pendingCount,
      createdAt: msg.createdAt,
    };
  }
  cuaAccessState(scope: string, _serverRevision: string, configDigest: string, space?: string): { current: boolean; deviceRevision?: string } {
    if (!MCP_CONFIG.enabled || !isPrivilegedThread(scope)) return { current: false };
    if (space?.startsWith("android:")) {
      const deviceRevision = this.androidDevices.enabledRevisionSync(space); if (!deviceRevision) return { current: false };
      return { current: true, deviceRevision };
    }
    const desktopOk = this.mcpServers.current("cua", configDigest);
    if (space === undefined ? (!desktopOk && !this.androidDevices.listEnabledSync().devices.length) : !desktopOk) return { current: false };
    return { current: true };
  }
  cuaAndroidList() { return this.androidDevices.list(s => this.oauthState(s)); }
  cuaAndroidGet(space: string) { return this.androidDevices.get(space, s => this.oauthState(s)); }
  cuaAndroidServer(space: string) { const d = this.androidDevices.listEnabledSync().devices.find(x => x.space === space); return d ? arcServerConfig(d, this.env.PUBLIC_ORIGIN) : undefined; }
  cuaAndroidPut(input: AndroidDevicePutInput) {
    const normalized = normalizeAndroidSpace(input.id);
    return this.lock("cua:android:" + (normalized ?? input.id), async () => {
      const prev = normalized ? await this.androidDevices.get(normalized, async () => "unconfigured") : undefined;
      const res = await this.androidDevices.put(input, s => this.oauthState(s));
      if (res.status === "ok" && prev && prev.revision !== res.device.revision) {
        this.cuaDriverCatalog.removeSpace("android", res.device.space);
      }
      return res;
    });
  }
  cuaAndroidRemove(space: string, expectedRevision: string) { return this.lock("cua:android:" + (normalizeAndroidSpace(space) ?? space), async () => { const res = this.androidDevices.remove(space, expectedRevision); if (res.status === "ok") { const n = normalizeAndroidSpace(space); if (n) this.cuaDriverCatalog.removeSpace("android", n); } return res; }); }
  async cuaAndroidOAuthStart(space: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const server = this.androidDevices.oauthServer(space); if (!server) return { ok: false, error: "not_found" };
    try { await discover(server); return { ok: true, url: (await this.loginLink(arcServerId(space))).url }; }
    catch (e) { const code = oauthErrorCode(e); return { ok: false, error: code === "oauth_network" ? "unavailable" : code === "unconfigured" ? "unconfigured" : "oauth_not_supported" }; }
  }
  cuaNames(ids: string[], desktopRevision?: string) { return this.cuaGrants.names(ids, desktopRevision); }
  cuaRename(input: CuaNameInput, verifiedRevision: string) { return this.cuaGrants.rename(input, verifiedRevision); }
  cuaSetup(token: string) { return this.lock("cua:setup", async () => { const prev = this.reverseDigest("cua"), res = await this.mcpServers.setupCua(token, () => { this.cuaGrants.purgeDesktopOnCredentialChange(); this.cuaDriverCatalog.purgeKind("desktop"); }); if (prev && this.reverseDigest("cua") !== prev) this.evictReverseBridges([prev]); return res; }); }
  cuaSetupState() { return this.mcpServers.cuaSetupState(); }
  cuaPendingSetup() { return this.mcpServers.cuaSetupState() === "pending" ? this.mcpServers.get("cua") : null; }
  cuaFinishSetup(expected: string, tools: Parameters<McpServerStore["finishCuaSetup"]>[1]) { return this.mcpServers.finishCuaSetup(expected, tools); }
  mcpServersList() { return this.mcpServers.list(); }
  mcpServerGet(id: string) { return this.mcpServers.get(id); }
  mcpServerCurrent(id: string, d: string) { return this.mcpServers.current(id, d); }
  mcpServerPut(input: ServerSetupInput, expected: string) {
    return this.ctx.storage.transactionSync(() => {
      const prev = expected === "absent" ? undefined : this.reverseDigest(input.id), res = this.mcpServers.put(input, expected);
      if (input.id === "cua") { this.cuaGrants.purgeDesktopOnCredentialChange(); this.cuaDriverCatalog.purgeKind("desktop"); }
      if (prev && this.reverseDigest(input.id) !== prev) this.evictReverseBridges([prev]);
      return res;
    });
  }
  mcpServerProbe(id: string, expected: string, tools: unknown) { return this.mcpServers.recordProbe(id, expected, tools); }
  mcpServerActivate(id: string, expected: string, input: ServerSelectionInput) {
    return this.ctx.storage.transactionSync(() => this.mcpServers.activate(id, expected, input));
  }
  mcpServerDisable(id: string, expected: string) {
    return this.ctx.storage.transactionSync(() => this.mcpServers.disable(id, expected));
  }
  mcpServerRemove(id: string, expected: string) {
    return this.ctx.storage.transactionSync(() => {
      const prev = this.reverseDigest(id), res = this.mcpServers.remove(id, expected);
      if (id === "cua") this.cuaDriverCatalog.purgeKind("desktop");
      this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", id);
      this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", id);
      if (id === "cua") this.cuaGrants.purgeDesktopOnCredentialChange();
      if (prev) this.evictReverseBridges([prev]);
      return res;
    });
  }
  async mcpCredentialPut(id: string, expected: string, headers: unknown) { const prev = this.reverseDigest(id), res = await this.mcpServers.credentialPut(id, expected, headers, () => { this.cuaGrants.purgeDesktopOnCredentialChange(); this.cuaDriverCatalog.purgeKind("desktop"); }); if (prev && this.reverseDigest(id) !== prev) this.evictReverseBridges([prev]); return res; }
  mcpReverseRegistration(id: string, bearer: string) { return this.mcpServers.reverseRegistration(id, bearer); }
  mcpCredentialHeaders(id: string, d: string) { const a = arcSpaceFromServerId(id); return a ? this.androidDevices.credentialHeaders(a, d) : this.mcpServers.credentialHeaders(id, d); }

  skillsList(): SkillSummary[] { return this.ctx.storage.sql.exec<{ name: string; description: string; files_json: string; enabled: number; updated_at: number }>("SELECT name,description,files_json,enabled,updated_at FROM skills ORDER BY name").toArray().map(r => ({ name: r.name, description: r.description, enabled: r.enabled === 1, updatedAt: r.updated_at, files: Object.keys(JSON.parse(r.files_json)) })); }
  skillGet(name: string): Skill | undefined { const r = this.ctx.storage.sql.exec<{ name: string; description: string; body: string; files_json: string; enabled: number; updated_at: number }>("SELECT * FROM skills WHERE name=?", name).toArray()[0]; return r && { name: r.name, description: r.description, body: r.body, files: JSON.parse(r.files_json), enabled: r.enabled === 1, updatedAt: r.updated_at }; }
  skillPut(skill: SkillInput): SkillSummary {
    const files = skill.files === undefined ? null : JSON.stringify(skill.files), now = Date.now();
    this.ctx.storage.sql.exec(`INSERT INTO skills (name,description,body,files_json,updated_at) VALUES (?,?,?,COALESCE(?,'{}'),?) ON CONFLICT(name) DO UPDATE SET description=excluded.description,body=excluded.body,files_json=COALESCE(?,files_json),updated_at=excluded.updated_at`, skill.name, skill.description, skill.body, files, now, files);
    this.bumpSkillRevision(skill.name); return this.skillsList().find(s => s.name === skill.name)!;
  }
  async skillDelete(name: string): Promise<boolean> {
    const removed = this.ctx.storage.sql.exec("DELETE FROM skills WHERE name=? RETURNING name", name).toArray().length > 0;
    if (removed) { this.bumpSkillRevision(name); if (Check(SkillNameSchema, name)) await this.env.SANDBOX.getByName("skill-state:" + name).skillStateClear(name); }
    return removed;
  }
  skillSetEnabled(name: string, enabled: boolean): boolean { const c = this.ctx.storage.sql.exec("UPDATE skills SET enabled=?,updated_at=? WHERE name=? RETURNING name", enabled ? 1 : 0, Date.now(), name).toArray().length > 0; if (c) this.bumpSkillRevision(name); return c; }
  async skillsDigest(): Promise<string> { return sha256Hex(JSON.stringify(this.ctx.storage.sql.exec<{ name: string; description: string }>("SELECT name,description FROM skills WHERE enabled=1 ORDER BY name").toArray().map(r => [r.name, r.description]))).slice(0, 16); }
  skillRevision(name: string): string | undefined { const s = this.skillGet(name); return s ? (this.ctx.storage.sql.exec<{ revision: string }>("SELECT revision FROM settings WHERE key=?", `skill:${name}`).toArray()[0]?.revision ?? sha256Hex(JSON.stringify(s))) : undefined; }
  skillPublish(input: SkillInput, expected: string) {
    const checked = parseSkill(input.name, input.body, input.files), current = this.skillGet(input.name), revision = this.skillRevision(input.name);
    if (expected === "absent" ? current !== undefined : revision !== expected) return { ok: false, conflict: current ? { skill: current, revision } : null };
    return { ok: true, value: { ...this.skillPut(checked), revision: this.skillRevision(input.name) } };
  }
  private bumpSkillRevision(name: string): void { this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES (?,'',?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at", `skill:${name}`, crypto.randomUUID(), Date.now()); }
  opsSettings(): OpsSettingsSnapshot {
    const row = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>("SELECT value,updated_at FROM settings WHERE key='ops'").toArray()[0];
    const raw: unknown = row ? normalizeStoredOpsSettings(JSON.parse(row.value)) : defaultOpsSettings(this.env);
    if (!Check(OpsSettingsSchema, raw)) throw new Error("invalid_stored_ops_settings");
    const value: OpsSettings = { ...raw, sandbox: effectiveSandboxLifecyclePolicy(raw, this.env) };
    return { value, revision: opsSettingsRevision(value), updatedAt: row?.updated_at ?? null };
  }
  putOpsSettings(value: OpsSettings, expected: string) {
    if (!Check(OpsSettingsSchema, value)) throw new Error("invalid_ops_settings");
    const current = this.opsSettings(); if (current.revision !== expected) return { ok: false, current };
    const next: OpsSettings = { ...value, sandbox: effectiveSandboxLifecyclePolicy(value, this.env) };
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES ('ops',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", JSON.stringify(next), opsSettingsRevision(next), Date.now());
    return { ok: true, current: this.opsSettings() };
  }
  private notifyAlertChange(): void { notifyAdmin(this.env, this.ctx, { topics: ["alert", "health"] }); }
  alerts(limit = 100, before?: Parameters<AlertStore["list"]>[1]) { return this.alertStore.list(limit, before); }
  activeAlerts(limit = 50) { return this.alertStore.active(limit); }
  activeAlertCount() { return this.alertStore.activeCount(); }
  unackedAlertCount() { return this.alertStore.unackedCount(); }
  ackAlert(id: string) { const res = this.alertStore.ack(id); if (res) this.notifyAlertChange(); return res; }
  resolveAlertById(id: string) { const res = this.alertStore.resolveById(id); if (res) this.notifyAlertChange(); return res; }
  recordAlert(input: AlertInput) { const res = this.alertStore.record(input); this.notifyAlertChange(); return res; }
  resolveAlert(kind: AlertInput["kind"], scope: string, origin: AlertInput["origin"], options?: { notifyRecovery?: boolean; episode?: string; summary?: string }) {
    this.alertStore.close(kind, scope, origin);
    this.notifyAlertChange();
    if (options?.notifyRecovery && options.summary) { this.alertStore.recordRecoveryNotice({ kind, scope, origin, episode: options.episode ?? `recovered:${Date.now()}`, message: options.summary }); this.ctx.waitUntil(this.opsTick().catch(() => {})); }
  }
  recordTurn(input: TurnReport): void { this.alertStore.recordTurn(input); }
  r2TransferIssue(input: R2TransferIssueInput) { return this.r2Transfers.issue(input); }
  r2TransferInspect(token: string, direction: R2TransferDirection) { return this.r2Transfers.inspect(token, direction); }
  r2TransferClaim(token: string, direction: R2TransferDirection) { return this.r2Transfers.claim(token, direction); }
  r2TransferFinishUpload(token: string, outcome: "consumed" | "release") { this.r2Transfers.finishUpload(token, outcome); }
  opsTick(): Promise<void> { this.r2Transfers.purgeExpired(); if (this.alertDrain) return this.alertDrain; const d = this.drainAlerts(); this.alertDrain = d; return d.finally(() => { if (this.alertDrain === d) this.alertDrain = undefined; }); }
  private async drainAlerts(): Promise<void> {
    const owner = ownerIds(this.env)[0]; if (!owner) return;
    const settings = this.opsSettings().value, bridge = this.env.BRIDGE.getByName("napcat"), pending = this.alertStore.pending(settings);
    if (!settings.alertOwner || !pending.length || !(await bridge.status()).connected) return;
    for (const row of pending) {
      if (!this.alertStore.pending(this.opsSettings().value).some(c => c.id === row.id)) continue;
      const id = this.alertStore.claim(row.id), prefix = row.status.startsWith("notice_") ? "[恢复通知] " : "[运行告警] ";
      try { this.alertStore.settle(row.id, (await bridge.systemDeliver({ id, operationAt: row.createdAt, runId: id, target: { kind: "private", userId: owner }, purpose: "owner_alert", text: `${prefix}${row.message}` })).state); }
      catch { this.alertStore.settle(row.id, "queued"); }
    }
  }
  settings(): SettingsSnapshot {
    const row = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>("SELECT value,updated_at FROM settings WHERE key='runtime'").toArray()[0];
    const defaults = defaultSettings(this.env), overrides: Settings | null = row ? { model: defaults.model, ...JSON.parse(row.value) } : null, value = effectiveSettings(this.env, overrides);
    return { value, revision: settingsRevision(value), defaults, overrides, updatedAt: row?.updated_at ?? null };
  }
  toolPolicy(): ToolPolicySnapshot {
    const row = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>("SELECT value,updated_at FROM settings WHERE key='tool_policy'").toArray()[0];
    const value = row ? normalizeToolPolicy(JSON.parse(row.value) as RawToolPolicyConfig) : DEFAULT_TOOL_POLICY;
    return { value, defaults: DEFAULT_TOOL_POLICY, revision: toolPolicyRevision(value), updatedAt: row?.updated_at ?? null, scopes: POLICY_SCOPES, categories: TOOL_POLICY_CATEGORIES, catalog: TOOL_POLICY_CATALOG };
  }
  putToolPolicy(value: ToolPolicyConfig, expectedRevision: string): Promise<{ ok: true; current: ToolPolicySnapshot } | { ok: false; error: "conflict"; current: ToolPolicySnapshot }> {
    return this.lock("settings:tool_policy", async () => {
      const current = this.toolPolicy();
      if (current.revision !== expectedRevision) return { ok: false as const, error: "conflict" as const, current };
      const next = normalizeToolPolicy(value);
      this.ctx.storage.sql.exec("INSERT INTO settings (key,value,revision,updated_at) VALUES ('tool_policy',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", JSON.stringify(next), toolPolicyRevision(next), Date.now());
      return { ok: true as const, current: this.toolPolicy() };
    });
  }
  private async checkModelSelection(providers: ProviderStatus[], selection: ModelSelection): Promise<string | undefined> {
    if (!Check(ModelSelectionSchema, selection)) return "invalid_format";
    const codex = selection.provider === CODEX_PROVIDER ? this.chatgpt.view() : undefined;
    return selectionProblem(providers, selection) ?? (codex?.needsReauth ? "reauth_required" : codex?.status === "refresh_failed" ? "refresh_failed" : undefined);
  }
  async validateModel(selection: ModelSelection): Promise<{ ok: true } | { ok: false; reason: string }> { const p = await this.checkModelSelection(await this.providers(), selection); return p ? { ok: false, reason: `${selection.provider}/${selection.id}: ${p}` } : { ok: true }; }
  putSettings(value: Settings, expectedRevision: string): Promise<PutSettingsResult> {
    return this.lock("settings:model", async () => {
      const before = this.settings().value; let providers: ProviderStatus[] | undefined;
      for (const [next, prev] of [[value.model, before.model], [value.subagentModel, before.subagentModel], [value.backgroundModel, before.backgroundModel]] as const) {
        if (next && (!prev || next.provider !== prev.provider || next.id !== prev.id)) { providers ??= await this.providers(); const reason = await this.checkModelSelection(providers, next); if (reason) return { ok: false, error: "invalid_model" as const, reason }; }
      }
      const current = this.settings(); if (current.revision !== expectedRevision) return { ok: false, error: "conflict" as const, current };
      this.ctx.storage.sql.exec("INSERT INTO settings (key,value,revision,updated_at) VALUES ('runtime',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", JSON.stringify(value), settingsRevision(value), Date.now());
      return { ok: true, current: this.settings() };
    });
  }
  updateModels(patch: { model?: ModelSelection; subagentModel?: ModelSelection | null; backgroundModel?: ModelSelection | null; replyGuard?: boolean }): Promise<{ ok: true; current: SettingsSnapshot } | { ok: false; error: "invalid_model"; reason: string }> {
    return this.lock("settings:model", async () => {
      const toCheck = [patch.model, patch.subagentModel, patch.backgroundModel].filter((m): m is ModelSelection => !!m);
      if (toCheck.length) { const providers = await this.providers(); for (const m of toCheck) { const reason = await this.checkModelSelection(providers, m); if (reason) return { ok: false, error: "invalid_model" as const, reason: `${m.provider}/${m.id}: ${reason}` }; } }
      const { subagentModel: curSub, backgroundModel: curBg, replyGuard: curGuard, ...rest } = this.settings().value;
      const nextSub = patch.subagentModel === undefined ? curSub : patch.subagentModel ?? undefined, nextBg = patch.backgroundModel === undefined ? curBg : patch.backgroundModel ?? undefined, nextGuard = patch.replyGuard === undefined ? curGuard : patch.replyGuard;
      const next: Settings = { ...rest, model: patch.model ?? rest.model, ...(nextSub ? { subagentModel: nextSub } : {}), ...(nextBg ? { backgroundModel: nextBg } : {}), ...(nextGuard !== undefined ? { replyGuard: nextGuard } : {}) };
      this.ctx.storage.sql.exec("INSERT INTO settings (key,value,revision,updated_at) VALUES ('runtime',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", JSON.stringify(next), settingsRevision(next), Date.now());
      return { ok: true, current: this.settings() };
    });
  }
  private async providers(): Promise<ProviderStatus[]> { return (await providerStatuses(this.models)).map(s => s.id === CODEX_PROVIDER && !this.vault.configured ? { ...s, reason: "unconfigured" } : s); }
  async codexCatalog() { return accountCodexCatalog(await this.chatgpt.store.read(CODEX_PROVIDER)); }
  googleCatalog(): GoogleCatalogEntry[] {
    const raw = this.ctx.storage.sql.exec<{ entries_json: string }>("SELECT entries_json FROM provider_catalogs WHERE provider_id = ?", GOOGLE_PROVIDER).toArray()[0]?.entries_json;
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return Check(GoogleCatalogSchema, parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  googleRefreshCatalog(): Promise<void> {
    return this.lock("catalog:google", async () => {
      const stored = this.vault.configured ? await this.chatgpt.store.read(GOOGLE_PROVIDER).catch(() => undefined) : undefined;
      const storedKey = stored?.type === "api_key" && typeof stored.key === "string" && stored.key.trim() ? stored.key.trim() : undefined;
      const apiKey = storedKey ?? this.env.GEMINI_API_KEY?.trim();
      if (!apiKey) throw new GoogleCatalogError("missing_gemini_key");
      const entries = await fetchGoogleCatalog(apiKey);
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO provider_catalogs (provider_id, entries_json, updated_at) VALUES (?, ?, ?)", GOOGLE_PROVIDER, JSON.stringify(entries), Date.now());
    });
  }
  async executionSettings() {
    const { overrides, value } = this.settings(), catalog = this.codexCatalog();
    const needsCodex = value.model.provider === CODEX_PROVIDER || value.subagentModel?.provider === CODEX_PROVIDER || value.backgroundModel?.provider === CODEX_PROVIDER;
    return { overrides, catalog: await (needsCodex ? catalog : catalog.catch(() => [])), googleCatalog: this.googleCatalog() };
  }
  async modelView(): Promise<ModelView> { const s = this.settings(); return { current: s.value.model, ...(s.value.subagentModel ? { subagent: s.value.subagentModel } : {}), ...(s.value.backgroundModel ? { background: s.value.backgroundModel } : {}), revision: s.revision, providers: await this.providers(), codex: this.chatgpt.view() }; }
  async modelStatus(): Promise<ModelStatus> {
    const v = await this.modelView(), p = selectionProblem(v.providers, v.current) ?? (v.current.provider === CODEX_PROVIDER && v.codex.status !== "ready" ? v.codex.status : undefined);
    return p ? { unavailable: `${v.current.provider}/${v.current.id}: ${p}` } : { ...v.current, ...(v.subagent ? { subagentModel: v.subagent } : {}), ...(v.background ? { backgroundModel: v.background } : {}), codexLoggedIn: v.codex.loggedIn };
  }
  credentialRead(id: string) { return this.chatgpt.store.read(id); }
  credentialList() { return this.chatgpt.store.list(); }
  credentialDelete(id: string) { return this.chatgpt.store.delete(id); }
  credentialAcquire(id: string): Promise<CredentialLease> { return this.chatgpt.acquire(id); }
  credentialSettle(id: string, lease: string, exp: number | null, next?: Credential, fail?: RefreshFailure) { return this.chatgpt.settle(id, lease, exp, next, fail); }
  private async catalogOnAlarm<T>(op: () => Promise<T>): Promise<T> { const r = Promise.withResolvers<T>(); this.catalogCommands.push(async () => { try { r.resolve(await op()); } catch (e) { r.reject(e); } }); await this.ctx.storage.setAlarm(Date.now()); return r.promise; }
  override async alarm(): Promise<void> { for (const cmd of this.catalogCommands.splice(0)) await cmd(); }
  codexLoginStart(accountId?: string) { return this.chatgpt.start(accountId); }
  codexLoginBegin(ticket: string, port: number) { return this.chatgpt.begin(ticket, port); }
  async codexLoginComplete(ticket: string, callbackUrl: string, tokens: unknown) { const r = await this.chatgpt.complete(ticket, callbackUrl, tokens); this.resolveAlert("model_auth", CODEX_PROVIDER, "qq"); this.resolveAlert("model_auth", CODEX_PROVIDER, "web"); return r; }
  codexLogout() { return this.chatgpt.logout(); }
  async codexSelect(accountId: string) { const r = await this.chatgpt.select(accountId); this.resolveAlert("model_auth", CODEX_PROVIDER, "qq"); this.resolveAlert("model_auth", CODEX_PROVIDER, "web"); return r; }
  codexRefreshCatalog() { return this.chatgpt.refreshCatalog(); }

  private server(id: string): OAuthServer {
    const android = arcSpaceFromServerId(id);
    if (android) { const s = MCP_CONFIG.enabled ? this.androidDevices.oauthServer(android) : undefined; if (!s) throw new OAuthFailure("server_unavailable"); return s; }
    const s = this.mcpServers.config().servers.find(x => x.id === id);
    if (!MCP_CONFIG.enabled || !s || !isOAuthServer(s)) throw new OAuthFailure("server_unavailable");
    return s;
  }
  private async oauthState(server: OAuthServer): Promise<"ok" | "needed" | "error" | "unconfigured"> {
    if (!this.vault.configured) return "unconfigured";
    const row = this.row(server); let state: "ok" | "needed" | "error" = await this.ctx.storage.get(`oauth_error:${server.id}`) ? "error" : !row || (row.expires_at !== null && row.expires_at <= Date.now() && !row.refresh_token) ? "needed" : "ok";
    if (row) try { await this.vault.decrypt(row.access_token, identity(server, "access")); } catch { state = "error"; }
    return state;
  }
  private lock<T>(id: string, work: () => Promise<T>): Promise<T> { const run = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(work); this.locks.set(id, run); const rel = () => { if (this.locks.get(id) === run) this.locks.delete(id); }; void run.then(rel, rel); return run; }
  private row(s: OAuthServer) { return this.ctx.storage.sql.exec<TokenRow>("SELECT * FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?", s.id, s.credential.accountId, s.credential.revision).toArray()[0]; }
  private deleteToken(s: OAuthServer) { this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?", s.id, s.credential.accountId, s.credential.revision); }
  private async save(server: OAuthServer, issuer: string, tokens: OAuthTokens, previous?: { refresh?: string; scope: string | null }): Promise<string> {
    const refresh = tokens.refresh_token ?? previous?.refresh, access = await this.vault.encrypt(tokens.access_token, identity(server, "access")), encRefresh = refresh ? await this.vault.encrypt(refresh, identity(server, "refresh")) : null;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO mcp_oauth_tokens VALUES (?,?,?,?,?,?,?,?,?)", server.id, server.credential.accountId, server.credential.revision, issuer, access, encRefresh, tokens.scope ?? previous?.scope ?? null, tokens.expires_in === undefined ? null : Date.now() + tokens.expires_in * 1000, Date.now());
    await this.ctx.storage.delete(`oauth_error:${server.id}`); return tokens.access_token;
  }
  async accessToken(serverId: string, rejectedToken?: string, expectedDigest?: string): Promise<string | undefined> {
    const server = this.server(serverId);
    if (expectedDigest && connectionDigest(server) !== expectedDigest) throw new OAuthFailure("server_unavailable");
    if (!this.vault.configured) return undefined;
    const key = JSON.stringify([serverId, server.credential.revision, rejectedToken ?? null]), existing = this.access.get(key); if (existing) return existing;
    const run = this.lock(serverId, async () => {
      const row = this.row(server); if (!row) throw new OAuthFailure("auth_required");
      const token = await this.vault.decrypt(row.access_token, identity(server, "access"));
      if (rejectedToken !== undefined && token !== rejectedToken) return token;
      if (rejectedToken === undefined && (row.expires_at === null || row.expires_at > Date.now() + 60_000)) return token;
      if (!row.refresh_token) { if (rejectedToken === undefined && row.expires_at !== null && row.expires_at > Date.now()) return token; if (rejectedToken !== undefined) { this.deleteToken(server); await this.ctx.storage.put(`oauth_error:${serverId}`, "access_rejected"); } throw new OAuthFailure("auth_required"); }
      try { const refresh = await this.vault.decrypt(row.refresh_token, identity(server, "refresh")), discovery = await discover(server, row.issuer); return await this.save(server, row.issuer, await exchange(server, discovery, { grant_type: "refresh_token", refresh_token: refresh }), { refresh, scope: row.scope }); }
      catch (error) { if (error instanceof TokenRejected) { this.deleteToken(server); await this.ctx.storage.put(`oauth_error:${serverId}`, "refresh_failed"); throw new OAuthFailure("auth_required"); } throw error instanceof OAuthFailure ? error : new OAuthFailure("oauth_token"); }
    });
    this.access.set(key, run); try { return await run; } finally { if (this.access.get(key) === run) this.access.delete(key); }
  }
  async loginLink(serverId: string): Promise<{ url: string }> {
    const server = this.server(serverId); if (!this.vault.configured) throw new OAuthFailure("unconfigured");
    const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
    return this.lock(server.id, async () => {
      const nonce = randomSecret(), state = randomSecret(), now = Date.now();
      this.ctx.storage.transactionSync(() => { this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE expires_at<=? OR server_id=?", now, server.id); this.ctx.storage.sql.exec("INSERT INTO mcp_oauth_logins VALUES (?,?,?,?,?,?)", state, server.id, "", sha256Hex(nonce), now, now + 600_000); });
      return { url: `${origin}/mcp/oauth/start?nonce=${encodeURIComponent(nonce)}` };
    });
  }
  async startLogin(nonce: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw new OAuthFailure("invalid_state");
    const row = this.ctx.storage.sql.exec<LoginRow>("UPDATE mcp_oauth_logins SET nonce_hash='' WHERE nonce_hash=? AND expires_at>? RETURNING *", sha256Hex(nonce), Date.now()).toArray()[0];
    if (!row) throw new OAuthFailure("invalid_state");
    return this.lock(row.server_id, async () => {
      try {
        const server = this.server(row.server_id), discovery = await discover(server), verifier = randomSecret(), saved = await this.vault.encrypt(JSON.stringify({ verifier, config: JSON.stringify(server), discovery }), `login:${row.state}`);
        if (!this.ctx.storage.sql.exec("UPDATE mcp_oauth_logins SET verifier=? WHERE state=? AND expires_at>? RETURNING state", saved, row.state, Date.now()).toArray().length) throw new OAuthFailure("invalid_state");
        const url = new URL(discovery.authorization);
        for (const [k, v] of Object.entries({ response_type: "code", client_id: server.credential.clientMetadataUrl, redirect_uri: `${publicOrigin(this.env.PUBLIC_ORIGIN)}/mcp/oauth/callback`, state: row.state, code_challenge: sha256Bytes(verifier).toString("base64url"), code_challenge_method: "S256", resource: discovery.resource, ...(server.credential.scope ? { scope: server.credential.scope } : {}) })) url.searchParams.set(k, v);
        return url.href;
      } catch (e) { this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE state=?", row.state); throw e instanceof OAuthFailure ? e : new OAuthFailure("oauth_metadata"); }
    });
  }
  async completeLogin(state: string, code: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new OAuthFailure("invalid_state");
    const pending = this.ctx.storage.sql.exec<LoginRow>("SELECT * FROM mcp_oauth_logins WHERE state=?", state).toArray()[0]; if (!pending) throw new OAuthFailure("invalid_state");
    return this.lock(pending.server_id, async () => {
      const row = this.ctx.storage.sql.exec<LoginRow>("DELETE FROM mcp_oauth_logins WHERE state=? RETURNING *", state).toArray()[0];
      if (!row || row.expires_at <= Date.now() || !row.verifier || row.nonce_hash || !code || code.length > 8192) throw new OAuthFailure("invalid_state");
      try {
        const server = this.server(row.server_id), saved: unknown = JSON.parse(await this.vault.decrypt(row.verifier, `login:${state}`));
        if (!Check(Pending, saved) || saved.config !== JSON.stringify(server)) throw new OAuthFailure("invalid_state");
        await this.save(server, saved.discovery.issuer, await exchange(server, saved.discovery, { grant_type: "authorization_code", code, code_verifier: saved.verifier, redirect_uri: `${publicOrigin(this.env.PUBLIC_ORIGIN)}/mcp/oauth/callback` }));
        return server.id;
      } catch (e) { throw e instanceof OAuthFailure ? e : new OAuthFailure("oauth_token"); }
    });
  }
  async logout(serverId: string): Promise<void> { const s = this.server(serverId); await this.lock(s.id, async () => { this.deleteToken(s); this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", s.id); await this.ctx.storage.delete(`oauth_error:${serverId}`); }); }
  async status(): Promise<McpStatus[]> {
    return Promise.all(this.mcpServers.config().servers.map(async s => ({
      server: s.id, enabled: MCP_CONFIG.enabled && s.enabled, credential: s.credential.kind === "managed" ? "static" : s.credential.kind,
      login: isOAuthServer(s) ? await this.oauthState(s) : s.credential.kind === "managed" ? (this.mcpServers.get(s.id).credentialSet ? "ok" : "needed") : "ok",
    })));
  }
}
