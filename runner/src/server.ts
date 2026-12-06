import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { Type, type Static, type TSchema } from 'typebox';
import { Check } from 'typebox/value';
import { allowsEnvironment, EnvIdSchema, environmentCaller, EnvironmentStatusSchema, type EnvironmentCaller, type ServerConfig } from './config.ts';
import { Jobs } from './jobs.ts';

const bearerDigest = (value: string) => createHash('sha256').update(value).digest();
export function multiBearerAuth<P>(entries: readonly { principal: P; token: string }[]): (authorization: string) => P | undefined {
  const compiled = entries.map(e => ({ principal: e.principal, digest: bearerDigest('Bearer ' + e.token) }));
  if (new Set(compiled.map(e => e.digest.toString('hex'))).size !== compiled.length) throw new Error('duplicate_bearer_token');
  return authorization => { const actual = bearerDigest(authorization); return compiled.find(e => timingSafeEqual(e.digest, actual))?.principal; };
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; value: unknown } | { ok: false; status: 413 }> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const part of req) { const b = Buffer.from(part); size += b.length; if (size > maxBytes) return { ok: false, status: 413 }; chunks.push(b); }
  return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown };
}

export function createLocalMcpHttpServer<P>(options: { authenticate(auth: string): P | undefined; createSession(p: P): Server; healthz?: () => Record<string, unknown> | Promise<Record<string, unknown>> }) {
  return createServer(async (req, res) => {
    const localHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '') && req.headers.origin === undefined;
    if (req.url === '/healthz' && options.healthz) {
      if (!localHost) return void res.writeHead(403).end();
      if (req.method !== 'GET') return void res.writeHead(405, { Allow: 'GET' }).end();
      try { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(await options.healthz())); }
      catch { if (!res.headersSent) res.writeHead(500, { 'Cache-Control': 'no-store' }).end(); }
      return;
    }
    const principal = options.authenticate(req.headers.authorization ?? '');
    if (principal === undefined) return void res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Cache-Control': 'no-store' }).end();
    if (!localHost) return void res.writeHead(403).end();
    if (req.url !== '/mcp') return void res.writeHead(404).end();
    if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
    if (!req.headers['content-type']?.startsWith('application/json')) return void res.writeHead(415).end();
    try {
      const body = await readJsonBody(req, 512 * 1024);
      if (!body.ok) return void res.writeHead(body.status).end();
      const session = options.createSession(principal), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once('close', () => { void transport.close().catch(() => undefined); void session.close().catch(() => undefined); });
      await session.connect(transport); await transport.handleRequest(req, res, body.value);
    } catch { if (!res.headersSent) res.writeHead(400).end(); }
  });
}

const uuid = Type.String({ pattern: '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$' });
const timeout = Type.Optional(Type.Integer({ minimum: 1000, maximum: 1200000, description: '含排队在内的任务期限，毫秒。默认 120000。' }));
const shell = { requestId: uuid, script: Type.String({ minLength: 1, maxLength: 65536 }), cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 2048, description: '来宾中的目录，相对路径基于该环境工作目录。' })), timeoutMs: timeout };
const obj = <T extends Record<string, TSchema>>(p: T) => Type.Object(p, { additionalProperties: false });
const receiptSchema = obj({ requestId: uuid, jobId: uuid, sessionId: Type.Optional(uuid), deadline: Type.Number(), state: Type.Union(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'unknown'].map(x => Type.Literal(x))), result: Type.Optional(obj({ exitCode: Type.Integer(), stdout: Type.String(), stderr: Type.String(), truncated: Type.Boolean() })), error: Type.Optional(Type.String()), details: Type.Union([Type.Literal('retained'), Type.Literal('archived')]), resultSummary: Type.Optional(obj({ exitCode: Type.Integer(), truncated: Type.Boolean() })) });
interface Registered { tool: Tool; call(args: unknown, caller: EnvironmentCaller): Promise<CallToolResult> }
const result = (value: object): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: { ...value } });

function toolCatalog(config: ServerConfig, jobs: Jobs): Registered[] {
  const registered: Registered[] = [], environment = { envId: EnvIdSchema };
  const add = <T extends TSchema>(name: string, description: string, schema: T, outputSchema: TSchema, readOnly: boolean, fn: (args: Static<T>, caller: EnvironmentCaller) => CallToolResult | Promise<CallToolResult>) => {
    registered.push({ tool: { name, description, inputSchema: schema as Tool['inputSchema'], outputSchema: outputSchema as Tool['outputSchema'], annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: true, openWorldHint: true } }, async call(args, caller) { if (!Check(schema, args)) throw new Error('invalid_arguments'); return fn(args, caller); } });
  };
  const targetFor = (c: EnvironmentCaller, envId: string) => { if (!allowsEnvironment(c.environments, envId)) throw new Error('environment_denied'); const t = config.targets.find(x => x.id === envId); if (!t) throw new Error('environment_not_found'); return t; };
  add('env_list', '列出当前调用身份可用的临时 Windows Sandbox，返回 envId、工作目录和用途。', obj({}), obj({ environments: Type.Array(obj({ envId: EnvIdSchema, kind: Type.Union([Type.Literal('persistent'), Type.Literal('sandbox')]), workdir: Type.String(), instructions: Type.String(), drainOnly: Type.Optional(Type.Boolean()) })) }), true, (_a, c) => result({ environments: config.targets.filter(t => allowsEnvironment(c.environments, t.id)).map(t => ({ envId: t.id, kind: 'sandbox', workdir: 'C:\\AgentWork', instructions: t.instructions ?? '' })) }));
  add('env_submit', '在 envId 指定的临时 Windows Sandbox 执行 PowerShell。文件在 session 关闭或到期后清除。首次省略 sessionId，后续命令沿用。重试需使用同一 requestId 和参数。用 env_job_get 查询收据，unknown 时先核实结果。', obj({ ...environment, ...shell, sessionId: Type.Optional(uuid) }), receiptSchema, false, (a, c) => result(jobs.submit(c.subject, targetFor(c, a.envId), a.requestId, { kind: 'powershell', script: a.script, cwd: a.cwd, timeoutMs: a.timeoutMs ?? 120000 }, a.sessionId)));
  add('env_status', '独立只读环境状态，不进入执行队列、不创建或启动 sandbox。返回就绪状态、助手版本、当前身份的任务队列和账本容量。数据库容量为匿名全局指标，不包含其他任务或文件路径。', obj(environment), EnvironmentStatusSchema, true, async (a, c) => result(await jobs.status(c.subject, targetFor(c, a.envId))));
  add('env_job_get', '查询同一 envId、调用身份下的 requestId。unknown 表示执行结果不确定，应继续查询或取消；details=archived 表示正文已归档，仍保留去重和退出摘要，不得重新执行旧请求。', obj({ ...environment, requestId: uuid }), receiptSchema, true, (a, c) => result(jobs.get(c.subject, targetFor(c, a.envId), a.requestId)));
  add('env_job_cancel', '取消当前身份在指定环境中的任务；取消活跃任务会关闭整个临时 session。持续查询直到确认停止。', obj({ ...environment, requestId: uuid }), receiptSchema, false, (a, c) => result(jobs.cancel(c.subject, targetFor(c, a.envId), a.requestId)));
  add('env_close', '关闭临时 sandbox session，销毁其中的文件；返回 closing 时继续查询关闭结果。', obj({ ...environment, sessionId: uuid }), obj({ sessionId: uuid, state: Type.Union([Type.Literal('closing'), Type.Literal('closed')]) }), false, (a, c) => result(jobs.close(c.subject, targetFor(c, a.envId), a.sessionId)));
  return registered;
}

export function createMcpHttpServer(config: ServerConfig, jobs: Jobs, env: NodeJS.ProcessEnv = process.env) {
  const authenticate = multiBearerAuth(config.principals.map(p => { const token = env[p.tokenEnv]; if (!token || token.length < 32) throw new Error('missing_or_short_bearer_token'); return { principal: p.id, token }; }));
  const catalog = toolCatalog(config, jobs);
  return createLocalMcpHttpServer({
    authenticate, healthz: async () => jobs.healthSummary(),
    createSession(principalId) {
      const server = new Server({ name: 'joule-windows', version: '1.0.0' }, { capabilities: { tools: {} }, instructions: '此服务管理宿主机的临时 Windows Sandbox。先用 env_list 查看授权范围。HTTP 断线后用 env_job_get 查询原任务。' });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: catalog.map(t => t.tool) }));
      server.setRequestHandler(CallToolRequestSchema, async req => {
        try { const tool = catalog.find(t => t.tool.name === req.params.name); if (!tool) throw new Error('tool_not_found'); return await tool.call(req.params.arguments ?? {}, environmentCaller(principalId, req.params._meta)); }
        catch (e) { return { isError: true, content: [{ type: 'text', text: e instanceof Error && /^[a-z][a-z0-9_]{0,95}$/.test(e.message) ? e.message : 'operation_failed' }] }; }
      });
      return server;
    },
  });
}
