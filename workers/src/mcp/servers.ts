import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { renderToolSignature } from "@earendil-works/pi-codemode/declarations";
import { ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { MCP_CONFIG, parseMcpConfig, publicOrigin, setupUrl as checkSetupUrl, validateManagedHeaderNames, type McpServerConfig } from "./config";
import { cuaTools, isCuaReadOnlyTool, isCuaTool } from "../cua/discovery";
import { CuaBridgeToken } from "../cua/contracts";
import { secretsEqual } from "../auth";
import { safeText } from "../requests/snapshot";
import { TokenVault } from "../shared/crypto";
import { makeCatalog } from "./catalog";
import { serverDigest, connectionDigest, digest, jsonBytes } from "./names";

const strict = { additionalProperties: false };
export const ServerId = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]{0,63}$" });
const HttpSetup = Type.Object({ id: ServerId, url: Type.String({ minLength: 1, maxLength: 4096 }),
  auth: Type.Union([Type.Literal("none"), Type.Literal("token"), Type.Literal("oauth")]),
  headers: Type.Optional(Type.Record(Type.String(), Type.String())), scope: Type.Optional(Type.String({ maxLength: 256 })) }, strict);
export const ServerSetup = Type.Union([HttpSetup, Type.Object({ id: ServerId, transport: Type.Literal("reverse-websocket") }, strict)]);
export type ServerSetupInput = Static<typeof ServerSetup>;
export const ServerSelection = Type.Object({ allow: Type.Array(Type.String(), { uniqueItems: true, maxItems: 1000 }),
  readOnly: Type.Optional(Type.Array(Type.String(), { uniqueItems: true, maxItems: 1000 })),
  resourceAllow: Type.Optional(Type.Array(Type.String(), { uniqueItems: true, maxItems: 100 })) }, strict);
export type ServerSelectionInput = Static<typeof ServerSelection>;
type Row = { id: string; config: string; revision: string; discovered: string | null; secret: string | null };
export class McpSetupError extends Error {
  constructor(readonly code: "invalid" | "not_found" | "conflict" | "probe_required" | "credentials_required") { super("mcp_setup:" + code); }
}
export function setupUrl(raw: string): string {
  try { return checkSetupUrl(raw); }
  catch { throw new McpSetupError("invalid"); }
}

/** 配置和凭据共用 Registry；默认种子配置只在首次初始化时导入，之后部署不覆盖运行时修改。 */
export class McpServerStore {
  constructor(private readonly storage: DurableObjectStorage, private readonly vault: TokenVault, private readonly origin: string) {}
  private get sql() { return this.storage.sql; }
  initialize(): { purgedLegacyAndroid: boolean } {
    this.sql.exec("CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,config TEXT NOT NULL,revision TEXT NOT NULL,discovered TEXT,secret TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS mcp_server_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    if (!this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='initialized'").toArray().length) {
      for (const server of MCP_CONFIG.servers) this.sql.exec("INSERT OR IGNORE INTO mcp_servers(id,config,revision) VALUES(?,?,?)", server.id, JSON.stringify(server), crypto.randomUUID());
      this.sql.exec("INSERT INTO mcp_server_meta VALUES('initialized','1')");
    }
    let purgedLegacyAndroid = false;
    if (!this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_android_purged'").toArray().length) {
      this.sql.exec("DELETE FROM mcp_servers WHERE id='android'");
      this.sql.exec("INSERT INTO mcp_server_meta VALUES('legacy_android_purged','1')");
      purgedLegacyAndroid = true;
    }
    return { purgedLegacyAndroid };
  }
  /** 一次性迁移旧 external-account 服务行并清理废弃的 secretHeaders / eventAllow 字段，完整保留现有服务配置与启用工具。 */
  async migrateLegacyExternalAccounts(envSecrets: unknown): Promise<string[]> {
    if (this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_mcp_schema_cleaned'").toArray().length) return [];
    const rows = this.sql.exec<Row>("SELECT id,config,revision,discovered,secret FROM mcp_servers").toArray();
    const updates: Array<{ id: string; config: string; revision: string; secret?: string | null }> = [];
    const staleReverseDigests: string[] = [];
    for (const row of rows) {
      let parsed: Record<string, unknown>;
      try {
        const value: unknown = JSON.parse(row.config);
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        parsed = value as Record<string, unknown>;
      } catch {
        continue;
      }
      const rawTransport = parsed.transport && typeof parsed.transport === "object" && !Array.isArray(parsed.transport)
        ? (parsed.transport as Record<string, unknown>)
        : undefined;
      const transport = rawTransport ? { ...rawTransport } : undefined;
      const tools = parsed.tools && typeof parsed.tools === "object" && !Array.isArray(parsed.tools)
        ? { ...(parsed.tools as Record<string, unknown>) }
        : undefined;
      const credential = parsed.credential && typeof parsed.credential === "object" && !Array.isArray(parsed.credential)
        ? (parsed.credential as Record<string, unknown>)
        : undefined;
      const secretHeaders = transport?.secretHeaders && typeof transport.secretHeaders === "object" && !Array.isArray(transport.secretHeaders)
        ? (transport.secretHeaders as Record<string, unknown>)
        : undefined;
      const hadSecretHeaders = transport?.secretHeaders !== undefined;
      const hadEventAllow = tools?.eventAllow !== undefined;
      const isExternalAccount = credential?.kind === "external-account";
      if (!hadSecretHeaders && !hadEventAllow && !isExternalAccount) continue;
      const prevReverseDigest = rawTransport?.kind === "reverse-websocket" && credential?.kind === "managed"
        ? digest([row.id, rawTransport, credential])
        : undefined;
      if (transport) delete transport.secretHeaders;
      if (tools) delete tools.eventAllow;
      const next: Record<string, unknown> = {
        ...parsed,
        ...(transport ? { transport } : {}),
        ...(tools ? { tools } : {}),
      };
      let nextSecret: string | null | undefined;
      if (isExternalAccount) {
        const accountId = typeof credential.accountId === "string" && credential.accountId.trim() ? credential.accountId : "default";
        const credRevision = crypto.randomUUID();
        const entries = Object.entries(secretHeaders ?? {}).filter((entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string",
        );
        const existingHeaders = transport?.headers && typeof transport.headers === "object" && !Array.isArray(transport.headers)
          ? Object.keys(transport.headers as Record<string, unknown>)
          : [];
        const resolved: Record<string, string> = {};
        let resolvedAll = entries.length > 0 && this.vault.configured;
        if (resolvedAll) {
          for (const [headerName, varName] of entries) {
            const val = envSecrets && typeof envSecrets === "object" ? Reflect.get(envSecrets, varName) : undefined;
            if (typeof val !== "string" || !val.length || val.length > 8192 || /[\u0000-\u001f\u007f]/.test(val)) {
              resolvedAll = false;
              break;
            }
            resolved[headerName] = val;
          }
        }
        if (resolvedAll) {
          try {
            validateManagedHeaderNames([...existingHeaders, ...Object.keys(resolved)]);
            nextSecret = await this.vault.encrypt(JSON.stringify(resolved), JSON.stringify([row.id, credRevision]));
          } catch {
            resolvedAll = false;
          }
        }
        next.credential = { kind: "managed", accountId, revision: credRevision };
        if (!resolvedAll) {
          next.enabled = false;
          nextSecret = null;
        }
      }
      if (prevReverseDigest) {
        const nextTransport = next.transport as Record<string, unknown> | undefined;
        const nextReverseDigest = nextTransport?.kind === "reverse-websocket"
          ? digest([row.id, nextTransport, next.credential])
          : undefined;
        if (nextReverseDigest !== prevReverseDigest) staleReverseDigests.push(prevReverseDigest);
      }
      updates.push({
        id: row.id,
        config: JSON.stringify(next),
        revision: isExternalAccount ? crypto.randomUUID() : row.revision,
        secret: nextSecret,
      });
    }
    let migrated = false;
    this.storage.transactionSync(() => {
      if (this.sql.exec("SELECT 1 FROM mcp_server_meta WHERE key='legacy_mcp_schema_cleaned'").toArray().length) return;
      for (const update of updates) {
        if (update.secret !== undefined) {
          this.sql.exec("UPDATE mcp_servers SET config=?,revision=?,secret=? WHERE id=?", update.config, update.revision, update.secret, update.id);
        } else {
          this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", update.config, update.revision, update.id);
        }
      }
      this.sql.exec("INSERT INTO mcp_server_meta VALUES('legacy_mcp_schema_cleaned','1')");
      migrated = true;
    });
    return migrated ? staleReverseDigests : [];
  }
  private row(id: string, expected?: string): Row {
    const row = this.sql.exec<Row>("SELECT * FROM mcp_servers WHERE id=?", id).toArray()[0];
    if (!row) throw new McpSetupError("not_found");
    if (expected !== undefined && row.revision !== expected) throw new McpSetupError("conflict");
    return row;
  }
  private parse(row: Pick<Row, "config">): McpServerConfig { return parseMcpConfig({ version: 1, enabled: true, servers: [JSON.parse(row.config)] }).servers[0]!; }
  config() { return { ...MCP_CONFIG, servers: this.sql.exec<Pick<Row, "config">>("SELECT config FROM mcp_servers ORDER BY rowid").toArray().map(row => this.parse(row)) }; }
  private discoveredTools(raw: string, schemaBudget: { remaining: number }) {
    const tools = ListToolsResultSchema.parse(JSON.parse(raw)).tools;
    return tools.map(tool => {
      const base = {
        name: safeText(tool.name).slice(0, 256),
        description: safeText(tool.description ?? tool.name).slice(0, 2_000),
        readOnlyHint: tool.annotations?.readOnlyHint === true,
      };
      if (schemaBudget.remaining <= 0) return { ...base, schemaTruncated: true };
      let declaration: string | undefined;
      try {
        type SchemaInput = NonNullable<Parameters<typeof renderToolSignature>[0]["inputSchema"]>;
        const sig = renderToolSignature({
          name: tool.name,
          inputSchema: tool.inputSchema as SchemaInput,
          outputSchema: (tool.outputSchema ?? { type: "unknown" }) as SchemaInput,
        });
        declaration = `declare const tools: { ${sig} };`;
      } catch { /* 非标准远端 schema 退回原始 JSON 展示 */ }
      const rawInput = JSON.stringify(tool.inputSchema ?? {}, null, 2);
      const rawOutput = tool.outputSchema ? JSON.stringify(tool.outputSchema, null, 2) : undefined;
      const cleanDecl = declaration ? safeText(declaration) : undefined;
      const cleanInput = safeText(rawInput);
      const cleanOutput = rawOutput !== undefined ? safeText(rawOutput) : undefined;
      const declCap = Math.min(4_000, schemaBudget.remaining);
      const declText = cleanDecl?.slice(0, declCap);
      schemaBudget.remaining -= declText?.length ?? 0;
      const inputCap = Math.min(6_000, Math.max(0, schemaBudget.remaining));
      const inputText = cleanInput.slice(0, inputCap);
      schemaBudget.remaining -= inputText.length;
      const outputCap = cleanOutput !== undefined ? Math.min(4_000, Math.max(0, schemaBudget.remaining)) : 0;
      const outputText = cleanOutput?.slice(0, outputCap);
      schemaBudget.remaining -= outputText?.length ?? 0;
      const schemaTruncated = Boolean(
        (cleanDecl && declText !== undefined && cleanDecl.length > declText.length)
        || cleanInput.length > inputText.length
        || (cleanOutput && (outputText === undefined || cleanOutput.length > outputText.length)),
      );
      return {
        ...base,
        ...(declText ? { declaration: declText } : {}),
        ...(inputText ? { inputSchema: inputText } : {}),
        ...(outputText ? { outputSchema: outputText } : {}),
        ...(schemaTruncated ? { schemaTruncated: true } : {}),
      };
    });
  }
  get(id: string, schemaBudget = { remaining: 96_000 }) {
    const row = this.row(id), server = this.parse(row);
    return { server, revision: row.revision, credentialSet: !!row.secret,
      discovered: row.discovered ? this.discoveredTools(row.discovered, schemaBudget) : null };
  }
  list() {
    const schemaBudget = { remaining: 384_000 };
    return this.config().servers.map(server => this.get(server.id, schemaBudget));
  }
  current(id: string, digest: string) {
    const row = this.sql.exec<Pick<Row, "config">>("SELECT config FROM mcp_servers WHERE id=?", id).toArray()[0];
    if (!row || !MCP_CONFIG.enabled) return false;
    const server = this.parse(row);
    return server.enabled && serverDigest(server) === digest;
  }
  cuaDirectoryToolsJson(expectedDigest: string) {
    const row = this.sql.exec<Pick<Row,'config'|'discovered'>>("SELECT config,discovered FROM mcp_servers WHERE id='cua'").toArray()[0];
    if (!row?.discovered) return;
    const server = this.parse(row);
    if (!server.enabled || server.transport.kind !== 'reverse-websocket' || serverDigest(server) !== expectedDigest) return;
    const {tools} = ListToolsResultSchema.parse(JSON.parse(row.discovered));
    return JSON.stringify({tools:tools.filter(tool => server.tools.allow.includes(tool.name) && isCuaTool(tool.name))});
  }
  cuaSetupState() {
    const row = this.sql.exec<{ secretSet: number; pending: number; kind: string }>(`
      SELECT secret IS NOT NULL AS secretSet, json_extract(config,'$.transport.kind') AS kind,
        (json_extract(config,'$.enabled')=0 AND EXISTS (SELECT 1 FROM mcp_server_meta
          WHERE key='cua_auto_setup' AND value=json_extract(mcp_servers.config,'$.access.revision'))) AS pending
      FROM mcp_servers WHERE id='cua'`).toArray()[0];
    if (!row || (!row.secretSet && row.kind === 'reverse-websocket')) return 'new' as const;
    return row.pending ? 'pending' as const : 'managed' as const;
  }

  async setupCua(token: string) {
    if (!Check(CuaBridgeToken, token)) throw new McpSetupError("invalid");
    const authorization = "Bearer " + token;
    if (this.cuaSetupState() !== 'new') {
      if (await this.reverseRegistration('cua', authorization)) return { created: false };
      throw new McpSetupError("conflict");
    }
    const previous = this.sql.exec<{revision:string}>("SELECT revision FROM mcp_servers WHERE id='cua'").toArray()[0];
    const revision = crypto.randomUUID();
    const secret = await this.vault.encrypt(JSON.stringify({ Authorization: authorization }), JSON.stringify(['cua', revision]));
    return this.storage.transactionSync(() => {
      this.writeSetup({id:'cua',transport:'reverse-websocket'}, previous?.revision ?? 'absent', revision, secret);
      this.sql.exec("INSERT OR REPLACE INTO mcp_server_meta VALUES('cua_auto_setup',?)", revision);
      return { created: true };
    });
  }

  finishCuaSetup(expected: string, tools: Tool[]) {
    try {
      return this.storage.transactionSync(() => {
        if (this.cuaSetupState() !== 'pending') return false;
        const discovered = new Set(tools.map(t => t.name));
        if (!['list_spaces', 'list_tools', 'call_tool'].every(name => discovered.has(name))) {
          throw new McpSetupError("invalid");
        }
        const probed = this.recordProbe('cua', expected, { tools });
        const result = this.activate('cua', probed.revision, { allow: cuaTools.filter(name => discovered.has(name)) });
        if ('error' in result) throw new McpSetupError("invalid");
        this.sql.exec("DELETE FROM mcp_server_meta WHERE key='cua_auto_setup'");
        return true;
      });
    } catch (error) {
      if (error instanceof McpSetupError) return false;
      throw error;
    }
  }

  put(input: ServerSetupInput, expected: string) {
    return this.writeSetup(input, expected, crypto.randomUUID(), null);
  }
  private writeSetup(input: ServerSetupInput, expected: string, revision: string, secret: string | null) {
    if (!Check(ServerSetup, input)) throw new McpSetupError("invalid");
    if (input.id === 'cua' && !('transport' in input)) throw new McpSetupError('invalid');
    const previous = this.sql.exec<Row>("SELECT * FROM mcp_servers WHERE id=?", input.id).toArray()[0];
    if ((previous?.revision ?? "absent") !== expected) throw new McpSetupError("conflict");
    if (!previous && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_servers").one().n >= 64) throw new McpSetupError("invalid");
    const reverse = "transport" in input;
    const url = reverse ? publicOrigin(this.origin) + "/mcp/reverse/" + input.id : setupUrl(input.url);
    const server = parseMcpConfig({ version: 1, enabled: true, servers: [{ id: input.id, enabled: false,
      transport: { kind: reverse ? "reverse-websocket" : "streamable-http", url, headers: reverse ? {} : input.headers ?? {} },
      credential: !reverse && input.auth === "none" ? { kind: "none" } : reverse || input.auth === "token" ? { kind: "managed", accountId: "owner-" + input.id, revision } :
        { kind: "oauth", accountId: "owner-" + input.id, revision, registration: "cimd", clientMetadataUrl: publicOrigin(this.origin) + "/oauth/client-metadata.json", ...(input.scope ? { scope: input.scope } : {}) },
      access: { kind: "owner-private", revision }, tools: { allow: [], readOnly: [] }, replay: "unsafe" }] }).servers[0]!;
    this.sql.exec("INSERT INTO mcp_servers(id,config,revision,secret) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET config=excluded.config,revision=excluded.revision,secret=excluded.secret,discovered=NULL", input.id, JSON.stringify(server), revision, secret);
    return this.get(input.id);
  }
  recordProbe(id: string, expected: string, value: unknown) {
    this.row(id, expected);
    const parsed = ListToolsResultSchema.safeParse(value);
    if (!parsed.success || parsed.data.tools.length > MCP_CONFIG.limits.maxTools || jsonBytes(parsed.data) > MCP_CONFIG.limits.catalogBytes) throw new McpSetupError("invalid");
    this.sql.exec("UPDATE mcp_servers SET discovered=?,revision=? WHERE id=?", JSON.stringify(parsed.data), crypto.randomUUID(), id);
    return this.get(id);
  }
  activate(id: string, expected: string, input: ServerSelectionInput) {
    if (!Check(ServerSelection, input) || input.readOnly?.some(name => !input.allow.includes(name))) throw new McpSetupError("invalid");
    const row = this.row(id, expected), server = this.parse(row);
    if (id === 'cua') {
      if (server.transport.kind !== 'reverse-websocket' || !row.secret || input.allow.some(tool => !isCuaTool(tool)) || input.resourceAllow?.length) throw new McpSetupError('invalid');
      const scopedReadOnly = (name: string) => (name === 'call_tool' || name === 'space_job') && input.readOnly?.includes(name) === true;
      const tightenedScoped = (name: string) =>
        (name === 'call_tool' || name === 'space_job')
        && scopedReadOnly(name)
        && server.tools.allow.includes(name)
        && !server.tools.readOnly?.includes(name);
      // 缩减工具或将通用执行工具收紧为只读后，即使再次开放，已派出的旧任务也不能恢复权限。
      if (server.enabled && (['call_tool', 'space_job'].some(tightenedScoped) || server.tools.allow.some(tool => !input.allow.includes(tool)))) {
        server.access.revision = crypto.randomUUID();
      }
      input = { ...input, readOnly: input.allow.filter(name => isCuaReadOnlyTool(name) || scopedReadOnly(name)) };
    }
    if (!row.discovered) throw new McpSetupError("probe_required");
    const tools: Tool[] = ListToolsResultSchema.parse(JSON.parse(row.discovered)).tools;
    if (input.allow.some(name => !tools.some(tool => tool.name === name))) throw new McpSetupError("invalid");
    const next = parseMcpConfig({ version: 1, enabled: true, servers: [{ ...server, enabled: true,
      tools: { allow: input.allow, readOnly: input.readOnly ?? [] }, resourceAllow: input.resourceAllow ?? [] }] }).servers[0]!;
    const accepted = makeCatalog(next, tools, MCP_CONFIG.limits);
    if (accepted.rejected) return { error: "tools_rejected" as const, rejected: accepted.rejected, rejectedTools: accepted.rejectedTools,
      message: "部分所选工具的定义不受支持，未修改服务状态或工具选择。请根据 rejectedTools 调整选择后重试，无需重新填写凭据。" };
    this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", JSON.stringify(next), crypto.randomUUID(), id);
    return this.get(id);
  }
  disable(id: string, expected: string) {
    const row = this.row(id, expected);
    const server = this.parse(row), revision = crypto.randomUUID();
    // 暂停前已派出的调用和子任务继续使用旧版本；已保存的会话分配由 Registry 迁到新版本。
    if (id === 'cua') server.access.revision = revision;
    this.sql.exec("UPDATE mcp_servers SET config=?,revision=? WHERE id=?", JSON.stringify({ ...server, enabled: false }), revision, id);
    return this.get(id);
  }
  remove(id: string, expected: string) { this.row(id, expected); this.sql.exec("DELETE FROM mcp_servers WHERE id=?", id); return { removed: id }; }
  async credentialPut(id: string, expected: string, headers: unknown) {
    const row = this.row(id, expected), server = this.parse(row);
    if (server.credential.kind !== "managed" || !Check(Type.Record(Type.String(), Type.String({ minLength: 1, maxLength: 8192, pattern: "^[^\\r\\n]*$" })), headers) || !Object.keys(headers).length) throw new McpSetupError("invalid");
    if (server.transport.kind === "reverse-websocket" && (Object.keys(headers).length !== 1 || !/^Bearer [A-Za-z0-9._~-]{32,256}$/.test(headers.Authorization ?? ""))) throw new McpSetupError("invalid");
    // 校验头名格式与禁用传输头，同时禁止静态 headers 与加密托管头同名。
    try { validateManagedHeaderNames([...Object.keys(server.transport.headers), ...Object.keys(headers)]); }
    catch { throw new McpSetupError("invalid"); }
    const revision = crypto.randomUUID(), credential = { ...server.credential, revision };
    const secret = await this.vault.encrypt(JSON.stringify(headers), JSON.stringify([id, revision]));
    this.row(id, expected);
    this.sql.exec("UPDATE mcp_servers SET secret=?,config=?,revision=?,discovered=NULL WHERE id=?", secret, JSON.stringify({ ...server, credential, access: { ...server.access, revision }, enabled: false }), revision, id);
    return this.get(id);
  }
  async reverseRegistration(id: string, bearer: string) {
    // 公开注册请求不读取发现目录，也不把凭据从 Registry 传给边缘入口。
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
