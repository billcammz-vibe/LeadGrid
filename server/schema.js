// Minimal JSON-Schema checker for the structured results Claude returns through tools. Covers only
// what our schemas use (type, enum, required, properties, items, additionalProperties) so no extra
// dependency ships to the serverless bundle. Returns null when valid, or a short human-readable
// path + problem (fed back to the model on a retry).
function validate(schema, value, path = 'result') {
  if (!schema) return null;
  const t = schema.type;
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (t) {
    const ok = t === 'integer' ? Number.isInteger(value) : t === 'number' ? kind === 'number' && Number.isFinite(value) : kind === t;
    if (!ok) return `${path} must be ${t} but is ${kind}`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(', ')}`;
  if (t === 'object') {
    for (const k of schema.required || []) if (!(k in value)) return `${path}.${k} is required`;
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in value) { const e = validate(sub, value[k], `${path}.${k}`); if (e) return e; }
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(value).find((k) => !(k in (schema.properties || {})));
      if (extra) return `${path}.${extra} is not allowed`;
    }
  }
  if (t === 'array' && schema.items) {
    for (let i = 0; i < value.length; i++) { const e = validate(schema.items, value[i], `${path}[${i}]`); if (e) return e; }
  }
  return null;
}

module.exports = { validate };
