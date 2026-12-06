import type { Env } from '../env';
import type { ThreadMcp } from './index';
import type { McpAuthority, McpReviewOrigin } from './access';
import type { McpGrant, McpGrantInput } from './policy';
import type { McpChange } from './manage';

/** MCP 管理域的 RPC 契约；写操作走执行对象，只读走 AgentReadView。 */
type McpReviewResult = { status: string; result?: { isError?: boolean; output: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] } };
export interface McpAdminRpc {
  mcpSetAccess(scope: string, server: string, input: McpGrantInput, expected: string): Promise<McpGrant>;
  mcpReviewApproval(scope: string, id: string, decision: "approve" | "reject"): Promise<McpReviewResult>;
}

interface McpAdminHost {
  env: Pick<Env, 'REGISTRY'>;
  initialize(): Promise<void>;
  prepare(scope: string): Promise<void>;
  open(): Promise<ThreadMcp | undefined>;
  generation(): Promise<number>;
  currentAuthority(original: McpAuthority): Promise<McpReviewOrigin | undefined>;
  publish(): Promise<void>;
  audit(kind: string, detail: object): Promise<unknown>;
}

/** 目录刷新、授权与审批的管理事务，不决定 agent 的执行时机。 */
export class McpAdmin implements McpAdminRpc {
  constructor(private readonly host: McpAdminHost) {}
  private async open(scope?: string): Promise<ThreadMcp> {
    if (scope !== undefined) await this.host.prepare(scope);
    const mcp = await this.host.open();
    if (!mcp) throw new Error('mcp_unavailable');
    await mcp.syncConfig(await this.host.env.REGISTRY.getByName('main').mcpConfig(scope ?? mcp.scope));
    return mcp;
  }
  private async reviewer(scope: string): Promise<McpAuthority> {
    return { scope, actor: 'admin:web', owner: true, kind: 'message', generation: await this.host.generation(), replyChannel: 'web' };
  }
  async mcpSetAccess(scope: string, server: string, input: McpGrantInput, expected: string): ReturnType<McpAdminRpc['mcpSetAccess']> {
    const mcp = await this.open(scope), grant = await mcp.setAccess(scope, server, input, expected, await this.reviewer(scope));
    await mcp.refreshAll(); await this.host.publish(); return grant;
  }
  async mcpReviewApproval(scope: string, id: string, decision: 'approve' | 'reject'): ReturnType<McpAdminRpc['mcpReviewApproval']> {
    const mcp = await this.open(scope);
    const reviewed = await mcp.reviewApproval(scope, id, decision, await this.reviewer(scope), async original => {
      if (original.scope !== scope || original.generation !== await this.host.generation()) return;
      return this.host.currentAuthority(original);
    });
    await this.host.publish();
    if (!reviewed.result) return { status: reviewed.status };
    return { status: reviewed.status, result: { isError: reviewed.result.isError, output: (reviewed.result.output ?? []).map(content =>
      content.type === 'text' ? { type: 'text' as const, text: content.text } : { type: 'image' as const, data: content.data, mimeType: content.mimeType }) } };
  }
  async refreshMcp(): Promise<{ server: string; status: string; tools: number }[]> {
    const result = await (await this.open()).refreshAll();
    await this.host.publish(); return result;
  }
  async recordMcpChange(change: McpChange): Promise<void> {
    await this.host.initialize();
    await this.host.audit('mcp_management', { action: change.action, server: change.server, source: 'admin' });
  }
}
