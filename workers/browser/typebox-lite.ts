// Browser-only lightweight TypeBox-compatible schema builder and validator.
// Type-checking and Vitest suites resolve the full `typebox` package; `build-admin.mjs`
// aliases `typebox` and `typebox/value` to this module in browser bundles.

export type TSchema = Record<string, unknown>;
export type Static<T> = T extends { "~static"?: infer U } ? U : never;

type Props = Record<string, TSchema>;

const regCache = new Map<string, RegExp>();
function cachedRegex(pattern: string): RegExp {
  let re = regCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    regCache.set(pattern, re);
  }
  return re;
}

function makeObject(properties: Props, opts: TSchema = {}): TSchema {
  const required: string[] = [];
  for (const key of Object.keys(properties)) {
    if (!properties[key]?.["~optional"]) required.push(key);
  }
  return required.length
    ? { type: "object", properties, required, ...opts }
    : { type: "object", properties, ...opts };
}

function makePartial(schema: TSchema, opts: TSchema = {}): TSchema {
  if (Array.isArray(schema.anyOf)) return { anyOf: schema.anyOf.map(s => makePartial(s as TSchema)), ...opts };
  if (Array.isArray(schema.allOf)) return { allOf: schema.allOf.map(s => makePartial(s as TSchema)), ...opts };
  const props: Props = {};
  if (schema.properties && typeof schema.properties === "object") {
    for (const [k, v] of Object.entries(schema.properties as Props)) {
      props[k] = { ...v, "~optional": true };
    }
  }
  return { type: "object", properties: props, ...opts };
}

export const Type = {
  String: (opts: TSchema = {}): TSchema => ({ type: "string", ...opts }),
  Number: (opts: TSchema = {}): TSchema => ({ type: "number", ...opts }),
  Integer: (opts: TSchema = {}): TSchema => ({ type: "integer", ...opts }),
  Boolean: (opts: TSchema = {}): TSchema => ({ type: "boolean", ...opts }),
  Null: (opts: TSchema = {}): TSchema => ({ type: "null", ...opts }),
  Literal: (value: string | number | boolean, opts: TSchema = {}): TSchema => ({ const: value, ...opts }),
  Unknown: (opts: TSchema = {}): TSchema => ({ ...opts }),
  Any: (opts: TSchema = {}): TSchema => ({ ...opts }),
  Optional: (schema: TSchema): TSchema => ({ ...schema, "~optional": true }),
  Object: (properties: Props, opts: TSchema = {}): TSchema => makeObject(properties, opts),
  Partial: (schema: TSchema, opts: TSchema = {}): TSchema => makePartial(schema, opts),
  Array: (items: TSchema, opts: TSchema = {}): TSchema => ({ type: "array", items, ...opts }),
  Union: (anyOf: TSchema[], opts: TSchema = {}): TSchema => ({ anyOf, ...opts }),
  Intersect: (allOf: TSchema[], opts: TSchema = {}): TSchema => ({ allOf, ...opts }),
  Record: (keySchema: TSchema, valueSchema: TSchema, opts: TSchema = {}): TSchema =>
    typeof keySchema.pattern === "string"
      ? { type: "object", patternProperties: { [keySchema.pattern]: valueSchema }, ...opts }
      : { type: "object", additionalProperties: valueSchema, ...opts },
  KeyOf: (objectSchema: TSchema, opts: TSchema = {}): TSchema => {
    const props = (objectSchema.properties as Props | undefined) ?? {};
    return { anyOf: Object.keys(props).map(key => ({ const: key })), ...opts };
  },
  Ref: (ref: string, opts: TSchema = {}): TSchema => ({ $ref: ref, ...opts }),
  Cyclic: (defs: Props, root: string, opts: TSchema = {}): TSchema => ({ $defs: defs, $ref: root, ...opts }),
  Enum: (enumObj: readonly (string | number)[] | Record<string, string | number>, opts: TSchema = {}): TSchema => {
    const values = Array.isArray(enumObj)
      ? [...enumObj]
      : Object.keys(enumObj)
        .filter(k => Number.isNaN(Number(k)))
        .map(k => (enumObj as Record<string, string | number>)[k]);
    return { enum: values, ...opts };
  },
};

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b || (Number.isNaN(a) && Number.isNaN(b))) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameJsonValue(a[i], b[i])) return false;
    }
    return true;
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = Object.keys(ra);
  if (keys.length !== Object.keys(rb).length) return false;
  for (const k of keys) {
    if (!Object.hasOwn(rb, k) || !sameJsonValue(ra[k], rb[k])) return false;
  }
  return true;
}

export function Check(schema: TSchema, value: unknown, defs?: Props): boolean {
  const activeDefs = (schema.$defs as Props | undefined) ?? defs;
  if (typeof schema.$ref === "string") {
    const target = activeDefs?.[schema.$ref];
    return target ? Check(target, value, activeDefs) : false;
  }
  if ("const" in schema) return value === schema.const;
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  if (Array.isArray(schema.anyOf)) {
    for (const branch of schema.anyOf) {
      if (Check(branch as TSchema, value, activeDefs)) return true;
    }
    return false;
  }
  if (Array.isArray(schema.allOf)) {
    for (const part of schema.allOf) {
      if (!Check(part as TSchema, value, activeDefs)) return false;
    }
    return true;
  }

  const kind = schema.type;
  if (kind === undefined) return true;
  if (kind === "null") return value === null;
  if (kind === "boolean") return typeof value === "boolean";
  if (kind === "string") {
    if (typeof value !== "string") return false;
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return false;
    if (typeof schema.pattern === "string" && !cachedRegex(schema.pattern).test(value)) return false;
    return true;
  }
  if (kind === "number" || kind === "integer") {
    if (typeof value !== "number") return false;
    if (kind === "integer" ? !Number.isInteger(value) : !Number.isFinite(value)) return false;
    if (typeof schema.minimum === "number" && value < schema.minimum) return false;
    if (typeof schema.maximum === "number" && value > schema.maximum) return false;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return false;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return false;
    return true;
  }
  if (kind === "array") {
    if (!Array.isArray(value)) return false;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return false;
    const itemSchema = schema.items as TSchema | undefined;
    if (itemSchema) {
      for (let i = 0; i < value.length; i++) {
        if (!Check(itemSchema, value[i], activeDefs)) return false;
      }
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (sameJsonValue(value[i], value[j])) return false;
        }
      }
    }
    return true;
  }
  if (kind === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) return false;
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) return false;
    const required = schema.required as string[] | undefined;
    if (required) {
      for (const key of required) {
        if (!Object.hasOwn(record, key) || record[key] === undefined) return false;
      }
    }
    const props = schema.properties as Props | undefined;
    const patternProps = schema.patternProperties as Props | undefined;
    const additional = schema.additionalProperties;
    for (const key of keys) {
      const propValue = record[key];
      if (props && Object.hasOwn(props, key)) {
        const propSchema = props[key]!;
        if (propValue === undefined && propSchema["~optional"]) continue;
        if (!Check(propSchema, propValue, activeDefs)) return false;
        continue;
      }
      let matchedPattern = false;
      if (patternProps) {
        for (const pattern of Object.keys(patternProps)) {
          if (cachedRegex(pattern).test(key)) {
            matchedPattern = true;
            if (!Check(patternProps[pattern]!, propValue, activeDefs)) return false;
          }
        }
      }
      if (!matchedPattern) {
        if (additional === false) return false;
        if (additional && typeof additional === "object" && !Check(additional as TSchema, propValue, activeDefs)) return false;
      }
    }
    return true;
  }
  return true;
}
