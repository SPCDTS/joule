import { SKILL_RUNTIME_GRANT_SCHEMA, SkillGrantStore, type SkillRuntimeSnapshot } from "./skill-runtime/grants";
import { hasNpmLockFiles, SkillNameSchema } from "./skill-runtime/manifest";
import { sha256Bytes, sha256Hex } from "./shared/hash";
import { EDGE_SCHEMA, EdgeStore } from "./communication/edges";
import { DurableObject } from "cloudflare:workers";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Credential } from "@earendil-works/pi-ai";
import type { Env } from "./env";
import { MCP_CONFIG, isOAuthServer, publicOrigin, type McpConfig, type OAuthServer } from "./mcp/config";
import { TokenVault, randomSecret } from "./shared/crypto";
import { DiscoverySchema, discover, exchange, TokenRejected, type OAuthTokens } from "./mcp/oauth";
import { OAuthFailure, oauthErrorCode } from "./mcp/oauth-fetch";
import { defaultSettings, effectiveSettings, settingsRevision, ModelSelectionSchema, type ModelSelection, type Settings, type SettingsSnapshot, defaultOpsSettings, opsSettingsRevision, OpsSettingsSchema, type OpsSettings, type OpsSettingsSnapshot } from "./settings";
import { MODEL_CREDENTIALS_SCHEMA, SqlCredentialStore, openModels, providerStatuses, selectionProblem, usesDynamicCatalog, type CredentialLease, type ProviderStatus } from "./models";
import { CHATGPT_SCHEMA, ChatGPTAccounts, CODEX_PROVIDER, accountCodexCatalog, fetchCatalog, type ChatGPTView, type RefreshFailure } from "./models/providers/codex";
import { refreshNeedsReauth } from "./models/providers/codex/errors";
import { GrantStore, digest, type GrantAccess } from "./auth/grants";
import { AlertStore, type AlertInput, type TurnReport } from "./alerts";
import { createDiagRecord } from "./shared/diagnostics";
import { ownerIds } from "./policy";
import { SKILLS_SCHEMA, parseSkill, type Skill, type SkillInput, type SkillSummary } from "./skills";
import { McpServerStore, type ServerSetupInput, type ServerSelectionInput } from "./mcp/servers";
import { CloudflareManagement } from './cloudflare/cloudflare-management';
import type { Change, CloudflareInventory } from './cloudflare/contracts';
import { CloudflareGrant } from './cloudflare/cloudflare';
import { CuaGrants } from './cua/grants';
import { AndroidDeviceStore } from './cua/android-devices';
import { CUA_ANDROID_BASE_TOOLS, arcServerConfig, arcServerId, arcSpaceFromServerId, normalizeAndroidSpace, virtualCuaServer, type AndroidDevicePutInput } from './cua/android';
import type { CuaDeviceGrantInput, CuaGrantInput, CuaNameInput } from './cua/contracts';
import type { Static } from 'typebox';
import { connectionDigest } from "./mcp/names";

type TokenRow = { server_id: string; account_id: string; revision: string; issuer: string; access_token: string; refresh_token: string | null; scope: string | null; expires_at: number | null; updated_at: number };
type LoginRow = { state: string; server_id: string; verifier: string; nonce_hash: string; created_at: number; expires_at: number };
type McpStatus = { server: string; enabled: boolean; credential: "none" | "static" | "oauth"; login: "ok" | "needed" | "error" | "unconfigured" };
const Pending = Type.Object({ verifier: Type.String(), config: Type.String(), discovery: DiscoverySchema }, { additionalProperties: false });
const identity = (server: OAuthServer, field: string) => JSON.stringify([server.id, server.credential.accountId, server.credential.revision, field]);
export type ModelView = { current: ModelSelection; subagent?: ModelSelection; background?: ModelSelection; revision: string; providers: ProviderStatus[]; codex: ChatGPTView };
type ModelStatus = (ModelSelection & { subagentModel?: ModelSelection; backgroundModel?: ModelSelection; codexLoggedIn: boolean }) | { unavailable: string };
type PutSettingsResult = { ok: true; current: SettingsSnapshot } | { ok: false; error: "conflict"; current: SettingsSnapshot } | { ok: false; error: "invalid_model"; reason: string };

export class RegistryDO extends DurableObject<Env> {
  private readonly edges = new EdgeStore(this.ctx.storage, this.env.AGENT_COMMUNICATION_EDGES);
  edgeAllowed(from: string, to: string) { return this.edges.allowed(from, to); }
  edgeList() { return this.edges.list(); }
  edgeSet(from: string, to: string, decision: 'allow' | 'deny', actor: string) { return this.edges.set(from, to, decision, actor); }
  private readonly grantStore = new GrantStore(this.ctx.storage, this.env);
  private readonly alertStore = new AlertStore(this.ctx.storage);
  private alertDrain?: Promise<void>;
  private readonly vault = new TokenVault(this.env.OAUTH_STORE_KEY);
  private readonly skillGrants = new SkillGrantStore(this.ctx.storage.sql);
  private readonly mcpServers = new McpServerStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN);
  private readonly androidDevices = new AndroidDeviceStore(this.ctx.storage, this.vault, this.env.PUBLIC_ORIGIN);
  private readonly cuaGrants = new CuaGrants(this.ctx.storage);
  private readonly cloudflare = new CloudflareGrant(this.ctx.storage.sql, this.vault, this.env);
  private readonly cloudManager = new CloudflareManagement(this.ctx.storage.sql, scope => this.lock('cf:grant', async () => {
    if (!this.cloudflare.status().domain) throw new Error('device_cloudflare_denied');
    const settings = await this.cloudflare.settings();
    if (!this.cloudflare.status().scopes.includes(scope)) throw new Error('device_cloudflare_denied');
    return settings;
  }));
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly access = new Map<string, Promise<string | undefined>>();
  private readonly mcpMigration: Promise<void>;
  private readonly credentials = new SqlCredentialStore(
    this.ctx.storage.sql,
    this.vault,
    (provider, failure, expectedUpdatedAt) => {
      const status = "status" in failure ? failure.status : undefined;
      const oauthCode = "oauthCode" in failure ? failure.oauthCode : undefined;
      const requestId = "requestId" in failure ? failure.requestId : undefined;
      const { record, dropped } = createDiagRecord({
        event: "model_oauth_refresh_failed",
        subsystem: "model",
        code: oauthCode ?? failure.kind,
        ...(status !== undefined ? { status } : {}),
        detail: {
          provider,
          ...(oauthCode ? { oauthCode } : {}),
          ...(requestId ? { requestId } : {}),
        },
      });
      if (!dropped) {
        this.ctx.waitUntil(this.env.REQUESTS.getByName("main").recordDiag(record).catch(() => {}));
      }
      if (refreshNeedsReauth(failure) || status === 401 || status === 403) {
        this.alertStore.record({
          kind: "model_auth",
          scope: provider,
          origin: "qq",
          episode: `${expectedUpdatedAt ?? 0}:${oauthCode ?? failure.kind}`,
          message: `${provider} 模型凭据刷新失败，请在管理面板检查模型登录与凭据。`,
        });
        this.ctx.waitUntil(this.opsTick().catch(() => {}));
      }
    },
    provider => {
      this.resolveAlert("model_auth", provider, "qq");
      this.resolveAlert("model_auth", provider, "web");
    },
  );
  private readonly catalogCommands: (() => Promise<void>)[] = [];
  private readonly chatgpt = new ChatGPTAccounts(this.ctx.storage.sql, this.vault, this.credentials, credential => this.catalogOnAlarm(() => fetchCatalog(credential)));
  private readonly models = openModels(this.env, this.chatgpt.store);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      ${SKILL_RUNTIME_GRANT_SCHEMA}
      ${EDGE_SCHEMA}
      CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
        server_id TEXT NOT NULL, account_id TEXT NOT NULL, revision TEXT NOT NULL, issuer TEXT NOT NULL,
        access_token TEXT NOT NULL, refresh_token TEXT, scope TEXT, expires_at INTEGER, updated_at INTEGER NOT NULL,
        PRIMARY KEY(server_id, account_id, revision));
      CREATE TABLE IF NOT EXISTS mcp_oauth_logins (
        state TEXT PRIMARY KEY, server_id TEXT NOT NULL, verifier TEXT NOT NULL, nonce_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS mcp_oauth_nonce ON mcp_oauth_logins(nonce_hash);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, revision TEXT NOT NULL, updated_at INTEGER NOT NULL);
      ${MODEL_CREDENTIALS_SCHEMA};
      ${CHATGPT_SCHEMA}
      ${SKILLS_SCHEMA};
    `);
    ctx.storage.transactionSync(() => {
      const { purgedLegacyAndroid } = this.mcpServers.initialize();
      if (purgedLegacyAndroid) {
        this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id='android'");
        this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id='android'");
      }
      this.androidDevices.initialize();
      this.cuaGrants.initialize();
      this.cloudflare.initialize();
      this.cloudManager.initialize();
    });
    this.mcpMigration = ctx.blockConcurrencyWhile(async () => {
      const stale = await this.mcpServers.migrateLegacyExternalAccounts(this.env);
      this.evictReverseBridges(stale);
    });
  }

  private evictReverseBridges(digests: readonly string[]): void {
    const unique = [...new Set(digests.filter(Boolean))];
    if (!unique.length) return;
    this.ctx.waitUntil(Promise.allSettled(unique.map(d =>
      this.env.BRIDGE.getByName("mcp-reverse:" + d).reverseDisconnect(),
    )));
  }

  private reverseDigest(id: string): string | undefined {
    try {
      const server = this.mcpServers.get(id).server;
      return server.transport.kind === "reverse-websocket" ? connectionDigest(server) : undefined;
    } catch {
      return undefined;
    }
  }

  cloudflareStart() { return this.cloudflare.start(); }
  cloudflareComplete(state: string, code: string) { return this.lock('cf:grant', async () => {
    const status = await this.cloudflare.complete(state, code); this.cloudManager.invalidate(); return status;
  }); }
  cloudflareInventory(kind: Static<typeof CloudflareInventory>['resource'], page?: number) { return this.cloudManager.inventory(kind, page); }
  cloudflarePropose(input: Change) { return this.cloudManager.propose(input); }
  cloudflareChanges() { return this.cloudManager.list(); }
  cloudflareReview(id: string, approve: boolean) { return this.cloudManager.review(id, approve); }
  cloudflareStatus() { return this.cloudflare.status(); }

  private depsHashFor(files: Record<string, string>, installNpmDeps: boolean): string {
    return installNpmDeps ? sha256Hex((files["package.json"] ?? "") + "\0" + (files["package-lock.json"] ?? "")) : "";
  }

  private materializeFilesFor(skill: Skill): Record<string, string> {
    return { "SKILL.md": skill.body, ...skill.files };
  }

  skillRuntimeList(scope: string) {
    if (scope === "owner") {
      return this.skillsList().map(summary => {
        const skill = this.skillGet(summary.name);
        const files = skill?.files ?? {};
        return {
          skill: summary.name,
          enabled: summary.enabled,
          description: summary.description,
          deps: hasNpmLockFiles(files) ? "npm" : null,
          groups: this.skillGrants.list(summary.name).map(g => ({ group: g.scope, revision: g.revision })),
        };
      });
    }
    const items = [];
    for (const grant of this.skillGrants.forScope(scope)) {
      const skill = this.skillGet(grant.skill);
      if (!skill?.enabled) continue;
      items.push({ skill: skill.name, description: skill.description });
    }
    return items;
  }

  skillRuntimeSnapshot(scope: string): SkillRuntimeSnapshot {
    if (scope === "owner") {
      const grants: SkillRuntimeSnapshot["grants"] = [];
      for (const summary of this.skillsList()) {
        if (!summary.enabled) continue;
        grants.push({ skill: summary.name, revision: this.skillRevision(summary.name) ?? "1" });
      }
      return { scope, grants };
    }
    const grants: SkillRuntimeSnapshot["grants"] = [];
    for (const grant of this.skillGrants.forScope(scope)) {
      const skill = this.skillGet(grant.skill);
      if (!skill?.enabled) continue;
      grants.push({ skill: skill.name, revision: grant.revision });
    }
    return { scope, grants };
  }

  skillRuntimeListForSnapshot(scope: string, snapshot: SkillRuntimeSnapshot) {
    if (snapshot.scope !== scope) return [];
    const bySkill = new Map(snapshot.grants.map(grant => [grant.skill, grant]));
    const items = [];
    for (const summary of this.skillsList()) {
      if (!summary.enabled) continue;
      const snapGrant = bySkill.get(summary.name);
      if (!snapGrant) continue;
      const liveRevision = scope === "owner"
        ? (this.skillRevision(summary.name) ?? "1")
        : this.skillGrants.forScope(scope).find(g => g.skill === summary.name)?.revision;
      if (!liveRevision || snapGrant.revision !== liveRevision) continue;
      items.push({ skill: summary.name, description: summary.description });
    }
    return items;
  }

  skillRuntimeResolve(scope: string, skillName: string, snapshot?: SkillRuntimeSnapshot) {
    const skill = this.skillGet(skillName);
    if (!skill) throw new Error("skill_not_found");
    if ((scope !== "owner" || snapshot !== undefined) && !skill.enabled) throw new Error("skill_denied");
    const grant = scope === "owner" ? undefined : this.skillGrants.forScope(scope).find(g => g.skill === skillName);
    if (scope !== "owner" && !grant) throw new Error("skill_denied");
    const skillRevision = this.skillRevision(skillName) ?? "1";
    if (snapshot) {
      if (snapshot.scope !== scope) throw new Error("skill_denied");
      const snapGrant = snapshot.grants.find(g => g.skill === skillName);
      const liveRevision = scope === "owner" ? skillRevision : grant!.revision;
      if (!snapGrant || snapGrant.revision !== liveRevision) throw new Error("skill_denied");
    }
    const installNpmDeps = hasNpmLockFiles(skill.files);
    return {
      skill: skillName,
      revision: skillRevision,
      files: this.materializeFilesFor(skill),
      installNpmDeps,
      depsHash: this.depsHashFor(skill.files, installNpmDeps),
    };
  }

  skillRuntimeGrant(skillName: string, group: string, enabled: boolean) {
    if (!this.skillGet(skillName)) throw new Error("skill_not_found");
    return this.skillGrants.set(skillName, group, enabled);
  }

  skillRuntimeAdminOverview() {
    return this.skillsList().map(summary => {
      const skill = this.skillGet(summary.name);
      const files = skill?.files ?? {};
      return {
        skill: summary.name,
        description: summary.description,
        enabled: summary.enabled,
        updatedAt: summary.updatedAt,
        deps: hasNpmLockFiles(files) ? "npm" : null,
        grants: this.skillGrants.list(summary.name).map(g => ({
          group: g.scope,
          revision: g.revision,
          updatedAt: g.updatedAt,
        })),
      };
    });
  }

  mcpPermissionCatalog() {
    const config = this.mcpServers.config();
    return config.servers.filter(server => server.id !== "cua").map(server => ({
      server: server.id, enabled: config.enabled && server.enabled, revision: server.access.revision,
      tools: server.tools.allow, resourceAllow: server.resourceAllow,
    }));
  }
  mcpConfig(scope?: string): McpConfig {
    const config = this.mcpServers.config();
    const desktopServer = config.servers.find(row => row.id === 'cua' && row.enabled && row.transport.kind === 'reverse-websocket');
    const android = config.enabled ? this.androidDevices.listEnabledSync() : { revision: 'empty', devices: [] };
    config.cuaDesktop = Boolean(config.enabled && desktopServer);
    if (android.devices.length) {
      config.cuaAndroid = android;
      if (!desktopServer) {
        config.servers = config.servers.filter(row => row.id !== 'cua');
        config.servers.push(virtualCuaServer('android', this.env.PUBLIC_ORIGIN));
      }
    }
    if (scope !== undefined && scope !== 'owner') {
      config.cuaSpaces = config.enabled && (desktopServer || android.devices.length)
        ? this.cuaGrants.assigned(scope, desktopServer?.access.revision)
        : [];
    }
    return config;
  }
  private cuaAssigned(scope:string, serverRevision?:string) { return MCP_CONFIG.enabled ? this.cuaGrants.assigned(scope,serverRevision) : []; }
  cuaGrantVersions(scope:string, serverRevision?:string): Record<string,string> { return MCP_CONFIG.enabled ? this.cuaGrants.grantVersions(scope,serverRevision) : {}; }
  cuaDirectoryToolsJson(scope:string, serverRevision:string, configDigest:string) {
    if (scope !== 'owner' && !this.cuaAssigned(scope,serverRevision).length) return;
    return this.mcpServers.cuaDirectoryToolsJson(configDigest)
      ?? (this.androidDevices.listEnabledSync().devices.length > 0 ? JSON.stringify({ tools: CUA_ANDROID_BASE_TOOLS }) : undefined);
  }
  cuaCapEpochs(scope:string,space?:string,grant?:string) {return this.cuaGrants.capEpochs(scope,space,grant);}
  cuaAccessState(scope: string, serverRevision: string, configDigest: string, space?: string, grant?: string): {
    current: boolean;
    deviceRevision?: string;
    grants?: Record<string, string>;
    caps?: Record<string, Record<string, string>>;
  } {
    if (!MCP_CONFIG.enabled) return { current: false };
    if (space?.startsWith('android:')) {
      const deviceRevision = this.androidDevices.enabledRevisionSync(space);
      if (!deviceRevision) return { current: false };
      if (scope === 'owner') return { current: true, deviceRevision };
      const grants = this.cuaGrants.grantVersions(scope, serverRevision);
      const grantId = grant ?? grants[space];
      const caps = grantId ? this.cuaGrants.capEpochs(scope, space, grantId) : undefined;
      return { current: true, deviceRevision, grants, ...(caps ? { caps } : {}) };
    }
    const desktopOk = this.mcpServers.current('cua', configDigest);
    if (space === undefined) {
      const androidOk = this.androidDevices.listEnabledSync().devices.length > 0;
      if (!desktopOk && !androidOk) return { current: false };
      if (scope === 'owner') return { current: true };
      return { current: true, grants: this.cuaGrants.grantVersions(scope, serverRevision) };
    }
    if (!desktopOk) return { current: false };
    if (scope === 'owner') return { current: true };
    return { current: true, grants: this.cuaGrants.grantVersions(scope, serverRevision) };
  }
  cuaAndroidList() { return this.androidDevices.list(server => this.oauthState(server)); }
  cuaAndroidGet(space: string) { return this.androidDevices.get(space, server => this.oauthState(server)); }
  cuaAndroidServer(space: string) {
    const dev = this.androidDevices.listEnabledSync().devices.find(d => d.space === space);
    return dev ? arcServerConfig(dev, this.env.PUBLIC_ORIGIN) : undefined;
  }
  cuaAndroidPut(input: AndroidDevicePutInput) {
    const key = normalizeAndroidSpace(input.id) ?? input.id;
    return this.lock('cua:android:' + key, () => this.androidDevices.put(input, server => this.oauthState(server)));
  }
  cuaAndroidRemove(space: string, expectedRevision: string) {
    const key = normalizeAndroidSpace(space) ?? space;
    return this.lock('cua:android:' + key, async () => this.androidDevices.remove(space, expectedRevision));
  }
  async cuaAndroidOAuthStart(space: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    const server = this.androidDevices.oauthServer(space);
    if (!server) return { ok: false, error: 'not_found' };
    try {
      await discover(server);
      const { url } = await this.loginLink(arcServerId(space));
      return { ok: true, url };
    } catch (error) {
      const code = oauthErrorCode(error);
      return { ok: false, error: code === 'oauth_network' ? 'unavailable' : code === 'unconfigured' ? 'unconfigured' : 'oauth_not_supported' };
    }
  }
  cuaCapsPut(input:import('./cua/contracts').CuaCapsInput,verified?:string) {return this.cuaGrants.setCapabilities(input,verified);}
  cuaGrantsList(scope?: string) { return this.cuaGrants.list(scope); }
  cuaNames(ids:string[],desktopRevision?:string) { return this.cuaGrants.names(ids,desktopRevision); }
  cuaRename(input:CuaNameInput,verifiedRevision:string) { return this.cuaGrants.rename(input,verifiedRevision); }
  cuaGrantsPut(input:CuaGrantInput, verifiedDesktopRevision?:string, verifiedAndroidRevisions?:Record<string,string>) {
    return this.cuaGrants.replace(input,verifiedDesktopRevision,verifiedAndroidRevisions);
  }
  cuaDeviceGrantsPut(input:CuaDeviceGrantInput, verifiedRevision?:string) { return this.cuaGrants.replaceForDevice(input,verifiedRevision); }
  cuaSetup(token: string) {
    return this.lock('cua:setup', async () => {
      const prev = this.reverseDigest('cua');
      const result = await this.mcpServers.setupCua(token);
      if (prev && this.reverseDigest('cua') !== prev) this.evictReverseBridges([prev]);
      return result;
    });
  }
  cuaSetupState() { return this.mcpServers.cuaSetupState(); }
  cuaPendingSetup() { return this.mcpServers.cuaSetupState() === 'pending' ? this.mcpServers.get('cua') : null; }
  cuaFinishSetup(...args: Parameters<McpServerStore['finishCuaSetup']>) { return this.mcpServers.finishCuaSetup(...args); }
  mcpServersList() { return this.mcpServers.list(); }
  mcpServerGet(id: string) { return this.mcpServers.get(id); }
  mcpServerCurrent(id: string, digest: string) { return this.mcpServers.current(id, digest); }
  mcpServerPut(input: ServerSetupInput, expected: string) {
    const prev = expected === "absent" ? undefined : this.reverseDigest(input.id);
    const result = this.mcpServers.put(input, expected);
    if (prev && this.reverseDigest(input.id) !== prev) this.evictReverseBridges([prev]);
    return result;
  }
  mcpServerProbe(id: string, expected: string, tools: unknown) { return this.mcpServers.recordProbe(id, expected, tools); }
  mcpServerActivate(id: string, expected: string, input: ServerSelectionInput) { return this.mcpServers.activate(id, expected, input); }
  mcpServerDisable(id: string, expected: string) { return this.mcpServers.disable(id, expected); }
  mcpServerRemove(id: string, expected: string) {
    const prev = this.reverseDigest(id);
    const result = this.mcpServers.remove(id, expected);
    this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=?", id);
    this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", id);
    if (prev) this.evictReverseBridges([prev]);
    return result;
  }
  async mcpCredentialPut(id: string, expected: string, headers: unknown) {
    const prev = this.reverseDigest(id);
    const result = await this.mcpServers.credentialPut(id, expected, headers);
    if (prev && this.reverseDigest(id) !== prev) this.evictReverseBridges([prev]);
    return result;
  }
  mcpReverseRegistration(id: string, bearer: string) { return this.mcpServers.reverseRegistration(id, bearer); }
  mcpCredentialHeaders(id: string, digest: string) {
    const androidSpace = arcSpaceFromServerId(id);
    if (androidSpace) return this.androidDevices.credentialHeaders(androidSpace, digest);
    return this.mcpServers.credentialHeaders(id, digest);
  }

  // 技能目录只经面板写入；Thread 读目录与正文。
  skillsList(): SkillSummary[] {
    return this.ctx.storage.sql.exec<{ name: string; description: string; files_json: string; enabled: number; updated_at: number }>(
      "SELECT name, description, files_json, enabled, updated_at FROM skills ORDER BY name").toArray()
      .map(row => ({ name: row.name, description: row.description, enabled: row.enabled === 1, updatedAt: row.updated_at, files: Object.keys(JSON.parse(row.files_json)) }));
  }

  skillGet(name: string): Skill | undefined {
    const row = this.ctx.storage.sql.exec<{ name: string; description: string; body: string; files_json: string; enabled: number; updated_at: number }>(
      "SELECT * FROM skills WHERE name = ?", name).toArray()[0];
    return row && { name: row.name, description: row.description, body: row.body, files: JSON.parse(row.files_json), enabled: row.enabled === 1, updatedAt: row.updated_at };
  }

  /** 覆盖写入保留启用状态；files 省略时保留已有附件。 */
  skillPut(skill: SkillInput): SkillSummary {
    const files = skill.files === undefined ? null : JSON.stringify(skill.files), now = Date.now();
    this.ctx.storage.sql.exec(`INSERT INTO skills (name, description, body, files_json, updated_at) VALUES (?, ?, ?, COALESCE(?, '{}'), ?)
      ON CONFLICT(name) DO UPDATE SET description = excluded.description, body = excluded.body, files_json = COALESCE(?, files_json), updated_at = excluded.updated_at`,
    skill.name, skill.description, skill.body, files, now, files);
    this.bumpSkillRevision(skill.name);
    return this.skillsList().find(summary => summary.name === skill.name)!;
  }

  async skillDelete(name: string): Promise<boolean> {
    const removed = this.ctx.storage.sql.exec("DELETE FROM skills WHERE name = ? RETURNING name", name).toArray().length > 0;
    if (removed) {
      this.bumpSkillRevision(name);
      this.skillGrants.deleteSkill(name);
      if (Check(SkillNameSchema, name)) {
        await this.env.SANDBOX.getByName("skill-state:" + name).skillStateClear(name);
      }
    }
    return removed;
  }

  skillSetEnabled(name: string, enabled: boolean): boolean {
    const changed = this.ctx.storage.sql.exec("UPDATE skills SET enabled = ?, updated_at = ? WHERE name = ? RETURNING name", enabled ? 1 : 0, Date.now(), name).toArray().length > 0;
    if (changed) this.bumpSkillRevision(name);
    return changed;
  }

  /** 只由启用技能的名称与描述决定，Thread 据此判断目录是否需要重新渲染。 */
  async skillsDigest(): Promise<string> {
    const rows = this.ctx.storage.sql.exec<{ name: string; description: string }>("SELECT name, description FROM skills WHERE enabled = 1 ORDER BY name").toArray();
    return sha256Hex(JSON.stringify(rows.map(row => [row.name, row.description]))).slice(0, 16);
  }

  persona(): { text: string; revision: string } {
    const row = this.ctx.storage.sql.exec<{ value: string; revision: string }>("SELECT value,revision FROM settings WHERE key='persona'").toArray()[0];
    return row ? { text: row.value, revision: row.revision } : { text: "", revision: "0" };
  }
  setPersona(text: string, expected: string) {
    if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > 65536 || typeof expected !== "string") throw new Error("invalid_persona");
    const current = this.persona();
    if (current.revision !== expected) return { ok: false, conflict: current };
    const value = { text, revision: crypto.randomUUID() };
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES ('persona',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at",text,value.revision,Date.now());
    return { ok: true, value };
  }
  skillRevision(name: string): string | undefined {
    const skill=this.skillGet(name); if(!skill)return;
    return this.ctx.storage.sql.exec<{revision:string}>("SELECT revision FROM settings WHERE key=?",`skill:${name}`).toArray()[0]?.revision ?? digest(skill);
  }
  skillPublish(input: SkillInput, expected: string) {
    const checked=parseSkill(input.name,input.body,input.files), current=this.skillGet(input.name), revision=this.skillRevision(input.name);
    if (expected === "absent" ? current !== undefined : revision !== expected) return { ok:false, conflict: current ? { skill:current, revision } : null };
    const summary=this.skillPut(checked);
    return { ok:true, value:{ ...summary, revision:this.skillRevision(input.name) } };
  }
  private bumpSkillRevision(name: string): void {
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES (?,'',?,?) ON CONFLICT(key) DO UPDATE SET revision=excluded.revision,updated_at=excluded.updated_at",`skill:${name}`,crypto.randomUUID(),Date.now());
  }
  grantsList(user?: string) { return this.grantStore.list(user); }
  grantPut(input: unknown, actor: string) { this.requireGrantOwner(actor); return this.grantStore.put(input,actor); }
  grantRevoke(input: unknown, actor: string) { this.requireGrantOwner(actor); return this.grantStore.revoke(input); }
  privateWorkspaceScopes() { return this.grantStore.privateWorkspaceScopes(); }
  privateWorkspaceEpoch(user: string, scope: string) { return this.grantStore.workspaceEpoch(user, scope); }
  canAccess(input: GrantAccess): boolean { return this.grantStore.canAccess(input); }
  private requireGrantOwner(actor: string): void { if (!actor.startsWith("qq:") || !ownerIds(this.env).includes(actor.slice(3))) throw new Error("owner_required"); }

  opsSettings(): OpsSettingsSnapshot {
    const row=this.ctx.storage.sql.exec<{value:string;updated_at:number}>("SELECT value,updated_at FROM settings WHERE key='ops'").toArray()[0];
    const value:unknown=row?JSON.parse(row.value):defaultOpsSettings(this.env);
    if(!Check(OpsSettingsSchema,value))throw new Error("invalid_stored_ops_settings");
    return {value,revision:opsSettingsRevision(value),updatedAt:row?.updated_at??null};
  }
  putOpsSettings(value: OpsSettings, expected: string) {
    if(!Check(OpsSettingsSchema,value))throw new Error("invalid_ops_settings");
    const current=this.opsSettings();if(current.revision!==expected)return {ok:false,current};
    this.ctx.storage.sql.exec("INSERT INTO settings(key,value,revision,updated_at) VALUES ('ops',?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at",JSON.stringify(value),opsSettingsRevision(value),Date.now());
    return {ok:true,current:this.opsSettings()};
  }
  private notifyAlertChange(): void {
    this.ctx.waitUntil(this.env.REQUESTS.getByName("main").notifyAdmin({ topics: ["alert", "health"] }).catch(() => {}));
  }
  alerts(limit=100,before?:Parameters<AlertStore["list"]>[1]) { return this.alertStore.list(limit,before); }
  activeAlerts(limit=50) { return this.alertStore.active(limit); }
  activeAlertCount() { return this.alertStore.activeCount(); }
  unackedAlertCount() { return this.alertStore.unackedCount(); }
  ackAlert(id: string) {
    const res = this.alertStore.ack(id);
    if (res) this.notifyAlertChange();
    return res;
  }
  resolveAlertById(id: string) {
    const res = this.alertStore.resolveById(id);
    if (res) this.notifyAlertChange();
    return res;
  }
  recordAlert(input: AlertInput) {
    const res = this.alertStore.record(input);
    this.notifyAlertChange();
    return res;
  }
  resolveAlert(
    kind: AlertInput["kind"],
    scope: string,
    origin: AlertInput["origin"],
    options?: { notifyRecovery?: boolean; episode?: string; summary?: string },
  ) {
    this.alertStore.close(kind, scope, origin);
    if (options?.notifyRecovery && options.summary) {
      this.alertStore.recordRecoveryNotice({
        kind,
        scope,
        origin,
        episode: options.episode ?? `recovered:${Date.now()}`,
        message: options.summary,
      });
      this.ctx.waitUntil(this.opsTick().catch(() => {}));
    }
    this.notifyAlertChange();
  }
  recordTurn(input: TurnReport): void {
    this.alertStore.recordTurn(input);
    if (input.outcome !== "ok") this.notifyAlertChange();
  }
  opsTick(): Promise<void> {
    if(this.alertDrain)return this.alertDrain;
    const drain=this.drainAlerts();this.alertDrain=drain;
    return drain.finally(()=>{if(this.alertDrain===drain)this.alertDrain=undefined;});
  }
  private async drainAlerts(): Promise<void> {
    const owner=ownerIds(this.env)[0];if(!owner)return;
    const settings=this.opsSettings().value,bridge=this.env.BRIDGE.getByName("napcat");
    const pending=this.alertStore.pending(settings);
    if(!settings.alertOwner||!pending.length||!(await bridge.status()).connected)return;
    for(const row of pending) {
      if(!this.alertStore.pending(this.opsSettings().value).some(current=>current.id===row.id))continue;
      const id=this.alertStore.claim(row.id);
      const prefix = row.status.startsWith("notice_") ? "[恢复通知] " : "[运行告警] ";
      try {
        const result=await bridge.systemDeliver({id,operationAt:row.createdAt,runId:id,target:{kind:"private",userId:owner},purpose:"owner_alert",text:`${prefix}${row.message}`});
        this.alertStore.settle(row.id,result.state);
      } catch { this.alertStore.settle(row.id,"queued"); }
    }
  }

  // 一行保存整份覆盖值；revision 按有效内容计算，未覆盖时也能对默认值做 CAS。
  settings(): SettingsSnapshot {
    const row = this.ctx.storage.sql.exec<{ value: string; updated_at: number }>("SELECT value, updated_at FROM settings WHERE key = 'runtime'").toArray()[0];
    const defaults = defaultSettings(this.env);
    // 加入 model 之前保存的行没有这一项，沿用 vars 的默认模型。
    const overrides: Settings | null = row ? { model: defaults.model, ...JSON.parse(row.value) } : null, value = effectiveSettings(this.env, overrides);
    return { value, revision: settingsRevision(value), defaults, overrides, updatedAt: row?.updated_at ?? null };
  }

  private async checkModelSelection(providers: ProviderStatus[], selection: ModelSelection): Promise<string | undefined> {
    if (!Check(ModelSelectionSchema, selection)) return "invalid_format";
    const codex = selection.provider === CODEX_PROVIDER ? this.chatgpt.view() : undefined;
    const problem = selectionProblem(providers, selection)
      ?? (codex?.needsReauth ? "reauth_required" : codex?.status === "refresh_failed" ? "refresh_failed" : undefined);
    return problem;
  }

  async validateModel(selection: ModelSelection): Promise<{ ok: true } | { ok: false; reason: string }> {
    const problem = await this.checkModelSelection(await this.providers(), selection);
    return problem ? { ok: false, reason: `${selection.provider}/${selection.id}: ${problem}` } : { ok: true };
  }

  /** 模型变了才校验可用性：已选的模型登出后，仍要能保存群与白名单等其他设置。 */
  putSettings(value: Settings, expectedRevision: string): Promise<PutSettingsResult> {
    return this.lock("settings:model", async () => {
      const before = this.settings().value;
      let providers: ProviderStatus[] | undefined;
      if (value.model.provider !== before.model.provider || value.model.id !== before.model.id) {
        providers ??= await this.providers();
        const reason = await this.checkModelSelection(providers, value.model);
        if (reason) return { ok: false, error: "invalid_model" as const, reason };
      }
      if (value.subagentModel && (!before.subagentModel || value.subagentModel.provider !== before.subagentModel.provider || value.subagentModel.id !== before.subagentModel.id)) {
        providers ??= await this.providers();
        const reason = await this.checkModelSelection(providers, value.subagentModel);
        if (reason) return { ok: false, error: "invalid_model" as const, reason };
      }
      if (value.backgroundModel && (!before.backgroundModel || value.backgroundModel.provider !== before.backgroundModel.provider || value.backgroundModel.id !== before.backgroundModel.id)) {
        providers ??= await this.providers();
        const reason = await this.checkModelSelection(providers, value.backgroundModel);
        if (reason) return { ok: false, error: "invalid_model" as const, reason };
      }
      // 校验期间可能有别的保存插进来，CAS 放在 await 之后同步完成。
      const current = this.settings();
      if (current.revision !== expectedRevision) return { ok: false, error: "conflict" as const, current };
      this.ctx.storage.sql.exec(`INSERT INTO settings (key, value, revision, updated_at) VALUES ('runtime', ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=excluded.revision, updated_at=excluded.updated_at`,
      JSON.stringify(value), settingsRevision(value), Date.now());
      return { ok: true, current: this.settings() };
    });
  }

  /** Agent 主人工具原子修改自身/子任务/后台默认模型或防漏发开关，串行锁避免与并发设置修改竞态丢失其他字段。 */
  updateModels(patch: { model?: ModelSelection; subagentModel?: ModelSelection | null; backgroundModel?: ModelSelection | null; replyGuard?: boolean }): Promise<{ ok: true; current: SettingsSnapshot } | { ok: false; error: "invalid_model"; reason: string }> {
    return this.lock("settings:model", async () => {
      if (patch.model || patch.subagentModel || patch.backgroundModel) {
        const providers = await this.providers();
        if (patch.model) {
          const reason = await this.checkModelSelection(providers, patch.model);
          if (reason) return { ok: false, error: "invalid_model" as const, reason: `${patch.model.provider}/${patch.model.id}: ${reason}` };
        }
        if (patch.subagentModel) {
          const reason = await this.checkModelSelection(providers, patch.subagentModel);
          if (reason) return { ok: false, error: "invalid_model" as const, reason: `${patch.subagentModel.provider}/${patch.subagentModel.id}: ${reason}` };
        }
        if (patch.backgroundModel) {
          const reason = await this.checkModelSelection(providers, patch.backgroundModel);
          if (reason) return { ok: false, error: "invalid_model" as const, reason: `${patch.backgroundModel.provider}/${patch.backgroundModel.id}: ${reason}` };
        }
      }
      const { subagentModel: existingSub, backgroundModel: existingBg, replyGuard: existingGuard, ...rest } = this.settings().value;
      const nextSub = patch.subagentModel === undefined ? existingSub : patch.subagentModel ?? undefined;
      const nextBg = patch.backgroundModel === undefined ? existingBg : patch.backgroundModel ?? undefined;
      const nextGuard = patch.replyGuard === undefined ? existingGuard : patch.replyGuard;
      const next: Settings = {
        ...rest,
        model: patch.model ?? rest.model,
        ...(nextSub ? { subagentModel: nextSub } : {}),
        ...(nextBg ? { backgroundModel: nextBg } : {}),
        ...(nextGuard !== undefined ? { replyGuard: nextGuard } : {}),
      };
      this.ctx.storage.sql.exec(`INSERT INTO settings (key, value, revision, updated_at) VALUES ('runtime', ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, revision=excluded.revision, updated_at=excluded.updated_at`,
      JSON.stringify(next), settingsRevision(next), Date.now());
      return { ok: true, current: this.settings() };
    });
  }

  private async providers(): Promise<ProviderStatus[]> {
    const statuses = await providerStatuses(this.models);
    return statuses.map(status => status.id === CODEX_PROVIDER && !this.vault.configured ? { ...status, reason: "unconfigured" } : status);
  }

  // 供执行 DO 在接纳输入时取得活动账号目录。只读已保存的元数据，不刷新 OAuth 或访问上游。
  async codexCatalog() {
    return accountCodexCatalog(await this.chatgpt.store.read(CODEX_PROVIDER));
  }
  async executionSettings() {
    const { overrides, value } = this.settings();
    const catalog = this.codexCatalog();
    // 主会话仅自身模型强依赖动态目录；子任务模型由 SubagentDO 独立加载，Codex 凭据故障时不拖垮其他 provider 的主会话。
    return { overrides, catalog: await (usesDynamicCatalog(value.model.provider) ? catalog : catalog.catch(() => [])) };
  }

  async modelView(): Promise<ModelView> {
    const settings = this.settings();
    return {
      current: settings.value.model,
      ...(settings.value.subagentModel ? { subagent: settings.value.subagentModel } : {}),
      ...(settings.value.backgroundModel ? { background: settings.value.backgroundModel } : {}),
      revision: settings.revision,
      providers: await this.providers(),
      codex: this.chatgpt.view(),
    };
  }

  async modelStatus(): Promise<ModelStatus> {
    const view = await this.modelView(), problem = selectionProblem(view.providers, view.current)
      ?? (view.current.provider === CODEX_PROVIDER && view.codex.status !== "ready" ? view.codex.status : undefined);
    return problem
      ? { unavailable: `${view.current.provider}/${view.current.id}: ${problem}` }
      : { ...view.current, ...(view.subagent ? { subagentModel: view.subagent } : {}), ...(view.background ? { backgroundModel: view.background } : {}), codexLoggedIn: view.codex.loggedIn };
  }

  // Thread 侧 CredentialStore 的 RPC；凭据只在 Worker 内部的 DO 之间传递，不经任何 HTTP 响应。
  credentialRead(providerId: string) { return this.chatgpt.store.read(providerId); }
  credentialList() { return this.chatgpt.store.list(); }
  credentialDelete(providerId: string) { return this.chatgpt.store.delete(providerId); }
  credentialAcquire(providerId: string): Promise<CredentialLease> { return this.chatgpt.acquire(providerId); }
  credentialSettle(providerId: string, lease: string, expectedUpdatedAt: number | null, next?: Credential, failure?: RefreshFailure) {
    return this.chatgpt.settle(providerId, lease, expectedUpdatedAt, next, failure);
  }
  // 目录请求与对话一样由 DO 自身的 alarm 发起，避免继承管理员入口上下文。
  private async catalogOnAlarm<T>(operation: () => Promise<T>): Promise<T> {
    const result = Promise.withResolvers<T>();
    const command = async () => { try { result.resolve(await operation()); } catch (error) { result.reject(error); } };
    this.catalogCommands.push(command);
    await this.ctx.storage.setAlarm(Date.now());
    return result.promise;
  }
  override async alarm(): Promise<void> {
    for (const command of this.catalogCommands.splice(0)) await command();
  }
  codexLoginStart(accountId?: string) { return this.chatgpt.start(accountId); }
  codexLoginBegin(ticket: string, port: number) { return this.chatgpt.begin(ticket, port); }
  async codexLoginComplete(ticket: string, callbackUrl: string, tokens: unknown) {
    const result = await this.chatgpt.complete(ticket, callbackUrl, tokens);
    this.resolveAlert("model_auth", CODEX_PROVIDER, "qq");
    this.resolveAlert("model_auth", CODEX_PROVIDER, "web");
    return result;
  }
  codexLogout() { return this.chatgpt.logout(); }
  async codexSelect(accountId: string) {
    const result = await this.chatgpt.select(accountId);
    this.resolveAlert("model_auth", CODEX_PROVIDER, "qq");
    this.resolveAlert("model_auth", CODEX_PROVIDER, "web");
    return result;
  }
  codexRefreshCatalog() { return this.chatgpt.refreshCatalog(); }

  private server(id: string): OAuthServer {
    const androidSpace = arcSpaceFromServerId(id);
    if (androidSpace) {
      const server = MCP_CONFIG.enabled ? this.androidDevices.oauthServer(androidSpace) : undefined;
      if (!server) throw new OAuthFailure("server_unavailable");
      return server;
    }
    const server = this.mcpServers.config().servers.find(server => server.id === id);
    if (!MCP_CONFIG.enabled || !server || !isOAuthServer(server)) throw new OAuthFailure("server_unavailable");
    return server;
  }
  private async oauthState(server: OAuthServer): Promise<"ok" | "needed" | "error" | "unconfigured"> {
    if (!this.vault.configured) return "unconfigured";
    const row = this.row(server);
    let state: "ok" | "needed" | "error" = await this.ctx.storage.get(`oauth_error:${server.id}`)
      ? "error"
      : !row || (row.expires_at !== null && row.expires_at <= Date.now() && !row.refresh_token) ? "needed" : "ok";
    if (row) try { await this.vault.decrypt(row.access_token, identity(server, "access")); } catch { state = "error"; }
    return state;
  }
  private lock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.locks.set(id, run);
    const release = () => { if (this.locks.get(id) === run) this.locks.delete(id); };
    void run.then(release, release);
    return run;
  }
  private row(server: OAuthServer): TokenRow | undefined {
    return this.ctx.storage.sql.exec<TokenRow>("SELECT * FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?",
      server.id, server.credential.accountId, server.credential.revision).toArray()[0];
  }
  private deleteToken(server: OAuthServer): void {
    this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_tokens WHERE server_id=? AND account_id=? AND revision=?", server.id, server.credential.accountId, server.credential.revision);
  }
  private async save(server: OAuthServer, issuer: string, tokens: OAuthTokens, previous?: { refresh?: string; scope: string | null }): Promise<string> {
    const refresh = tokens.refresh_token ?? previous?.refresh;
    const access = await this.vault.encrypt(tokens.access_token, identity(server, "access"));
    const encryptedRefresh = refresh ? await this.vault.encrypt(refresh, identity(server, "refresh")) : null;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO mcp_oauth_tokens VALUES (?,?,?,?,?,?,?,?,?)", server.id, server.credential.accountId,
      server.credential.revision, issuer, access, encryptedRefresh, tokens.scope ?? previous?.scope ?? null,
      tokens.expires_in === undefined ? null : Date.now() + tokens.expires_in * 1000, Date.now());
    await this.ctx.storage.delete(`oauth_error:${server.id}`);
    return tokens.access_token;
  }

  async accessToken(serverId: string, rejectedToken?: string, expectedDigest?: string): Promise<string | undefined> {
    const server = this.server(serverId);
    if (expectedDigest && connectionDigest(server) !== expectedDigest) throw new OAuthFailure("server_unavailable");
    if (!this.vault.configured) return undefined;
    // RPC 可在网络等待时交错；同一凭据的并发刷新共享结果，包括失败，避免耗尽旋转式 refresh token。
    const key = JSON.stringify([serverId, server.credential.revision, rejectedToken ?? null]);
    const existing = this.access.get(key);
    if (existing) return existing;
    const run = this.lock(serverId, async () => {
      const row = this.row(server);
      if (!row) throw new OAuthFailure("auth_required");
      const token = await this.vault.decrypt(row.access_token, identity(server, "access"));
      if (rejectedToken !== undefined && token !== rejectedToken) return token;
      if (rejectedToken === undefined && (row.expires_at === null || row.expires_at > Date.now() + 60_000)) return token;
      if (!row.refresh_token) {
        if (rejectedToken === undefined && row.expires_at !== null && row.expires_at > Date.now()) return token;
        if (rejectedToken !== undefined) {
          this.deleteToken(server);
          await this.ctx.storage.put(`oauth_error:${serverId}`, "access_rejected");
        }
        throw new OAuthFailure("auth_required");
      }
      try {
        const refresh = await this.vault.decrypt(row.refresh_token, identity(server, "refresh"));
        const discovery = await discover(server, row.issuer);
        const tokens = await exchange(server, discovery, { grant_type: "refresh_token", refresh_token: refresh });
        return await this.save(server, row.issuer, tokens, { refresh, scope: row.scope });
      } catch (error) {
        if (error instanceof TokenRejected) {
          this.deleteToken(server); await this.ctx.storage.put(`oauth_error:${serverId}`, "refresh_failed");
          throw new OAuthFailure("auth_required");
        }
        throw error instanceof OAuthFailure ? error : new OAuthFailure("oauth_token");
      }
    });
    this.access.set(key, run);
    try { return await run; } finally { if (this.access.get(key) === run) this.access.delete(key); }
  }

  async loginLink(serverId: string): Promise<{ url: string }> {
    const server = this.server(serverId);
    if (!this.vault.configured) throw new OAuthFailure("unconfigured");
    const origin = publicOrigin(this.env.PUBLIC_ORIGIN);
    return this.lock(server.id, async () => {
      const nonce = randomSecret(), state = randomSecret(), now = Date.now();
      const hash = sha256Hex(nonce);
      this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE expires_at<=? OR server_id=?", now, server.id);
        this.ctx.storage.sql.exec("INSERT INTO mcp_oauth_logins VALUES (?,?,?,?,?,?)", state, server.id, "", hash, now, now + 600_000);
      });
      return { url: `${origin}/mcp/oauth/start?nonce=${encodeURIComponent(nonce)}` };
    });
  }

  async startLogin(nonce: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(nonce)) throw new OAuthFailure("invalid_state");
    const hash = sha256Hex(nonce);
    // 先消费 nonce 再联网，授权失败也不能重复使用同一管理链接。
    const row = this.ctx.storage.sql.exec<LoginRow>("UPDATE mcp_oauth_logins SET nonce_hash='' WHERE nonce_hash=? AND expires_at>? RETURNING *", hash, Date.now()).toArray()[0];
    if (!row) throw new OAuthFailure("invalid_state");
    return this.lock(row.server_id, async () => {
      try {
        const server = this.server(row.server_id), discovery = await discover(server), verifier = randomSecret();
        const saved = await this.vault.encrypt(JSON.stringify({ verifier, config: JSON.stringify(server), discovery }), `login:${row.state}`);
        const updated = this.ctx.storage.sql.exec("UPDATE mcp_oauth_logins SET verifier=? WHERE state=? AND expires_at>? RETURNING state", saved, row.state, Date.now()).toArray();
        if (!updated.length) throw new OAuthFailure("invalid_state");
        const url = new URL(discovery.authorization);
        for (const [key, value] of Object.entries({ response_type: "code", client_id: server.credential.clientMetadataUrl,
          redirect_uri: `${publicOrigin(this.env.PUBLIC_ORIGIN)}/mcp/oauth/callback`, state: row.state,
          code_challenge: sha256Bytes(verifier).toString("base64url"), code_challenge_method: "S256", resource: discovery.resource,
          ...(server.credential.scope ? { scope: server.credential.scope } : {}) })) url.searchParams.set(key, value);
        return url.href;
      } catch (error) {
        this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE state=?", row.state);
        throw error instanceof OAuthFailure ? error : new OAuthFailure("oauth_metadata");
      }
    });
  }

  async completeLogin(state: string, code: string): Promise<string> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(state)) throw new OAuthFailure("invalid_state");
    const pending = this.ctx.storage.sql.exec<LoginRow>("SELECT * FROM mcp_oauth_logins WHERE state=?", state).toArray()[0];
    if (!pending) throw new OAuthFailure("invalid_state");
    return this.lock(pending.server_id, async () => {
      const row = this.ctx.storage.sql.exec<LoginRow>("DELETE FROM mcp_oauth_logins WHERE state=? RETURNING *", state).toArray()[0];
      if (!row || row.expires_at <= Date.now() || !row.verifier || row.nonce_hash || !code || code.length > 8192) throw new OAuthFailure("invalid_state");
      try {
        const server = this.server(row.server_id);
        const saved: unknown = JSON.parse(await this.vault.decrypt(row.verifier, `login:${state}`));
        if (!Check(Pending, saved) || saved.config !== JSON.stringify(server)) throw new OAuthFailure("invalid_state");
        const tokens = await exchange(server, saved.discovery, { grant_type: "authorization_code", code,
          code_verifier: saved.verifier, redirect_uri: `${publicOrigin(this.env.PUBLIC_ORIGIN)}/mcp/oauth/callback` });
        await this.save(server, saved.discovery.issuer, tokens);
        return server.id;
      } catch (error) { throw error instanceof OAuthFailure ? error : new OAuthFailure("oauth_token"); }
    });
  }

  async logout(serverId: string): Promise<void> {
    const server = this.server(serverId);
    await this.lock(server.id, async () => {
      this.deleteToken(server);
      this.ctx.storage.sql.exec("DELETE FROM mcp_oauth_logins WHERE server_id=?", server.id);
      await this.ctx.storage.delete(`oauth_error:${serverId}`);
    });
  }

  async status(): Promise<McpStatus[]> {
    const servers = this.mcpServers.config().servers;
    return Promise.all(servers.map(async server => {
      let login: McpStatus["login"] = "ok";
      if (isOAuthServer(server)) login = await this.oauthState(server);
      else if (server.credential.kind === "managed") login = this.mcpServers.get(server.id).credentialSet ? "ok" : "needed";
      return { server: server.id, enabled: MCP_CONFIG.enabled && server.enabled,
        credential: server.credential.kind === "managed" ? "static" : server.credential.kind, login };
    }));
  }
}
