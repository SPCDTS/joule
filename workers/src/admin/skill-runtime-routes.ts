import { Check } from "typebox/value";
import type { AdminRoute } from "./routes";
import { HttpError, adminJson as json } from "./http";
import { isQqConversationScope } from "../shared/qq-scope";
import { SkillNameSchema } from "../skill-runtime/manifest";

export const SKILL_RUNTIME_ROUTES: AdminRoute[] = [
  {
    method: "GET",
    path: "/admin/skill-runtime",
    handle: async ({ env }) => {
      const registry = env.REGISTRY.getByName("main");
      const [overview, threads] = await Promise.all([
        registry.skillRuntimeAdminOverview(),
        env.BRIDGE.getByName("napcat").threadList().catch(() => []),
      ]);
      const skills = await Promise.all(overview.map(async item => {
        try {
          const state = await env.SANDBOX.getByName("skill-state:" + item.skill).skillStateList(item.skill);
          return { ...item, state };
        } catch {
          return { ...item, state: { error: "unavailable" as const } };
        }
      }));
      const groups = threads
        .filter(thread => isQqConversationScope(thread.key))
        .map(thread => ({ key: thread.key, ...(thread.name ? { name: thread.name } : {}) }));
      return json({ skills, groups });
    },
  },
  {
    method: "POST",
    path: /^\/admin\/skill-runtime\/(?<name>[^/]{1,128})\/state\/clear$/,
    handle: async ({ env, params }) => {
      if (!Check(SkillNameSchema, params.name)) throw new HttpError(400, "invalid_skill");
      const registry = env.REGISTRY.getByName("main");
      await env.SANDBOX.getByName("skill-state:" + params.name).skillStateClear(params.name);
      await registry.skillRuntimeAuthResolved(params.name);
      return json({ skill: params.name, cleared: true });
    },
  },
];
