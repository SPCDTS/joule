import type { DurableObjectSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/cloudflare';
import type { Env } from '../env';
import { threadOpsSettings } from '../settings';
import { MemoryAdminError, MemoryManager } from './management';
import { MemoryStore, MemoryStoreError, type Profile } from './store';
import type { MemoryEditor } from './editor';
import { ownerIds } from '../policy';
import { RuleService, RuleError, type RuleProposeInput, type RuleConfirmInput, type RuleRevokeInput } from './rules';
import type { ExtractComplete } from './extractor';
import { runConsolidate } from '../maintenance/consolidate';
import { generateProfileProposal } from '../maintenance/profile-proposal';

export interface MemoryAdminHost {
  database: DurableObjectSqliteDatabase;
  storage: DurableObjectStorage;
  env: Pick<Env, 'REGISTRY' | 'QQ_OWNER'>;
  complete: ExtractComplete;
  prepare(namespace: string): Promise<void>;
  publish(): Promise<void>;
  onForget?(namespace: string): void;
}

/** 管理记忆的业务事务；命名空间复核与展示发布由宿主提供。 */
export class MemoryAdmin {
  constructor(private readonly host: MemoryAdminHost) {}
  async store(namespace: string): Promise<MemoryStore> {
    await this.host.prepare(namespace);
    return new MemoryStore(this.host.database, namespace, undefined, ownerIds(this.host.env));
  }
  private async publish<T>(work: Promise<T>): Promise<T> {
    const result = await work;
    await this.host.publish();
    return result;
  }
  private async rules(scope: string) {
    if(!scope.startsWith("private:") || !ownerIds(this.host.env).includes(scope.slice(8)))throw new RuleError("scope");
    return new RuleService(await this.store("owner"),scope);
  }
  async rulePropose(scope:string,input:RuleProposeInput) { return (await this.rules(scope)).propose(input); }
  async ruleConfirm(scope:string,input:RuleConfirmInput) { return this.publish((await this.rules(scope)).confirm(input)); }
  async ruleRevoke(scope:string,input:RuleRevokeInput) { return this.publish((await this.rules(scope)).revoke(input)); }
  async ruleList(scope:string) { return (await this.rules(scope)).list(); }
  async ruleReceipt(scope:string,id:string) { return (await this.rules(scope)).receipt(id); }
  async saveMemory(ns: string, id: number | null, input: MemoryEditor, expectedVersion?: number) {
    return this.publish(new MemoryManager(await this.store(ns)).save(id,input,expectedVersion));
  }
  async decideMemoryCandidate(ns: string,id: number,accept: boolean) {
    return this.publish(new MemoryManager(await this.store(ns)).decideCandidate(id,accept));
  }
  async restoreMemory(ns: string, id: number, options: { expectedVersion: number; versionId?: number }): ReturnType<MemoryManager["restore"]> {
    return this.publish(new MemoryManager(await this.store(ns)).restore(id, options));
  }
  async consolidateMemory(ns: string): ReturnType<typeof runConsolidate> {
    const store = await this.store(ns);
    const config = threadOpsSettings((await this.host.env.REGISTRY.getByName("main").opsSettings()).value, ns);
    return this.publish(runConsolidate({ db: this.host.database, kv: this.host.storage, store,
      complete: this.host.complete, config, now: Date.now() }));
  }
  async rollbackMemory(ns: string, batchId: string): ReturnType<MemoryManager["rollback"]> {
    return this.publish(new MemoryManager(await this.store(ns)).rollback(batchId));
  }
  async generateMemoryProposal(ns: string): ReturnType<typeof generateProfileProposal> {
    return this.publish(generateProfileProposal(await this.store(ns), this.host.complete, crypto.randomUUID(), true));
  }
  async decideMemoryProposal(ns: string, id: number, decision: "accepted" | "rejected", expectedRevision: string): ReturnType<MemoryManager["decideProposal"]> {
    return this.publish(new MemoryManager(await this.store(ns)).decideProposal(id, decision, expectedRevision));
  }
  async restoreProfile(ns: string, versionId: number, expectedRevision: string): ReturnType<MemoryManager["restoreProfile"]> {
    return this.publish(new MemoryManager(await this.store(ns)).restoreProfile(versionId, expectedRevision));
  }

  async forgetMemory(ns: string, id: number, expectedVersion?: number): Promise<{ status: "forgotten" | "not_found" }> {
    const store = await this.store(ns);
    if (!await store.get(id)) return { status: "not_found" };
    try {
      await store.forget(id, "admin", "面板遗忘", expectedVersion);
    } catch (error) {
      if (error instanceof MemoryStoreError) {
        if (error.message === "没有可修改的记忆，请先用 mem_search 查找") return { status: "not_found" };
        throw new MemoryAdminError(error.message === "memory_admin:conflict" ? "conflict" : "invalid");
      }
      throw error;
    }
    await this.host.publish();
    this.host.onForget?.(ns);
    return { status: "forgotten" };
  }

  async writeProfile(ns: string, text: string, expected: string): Promise<{ status: "ok" | "conflict"; current: Profile } | { status: "invalid"; reason: string }> {
    const store = await this.store(ns);
    try {
      const result = await store.writeProfile(text, expected, { by: "dashboard", reason: "admin_write_profile" });
      await this.host.publish();
      return { status: result.ok ? "ok" : "conflict", current: result.current };
    } catch (error) {
      if (error instanceof MemoryStoreError) return { status: "invalid", reason: error.message };
      throw error;
    }
  }

}
