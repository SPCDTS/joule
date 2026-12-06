import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, posix } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolRequestSchema, CallToolResultSchema, ErrorCode, JSONRPCMessageSchema, ListToolsRequestSchema, ListToolsResultSchema, McpError, type CallToolResult, type JSONRPCMessage, type Tool } from '@modelcontextprotocol/sdk/types.js';

const run = promisify(execFile), secret = () => randomBytes(32).toString('hex');
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Slot = { machineId: string; relayPort: number; directoryPort: number };
type Identity = { invitation: string; client: string; deviceToken: string };
export const pairMethod = 'joule/cua/pair';

function slotsFor(capacity = '8'): Slot[] {
  const count = Number(capacity);
  if (!/^[1-9][0-9]{0,2}$/.test(capacity) || count > 100) throw new Error('invalid_pair_capacity');
  return Array.from({ length: count }, (_, i) => ({ machineId: 'paired-' + (i + 1), relayPort: 19101 + i, directoryPort: 19201 + i }));
}
export function pairingCaddy(section: string, capacity?: string) {
  const slots = slotsFor(capacity);
  if (section === 'servers') return slots.map(s => `servers 127.0.0.1:${s.directoryPort} {\n protocols h1 h2 h2c\n}`).join('\n');
  if (section === 'join') return slots.map(s => `import join ${s.machineId} ${s.relayPort}`).join('\n');
  if (section === 'directory') return slots.map(s => `http://127.0.0.1:${s.directoryPort} {\n import device-execution ${s.machineId} ${s.relayPort}\n import directory ${s.machineId} ${s.relayPort}\n}`).join('\n');
  throw new Error('invalid_section');
}

export class PairingSlots {
  readonly root: string; readonly relay: string; readonly slots: readonly Slot[];
  constructor(root: string, relay: string, capacity?: string) {
    this.slots = slotsFor(capacity); const url = new URL(relay);
    if (!/^wss:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?$/.test(url.origin) || url.origin + '/' !== url.href || url.username || url.password) throw new Error('invalid_pair_relay');
    this.root = root; this.relay = url.origin; mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  dir(s: Slot) { return join(this.root, s.machineId); }
  identity(s: Slot): Identity {
    const id: Identity = JSON.parse(readFileSync(join(this.dir(s), 'identity.json'), 'utf8'));
    if (!uuidV4.test(id.invitation) || !/^[0-9a-f]{64}$/.test(id.client) || !/^[0-9a-f]{64}$/.test(id.deviceToken)) throw new Error('invalid_identity');
    return id;
  }
  request(params: Record<string, unknown>) {
    const free = this.slots.find(s => !existsSync(this.dir(s)));
    if (params.action === 'ready') return { status: free ? 'ready' : 'full' };
    const { invitation, client } = params;
    if (params.action !== 'claim' || typeof invitation !== 'string' || !uuidV4.test(invitation) || typeof client !== 'string' || !/^[0-9a-f]{64}$/.test(client)) return { status: 'invalid' };
    let slot = this.slots.find(s => existsSync(this.dir(s)) && this.identity(s).invitation === invitation);
    if (!slot) {
      if (!free) return { status: 'full' };
      const tmp = mkdtempSync(join(this.root, '.pending-'));
      try { writeFileSync(join(tmp, 'identity.json'), JSON.stringify({ invitation, client, deviceToken: secret() }), { mode: 0o600 }); writeFileSync(join(tmp, 'registration.token'), secret() + '\n', { mode: 0o600 }); renameSync(tmp, this.dir(free)); }
      finally { rmSync(tmp, { recursive: true, force: true }); }
      slot = free;
    }
    const id = this.identity(slot);
    if (id.client !== client || existsSync(join(this.dir(slot), 'retired'))) return { status: 'used' };
    const registration = readFileSync(join(this.dir(slot), 'registration.token'), 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(registration)) throw new Error('invalid_registration');
    return { status: 'ok', relay: this.relay, machineId: slot.machineId, registration, deviceToken: id.deviceToken };
  }
}

const directoryEnv = (): NodeJS.ProcessEnv => ({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/var/lib/cs-agent-cua', CUA_HOME: '/var/lib/cs-agent-cua', CUA_CREDENTIAL_STORE: 'file', CUA_MESH: 'off', CUA_TELEMETRY: '0', DO_NOT_TRACK: '1', CUA_TELEMETRY_FORBID_NETWORK: '1', CUA_RELAY_URL: 'http://127.0.0.1:1' });
export function startPairedRelays(store: PairingSlots, socketPath: string, stop: AbortSignal) {
  const children = new Map<Slot, ChildProcess>(), retry = new Map<Slot, { at: number; delay: number }>(); let busy = false;
  async function reconcile() {
    if (busy || stop.aborted) return; busy = true;
    try {
      for (const s of store.slots) {
        if (stop.aborted) break;
        const dir = store.dir(s); if (!existsSync(dir)) continue;
        const child = children.get(s); if (existsSync(join(dir, 'retired'))) { child?.kill(); continue; }
        if (!child) {
          const proc = spawn('/usr/local/bin/cua-relay', ['--listen', '127.0.0.1:' + s.relayPort, '--token-file', join(dir, 'registration.token'), '--max-machines-per-token', '1'], { stdio: 'ignore', env: directoryEnv() });
          children.set(s, proc); proc.once('error', () => console.error('无法启动已配对设备的 Relay。')); proc.once('close', () => children.delete(s)); continue;
        }
        const prior = retry.get(s); if (existsSync(join(dir, 'registered')) || (prior && Date.now() < prior.at)) continue;
        try { await run('/usr/local/bin/cua', ['--daemon', socketPath, 'spaces', 'add', `http://127.0.0.1:${s.directoryPort}/m/${s.machineId}`], { timeout: 5000, maxBuffer: 65536, signal: stop, env: { ...directoryEnv(), CUA_ENV_TOKEN: store.identity(s).deviceToken } }); writeFileSync(join(dir, 'registered'), '', { mode: 0o600 }); retry.delete(s); }
        catch { const d = Math.min(60_000, (prior?.delay ?? 2500) * 2); retry.set(s, { at: Date.now() + d, delay: d }); }
      }
    } finally { busy = false; }
  }
  const tick = () => void reconcile().catch(() => console.error('无法恢复 Cua 配对状态。')); tick();
  const timer = setInterval(tick, 5000); stop.addEventListener('abort', () => { clearInterval(timer); for (const p of children.values()) p.kill(); }, { once: true });
}

const localMcp = new URL('http://localhost/mcp'), bytes = 12 * 1024 * 1024, frameBytes = bytes + 4096, requestBytes = 700 * 1024, maxImageBytes = 4 * 1024 * 1024;
const sessionId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/, deviceId = /^(?:relay:[a-z0-9][a-z0-9-]{6,62}[a-z0-9]|direct:(?:[a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):[0-9]{1,5})$/;
const jobIdPattern = /^[A-Za-z0-9._-]{1,128}$/, envKeyPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/, driverToolPattern = /^[a-zA-Z0-9_.-]{1,128}$/;
const spaceProperty = { type: 'string' as const, pattern: deviceId.source, maxLength: 256, description: '设备卡上的完整 ID' };
const untilSchema = { type: 'object', description: '等待条件（start 时与 command 二选一互斥；以下条件字段四选一）。', additionalProperties: false, properties: { file: { type: 'string', minLength: 1, maxLength: 4096 }, port: { type: 'integer', minimum: 1, maximum: 65535 }, host: { type: 'string', minLength: 1, maxLength: 253, description: '仅与 port 配合使用，默认 127.0.0.1。' }, command: { type: 'string', minLength: 1, maxLength: 32768 }, pr_checks: { type: 'string', minLength: 1, maxLength: 256 }, interval: { type: 'integer', minimum: 1, maximum: 300 } } };
const bridgeTools: Record<string, Tool> = {
  list_spaces: { name: 'list_spaces', description: '列出此会话可见的设备卡，返回设备名称、完整 ID、系统与状态。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  list_tools: { name: 'list_tools', description: '查询选定设备的 Driver 工具清单。用 name 按名称片段筛选并读取匹配工具的参数契约。', inputSchema: { type: 'object', properties: { space: spaceProperty, service: { type: 'string', enum: ['driver'] }, name: { type: 'string', maxLength: 128 } }, required: ['space', 'service'], additionalProperties: false }, annotations: { readOnlyHint: true } },
  space_bash: { name: 'space_bash', description: '在选定设备执行短暂的 Shell 命令（Linux/macOS 走 /bin/sh -c，Windows 走 cmd.exe /C）。默认超时 30 秒，最长 50 秒；长任务请改用 space_job。', inputSchema: { type: 'object', properties: { space: spaceProperty, command: { type: 'string', minLength: 1, maxLength: 32768 }, timeout: { type: 'integer', minimum: 1, maximum: 50, description: '超时秒数，默认 30，最长 50。' } }, required: ['space', 'command'], additionalProperties: false }, annotations: { readOnlyHint: false } },
  space_job: { name: 'space_job', description: '在 Linux 或 macOS 设备后台运行长耗时命令（start/status/logs/cancel/list）；不支持 Windows。', annotations: { readOnlyHint: false }, inputSchema: { type: 'object', required: ['space', 'action'], additionalProperties: false, properties: { space: spaceProperty, action: { type: 'string', enum: ['start', 'status', 'logs', 'cancel', 'list'] }, command: { type: 'string', minLength: 1, maxLength: 32768 }, job: { type: 'string', minLength: 1, maxLength: 128, pattern: jobIdPattern.source }, name: { type: 'string', minLength: 1, maxLength: 80 }, cwd: { type: 'string', minLength: 1, maxLength: 4096 }, env: { type: 'object', maxProperties: 64, propertyNames: { type: 'string', pattern: envKeyPattern.source }, additionalProperties: { type: 'string', maxLength: 4096 } }, timeout: { type: 'integer', minimum: 1, maximum: 86400 }, until: untilSchema, offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, limit: { type: 'integer', minimum: 1, maximum: 262144 }, follow_ms: { type: 'integer', minimum: 0, maximum: 25000 } } } },
  space_write: { name: 'space_write', description: '向选定设备上的指定绝对路径写入文本内容（自动创建缺失父目录并覆盖目标文件）。', inputSchema: { type: 'object', properties: { space: spaceProperty, path: { type: 'string', minLength: 1, maxLength: 4096 }, content: { type: 'string', maxLength: 262144 } }, required: ['space', 'path', 'content'], additionalProperties: false }, annotations: { readOnlyHint: false } },
  call_tool: { name: 'call_tool', description: '调用选定设备上 Driver 服务（service="driver"）的工具；先用 list_tools 查询可用工具名与 arguments 参数结构。', inputSchema: { type: 'object', properties: { space: spaceProperty, service: { type: 'string', enum: ['driver'] }, tool: { type: 'string', minLength: 1, maxLength: 128, pattern: driverToolPattern.source }, arguments: { type: 'object', additionalProperties: true } }, required: ['space', 'service', 'tool'], additionalProperties: false }, annotations: { readOnlyHint: false } },
};
const methods = new Set(['initialize', 'notifications/initialized', 'notifications/cancelled', 'ping', 'tools/list', 'tools/call']);

export function registration(env: NodeJS.ProcessEnv) {
  const endpoint = URL.parse(env.REVERSE_MCP_URL ?? ''), token = env.REVERSE_MCP_TOKEN ?? '', socketPath = env.CUA_SOCKET_PATH ?? '';
  if (endpoint?.protocol !== 'wss:' || endpoint.pathname !== '/mcp/reverse/cua' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !/^[A-Za-z0-9._~-]{32,256}$/.test(token) || !posix.isAbsolute(socketPath)) {
    throw new Error('请配置 Cua 专用 WSS 注册地址、独立 Bearer 和本机 Unix socket 绝对路径。');
  }
  return { endpoint, token, socketPath };
}

function localFetch(socketPath: string): FetchLike {
  return async (url, init = {}) => {
    if (String(url) !== localMcp.href) throw new Error('local_endpoint_required');
    if (init.method === 'GET') return new Response(null, { status: 405 });
    if (init.method !== 'POST' && init.method !== 'DELETE') throw new Error('local_method_denied');
    if (init.body != null && (typeof init.body !== 'string' || Buffer.byteLength(init.body) > requestBytes)) throw new Error('request_limit');
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(55_000)]) : AbortSignal.timeout(55_000);
    return new Promise<Response>((resolve, reject) => {
      const req = request({ socketPath, path: '/mcp', method: init.method, signal, headers: { ...Object.fromEntries(new Headers(init.headers)), host: 'localhost' } }, res => {
        const status = res.statusCode ?? 502;
        if (status < 200 || status >= 300) { res.destroy(); return void resolve(new Response(null, { status: status >= 400 ? status : 502 })); }
        const headers = new Headers(); for (const k of ['content-type', 'mcp-session-id']) { const v = res.headers[k]; if (typeof v === 'string') headers.set(k, v); }
        if (status === 204 || status === 205) { res.resume(); return void resolve(new Response(null, { status, headers })); }
        async function* limited() { let n = 0; try { for await (const c of res) { n += c.length; if (n > bytes) throw new Error('response_limit'); yield c; } } finally { res.destroy(); } }
        resolve(new Response(Readable.toWeb(Readable.from(limited())) as ReadableStream<Uint8Array>, { status, headers }));
      });
      req.on('error', reject); req.end(init.body);
    });
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmptyText = (v: unknown, max: number): v is string => typeof v === 'string' && v.length >= 1 && v.length <= max && !v.includes('\0');
const posInt = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max;
const pick = (src: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.flatMap(k => src[k] !== undefined ? [[k, src[k]]] : []));

function validUntil(v: unknown): Record<string, unknown> | undefined {
  if (!isRecord(v) || !Object.keys(v).every(k => ['file', 'port', 'host', 'command', 'pr_checks', 'interval'].includes(k))) return;
  if (['file', 'port', 'command', 'pr_checks'].filter(k => v[k] !== undefined).length !== 1) return;
  if ((v.file !== undefined && !nonEmptyText(v.file, 4096)) || (v.port !== undefined && !posInt(v.port, 65535)) || (v.command !== undefined && !nonEmptyText(v.command, 32768)) || (v.pr_checks !== undefined && !nonEmptyText(v.pr_checks, 256))) return;
  if (v.host !== undefined && (v.port === undefined || !nonEmptyText(v.host, 253) || /\s/.test(v.host))) return;
  if (v.interval !== undefined && !posInt(v.interval, 300)) return;
  return pick(v, ['file', 'port', 'host', 'command', 'pr_checks', 'interval']);
}

function parseJobArgs(space: string, args: Record<string, unknown>, keys: string[]): Record<string, unknown> | undefined {
  const action = args.action;
  if (action === 'list') return keys.length === 2 ? { space, action } : undefined;
  if (action === 'status' || action === 'cancel') return keys.length === 3 && typeof args.job === 'string' && jobIdPattern.test(args.job) ? { space, action, job: args.job } : undefined;
  if (action === 'logs') {
    if (!keys.every(k => ['space', 'action', 'job', 'offset', 'limit', 'follow_ms'].includes(k)) || typeof args.job !== 'string' || !jobIdPattern.test(args.job)) return;
    if ((args.offset !== undefined && (typeof args.offset !== 'number' || !Number.isSafeInteger(args.offset) || args.offset < 0)) || (args.limit !== undefined && !posInt(args.limit, 262144)) || (args.follow_ms !== undefined && (typeof args.follow_ms !== 'number' || !Number.isSafeInteger(args.follow_ms) || args.follow_ms < 0 || args.follow_ms > 25000))) return;
    return { space, action, job: args.job, ...pick(args, ['offset', 'limit', 'follow_ms']) };
  }
  if (action !== 'start' || !keys.every(k => ['space', 'action', 'command', 'name', 'cwd', 'env', 'timeout', 'until'].includes(k))) return;
  if ((args.command !== undefined) === (args.until !== undefined) || (args.command !== undefined && !nonEmptyText(args.command, 32768))) return;
  const until = args.until !== undefined ? validUntil(args.until) : undefined;
  if ((args.until !== undefined && !until) || (args.name !== undefined && (!nonEmptyText(args.name, 80) || /[\r\n]/.test(args.name))) || (args.cwd !== undefined && !nonEmptyText(args.cwd, 4096)) || (args.timeout !== undefined && !posInt(args.timeout, 86400))) return;
  if (args.env !== undefined && (!isRecord(args.env) || Object.keys(args.env).length > 64 || Object.entries(args.env).some(([k, v]) => !envKeyPattern.test(k) || typeof v !== 'string' || v.length > 4096 || v.includes('\0')))) return;
  return { space, action, ...(until ? { until } : {}), ...pick(args, ['command', 'name', 'cwd', 'env', 'timeout']) };
}

function parseToolArgs(name: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  const keys = Object.keys(args); if (name === 'list_spaces') return keys.length === 0 ? {} : undefined;
  if (typeof args.space !== 'string' || !args.space || args.space.length > 256) return;
  const space = args.space;
  if (name === 'list_tools') return keys.every(k => k === 'space' || k === 'service' || k === 'name') && args.service === 'driver' && (args.name === undefined || (typeof args.name === 'string' && args.name.length <= 128)) ? { space, service: 'driver', ...(args.name !== undefined ? { name: args.name } : {}) } : undefined;
  if (name === 'space_bash') return keys.every(k => k === 'space' || k === 'command' || k === 'timeout') && nonEmptyText(args.command, 32768) && (args.timeout === undefined || posInt(args.timeout, 50)) ? { space, command: args.command, timeout: typeof args.timeout === 'number' ? args.timeout : 30 } : undefined;
  if (name === 'space_job') return parseJobArgs(space, args, keys);
  if (name === 'space_write') return keys.length === 3 && nonEmptyText(args.path, 4096) && typeof args.content === 'string' && args.content.length <= 262144 && Buffer.byteLength(args.content, 'utf8') <= 256 * 1024 ? { space, path: args.path, content: args.content } : undefined;
  if (name === 'call_tool') return keys.every(k => ['space', 'service', 'tool', 'arguments'].includes(k)) && args.service === 'driver' && typeof args.tool === 'string' && driverToolPattern.test(args.tool) && (args.arguments === undefined || isRecord(args.arguments)) ? { space, service: 'driver', tool: args.tool, arguments: isRecord(args.arguments) ? args.arguments : {} } : undefined;
}

const invalidDirectory = () => new McpError(ErrorCode.InternalError, 'Cua 返回的目录格式无效。', { reason: 'directory_invalid' });
function spaceCards(data: unknown) {
  if (!Array.isArray(data)) throw invalidDirectory();
  return data.map(row => {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string') throw invalidDirectory();
    const card: Record<string, string> = { id: row.id, name: row.name };
    for (const k of ['display_name', 'os', 'status', 'phase', 'power_state']) { if (row[k] === undefined) continue; if (typeof row[k] !== 'string') throw invalidDirectory(); card[k] = row[k]; }
    return card;
  });
}
function driverDirectory(data: unknown) {
  if (!isRecord(data) || data.service !== 'driver' || !Array.isArray(data.tools)) throw invalidDirectory();
  const tools = data.tools.map(r => { if (!isRecord(r) || typeof r.name !== 'string' || typeof r.description !== 'string' || (r.inputSchema !== undefined && !isRecord(r.inputSchema))) throw invalidDirectory(); return { name: r.name, description: r.description, inputSchema: r.inputSchema }; });
  return { service: 'driver', services: ['driver'], count: tools.length, tools };
}
function validatedImage(data: unknown, mimeType: unknown) {
  if (typeof data !== 'string' || typeof mimeType !== 'string' || !data || data.length % 4 !== 0 || data.length > 4 * Math.ceil(maxImageBytes / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  const raw = Buffer.from(data, 'base64'); if (!raw.length || raw.length > maxImageBytes || raw.toString('base64') !== data) return;
  const detected = raw.length >= 33 && raw.readBigUInt64BE(0) === 0x89504e470d0a1a0an && raw.toString('ascii', 12, 16) === 'IHDR' ? 'image/png'
    : raw.length >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff ? 'image/jpeg'
    : raw.length >= 6 && (raw.toString('ascii', 0, 6) === 'GIF87a' || raw.toString('ascii', 0, 6) === 'GIF89a') ? 'image/gif'
    : raw.length >= 12 && raw.toString('ascii', 0, 4) === 'RIFF' && raw.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined;
  return detected && detected === mimeType ? { type: 'image' as const, mimeType: detected, data } : undefined;
}

class DirectorySession {
  readonly server = new Server({ name: 'cua-spaces', version: '1' }, { capabilities: { tools: {} } });
  readonly client = new Client({ name: 'joule-cua-directory', version: '1' }, { capabilities: {} });
  readonly upstream: StreamableHTTPClientTransport; readonly controller = new AbortController(); readonly transport: Transport; ready = false; done?: Promise<void>;
  constructor(socketPath: string, send: (reply: JSONRPCMessage) => void) {
    this.transport = { async start() {}, async close() { this.onclose?.(); }, async send(reply) { send(reply); } };
    this.upstream = new StreamableHTTPClientTransport(localMcp, { fetch: localFetch(socketPath), reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 } });
    this.server.setRequestHandler(ListToolsRequestSchema, async (req, { signal }) => {
      try { const p = await this.client.request({ method: 'tools/list', params: { cursor: req.params?.cursor } }, ListToolsResultSchema, { signal }); return { nextCursor: p.nextCursor, tools: p.tools.filter(t => Object.hasOwn(bridgeTools, t.name)).map(t => bridgeTools[t.name]!) }; }
      catch { throw new McpError(ErrorCode.InternalError, '无法读取 Cua 工具目录'); }
    });
    this.server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
      const normalized = parseToolArgs(params.name, params.arguments ?? {}); if (!normalized) throw new McpError(ErrorCode.InvalidParams, '不支持此设备操作或参数。');
      const cards = spaceCards(await this.readDirectory('list_spaces', {}, signal));
      if (params.name === 'list_spaces') return { content: [{ type: 'text', text: JSON.stringify(cards) }] };
      const space = normalized.space as string, matching = cards.filter(c => c.id === space);
      if (!deviceId.test(space) || !matching.length) throw new McpError(ErrorCode.InvalidParams, '未登记此设备 ID，请使用 list_spaces 返回的完整 ID。', { reason: 'space_not_registered' });
      if (matching.length > 1) throw new McpError(ErrorCode.InternalError, 'Cua 目录中此设备 ID 出现多次，无法确认目标。', { reason: 'space_ambiguous' });
      if (params.name === 'list_tools') return { content: [{ type: 'text', text: JSON.stringify(driverDirectory(await this.readDirectory('list_tools', normalized, signal))) }] };
      return this.forwardOperation(params.name, normalized, signal);
    });
  }
  private async forwardOperation(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    let res: CallToolResult;
    try { res = await this.client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { signal }); }
    catch { throw new McpError(ErrorCode.InternalError, 'Cua 未能完成设备操作。', { reason: 'device_operation_failed' }); }
    if (res.isError) return { isError: true, content: [{ type: 'text', text: res.content.flatMap(p => p.type === 'text' ? [p.text] : []).join('\n').trim().slice(0, 4000) || 'Cua 设备操作返回错误。' }] };
    const content: CallToolResult['content'] = []; let imageCount = 0;
    for (const part of res.content) {
      if (part.type === 'text') content.push({ type: 'text', text: part.text });
      else if (part.type === 'image') { const ok = imageCount < 4 ? validatedImage(part.data, part.mimeType) : undefined; if (ok) { imageCount++; content.push(ok); } else content.push({ type: 'text', text: '[Cua 图片超出格式或大小限制，已省略]' }); }
      else if (part.type === 'resource') content.push({ type: 'text', text: 'text' in part.resource ? `[Cua 资源：${part.resource.uri}]\n${part.resource.text}` : '[Cua 二进制资源已省略]' });
      else if (part.type === 'resource_link') content.push({ type: 'text', text: `[Cua 链接，未访问] ${part.uri}` });
      else if (part.type === 'audio') content.push({ type: 'text', text: '[Cua 音频已省略]' });
    }
    return { content, ...(isRecord(res.structuredContent) ? { structuredContent: res.structuredContent } : {}) };
  }
  private async readDirectory(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    let result: CallToolResult | undefined;
    try { const r = await this.client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema, { signal }); if (!r.isError) result = r; } catch {}
    if (!result) throw new McpError(ErrorCode.InternalError, '无法读取 Cua 目录，请检查 Spaces 连接。', { reason: 'directory_unavailable' });
    const block = result.content[0]; if (result.content.length !== 1 || block?.type !== 'text') throw invalidDirectory();
    try { return JSON.parse(block.text); } catch { throw invalidDirectory(); }
  }
  async start() { await this.client.connect(this.upstream, { signal: this.controller.signal, timeout: 10_000 }); if (this.client.getServerVersion()?.name !== 'cua-spaces' || !this.client.getServerCapabilities()?.tools) throw new Error('wrong_local_server'); this.controller.signal.throwIfAborted(); await this.server.connect(this.transport); this.ready = true; }
  close() { if (this.done) return this.done; this.controller.abort(); return this.done = (async () => { await this.server.close().catch(() => {}); const d = setTimeout(() => { void this.client.close().catch(() => {}); }, 2000); try { await this.upstream.terminateSession(); } catch {} finally { clearTimeout(d); await this.client.close().catch(() => {}); } })(); }
}

type Session = { directory: DirectorySession; request?: { id: string | number; timer: NodeJS.Timeout } };
export function serveConnection(socket: WebSocket, socketPath: string, pairing?: PairingSlots) {
  const sessions = new Map<string, Session>(); let inFlight = 0, closed = false, pongDeadline: NodeJS.Timeout | undefined;
  const send = (frame: object) => { if (closed || socket.readyState !== WebSocket.OPEN) return; const d = JSON.stringify(frame), sz = Buffer.byteLength(d); if (sz > frameBytes || socket.bufferedAmount + sz > 2 * frameBytes) throw new Error('outbound_limit'); socket.send(d); };
  const release = (s: Session) => { if (s.request) { clearTimeout(s.request.timer); s.request = undefined; inFlight--; } };
  const drop = (id: string, notify: boolean) => { const s = sessions.get(id); if (!s) return; release(s); if (notify && !s.directory.done) { try { send({ session: id, close: true }); } catch { socket.close(4002, 'backpressure'); } } void s.directory.close().finally(() => { if (sessions.get(id) === s) sessions.delete(id); }); };
  async function receive(event: MessageEvent) {
    if (event.data === 'pong') { clearTimeout(pongDeadline); pongDeadline = undefined; return; }
    if (typeof event.data !== 'string' || Buffer.byteLength(event.data) > requestBytes + 4096) throw new Error('invalid_frame');
    const frame = JSON.parse(event.data); if (!isRecord(frame) || typeof frame.session !== 'string' || !sessionId.test(frame.session)) throw new Error('invalid_session');
    const id = frame.session; if (frame.close === true && !('message' in frame)) return void drop(id, false);
    const parsed = JSONRPCMessageSchema.safeParse(frame.message); if (!parsed.success || !('method' in parsed.data)) return void drop(id, true);
    const msg = parsed.data; let s = sessions.get(id);
    if (pairing && !s && msg.method === pairMethod && 'id' in msg) { let result: Record<string, unknown> = { status: 'unavailable' }; try { result = pairing.request(msg.params ?? {}); } catch {} return void send({ session: id, message: { jsonrpc: '2.0', id: msg.id, result } }); }
    if (!methods.has(msg.method)) { if ('id' in msg) send({ session: id, message: { jsonrpc: '2.0', id: msg.id, error: { code: ErrorCode.MethodNotFound, message: '不提供此方法' } } }); return; }
    if (s?.directory.done) return;
    if (!s && (msg.method !== 'initialize' || !('id' in msg) || sessions.size >= 16)) return void send({ session: id, close: true });
    if (s && (!s.directory.ready || msg.method === 'initialize')) return void drop(id, true);
    if (msg.method === 'notifications/cancelled') { if (s?.request && s.request.id === msg.params?.requestId) { s.directory.transport.onmessage?.(msg); drop(id, true); } return; }
    if ('id' in msg && (s?.request || inFlight >= 4)) return void send({ session: id, message: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '目录查询繁忙' } } });
    const fresh = !s;
    if (!s) {
      const directory = new DirectorySession(socketPath, reply => { const a = sessions.get(id); if (a?.directory !== directory || a.directory.done || !('id' in reply) || reply.id !== a.request?.id) return; release(a); try { send({ session: id, message: reply }); } catch { drop(id, true); } });
      s = { directory }; sessions.set(id, s);
    }
    if ('id' in msg) { s.request = { id: msg.id, timer: setTimeout(() => drop(id, true), 60_000) }; inFlight++; }
    try { if (fresh) await s.directory.start(); if (!closed && !s.directory.done) s.directory.transport.onmessage?.(msg); } catch { drop(id, true); }
  }
  const heartbeat = setInterval(() => { if (closed || socket.readyState !== WebSocket.OPEN) return; socket.send('ping'); if (!pongDeadline) pongDeadline = setTimeout(() => socket.close(4001, 'heartbeat'), 10_000); }, 30_000);
  const stop = () => { closed = true; clearInterval(heartbeat); clearTimeout(pongDeadline); return Promise.all([...sessions.entries()].map(([id, s]) => { drop(id, false); return s.directory.close(); })); };
  socket.addEventListener('close', () => { void stop(); }, { once: true });
  socket.addEventListener('message', event => { if (!closed) void receive(event).catch(() => socket.close(4002, 'invalid frame')); });
  return stop;
}
