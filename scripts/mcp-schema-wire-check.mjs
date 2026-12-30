const JSON_SCHEMA_TYPES = new Set([
  'null',
  'boolean',
  'object',
  'array',
  'number',
  'string',
  'integer',
]);

function isNonemptyObject(value) {
  return value !== null
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.keys(value).length > 0;
}

function describePath(toolName, schemaName, path) {
  return `${toolName}.${schemaName}${path}`;
}

function collectTypeFailures(value, location, failures) {
  if (typeof value === 'string') {
    if (value !== '[truncated]' && !JSON_SCHEMA_TYPES.has(value)) {
      failures.push(`${location}: invalid JSON Schema type ${JSON.stringify(value)}`);
    }
    return;
  }

  if (!Array.isArray(value)) {
    failures.push(`${location}: type must be a JSON Schema type string or non-empty unique array`);
    return;
  }

  if (value.length === 0) {
    failures.push(`${location}: type array must not be empty`);
    return;
  }

  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const member = value[index];
    if (typeof member !== 'string') {
      failures.push(`${location}[${index}]: invalid JSON Schema type ${JSON.stringify(member)}`);
      continue;
    }
    if (seen.has(member)) {
      failures.push(`${location}[${index}]: duplicate JSON Schema type ${JSON.stringify(member)}`);
    } else {
      seen.add(member);
    }
    if (member !== '[truncated]' && !JSON_SCHEMA_TYPES.has(member)) {
      failures.push(`${location}[${index}]: invalid JSON Schema type ${JSON.stringify(member)}`);
    }
  }
}

function collectSentinelFailures(value, location, failures) {
  const stack = [{ value, location }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current.value === '[truncated]') {
      failures.push(`${current.location}: contains the forbidden [truncated] wire sentinel`);
    } else if (Array.isArray(current.value)) {
      for (let index = current.value.length - 1; index >= 0; index -= 1) {
        stack.push({ value: current.value[index], location: `${current.location}[${index}]` });
      }
    } else if (current.value !== null && typeof current.value === 'object') {
      const entries = Object.entries(current.value);
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const [key, nested] = entries[index];
        stack.push({ value: nested, location: `${current.location}.${key}` });
      }
    }
  }
}

const SCHEMA_MAP_KEYWORDS = [
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
  'patternProperties',
  'properties',
];
const SCHEMA_VALUE_KEYWORDS = [
  'additionalItems',
  'additionalProperties',
  'contains',
  'contentSchema',
  'else',
  'if',
  'items',
  'not',
  'propertyNames',
  'then',
  'unevaluatedItems',
  'unevaluatedProperties',
];
const SCHEMA_ARRAY_KEYWORDS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];

function collectSchemaTypeFailures(rootSchema, rootLocation, failures) {
  const stack = [{ schema: rootSchema, location: rootLocation }];
  const pushSchema = (schema, location) => {
    if (schema === true || schema === false) return;
    if (schema !== null && typeof schema === 'object' && !Array.isArray(schema)) {
      stack.push({ schema, location });
    }
  };
  const pushSchemaValue = (schema, location) => {
    if (Array.isArray(schema)) {
      for (let index = schema.length - 1; index >= 0; index -= 1) {
        pushSchema(schema[index], `${location}[${index}]`);
      }
    } else {
      pushSchema(schema, location);
    }
  };

  while (stack.length > 0) {
    const { schema, location } = stack.pop();
    if (Object.prototype.hasOwnProperty.call(schema, 'type')) {
      collectTypeFailures(schema.type, `${location}.type`, failures);
    }

    for (const keyword of SCHEMA_MAP_KEYWORDS) {
      const schemas = schema[keyword];
      if (schemas === null || typeof schemas !== 'object' || Array.isArray(schemas)) continue;
      for (const [name, childSchema] of Object.entries(schemas)) {
        pushSchema(childSchema, `${location}.${keyword}.${name}`);
      }
    }
    for (const keyword of SCHEMA_VALUE_KEYWORDS) {
      pushSchemaValue(schema[keyword], `${location}.${keyword}`);
    }
    for (const keyword of SCHEMA_ARRAY_KEYWORDS) {
      const schemas = schema[keyword];
      if (!Array.isArray(schemas)) continue;
      for (let index = schemas.length - 1; index >= 0; index -= 1) {
        pushSchema(schemas[index], `${location}.${keyword}[${index}]`);
      }
    }
  }
}

export function collectRequiredCapabilityFailures(capabilities) {
  if (capabilities === null || typeof capabilities !== 'object' || Array.isArray(capabilities)
    || !Object.prototype.hasOwnProperty.call(capabilities, 'tools')) {
    return ['initialize.capabilities.tools: required capability is missing'];
  }
  if (capabilities.tools === null || typeof capabilities.tools !== 'object'
    || Array.isArray(capabilities.tools)) {
    return ['initialize.capabilities.tools: capability must be an object'];
  }
  return [];
}

/**
 * Return every schema defect that can make a strict MCP client reject the
 * tools/list response. This stays dependency-free so the production smoke can
 * run from a clean checkout without npm install.
 *
 * tools/list ships no outputSchema (the Claude Connectors Directory limits the
 * list to 250 KB), so an absent one is accepted and a present one is still
 * checked. Pass `requireOutputSchema` for describe_tool definitions, which
 * always carry it.
 */
export function collectToolSchemaWireFailures(tools, { requireOutputSchema = false } = {}) {
  const failures = [];
  if (!Array.isArray(tools)) return ['tools.$: expected a tools array'];

  for (let index = 0; index < tools.length; index += 1) {
    const tool = tools[index];
    const toolName = typeof tool?.name === 'string' && tool.name
      ? tool.name
      : `<tool-${index}>`;
    for (const schemaName of ['inputSchema', 'outputSchema']) {
      const schema = tool?.[schemaName];
      const location = describePath(toolName, schemaName, '');
      if (schemaName === 'outputSchema' && schema === undefined && !requireOutputSchema) continue;
      if (!isNonemptyObject(schema)) {
        failures.push(`${location} at $: expected a non-empty schema object`);
        continue;
      }
      collectSentinelFailures(schema, location, failures);
      collectSchemaTypeFailures(schema, location, failures);
    }
  }
  return failures;
}
