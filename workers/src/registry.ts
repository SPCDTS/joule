import { DurableObject } from "cloudflare:workers";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import type { Credential } from "@earendil-works/pi-ai";
import type { Env } from "./env";
import { AlertStore, type AlertInput, type TurnReport } from "./alerts";
import { GrantStore, digest, type GrantAccess } from "./auth/grants";
import { CloudflareGrant, type Change, type CloudflareInventory } from "./cloudflare/cloudflare";
import { CloudflareManagement } from "./cloudflare/cloudflare-management";
import { EDGE_SCHEMA, EdgeStore } from "./communication/edges";
import { CUA_ANDROID_BASE_TOOLS, AndroidDeviceStore, arcServerConfig, arcServerId, arcSpaceFromServerId, normalizeAndroidSpace, virtualCuaServer, type AndroidDevicePutInput } from "./cua/android";
import type { CuaCapsInput, CuaDeviceGrantInput, CuaGrantInput, CuaNameInput } from "./cua/contracts";
import { CuaGrants } from "./cua/grants";
import { MCP_CONFIG, connectionDigest, isOAuthServer, publicOrigin, type McpConfig, type OAuthServer } from "./mcp/config";
import { DiscoverySchema, OAuthFailure, discover, exchange, oauthErrorCode, TokenRejected, type OAuthTokens } from "./mcp/oauth";
import { McpServerStore, type ServerSelectionInput, type ServerSetupInput } from "./mcp/servers";
import { MODEL_CREDENTIALS_SCHEMA, SqlCredentialStore, openModels, providerStatuses, selectionProblem, usesDynamicCatalog, type CredentialLease, type ProviderStatus } from "./models";
import { CODEX_PROVIDER, accountCodexCatalog, fetchCatalog, refreshNeedsReauth, type RefreshFailure } from "./models/providers/codex";
import { CHATGPT_SCHEMA, ChatGPTAccounts, type ChatGPTView } from "./models/providers/codex/accounts";
import { ownerIds } from "./policy";
import { defaultOpsSettings, defaultSettings, effectiveSettings, opsSettingsRevision, OpsSettingsSchema, ModelSelectionSchema, settingsRevision, type ModelSelection, type OpsSettings, type OpsSettingsSnapshot, type Settings, type SettingsSnapshot } from "./settings";
import { notifyAdmin } from "./requests/live-hub";
import { TokenVault, randomSecret } from "./shared/crypto";
import { createDiagRecord } from "./shared/diagnostics";
import { sha256Bytes, sha256Hex } from "./shared/hash";
import { SKILL_RUNTIME_GRANT_SCHEMA, SkillGrantStore, SkillNameSchema, hasNpmLockFiles, type SkillRuntimeSnapshot } from "./skill-runtime/grants";
import { SKILLS_SCHEMA, parseSkill, type Skill, type SkillInput, type SkillSummary } from "./skills";

type TokenRow = { server_id: string; account_id: string; revision: string; issuer: string; access_token: string; refresh_token: string | null; scope: string | null; expires_at: number | null; updated_at: number };
type LoginRow = { state: string; server_id: string; verifier: string; nonce_hash: string; created_at: number; expires_at: number };
type McpStatus = { server: string; enabled: boolean; credential: "none" | "static" | "oauth"; login: "ok" | "needed" | "error" | "unconfigured" };
const Pending = Type.Object({ verifier: Type.String(), config: Type.String(), discovery: DiscoverySchema }, { additionalProperties: false });
const identity = (server: OAuthServer, field: string) => JSON.stringify([server.id, server.credential.accountId, server.credential.revision, field]);
export type ModelView = { current: ModelSelection; subagent?: ModelSelection; background?: ModelSelection; revision: string; providers: ProviderStatus[]; codex: ChatGPTView };
type ModelStatus = (ModelSelection & { subagentModel?: ModelSelection; backgroundModel?: ModelSelection; codexLoggedIn: boolean }) | { unavailable: string };
type PutSettingsResult = { ok: true; current: SettingsSnapshot } | { ok: false; error: "conflict"; current: SettingsSnapshot } | { ok: false; error: "invalid_model"; reason: string };

export class RegistryDO extends DurableObject<Env> {
  private readonly edges = new EdgeStore(this.ctx.storage, this.env.AGENT_COMMUNICATION_EDGES); private readonly grantStore = new GrantStore(this.ctx.storage, this.env); private readonly alertStore = new AlertStore(this.ctx.storage);
  private readonly vault = new TokenVault(this.env.OAUTH_STORE_KEY); private readonly skillGrants = new SkillGrantStore(this.ctx.storage.sql); private readonly mcpServers = new McpServerStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN);
  private readonly androidDevices = new AndroidDeviceStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN); private readonly cuaGrants = new CuaGrants(this.ctx.storage); private readonly cloudflare = new CloudflareGrant(this.ctx.storage.sql, this.vault, this.env);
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
  private readonly models = openModels(this.env, this.chatgpt.store);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      ${SKILL_RUNTIME_GRANT_SCHEMA} ${EDGE_SCHEMA}
      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (server_id TEXT NOT NULL, account_id TEXT NOT NULL, revision TEXT NOT NULL, issuer TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT, scope TEXT, expires_at INTEGER, updated_at INTEGER NOT NULL, PRIMARY KEY(server_id, account_id, revision));
      CREATE TABLE IF NOT EXISTS mcp_oauth_logins (state TEXT PRIMARY KEY, server_id TEXT NOT NULL, verifier TEXT NOT NULL, nonce_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS mcp_oauth_nonce ON mcp_oauth_logins(nonce_hash);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL);
      ${MODEL_CREDENTIALS_SCHEMA}; ${CHATGPT_SCHEMA} ${SKILLS_SCHEMA};`);
    ctx.storage.transactionSync(() => {
      if (this.mcpServers.initialize().purgedLegacyAndroid) this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id='android'; DELETE FROM mcp_oauth_logins WHERE server_id='android';");
      this.androidDevices.initialize(); this.cuaGrants.initialize(); this.cloudflare.initialize(); this.cloudManager.initialize();
    });
    this.mcpMigration = ctx.blockConcurrencyWhile(async () => this.evictReverseBridges(await this.mcpServers.migrateLegacyExternalAccounts(this.env)));
  }
  edgeAllowed(from: string, to: string) { return this.edges.allowed(from, to); }
  edgeList() { return this.edges.list(); }
  edgeSet(from: string, to: string, decision: "allow" | "deny", actor: string) { return this.edges.set(from, to, decision, actor); }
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
    return scope === "owner"
      ? this.skillsList().map(s => ({ skill: s.name, enabled: s.enabled, description: s.description, deps: hasNpmLockFiles(this.skillGet(s.name)?.files ?? {}) ? "npm" : null, groups: this.skillGrants.list(s.name).map(g => ({ group: g.scope, revision: g.revision })) }))
      : this.skillGrants.forScope(scope).flatMap(g => { const sk = this.skillGet(g.skill); return sk?.enabled ? [{ skill: sk.name, description: sk.description }] : []; });
  }
  skillRuntimeSnapshot(scope: string): SkillRuntimeSnapshot {
    return { scope, grants: scope === "owner" ? this.skillsList().filter(s => s.enabled).map(s => ({ skill: s.name, revision: this.skillRevision(s.name) ?? "1" })) : this.skillGrants.forScope(scope).flatMap(g => this.skillGet(g.skill)?.enabled ? [{ skill: g.skill, revision: g.revision }] : []) };
  }
  skillRuntimeListForSnapshot(scope: string, snapshot: SkillRuntimeSnapshot) {
    if (snapshot.scope !== scope) return [];
    const bySkill = new Map(snapshot.grants.map(g => [g.skill, g])), scopeGrants = scope === "owner" ? undefined : this.skillGrants.forScope(scope);
    return this.skillsList().flatMap(s => { const snap = s.enabled ? bySkill.get(s.name) : undefined; if (!snap) return []; const live = scope === "owner" ? (this.skillRevision(s.name) ?? "1") : scopeGrants!.find(g => g.skill === s.name)?.revision; return live && snap.revision === live ? [{ skill: s.name, description: s.description }] : []; });
  }
  skillRuntimeResolve(scope: string, skillName: string, snapshot?: SkillRuntimeSnapshot) {
    const skill = this.skillGet(skillName); if (!skill) throw new Error("skill_not_found");
    if ((scope !== "owner" || snapshot !== undefined) && !skill.enabled) throw new Error("skill_denied");
    const grant = scope === "owner" ? undefined : this.skillGrants.forScope(scope).find(g => g.skill === skillName);
    if (scope !== "owner" && !grant) throw new Error("skill_denied");
    const skillRevision = this.skillRevision(skillName) ?? "1";
    if (snapshot) { const snap = snapshot.grants.find(g => g.skill === skillName), live = scope === "owner" ? skillRevision : grant!.revision; if (snapshot.scope !== scope || !snap || snap.revision !== live) throw new Error("skill_denied"); }
    const installNpmDeps = hasNpmLockFiles(skill.files);
    return { skill: skillName, revision: skillRevision, files: { "SKILL.md": skill.body, ...skill.files }, installNpmDeps, depsHash: this.depsHashFor(skill.files, installNpmDeps) };
  }
  skillRuntimeGrant(skillName: string, group: string, enabled: boolean) { if (!this.skillGet(skillName)) throw new Error("skill_not_found"); return this.skillGrants.set(skillName, group, enabled); }
  skillRuntimeAdminOverview() { return this.skillsList().map(s => ({ skill: s.name, description: s.description, enabled: s.enabled, updatedAt: s.updatedAt, deps: hasNpmLockFiles(this.skillGet(s.name)?.files ?? {}) ? "npm" : null, grants: this.skillGrants.list(s.name).map(g => ({ group: g.scope, revision: g.revision, updatedAt: g.updatedAt })) })); }

  mcpPermissionCatalog() { const c = this.mcpServers.config(); return c.servers.filter(s => s.id !== "cua").map(s => ({ server: s.id, enabled: c.enabled && s.enabled, revision: s.access.revision, tools: s.tools.allow, resourceAllow: s.resourceAllow })); }
  mcpConfig(scope?: string): McpConfig {
    const config = this.mcpServers.config(), desktop = config.servers.find(r => r.id === "cua" && r.enabled && r.transport.kind === "reverse-websocket"), android = config.enabled ? this.androidDevices.listEnabledSync() : { revision: "empty", devices: [] };
    config.cuaDesktop = Boolean(config.enabled && desktop);
    if (android.devices.length) { config.cuaAndroid = android; if (!desktop) { config.servers = config.servers.filter(r => r.id !== "cua"); config.servers.push(virtualCuaServer("android", this.env.PUBLIC_ORIGIN)); } }
    if (scope !== undefined && scope !== "owner") config.cuaSpaces = config.enabled && (desktop || android.devices.length) ? this.cuaGrants.assigned(scope, desktop?.access.revision) : [];
    return config;
  }
  cuaGrantVersions(scope: string, rev?: string): Record<string, string> { return MCP_CONFIG.enabled ? this.cuaGrants.grantVersions(scope, rev) : {}; }
  cuaDirectoryToolsJson(scope: string, rev: string, digestValue: string) {
    if (scope !== "owner" && !(MCP_CONFIG.enabled && this.cuaGrants.assigned(scope, rev).length)) return;
    return this.mcpServers.cuaDirectoryToolsJson(digestValue) ?? (this.androidDevices.listEnabledSync().devices.length > 0 ? JSON.stringify({ tools: CUA_ANDROID_BASE_TOOLS }) : undefined);
  }
  cuaCapEpochs(scope: string, space?: string, grant?: string) { return this.cuaGrants.capEpochs(scope, space, grant); }
  cuaAccessState(scope: string, serverRevision: string, configDigest: string, space?: string, grant?: string): { current: boolean; deviceRevision?: string; grants?: Record<string, string>; caps?: Record<string, Record<string, string>> } {
    if (!MCP_CONFIG.enabled) return { current: false };
    if (space?.startsWith("android:")) {
      const deviceRevision = this.androidDevices.enabledRevisionSync(space); if (!deviceRevision) return { current: false };
      if (scope === "owner") return { current: true, deviceRevision };
      const grants = this.cuaGrants.grantVersions(scope, serverRevision), grantId = grant ?? grants[space], caps = grantId ? this.cuaGrants.capEpochs(scope, space, grantId) : undefined;
      return { current: true, deviceRevision, grants, ...(caps ? { caps } : {}) };
    }
    const desktopOk = this.mcpServers.current("cua", configDigest);
    if (space === undefined ? (!desktopOk && !this.androidDevices.listEnabledSync().devices.length) : !desktopOk) return { current: false };
    return scope === "owner" ? { current: true } : { current: true, grants: this.cuaGrants.grantVersions(scope, serverRevision) };
  }
  cuaAndroidList() { return this.androidDevices.list(s => this.oauthState(s)); }
  cuaAndroidGet(space: string) { return this.androidDevices.get(space, s => this.oauthState(s)); }
  cuaAndroidServer(space: string) { const d = this.androidDevices.listEnabledSync().devices.find(x => x.space === space); return d ? arcServerConfig(d, this.env.PUBLIC_ORIGIN) : undefined; }
  cuaAndroidPut(input: AndroidDevicePutInput) { return this.lock("cua:android:" + (normalizeAndroidSpace(input.id) ?? input.id), () => this.androidDevices.put(input, s => this.oauthState(s))); }
  cuaAndroidRemove(space: string, expectedRevision: string) { return this.lock("cua:android:" + (normalizeAndroidSpace(space) ?? space), async () => this.androidDevices.remove(space, expectedRevision)); }
  async cuaAndroidOAuthStart(space: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const server = this.androidDevices.oauthServer(space); if (!server) return { ok: false, error: "not_found" };
    try { await discover(server); return { ok: true, url: (await this.loginLink(arcServerId(space))).url }; }
    catch (e) { const code = oauthErrorCode(e); return { ok: false, error: code === "oauth_network" ? "unavailable" : code === "unconfigured" ? "unconfigured" : "oauth_not_supported" }; }
  }
  cuaCapsPut(input: CuaCapsInput, verified?: string) { return this.cuaGrants.setCapabilities(input, verified); }
  cuaGrantsList(scope?: string) { return this.cuaGrants.list(scope); }
  cuaNames(ids: string[], desktopRevision?: string) { return this.cuaGrants.names(ids, desktopRevision); }
  cuaRename(input: CuaNameInput, verifiedRevision: string) { return this.cuaGrants.rename(input, verifiedRevision); }
  cuaGrantsPut(input: CuaGrantInput, desktop?: string, android?: Record<string, string>) { return this.cuaGrants.replace(input, desktop, android); }
  cuaDeviceGrantsPut(input: CuaDeviceGrantInput, verifiedRevision?: string) { return this.cuaGrants.replaceForDevice(input, verifiedRevision); }
  cuaSetup(token: string) { return this.lock("cua:setup", async () => { const prev = this.reverseDigest("cua"), res = await this.mcpServers.setupCua(token, () => this.cuaGrants.purgeDesktopOnCredentialChange()); if (prev && this.reverseDigest("cua") !== prev) this.evictReverseBridges([prev]); return res; }); }
  cuaSetupState() { return this.mcpServers.cuaSetupState(); }
  cuaPendingSetup() { return this.mcpServers.cuaSetupState() === "pending" ? this.mcpServers.get("cua") : null; }
  cuaFinishSetup(expected: string, tools: Parameters<McpServerStore["finishCuaSetup"]>[1]) { return this.mcpServers.finishCuaSetup(expected, tools, (o, n) => this.cuaGrants.onCuaServerToggle(o, n)); }
  mcpServersList() { return this.mcpServers.list(); }
  mcpServerGet(id: string) { return this.mcpServers.get(id); }
  mcpServerCurrent(id: string, d: string) { return this.mcpServers.current(id, d); }
  mcpServerPut(input: ServerSetupInput, expected: string) {
    return this.ctx.storage.transactionSync(() => {
      const prev = expected === "absent" ? undefined : this.reverseDigest(input.id), res = this.mcpServers.put(input, expected);
      if (input.id === "cua") this.cuaGrants.purgeDesktopOnCredentialChange();
      if (prev && this.reverseDigest(input.id) !== prev) this.evictReverseBridges([prev]);
      return res;
    });
  }
  mcpServerProbe(id: string, expected: string, tools: unknown) { return this.mcpServers.recordProbe(id, expected, tools); }
  mcpServerActivate(id: string, expected: string, input: ServerSelectionInput) {
    return this.ctx.storage.transactionSync(() => {
      let before: { enabled: boolean; rev: string } | undefined;
      if (id === "cua") { try { const s = this.mcpServers.get("cua").server; before = { enabled: s.enabled, rev: s.access.revision ?? "" }; } catch {} }
      const res = this.mcpServers.activate(id, expected, input);
      if (before && !("error" in res) && (before.enabled !== res.server.enabled || before.rev !== (res.server.access.revision ?? ""))) this.cuaGrants.onCuaServerToggle(before.rev, res.server.access.revision ?? before.rev);
      return res;
    });
  }
  mcpServerDisable(id: string, expected: string) {
    return this.ctx.storage.transactionSync(() => {
      let beforeRev = ""; if (id === "cua") { try { beforeRev = this.mcpServers.get("cua").server.access.revision ?? ""; } catch {} }
      const res = this.mcpServers.disable(id, expected);
      if (id === "cua") this.cuaGrants.onCuaServerToggle(beforeRev, res.server.access.revision ?? beforeRev);
      return res;
    });
  }
  mcpServerRemove(id: string, expected: string) {
    return this.ctx.storage.transactionSync(() => {
      const prev = this.reverseDigest(id), res = this.mcpServers.remove(id, expected);
      this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", id);
      this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", id);
      if (id === "cua") this.cuaGrants.purgeDesktopOnCredentialChange();
      if (prev) this.evictReverseBridges([prev]);
      return res;
    });
  }
  async mcpCredentialPut(id: string, expected: string, headers: unknown) { const prev = this.reverseDigest(id), res = await this.mcpServers.credentialPut(id, expected, headers, () => this.cuaGrants.purgeDesktopOnCredentialChange()); if (prev && this.reverseDigest(id) !== prev) this.evictReverseBridges([prev]); return res; }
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
    if (removed) { this.bumpSkillRevision(name); this.skillGrants.deleteSkill(name); if (Check(SkillNameSchema, name)) await this.env.SANDBOX.getByName("skill-state:" + name).skillStateClear(name); }
    return removed;
  }
  skillSetEnabled(name: string, enabled: boolean): boolean { const c = this.ctx.storage.sql.exec("UPDATE skills SET enabled=?,updated_at=? WHERE name=? RETURNING name", enabled ? 1 : 0, Date.now(), name).toArray().length > 0; if (c) this.bumpSkillRevision(name); return c; }
  async skillsDigest(): Promise<string> { return sha256Hex(JSON.stringify(this.ctx.storage.sql.exec<{ name: string; description: string }>("SELECT name,description FROM skills WHERE enabled=1 ORDER BY name").toArray().map(r => [r.name, r.description]))).slice(0, 16); }
  persona(): { text: string; revision: string } { const r = this.ctx.storage.sql.exec<{ value: string; revision: string }>("SELECT value,revision FROM settings WHERE key='persona'").toArray()[0]; return r ? { text: r.value, revision: r.revision } : { text: "", revision: "0" }; }
  setPersona(text: string, expected: string) {
    if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > 65536 || typeof expected !== "string") throw new Error("invalid_persona");
    const current = this.persona(); if (current.revision !== expected) return { ok: false, conflict: current };
    const value = { text, revision: crypto.randomUUID() };
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES ('persona',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", text, value.revision, Date.now());
    return { ok: true, value };
  }
  skillRevision(name: string): string | undefined { const s = this.skillGet(name); return s ? (this.ctx.storage.sql.exec<{ revision: string }>("SELECT revision FROM settings WHERE key=?", `skill:${name}`).toArray()[0]?.revision ?? digest(s)) : undefined; }
  skillPublish(input: SkillInput, expected: string) {
    const checked = parseSkill(input.name, input.body, input.files), current = this.skillGet(input.name), revision = this.skillRevision(input.name);
    if (expected === "absent" ? current !== undefined : revision !== expected) return { ok: false, conflict: current ? { skill: current, revision } : null };
    return { ok: true, value: { ...this.skillPut(checked), revision: this.skillRevision(input.name) } };
  }
  private bumpSkillRevision(name: string): void { this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES (?,'',?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at", `skill:${name}`, crypto.randomUUID(), Date.now()); }
  grantsList(user?: string) { return this.grantStore.list(user); }
  grantPut(input: unknown, actor: string) { this.requireGrantOwner(actor); return this.grantStore.put(input, actor); }
  grantRevoke(input: unknown, actor: string) { this.requireGrantOwner(actor); return this.grantStore.revoke(input); }
  privateWorkspaceScopes() { return this.grantStore.privateWorkspaceScopes(); }
  privateWorkspaceEpoch(user: string, scope: string) { return this.grantStore.workspaceEpoch(user, scope); }
  canAccess(input: GrantAccess) { return this.grantStore.canAccess(input); }
  private requireGrantOwner(actor: string): void { if (!actor.startsWith("qq:") || !ownerIds(this.env).includes(actor.slice(3))) throw new Error("owner_required"); }
  opsSettings(): OpsSettingsSnapshot {
    const row = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>("SELECT value,updated_at FROM settings WHERE key='ops'").toArray()[0], value: unknown = row ? JSON.parse(row.value) : defaultOpsSettings(this.env);
    if (!Check(OpsSettingsSchema, value)) throw new Error("invalid_stored_ops_settings");
    return { value, revision: opsSettingsRevision(value), updatedAt: row?.updated_at ?? null };
  }
  putOpsSettings(value: OpsSettings, expected: string) {
    if (!Check(OpsSettingsSchema, value)) throw new Error("invalid_ops_settings");
    const current = this.opsSettings(); if (current.revision !== expected) return { ok: false, current };
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES ('ops',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at", JSON.stringify(value), opsSettingsRevision(value), Date.now());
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
  opsTick(): Promise<void> { if (this.alertDrain) return this.alertDrain; const d = this.drainAlerts(); this.alertDrain = d; return d.finally(() => { if (this.alertDrain === d) this.alertDrain = undefined; }); }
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
  async executionSettings() { const { overrides, value } = this.settings(), catalog = this.codexCatalog(); return { overrides, catalog: await (usesDynamicCatalog(value.model.provider) ? catalog : catalog.catch(() => [])) }; }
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
