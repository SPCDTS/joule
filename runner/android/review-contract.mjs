// Normalize only presentation strings at known descriptor/schema positions. Unknown
// keys, dialects, malformed values and literal data remain part of the review.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const schemaMaps = new Set(['properties', 'patternProperties', 'definitions', '$defs', 'dependentSchemas', 'dependencies']);
const schemaNodes = new Set(['additionalProperties', 'unevaluatedProperties', 'propertyNames', 'additionalItems',
  'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else', 'contentSchema']);
const schemaLists = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const isText = (key, value) => (key === 'title' || key === 'description') && typeof value === 'string';

function schema(node) {
  if (!isObject(node)) return node;
  return Object.fromEntries(Object.entries(node)
    .filter(([key, value]) => !isText(key, value) && !(key === '$comment' && typeof value === 'string'))
    .map(([key, value]) => {
      if (schemaMaps.has(key) && isObject(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, sub]) => [name, schema(sub)]))];
      }
      if ((schemaLists.has(key) || key === 'items') && Array.isArray(value)) return [key, value.map(schema)];
      return [key, schemaNodes.has(key) || key === 'items' ? schema(value) : value];
    }));
}

export function reviewContract(tool) {
  const entries = [];
  for (const [key, value] of Object.entries(tool)) {
    if (isText(key, value)) continue;
    if (key === 'annotations' && isObject(value)) {
      // MCP ToolAnnotations.title is display-only. All risk hints and unknown flags are bound.
      const rest = Object.entries(value).filter(([k, v]) => !(k === 'title' && typeof v === 'string'));
      if (rest.length) entries.push([key, Object.fromEntries(rest)]);
    } else {
      entries.push([key, key === 'inputSchema' || key === 'outputSchema' ? schema(value) : value]);
    }
  }
  return ['arc-tool-review-v1', Object.fromEntries(entries)];
}
