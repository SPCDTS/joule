import { copyJson } from '@earendil-works/chord/json';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import { Type } from 'typebox';
import { Check } from 'typebox/value';
import type { Env } from '../env';
import { connectionDigest, MCP_CONFIG, serverDigest, type McpLimits } from '../mcp/config';
import type { McpAuthority } from '../mcp/policy';
import { boundedJson, boundedMcpText, convertMcpResult, mcpFailure } from '../mcp/schema';
import { McpConnection } from '../mcp/transport';
import { cleanFileName, imageMime } from '../media/model';
import { temporaryFileRef } from '../sandbox/object-files';
import { HttpError } from '../shared/http';
import { androidCapability, type AndroidCapability } from './android';
import { Card, CuaDeviceId, cuaCards, cuaSpacePermitted, deviceAlias, type CuaCard, type CuaSpaceFilter } from './contracts';

export const cuaTools = ['list_spaces', 'list_tools', 'space_bash', 'space_job', 'space_write', 'call_tool'] as const;
const CUA_DRIVER_READ_ONLY_TOOLS = new Set(['list_windows', 'list_apps', 'list_sessions', 'get_window_state', 'get_desktop_state', 'get_browser_state', 'get_screen_size', 'get_cursor_position', 'get_accessibility_tree', 'get_config', 'get_session', 'get_guide', 'get_agent_cursor_state', 'get_recording_state', 'clipboard_read', 'parse_visual_regions', 'verify_state', 'zoom', 'debug_window_info', 'health_report', 'check_for_update']);
export const isCuaDeviceOperation = (name: string) => name === 'space_bash' || name === 'space_job' || name === 'space_write' || name === 'call_tool';
export const isCuaTool = (name: string) => cuaTools.some(tool => tool === name);
export const isCuaVisibleGatewayTool = (name: string) => name === 'list_spaces' || name === 'space_bash' || name === 'space_job' || name === 'space_write';
export const isCuaReadOnlyTool = (name: string) => name === 'list_spaces' || name === 'list_tools';
export const isCuaDesktopDriverReadOnly = (remoteToolName: string, args?: unknown) =>
  CUA_DRIVER_READ_ONLY_TOOLS.has(remoteToolName) || (remoteToolName === 'check_permissions' && isPlainRecord(args) && args.prompt === false);
export function cuaCallIsReadOnly(name: string, args: Record<string, unknown>) {
  if (isCuaReadOnlyTool(name)) return true;
  if (name === 'space_job') return args.action === 'list' || args.action === 'status' || args.action === 'logs';
  if (name !== 'call_tool' || (typeof args.space === 'string' && args.space.startsWith('android:')) || typeof args.tool !== 'string') return false;
  return isCuaDesktopDriverReadOnly(args.tool, args.arguments);
}
export const cuaSubject = (a: McpAuthority) => a.trust === 'trusted' && a.scope === 'owner';
export async function cuaDirectory(env: Env) {
  const registry = env.REGISTRY.getByName('main'), config = await registry.mcpConfig();
  const server = config.servers.find(row => row.id === 'cua' && row.transport.kind === 'reverse-websocket');
  const view = { configured: !!server, enabled: !!(config.enabled && server?.enabled), online: false, available: false,
    revision: server?.access.revision, tools: server?.tools.allow ?? [], devices: [] as CuaCard[], error: undefined as 'directory_unavailable' | undefined };
  if (!server) return view;
  const signal = AbortSignal.timeout(MCP_CONFIG.limits.callMs);
  let connection: McpConnection | undefined;
  try {
    view.online = await env.BRIDGE.getByName('mcp-reverse:' + connectionDigest(server)).reverseOnline();
    if (!view.enabled || !view.online || !server.tools.allow.includes('list_spaces')) return view;
    connection = await McpConnection.open(server, env, config.limits, signal, () => {});
    const devices = cuaCards(await connection.callTool('list_spaces', {}, { scope: 'owner' }, signal)).filter(row => !row.id.startsWith('android:'));
    if (!await registry.mcpServerCurrent('cua', serverDigest(server))) throw new HttpError(409, 'conflict');
    return { ...view, available: true, devices };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return { ...view, error: 'directory_unavailable' as const };
  } finally { await connection?.close(); }
}
export const CuaSnapshot = Type.Object({
  revision: Type.String(), spaces: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 1024 }), desktop: Type.Optional(Type.Literal(1)), native: Type.Optional(Type.Literal(1)),
  caps: Type.Optional(Type.Record(CuaDeviceId, Type.Record(Type.String({ pattern: '^(screen|interaction|sensitive)$' }), Type.String({ pattern: '^[a-f0-9]{32}$' })), { maxProperties: 64 })),
  grants: Type.Optional(Type.Record(CuaDeviceId, Type.String({ pattern: '^[a-f0-9]{32}$' }), { maxProperties: 64 })),
});
const strict = { additionalProperties: false } as const, str = (minLength: number, maxLength: number, pattern?: string) => Type.String({ minLength, maxLength, ...(pattern ? { pattern } : {}) });
const toolQuery = Type.Object({ space: CuaDeviceId, service: Type.Literal('driver'), name: Type.Optional(Type.String({ maxLength: 128 })) }, strict);
const bashQuery = Type.Object({ space: CuaDeviceId, command: str(1, 32768), timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }, strict);
const writeQuery = Type.Object({ space: CuaDeviceId, path: str(1, 4096), content: Type.String({ maxLength: 262144 }) }, strict);
const driverCallQuery = Type.Object({ space: CuaDeviceId, service: Type.Literal('driver'), tool: str(1, 128, '^[a-zA-Z0-9_.-]+$'), arguments: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, strict);
const jobId = str(1, 128, '^[A-Za-z0-9._-]+$'), jobListQuery = Type.Object({ space: CuaDeviceId, action: Type.Literal('list') }, strict), jobTargetQuery = Type.Object({ space: CuaDeviceId, action: Type.Union([Type.Literal('status'), Type.Literal('cancel')]), job: jobId }, strict), jobLogsQuery = Type.Object({ space: CuaDeviceId, action: Type.Literal('logs'), job: jobId, offset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 262144 })), follow_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 25000 })) }, strict);
const jobStartQuery = Type.Object({ space: CuaDeviceId, action: Type.Literal('start'), command: Type.Optional(str(1, 32768)), until: Type.Optional(Type.Object({ file: Type.Optional(str(1, 4096)), port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })), host: Type.Optional(str(1, 253)), command: Type.Optional(str(1, 32768)), pr_checks: Type.Optional(str(1, 256)), interval: Type.Optional(Type.Integer({ minimum: 1, maximum: 300 })) }, strict)), name: Type.Optional(str(1, 80)), cwd: Type.Optional(str(1, 4096)), env: Type.Optional(Type.Record(Type.String(), Type.String({ maxLength: 4096 }), { maxProperties: 64 })), timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 86400 })) }, strict);
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function validJobStart(args: Record<string, unknown>): boolean {
  if (!Check(jobStartQuery, args) || (args.command !== undefined) === (args.until !== undefined)) return false;
  if (typeof args.command === 'string' && args.command.includes('\0') || typeof args.name === 'string' && /[\r\n\0]/.test(args.name) || typeof args.cwd === 'string' && args.cwd.includes('\0')) return false;
  if (args.until !== undefined) {
    const u = args.until, conds = (['file', 'port', 'command', 'pr_checks'] as const).filter(k => u[k] !== undefined);
    if (conds.length !== 1 || [u.file, u.command, u.pr_checks].some(v => typeof v === 'string' && v.includes('\0')) || (u.host !== undefined && (u.port === undefined || /[\s\0]/.test(u.host)))) return false;
  }
  return !args.env || Object.entries(args.env).every(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) && !v.includes('\0'));
}
export function cuaQueryAllowed(tool: string, args: unknown, allowed?: readonly string[] | CuaSpaceFilter) {
  if (Array.isArray(allowed) && allowed.length === 0) return false;
  if (allowed && !Array.isArray(allowed)) {
    const f = allowed as CuaSpaceFilter;
    if (!f.desktop && f.spaces.length === 0) return false;
  }
  if (tool === 'list_spaces') return Check(Type.Object({}, strict), args);
  if (isPlainRecord(args) && typeof args.space === 'string' && args.space.startsWith('android:') && tool !== 'list_tools' && tool !== 'call_tool') return false;
  const valid = tool === 'list_tools' ? Check(toolQuery, args) : tool === 'space_bash' ? Check(bashQuery, args) && !args.command.includes('\0')
    : tool === 'space_write' ? Check(writeQuery, args) && !args.path.includes('\0') && Buffer.byteLength(args.content, 'utf8') <= 256 * 1024
    : tool === 'space_job' ? isPlainRecord(args) && (args.action === 'list' ? Check(jobListQuery, args) : args.action === 'status' || args.action === 'cancel' ? Check(jobTargetQuery, args) : args.action === 'logs' ? Check(jobLogsQuery, args) : args.action === 'start' && validJobStart(args))
    : tool === 'call_tool' && Check(driverCallQuery, args) && (args.arguments === undefined || isPlainRecord(args.arguments));
  return valid && isPlainRecord(args) && typeof args.space === 'string' && cuaSpacePermitted(args.space, allowed);
}
const toolList = Type.Array(Type.Object({ name: Type.String(), description: Type.Optional(Type.String()), inputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())), outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())), annotations: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }));
const driverDirectory = Type.Object({ service: Type.Literal('driver'), tools: toolList }), spacesOutput = Type.Object({ spaces: Type.Array(Card) }), toolsOutput = Type.Object({ tools: toolList });
export const cuaOutput = (server: string, name: string) => server === 'cua' ? (name === 'list_spaces' ? spacesOutput : name === 'list_tools' ? toolsOutput : undefined) : undefined;
export function parseDesktopDriverDirectory(remote: CallToolResult): Tool[] | undefined {
  const block = remote.content[0];
  if (remote.isError || remote.content.length !== 1 || block?.type !== 'text') return undefined;
  let data: unknown;
  try { data = JSON.parse(block.text); } catch { return undefined; }
  if (!Check(driverDirectory, data)) return undefined;
  return data.tools.map(({ name, description, inputSchema, outputSchema, annotations }) => ({
    name,
    description: description ?? '',
    inputSchema: (inputSchema && inputSchema.type === 'object' ? inputSchema : { ...(inputSchema ?? {}), type: 'object' }) as Tool['inputSchema'],
    ...(outputSchema && outputSchema.type === 'object' ? { outputSchema: outputSchema as Tool['outputSchema'] } : {}),
    ...(annotations ? { annotations: annotations as Tool['annotations'] } : {}),
  }));
}
export async function cuaDriverCallResult(
  remoteToolName: string,
  remote: CallToolResult,
  limits: McpLimits,
  env: Env,
  scope: string,
): Promise<ToolExecutionResult> {
  try {
    const converted = convertMcpResult(remote, undefined, limits);
    if (remote.isError || converted.isError || !converted.output) return converted;
    const nextOutput: NonNullable<ToolExecutionResult['output']> = [], imagePaths: string[] = [];
    let invalidImages = 0;
    const sandbox = env.SANDBOX.getByName(scope), label = cleanFileName(remoteToolName || 'screenshot').replace(/\.+$/, '') || 'screenshot';
    for (const part of converted.output) {
      if (part.type !== 'image') { nextOutput.push(part); continue; }
      const raw = Buffer.from(part.data, 'base64'), detected = imageMime(raw);
      if (!raw.length || !detected || detected !== part.mimeType || raw.toString('base64') !== part.data || (detected === 'image/png' && (raw.length < 33 || raw.toString('ascii', 12, 16) !== 'IHDR'))) { invalidImages++; continue; }
      const path = temporaryFileRef(`cua/${crypto.randomUUID().slice(0, 8)}-${label}.${detected.split('/')[1] ?? 'png'}`);
      await sandbox.writeObject(path, raw);
      imagePaths.push(path);
      nextOutput.push(part);
    }
    if (invalidImages && !imagePaths.length && remote.content.every(p => p.type === 'image') && converted.structuredOutput === undefined) return mcpFailure('cua_result_invalid');
    if (invalidImages || imagePaths.length) {
      const suffix = [invalidImages ? '[Cua 图片内容无效，已省略]' : '', imagePaths.length === 1 ? `[已保存截图 path: ${imagePaths[0]}（可用于 sendIM.attachments / generate_image.images / read）]` : imagePaths.length > 1 ? `[已保存截图 paths: ${JSON.stringify(imagePaths)}]` : ''].filter(Boolean).join('\n');
      const firstText = nextOutput.find(p => p.type === 'text');
      if (firstText?.type === 'text') firstText.text = !firstText.text ? boundedMcpText(suffix) : firstText.text.length + 1 + suffix.length <= 8000 ? `${firstText.text}\n${suffix}` : boundedMcpText(firstText.text.slice(0, Math.max(0, 7960 - suffix.length)).replace(/[\uD800-\uDBFF]$/, '')) + '\n' + suffix;
      else nextOutput.unshift({ type: 'text', text: boundedMcpText(suffix) });
    }
    const structuredOutput = imagePaths.length ? copyJson(boundedJson({ ...(isPlainRecord(converted.structuredOutput) ? converted.structuredOutput : {}), imagePaths, ...(imagePaths.length === 1 ? { imagePath: imagePaths[0] } : {}) }, limits.structuredBytes, limits.schemaDepth * 3 + 3)) : converted.structuredOutput;
    return { output: nextOutput, ...(structuredOutput === undefined ? {} : { structuredOutput }) };
  } catch { return mcpFailure('cua_result_invalid'); }
}
export async function cuaResult(tool: string, args: Record<string, unknown>, remote: CallToolResult, spaces: readonly string[] | CuaSpaceFilter | undefined, limits: McpLimits, env: Env, scope: string, revision: string, caps: readonly AndroidCapability[] = []): Promise<ToolExecutionResult> {
  try {
    if (isCuaDeviceOperation(tool)) {
      if (tool === 'call_tool') return cuaDriverCallResult(typeof args.tool === 'string' ? args.tool : 'screenshot', remote, limits, env, scope);
      const converted = convertMcpResult(remote, undefined, limits);
      if (remote.isError || converted.isError) return converted;
      if (tool === 'space_job' && converted.structuredOutput === undefined && remote.content.length === 1 && remote.content[0]?.type === 'text' && remote.content[0].text.trimStart().startsWith('{')) {
        try { const parsed: unknown = JSON.parse(remote.content[0].text); if (isPlainRecord(parsed)) return { ...converted, structuredOutput: copyJson(boundedJson(parsed, limits.structuredBytes, limits.schemaDepth * 3 + 3)) }; } catch {}
      }
      return converted;
    }
    if (remote.isError) return mcpFailure('cua_unavailable');
    let directory;
    if (tool === 'list_spaces') {
      const cards = cuaCards(remote, spaces), names: Record<string, string> = await env.REGISTRY.getByName('main').cuaNames(cards.map(c => c.id), revision);
      directory = { spaces: cards.map(c => ({ ...c, name: deviceAlias(names, c.id) ?? c.name })) };
    } else {
      const block = remote.content[0];
      if (remote.content.length !== 1 || block?.type !== 'text') return mcpFailure('cua_directory_invalid');
      const data: unknown = JSON.parse(block.text);
      if (!Check(driverDirectory, data)) return mcpFailure('cua_directory_invalid');
      const native = typeof args.space === 'string' && args.space.startsWith('android:'), filterName = native && typeof args.name === 'string' && args.name ? args.name : undefined;
      directory = { tools: data.tools.filter(t => !native || (caps.some(c => c === androidCapability(t.name)) && (!filterName || t.name === filterName || t.name.includes(filterName)))).map(({ name, description, inputSchema, outputSchema, annotations }) => ({ name, description: description ?? '', ...(inputSchema ? { inputSchema } : {}), ...(native && outputSchema ? { outputSchema } : {}), ...(native && annotations ? { annotations } : {}) })) };
    }
    return { structuredOutput: boundedJson(directory, limits.structuredBytes, limits.schemaDepth * 3 + 3), output: [{ type: 'text', text: tool === 'list_spaces' ? '设备卡见 structuredContent.spaces。' : 'Driver 工具目录见 structuredContent.tools。' }] };
  } catch { return mcpFailure(isCuaDeviceOperation(tool) ? 'cua_result_invalid' : 'cua_directory_invalid_or_too_large'); }
}
