import { sha256Hex } from "../shared/hash";
import { defaultSandboxId, resourceSandboxName } from "./resources";

type Group = {
  root: string;
  store: string;
  targets: string[];
  refs: { id: string; sandbox: string; branch: string }[];
};

export type StagingRetirement = { plan: string; target: string; execute: boolean };

export function retirementGroup(origin: string, input: StagingRetirement) {
  if (origin !== "https://joule-staging.spcdts.dev" || sha256Hex(input.plan) !== "84093259c4fefdfede3bb74ed2478e77c0e2fe30473d4bb2fb0dfa5f2284206c") return null;
  const groups = JSON.parse(input.plan) as Group[];
  const group = groups.find(g => g.targets.includes(input.target));
  if (!group || input.target === defaultSandboxId("owner")) return null;
  return { ...group, name: resourceSandboxName(input.target), rootTarget: group.root === input.target };
}
