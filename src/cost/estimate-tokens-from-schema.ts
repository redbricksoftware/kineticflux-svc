const PER_FIELD_TOKENS = 12;
const PER_NESTED_OBJECT_OVERHEAD = 4;
const PER_ARRAY_ITEM_TOKENS = 8;
const FALLBACK_HEURISTIC = 256;
const MAX_ARRAY_ITEMS_DEFAULT = 10;

interface AnySchema {
  type?: string;
  properties?: Record<string, AnySchema>;
  items?: AnySchema;
  maxItems?: number;
}

export function estimateTokensFromSchema(schema: unknown): number {
  if (schema == null || typeof schema !== 'object') {
    return FALLBACK_HEURISTIC;
  }
  return Math.max(1, walk(schema as AnySchema));
}

function walk(node: AnySchema): number {
  if (node.type === 'object' && node.properties) {
    const keys = Object.keys(node.properties);
    let sum = PER_NESTED_OBJECT_OVERHEAD;
    for (const k of keys) {
      sum += PER_FIELD_TOKENS;
      sum += walk(node.properties[k]);
    }
    return sum;
  }
  if (node.type === 'array' && node.items) {
    const max = node.maxItems ?? MAX_ARRAY_ITEMS_DEFAULT;
    return max * (PER_ARRAY_ITEM_TOKENS + walk(node.items));
  }
  if (node.type === 'string' || node.type === 'number' || node.type === 'integer' || node.type === 'boolean') {
    return 0;
  }
  return FALLBACK_HEURISTIC;
}
