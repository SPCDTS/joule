import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const ms = Type.Number({ minimum: 0, maximum: 600_000 });
const span = Type.Object({
  name: Type.Union(["probe", "health", "discover", "r2", "open", "catalog", "lease", "daemon", "bind", "fuse"].map(s => Type.Literal(s))),
  us: Type.Integer({ minimum: 0, maximum: 999_999_999 }),
}, strict);
const step = Type.Object({
  name: Type.Union(["home", "machine", "connect", "attach", "project", "branch", "mount"].map(s => Type.Literal(s))),
  ms, spans: Type.Array(span, { maxItems: 24 }),
}, strict);
const profile = Type.Object({ ms, steps: Type.Array(step, { maxItems: 7 }) }, strict);
export const MountProfile = Type.Object({
  mounted: Type.Literal(true), path: Type.String(), timing: Type.Optional(profile),
}, strict);
export type MountTiming = Static<typeof profile> & { containerMs?: number; execRequestMs?: number };
