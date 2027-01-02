import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadUnifiedOpenApiSpec } from './_lib/openapi-spec-cache.mjs';

import {
  INLINE_DESCRIPTION_MAX_BYTES,
  INLINE_SUMMARY_OVERRIDES,
  leadSentence,
  dedupeErrorResponses,
  dedupeSharedParameters,
  ensureInlineTypedInput,
} from '../scripts/openapi-dedup-responses.mjs';
import {
  dedupeRepeatedInt64Schemas,
  dedupeRepeatedChinaDateSchemas,
  dedupeSharedChinaProvenanceSchemas,
  dedupeSharedResponseHeaders,
  dedupeSharedSchemaSubtrees,
  dedupeSharedSubtreeComponents,
  SHARED_SUBTREE_COMPONENT_PREFIX,
} from '../scripts/openapi-dedup-schemas.mjs';
import {
  buildBundle,
  collapseSoftLineBreaks,
  compactComponentKeys,
  dropDefaultParameterRequired,
  compactEntitlementNotes,
  dropDuplicateOperationSummaries,
  dropOperationIdDescriptionPrefixes,
  dropUnreferencedSecuritySchemes,
  shortenGeneratedSuccessDescriptions,
  trimResponseExampleLists,
} from '../scripts/build-openapi-json.mjs';
import { SCANNER_BUDGET_BYTES } from '../scripts/openapi-capacity-report.mjs';

// Guards the served public/openapi.json against the ~1 MB scanner body cap.
// On 2026-07-05 the per-op rate-limit/idempotency/example doc injections grew
// the minified JSON from ~752 KB to ~1.04 MB and ora.ai/orank's Access
// "function-calling compatibility" check flipped from PASS ("192/192 with
// typed schemas") to WARN ("API spec found but couldn't validate function
// calling compatibility") — the same error path its validator hits on
// elevenlabs' 1.8 MB and openrouter's 1.5 MB specs, while sub-800 KB specs get
// computed verdicts. build-openapi-json.mjs now $ref-dedupes repeated non-2xx
// error responses and the shared China provenance value schemas when emitting
// the JSON artifact; these tests prove the transforms are lossless, keep
// scanner-credited 2xx responses inline, and keep the artifact under budget so
// the next injector cannot silently re-cross the cap.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const buildScriptPath = resolve(root, 'scripts/build-openapi-json.mjs');

describe('duplicate generated operation summaries', () => {
  it('removes only exact operationId copies and leaves schemas and custom summaries intact', () => {
    const spec = {
      paths: {
        '/example': {
          get: { operationId: 'GetExample', summary: 'GetExample', responses: { 200: { description: 'OK' } } },
          post: { operationId: 'PostExample', summary: 'Create an example' },
          'x-metadata': { operationId: 'Metadata', summary: 'Metadata' },
        },
        '/missing-id': { get: { summary: 'Useful summary' }, post: { operationId: '', summary: '' } },
      },
      components: { schemas: { Example: { type: 'object', properties: { value: { type: 'number' } } } } },
    };
    const expected = structuredClone(spec);
    delete expected.paths['/example'].get.summary;
    assert.deepEqual(dropDuplicateOperationSummaries(spec), { dropped: 1 });
    assert.deepEqual(spec, expected);
    assert.deepEqual(dropDuplicateOperationSummaries(spec), { dropped: 0 });
  });
});

// Leave headroom under the ~1 MB cap: the spec sat at ~752 KB when the check
// last passed and ~853 KB deduped today. If this fails, either extend the
// dedup (more shared structure) or trim the newest per-op injection — do NOT
// raise the budget past 1 MB.
//
// The value lives in scripts/openapi-capacity-report.mjs so the gate and the
// CI capacity report cannot disagree about where the wall is, and is pinned
// literally below so raising it stays a deliberate two-file edit rather than a
// one-line workaround (#6558).
const SIZE_BUDGET_BYTES = SCANNER_BUDGET_BYTES;

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

function operationResponses(spec) {
  const out = [];
  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method.toLowerCase()) || !op?.responses) continue;
      for (const [statusCode, response] of Object.entries(op.responses)) {
        out.push({ path, method, statusCode, response });
      }
    }
  }
  return out;
}

function resolveResponseRefs(spec) {
  for (const site of operationResponses(spec)) {
    const ref = site.response?.$ref;
    if (!ref) continue;
    const name = ref.replace('#/components/responses/', '');
    const target = spec.components?.responses?.[name];
    assert.ok(target, `${site.method.toUpperCase()} ${site.path} ${site.statusCode}: dangling ${ref}`);
    spec.paths[site.path][site.method].responses[site.statusCode] = structuredClone(target);
  }
  delete spec.components?.responses;
  if (spec.components && Object.keys(spec.components).length === 0) delete spec.components;
  return spec;
}

function resolveParameterRefs(spec) {
  for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
    for (const [method, op] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method.toLowerCase()) || !Array.isArray(op?.parameters)) continue;
      op.parameters.forEach((param, index) => {
        const ref = param?.$ref;
        if (!ref) return;
        const name = ref.replace('#/components/parameters/', '');
        const target = spec.components?.parameters?.[name];
        assert.ok(target, `${method.toUpperCase()} ${path} parameters[${index}]: dangling ${ref}`);
        op.parameters[index] = structuredClone(target);
      });
    }
  }
  delete spec.components?.parameters;
  if (spec.components && Object.keys(spec.components).length === 0) delete spec.components;
  return spec;
}

function resolveResponseHeaderRefs(spec) {
  for (const site of operationResponses(spec)) {
    const headers = site.response?.headers;
    if (!headers || typeof headers !== 'object') continue;
    for (const [headerName, header] of Object.entries(headers)) {
      const ref = header?.$ref;
      if (!ref) continue;
      const name = ref.replace('#/components/headers/', '');
      const target = spec.components?.headers?.[name];
      assert.ok(target, `${site.method.toUpperCase()} ${site.path} ${site.statusCode} ${headerName}: dangling ${ref}`);
      headers[headerName] = structuredClone(target);
    }
  }
  delete spec.components?.headers;
  if (spec.components && Object.keys(spec.components).length === 0) delete spec.components;
  return spec;
}

function resolveSharedChinaProvenanceRefs(spec) {
  const refPrefix =
    '#/components/schemas/worldmonitor_intelligence_v1_ChinaDecisionSignalProvenanceClaims/';
  const resolvePointer = (ref) =>
    ref
      .slice(2)
      .split('/')
      .reduce(
        (value, segment) => value[segment.replaceAll('~1', '/').replaceAll('~0', '~')],
        spec,
      );
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const child = value[index];
        if (child?.$ref?.startsWith(refPrefix)) value[index] = structuredClone(resolvePointer(child.$ref));
        else visit(child);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      if (child?.$ref?.startsWith(refPrefix)) value[key] = structuredClone(resolvePointer(child.$ref));
      else visit(child);
    }
  };
  visit(spec);
  return spec;
}

function resolvePointer(spec, ref) {
  assert.match(ref, /^#\//, `expected a document-local ref, got ${ref}`);
  return ref
    .slice(2)
    .split('/')
    .reduce(
      (value, segment) => value[segment.replaceAll('~1', '/').replaceAll('~0', '~')],
      spec,
    );
}

function restoreGeneratedSchemaRefs(before, after, transformedRoot, beforeRoot = before) {
  const recurse = (b, a) => restoreGeneratedSchemaRefs(b, a, transformedRoot, beforeRoot);
  if (
    before
    && typeof before === 'object'
    && !Array.isArray(before)
    && typeof before.$ref === 'string'
    && Object.keys(before).length === 1
    && after
    && typeof after === 'object'
    && typeof after.$ref === 'string'
    && Object.keys(after).length === 1
    && before.$ref !== after.$ref
  ) {
    // A re-pointed ref: both pointers must land on the same content.
    recurse(resolvePointer(beforeRoot, before.$ref), resolvePointer(transformedRoot, after.$ref));
    return before;
  }
  if (
    before
    && typeof before === 'object'
    && !Array.isArray(before)
    && after
    && typeof after === 'object'
    && !Array.isArray(after)
    && typeof after.$ref === 'string'
    && before.$ref !== after.$ref
  ) {
    return recurse(before, resolvePointer(transformedRoot, after.$ref));
  }
  if (Array.isArray(before)) {
    assert.ok(Array.isArray(after));
    return before.map((value, index) => recurse(value, after[index]));
  }
  if (before && typeof before === 'object') {
    assert.ok(after && typeof after === 'object' && !Array.isArray(after));
    assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort());
    return Object.fromEntries(Object.entries(before).map(([key, value]) => [
      key,
      recurse(value, after[key]),
    ]));
  }
  assert.equal(after, before);
  return after;
}

// A $ref with sibling keywords is a described int64 site: the shared component
// carries type, format and the generated warning, and the site keeps its own
// comment (plus any numeric bounds). Restore the inline original the generator
// emitted — `<comment>. <warning>` — instead of dropping the siblings.
function restoreRefSite(site, target) {
  const { $ref, ...siblings } = site;
  const restored = structuredClone(target);
  if (Object.keys(siblings).length === 0) return restored;
  const { description, ...bounds } = siblings;
  assert.equal(typeof description, 'string', `${$ref} sibling site must carry its own description`);
  return { ...restored, ...bounds, description: `${description}. ${target.description}` };
}

function expandLocalRefs(spec, targets, { skipSchemaNames = [] } = {}) {
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      let target = child?.$ref ? targets.get(child.$ref) : null;
      const seen = new Set();
      while (target) {
        assert.ok(!seen.has(value[key].$ref), 'added schema refs must not form a cycle');
        seen.add(value[key].$ref);
        value[key] = restoreRefSite(value[key], target);
        target = targets.get(value[key]?.$ref);
      }
      // A replacement can itself carry refs to other added components (a
      // hoisted subtree holding an expanded ChinaDatePrecision ref, say), so
      // the walk descends into what it just inserted as well.
      visit(value[key]);
    }
  };
  // A hoisted group can replace a whole component (a bare-$ref request schema,
  // for one) — the top of the walk must handle that too.
  for (const [name, schema] of Object.entries(spec.components?.schemas ?? {})) {
    if (skipSchemaNames.includes(name)) continue;
    if (schema?.$ref && targets.has(schema.$ref)) {
      spec.components.schemas[name] = structuredClone(targets.get(schema.$ref));
      visit(spec.components.schemas[name]);
    } else {
      visit(schema);
    }
  }
  for (const pathItem of Object.values(spec.paths ?? {})) visit(pathItem);
  for (const response of Object.values(spec.components?.responses ?? {})) visit(response);
  return spec;
}

function resolveAddedComponentRefs(spec, { schemaNames = [] } = {}) {
  const schemaTargets = new Map(
    schemaNames.map((name) => [`#/components/schemas/${name}`, spec.components.schemas[name]]),
  );
  expandLocalRefs(spec, schemaTargets, { skipSchemaNames: schemaNames });

  // Every header component in the transformed document was minted by the
  // headers pass (the source YAML carries none), so resolving every header ref
  // the passes emitted and dropping the bucket restores the inline originals.
  const headerTargets = new Map(
    Object.keys(spec.components?.headers ?? {}).map((name) => [
      `#/components/headers/${name}`,
      spec.components.headers[name],
    ]),
  );
  if (headerTargets.size > 0) {
    expandLocalRefs(spec, headerTargets, { skipSchemaNames: schemaNames });
    delete spec.components.headers;
  }
  for (const name of schemaNames) delete spec.components.schemas[name];
  if (spec.components && Object.keys(spec.components).length === 0) delete spec.components;
  return spec;
}

describe('dedupeErrorResponses (fixture)', () => {
  const fixture = () => ({
    openapi: '3.1.0',
    paths: {
      '/a': {
        get: {
          responses: {
            200: { description: 'a-ok', content: {} },
            429: { description: 'slow down', headers: { 'Retry-After': {} } },
            400: { description: 'bad a' },
          },
        },
      },
      '/b': {
        post: {
          responses: {
            200: { description: 'b-ok', content: {} },
            429: { description: 'slow down', headers: { 'Retry-After': {} } },
            400: { description: 'bad b' },
          },
        },
      },
    },
  });

  it('hoists repeated non-2xx responses and leaves unique + 2xx responses inline', () => {
    const spec = fixture();
    const stats = dedupeErrorResponses(spec);
    assert.equal(stats.hoisted, 1, 'only the repeated 429 group is hoisted');
    assert.equal(stats.replacedRefs, 2);
    assert.deepEqual(spec.components.responses.E429, {
      description: 'slow down',
      headers: { 'Retry-After': {} },
    });
    assert.deepEqual(spec.paths['/a'].get.responses[429], {
      $ref: '#/components/responses/E429',
    });
    assert.deepEqual(spec.paths['/b'].post.responses[429], {
      $ref: '#/components/responses/E429',
    });
    // Unique 400s and both 200s stay put.
    assert.equal(spec.paths['/a'].get.responses[400].description, 'bad a');
    assert.equal(spec.paths['/b'].post.responses[400].description, 'bad b');
    assert.equal(spec.paths['/a'].get.responses[200].description, 'a-ok');
    assert.equal(spec.paths['/b'].post.responses[200].description, 'b-ok');
  });

  it('never hoists 2xx responses even when identical', () => {
    const spec = fixture();
    spec.paths['/a'].get.responses[200] = { description: 'same' };
    spec.paths['/b'].post.responses[200] = { description: 'same' };
    dedupeErrorResponses(spec);
    assert.equal(spec.paths['/a'].get.responses[200].description, 'same');
    assert.equal(spec.paths['/b'].post.responses[200].description, 'same');
  });

  it('avoids colliding with pre-existing component names', () => {
    const spec = fixture();
    spec.components = { responses: { E429: { description: 'taken' } } };
    dedupeErrorResponses(spec);
    assert.equal(spec.components.responses.E429.description, 'taken');
    assert.equal(spec.components.responses.E429_2.description, 'slow down');
    assert.equal(
      spec.paths['/a'].get.responses[429].$ref,
      '#/components/responses/E429_2',
    );
  });
});

describe('dedupeSharedChinaProvenanceSchemas (fixture)', () => {
  it('reuses only structurally identical known-value schemas across the two China surfaces', () => {
    const sharedKnownValue = { type: 'string', minLength: 1 };
    const spec = {
      components: {
        schemas: {
          worldmonitor_supply_chain_v1_ChinaCorridorProvenance: {
            properties: {
              claims: {
                properties: {
                  publisher: {
                    oneOf: [
                      {
                        properties: {
                          status: { const: 'known' },
                          value: structuredClone(sharedKnownValue),
                        },
                      },
                      { type: 'null' },
                    ],
                  },
                  revision: {
                    oneOf: [
                      {
                        properties: {
                          status: { const: 'known' },
                          value: { type: 'number' },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
          worldmonitor_intelligence_v1_ChinaDecisionSignalProvenanceClaims: {
            properties: {
              publisher: {
                oneOf: [
                  {
                    properties: {
                      status: { const: 'known' },
                      value: structuredClone(sharedKnownValue),
                    },
                  },
                ],
              },
              revision: {
                oneOf: [
                  {
                    properties: {
                      status: { const: 'known' },
                      value: { type: 'integer' },
                    },
                  },
                ],
              },
            },
          },
        },
      },
    };

    const stats = dedupeSharedChinaProvenanceSchemas(spec);
    assert.deepEqual(stats, { compared: 2, replacedRefs: 1 });
    assert.equal(
      spec.components.schemas.worldmonitor_supply_chain_v1_ChinaCorridorProvenance
        .properties.claims.properties.publisher.oneOf[0].properties.value.$ref,
      '#/components/schemas/worldmonitor_intelligence_v1_ChinaDecisionSignalProvenanceClaims/properties/publisher/oneOf/0/properties/value',
    );
    assert.deepEqual(
      spec.components.schemas.worldmonitor_supply_chain_v1_ChinaCorridorProvenance
        .properties.claims.properties.revision.oneOf[0].properties.value,
      { type: 'number' },
    );
  });
});

describe('dedupeSharedSchemaSubtrees', () => {
  it('reuses only byte-identical Schema Objects and expands back to the original document', () => {
    const repeated = {
      type: 'string',
      format: 'date-time',
      description: 'An exact timestamp used across multiple response fields.'.repeat(3),
    };
    const original = {
      openapi: '3.1.0',
      components: {
        schemas: {
          A: { type: 'object', properties: { at: structuredClone(repeated) } },
          B: { type: 'object', properties: { at: structuredClone(repeated) } },
          D: { type: 'object', properties: { at: structuredClone(repeated) } },
          C: { type: 'object', properties: { at: { ...structuredClone(repeated), nullable: true } } },
        },
      },
    };
    const transformed = structuredClone(original);
    const stats = dedupeSharedSchemaSubtrees(transformed);

    assert.equal(stats.groups, 1);
    assert.equal(stats.replacedRefs, 2);
    assert.ok(stats.bytesFreed >= 256);
    assert.deepEqual(
      restoreGeneratedSchemaRefs(original, transformed, transformed),
      original,
    );
    assert.equal(transformed.components.schemas.C.properties.at.nullable, true);
  });

  it('is lossless on the real post-China-dedup schema graph', () => {
    const original = loadUnifiedOpenApiSpec();
    dedupeSharedChinaProvenanceSchemas(original);
    const transformed = structuredClone(original);
    const stats = dedupeSharedSchemaSubtrees(transformed);

    assert.ok(stats.groups >= 3, `expected several repeated-schema groups, got ${stats.groups}`);
    assert.ok(stats.replacedRefs >= 10, `expected repeated schema refs, got ${stats.replacedRefs}`);
    assert.ok(stats.bytesFreed >= 10_000, `expected at least 10 KB headroom, got ${stats.bytesFreed}`);
    assert.deepEqual(
      restoreGeneratedSchemaRefs(original, transformed, transformed),
      original,
    );
    // The China provenance value refs point INTO a schema this pass replaces.
    assert.ok(stats.repointedRefs >= 1, `expected a re-pointed ref, got ${stats.repointedRefs}`);
    assert.deepEqual(danglingComponentRefs(transformed), []);
  });

  it('re-points a ref whose path ran through a replaced copy at the identical twin', () => {
    const conf = {
      type: 'object',
      description: 'A confidence block repeated verbatim across two signal families.',
      properties: { value: { type: 'object', properties: { score: { type: 'number', minimum: 0, maximum: 1 } } } },
    };
    const spec = {
      openapi: '3.1.0',
      paths: {
        '/x': { get: { responses: { 200: { description: 'OK', content: { 'application/json': {
          schema: { $ref: '#/components/schemas/B/properties/conf/properties/value' },
        } } } } } },
      },
      components: {
        schemas: {
          A: { type: 'object', description: 'Family A.', properties: { conf: structuredClone(conf) } },
          B: { type: 'object', description: 'Family B.', properties: { conf: structuredClone(conf) } },
        },
      },
    };
    const stats = dedupeSharedSchemaSubtrees(spec);
    assert.deepEqual(spec.components.schemas.B.properties.conf, { $ref: '#/components/schemas/A/properties/conf' });
    assert.equal(stats.repointedRefs, 1);
    const ref = spec.paths['/x'].get.responses[200].content['application/json'].schema.$ref;
    assert.equal(ref, '#/components/schemas/A/properties/conf/properties/value');
    assert.deepEqual(spec.components.schemas.A.properties.conf.properties.value, conf.properties.value);
    assert.deepEqual(danglingComponentRefs(spec), []);
  });
});

describe('dedupeSharedSubtreeComponents (fixture)', () => {
  const deepRepeated = () => ({
    type: 'string',
    pattern: '^\\d{4}-(?:0[1-9]|1[0-2])$',
    description: 'Month key as YYYY-MM, one per stored observation period, ascending.',
  });
  // A unique sibling per schema keeps the top-level objects from grouping, so
  // the repeated property subtree is what hoists — the shape the pass exists
  // for on the real bundle, where whole components are never identical.
  const fixture = () => ({
    openapi: '3.1.0',
    components: {
      schemas: {
        LongGeneratedResponseNameOne: {
          type: 'object',
          properties: { when: deepRepeated(), variant: { type: 'string', const: 'one' } },
        },
        LongGeneratedResponseNameTwo: {
          type: 'object',
          properties: { when: deepRepeated(), variant: { type: 'string', const: 'two' } },
        },
        LongGeneratedResponseNameThree: {
          type: 'object',
          properties: { when: deepRepeated(), variant: { type: 'string', const: 'three' } },
        },
      },
    },
  });

  const expandSharedSubtrees = (spec) => {
    const names = Object.keys(spec.components.schemas)
      .filter((name) => name.startsWith(SHARED_SUBTREE_COMPONENT_PREFIX));
    expandLocalRefs(
      spec,
      new Map(names.map((name) => [`#/components/schemas/${name}`, spec.components.schemas[name]])),
      { skipSchemaNames: names },
    );
    for (const name of names) delete spec.components.schemas[name];
    return spec;
  };

  it('hoists byte-identical subtrees into one shared component and expands back losslessly', () => {
    const original = fixture();
    const transformed = structuredClone(original);
    const stats = dedupeSharedSubtreeComponents(transformed);

    assert.equal(stats.groups, 1);
    assert.equal(stats.replacedRefs, 3, 'every site including the first becomes a ref');
    const name = Object.keys(transformed.components.schemas).find((n) => n.startsWith(SHARED_SUBTREE_COMPONENT_PREFIX));
    assert.ok(name, 'the hoisted subtree lands in components.schemas');
    assert.deepEqual(
      transformed.components.schemas[name],
      deepRepeated(),
      'the component holds the subtree bytes verbatim',
    );
    assert.deepEqual(expandSharedSubtrees(structuredClone(transformed)), original);
  });

  it('preserves repeated reference schemas and their sibling descriptions', () => {
    const original = fixture();
    original.components.schemas.ExampleValue = { type: 'string' };
    for (const schema of Object.values(original.components.schemas).filter(schema => schema.properties)) {
      schema.properties.report = {
        $ref: '#/components/schemas/ExampleValue',
        description: 'Reported provider value. Unknown values remain unknown; this description applies beside the reference.',
      };
    }
    const transformed = structuredClone(original);
    const stats = dedupeSharedSubtreeComponents(transformed);
    assert.ok(stats.groups >= 2);
    assert.deepEqual(expandSharedSubtrees(transformed), original);
  });

  it('never replaces a node an existing $ref resolves through', () => {
    const original = fixture();
    // A ref points straight at one copy: that site must stay exactly where it
    // is, while the untouched copies still hoist.
    original.components.schemas.PointerSource = {
      type: 'object',
      properties: { via: { $ref: '#/components/schemas/LongGeneratedResponseNameThree/properties/when' } },
    };
    const transformed = structuredClone(original);
    const stats = dedupeSharedSubtreeComponents(transformed);

    assert.ok(
      transformed.components.schemas.LongGeneratedResponseNameThree.properties.when.type,
      'the ref-target copy must stay inline',
    );
    assert.deepEqual(expandSharedSubtrees(structuredClone(transformed)), original);
  });

  it('skips a group a short ref cannot pay for', () => {
    const original = fixture();
    // A ~35-byte subtree repeated twice stays under the shared-schema floor:
    // a component plus two refs would cost more than the repetition it removes,
    // so only the profitable deep group may hoist.
    const tiny = { type: 'string', description: 'Short.' };
    original.components.schemas.LongGeneratedResponseNameOne.properties.tiny = structuredClone(tiny);
    original.components.schemas.LongGeneratedResponseNameTwo.properties.tiny = structuredClone(tiny);
    const transformed = structuredClone(original);
    const stats = dedupeSharedSubtreeComponents(transformed);

    assert.equal(stats.groups, 1, 'only the profitable deep group hoists');
    assert.deepEqual(
      transformed.components.schemas.LongGeneratedResponseNameOne.properties.tiny,
      tiny,
      'an unprofitable group must leave its sites untouched',
    );
    assert.deepEqual(
      transformed.components.schemas.LongGeneratedResponseNameTwo.properties.tiny,
      tiny,
      'an unprofitable group must leave its sites untouched',
    );
  });
});

describe('additional lossless schema dedupe (fixtures)', () => {
  it('hoists structurally identical response headers and leaves unique headers inline', () => {
    const shared = { schema: { type: 'boolean' }, description: 'replayed response' };
    const spec = {
      paths: {
        '/a': { post: { responses: { 200: { headers: { 'Idempotent-Replayed': structuredClone(shared) } } } } },
        '/b': { post: { responses: { 200: { headers: { 'Idempotent-Replayed': structuredClone(shared) } } } } },
        '/c': { post: { responses: { 200: { headers: { 'X-Unique': { schema: { type: 'string' } } } } } } },
      },
    };

    const stats = dedupeSharedResponseHeaders(spec);
    assert.deepEqual(stats, { hoisted: 1, replacedRefs: 2 });
    assert.deepEqual(spec.components.headers.IdempotentReplayedHeader, shared);
    assert.deepEqual(spec.paths['/a'].post.responses[200].headers['Idempotent-Replayed'], {
      $ref: '#/components/headers/IdempotentReplayedHeader',
    });
    assert.deepEqual(spec.paths['/b'].post.responses[200].headers['Idempotent-Replayed'], {
      $ref: '#/components/headers/IdempotentReplayedHeader',
    });
    assert.deepEqual(spec.paths['/c'].post.responses[200].headers['X-Unique'], {
      schema: { type: 'string' },
    });
  });

  it('hoists headers out of components.responses too', () => {
    // dedupeErrorResponses moves repeated error bodies into
    // components.responses before this pass runs, relocating their per-op
    // headers out of spec.paths — the bucket must be walked or identical
    // headers stay duplicated across every hoisted error component.
    const shared = { schema: { type: 'string' }, description: 'billing-verification header' };
    const spec = {
      paths: {},
      components: {
        responses: {
          E403: { description: 'gone', headers: { 'X-Billing-Verification': structuredClone(shared) } },
          E403_2: { description: 'gone', headers: { 'X-Billing-Verification': structuredClone(shared) } },
          E403_3: { description: 'gone' },
        },
      },
    };

    const stats = dedupeSharedResponseHeaders(spec);
    assert.deepEqual(stats, { hoisted: 1, replacedRefs: 2 });
    assert.deepEqual(spec.components.headers.XBillingVerificationHeader, shared);
    assert.deepEqual(spec.components.responses.E403.headers['X-Billing-Verification'], {
      $ref: '#/components/headers/XBillingVerificationHeader',
    });
    assert.deepEqual(spec.components.responses.E403_2.headers['X-Billing-Verification'], {
      $ref: '#/components/headers/XBillingVerificationHeader',
    });
  });

  it('reuses only the exact generated int64 precision-warning schema', () => {
    const repeated = {
      type: 'integer',
      format: 'int64',
      description: 'Warning: Values > 2^53 may lose precision in JavaScript',
    };
    const spec = {
      components: {
        schemas: {
          A: { properties: { measuredAt: structuredClone(repeated) } },
          B: { properties: { fetchedAt: structuredClone(repeated) } },
          C: { properties: { id: { type: 'integer', format: 'int64' } } },
        },
      },
    };

    const stats = dedupeRepeatedInt64Schemas(spec);
    assert.deepEqual(stats, { replacedRefs: 2, describedRefs: 0 });
    assert.deepEqual(spec.components.schemas.WorldMonitorInt64, repeated);
    assert.deepEqual(spec.components.schemas.A.properties.measuredAt, {
      $ref: '#/components/schemas/WorldMonitorInt64',
    });
    assert.deepEqual(spec.components.schemas.B.properties.fetchedAt, {
      $ref: '#/components/schemas/WorldMonitorInt64',
    });
    assert.deepEqual(spec.components.schemas.C.properties.id, { type: 'integer', format: 'int64' });
  });

  it('points described int64 fields at the shared warning schema and keeps their own comment', () => {
    const warning = 'Warning: Values > 2^53 may lose precision in JavaScript';
    const spec = {
      components: {
        schemas: {
          A: {
            properties: {
              updatedAt: { type: 'integer', format: 'int64', description: `Last update, as Unix epoch milliseconds.. ${warning}` },
              count: { type: 'integer', minimum: 0, format: 'int64', description: `Non-negative count.. ${warning}` },
              plain: { type: 'integer', format: 'int64', description: warning },
            },
          },
          B: {
            properties: {
              // Not the generated shape: kept inline.
              other: { type: 'integer', format: 'int64', description: 'No warning here.' },
              enumerated: { type: 'integer', format: 'int64', enum: [1, 2], description: `Picked.. ${warning}` },
            },
          },
        },
      },
    };
    const original = structuredClone(spec);

    const stats = dedupeRepeatedInt64Schemas(spec);
    assert.deepEqual(stats, { replacedRefs: 1, describedRefs: 2 });
    const ref = '#/components/schemas/WorldMonitorInt64';
    assert.deepEqual(spec.components.schemas.A.properties.updatedAt, {
      $ref: ref,
      description: 'Last update, as Unix epoch milliseconds.',
    });
    assert.deepEqual(spec.components.schemas.A.properties.count, {
      $ref: ref,
      minimum: 0,
      description: 'Non-negative count.',
    });
    assert.deepEqual(spec.components.schemas.A.properties.plain, { $ref: ref });
    assert.deepEqual(spec.components.schemas.B, original.components.schemas.B);

    const component = spec.components.schemas.WorldMonitorInt64;
    for (const key of ['updatedAt', 'count', 'plain']) {
      assert.deepEqual(
        restoreRefSite(spec.components.schemas.A.properties[key], component),
        original.components.schemas.A.properties[key],
      );
    }
  });

  it('reuses identical China decision-signal date-precision unions', () => {
    const repeated = { oneOf: [{ type: 'string', format: 'date-time' }, { type: 'string', format: 'date' }] };
    const spec = {
      components: {
        schemas: {
          worldmonitor_intelligence_v1_ChinaDecisionSignalItem: {
            properties: {
              effectiveAt: { oneOf: [structuredClone(repeated), { type: 'null' }] },
              observedAt: { oneOf: [structuredClone(repeated), { type: 'null' }] },
              unrelated: { oneOf: [{ type: 'number' }, { type: 'null' }] },
            },
          },
        },
      },
    };

    const stats = dedupeRepeatedChinaDateSchemas(spec);
    assert.deepEqual(stats, { replacedRefs: 2 });
    assert.deepEqual(spec.components.schemas.WorldMonitorChinaDatePrecision, repeated);
    assert.deepEqual(
      spec.components.schemas.worldmonitor_intelligence_v1_ChinaDecisionSignalItem.properties.effectiveAt.oneOf[0],
      { $ref: '#/components/schemas/WorldMonitorChinaDatePrecision' },
    );
    assert.deepEqual(
      spec.components.schemas.worldmonitor_intelligence_v1_ChinaDecisionSignalItem.properties.unrelated,
      { oneOf: [{ type: 'number' }, { type: 'null' }] },
    );
  });
});

describe('ensureInlineTypedInput (fixture)', () => {
  it('inlines one $ref parameter only when the operation has no other typed input', () => {
    const spec = {
      openapi: '3.1.0',
      paths: {
        '/only-ref': {
          get: {
            parameters: [{ $ref: '#/components/parameters/Jmespath' }],
          },
        },
        '/has-path': {
          get: {
            parameters: [
              { name: 'id', in: 'path', schema: { type: 'string' } },
              { $ref: '#/components/parameters/Jmespath' },
            ],
          },
        },
        '/has-body': {
          post: {
            parameters: [{ $ref: '#/components/parameters/IdempotencyKeyParam' }],
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Body' } } },
            },
          },
        },
      },
      components: {
        parameters: {
          Jmespath: { name: 'jmespath', in: 'query', schema: { type: 'string' } },
          IdempotencyKeyParam: { name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } },
        },
        schemas: { Body: { type: 'object', properties: { ok: { type: 'boolean' } } } },
      },
    };

    const stats = ensureInlineTypedInput(spec);
    assert.equal(stats.inlined, 1);
    assert.equal(spec.paths['/only-ref'].get.parameters[0].name, 'jmespath');
    assert.equal(spec.paths['/has-path'].get.parameters[1].$ref, '#/components/parameters/Jmespath');
    assert.equal(spec.paths['/has-body'].post.parameters[0].$ref, '#/components/parameters/IdempotencyKeyParam');
  });

  it('inlines the smallest typed $ref, not Jmespath, when both are present', () => {
    const spec = {
      openapi: '3.1.0',
      paths: {
        '/both': {
          get: {
            parameters: [
              { $ref: '#/components/parameters/CursorParam' },
              { $ref: '#/components/parameters/Jmespath' },
            ],
          },
        },
      },
      components: {
        parameters: {
          CursorParam: { name: 'cursor', in: 'query', schema: { type: 'string' } },
          Jmespath: {
            name: 'jmespath',
            in: 'query',
            description: 'x'.repeat(200),
            schema: { type: 'string' },
          },
        },
      },
    };

    const stats = ensureInlineTypedInput(spec);
    assert.equal(stats.inlined, 1);
    assert.equal(spec.paths['/both'].get.parameters[0].name, 'cursor');
    assert.equal(spec.paths['/both'].get.parameters[1].$ref, '#/components/parameters/Jmespath');
  });

  it('shortens a long description on the restored copy and leaves the component whole', () => {
    const full = 'Optional JMESPath expression applied server-side (mirrors the MCP argument). '
      + 'Invalid expressions, expressions larger than 1024 UTF-8 bytes, or projections that exceed the '
      + '256 KB output cap return HTTP 400 with a {_jmespath_error, original_keys} envelope. '
      + 'Grammar and worked examples: https://example.test/docs. The component text is long on purpose, '
      + 'because only a description over the inline cap is shortened at all.';
    const spec = {
      openapi: '3.1.0',
      paths: { '/only-ref': { get: { parameters: [{ $ref: '#/components/parameters/Jmespath' }] } } },
      components: {
        parameters: {
          Jmespath: { name: 'jmespath', in: 'query', description: full, schema: { type: 'string' } },
        },
      },
    };

    ensureInlineTypedInput(spec);
    const restored = spec.paths['/only-ref'].get.parameters[0];
    // The copy exists so a JSON-only scanner sees a typed, described input —
    // not so the component's full caveats are repeated on every operation.
    assert.equal(restored.schema.type, 'string');
    // Jmespath carries a curated summary: the name plus the two limits the
    // API contract states on every operation.
    assert.equal(
      restored.description,
      '1024 UTF-8 bytes, 256 KB output cap.',
    );
    assert.ok(
      Buffer.byteLength(restored.description, 'utf8') <= INLINE_DESCRIPTION_MAX_BYTES,
      `restored description is ${Buffer.byteLength(restored.description, 'utf8')} bytes`,
    );
    assert.equal(spec.components.parameters.Jmespath.description, full);
  });

  it('derives a balanced lead sentence when the lead carries an abbreviation inside a parenthetical', () => {
    // RegionidParam's real text: splitting on "e.g." before stripping the
    // bracket produced `Display region id (e.g. Full text: …` in the served spec.
    const full = 'Display region id (e.g. "mena", "east-asia", "europe"). See shared/geography.js. '
      + 'Kebab-case: lowercase alphanumeric groups separated by single hyphens, no trailing or '
      + 'consecutive hyphens. This sentence only exists to push the description over the inline cap '
      + 'so the shortener runs on it, and it keeps going until it certainly does that.'.repeat(2);
    const spec = {
      openapi: '3.1.0',
      paths: { '/only-ref': { get: { parameters: [{ $ref: '#/components/parameters/RegionidParam' }] } } },
      components: {
        parameters: {
          RegionidParam: { name: 'region_id', in: 'query', description: full, schema: { type: 'string' } },
        },
      },
    };

    ensureInlineTypedInput(spec);
    const restored = spec.paths['/only-ref'].get.parameters[0];
    assert.equal(restored.description, 'Display region id. Full text: #/components/parameters/RegionidParam.');
    assert.equal(leadSentence('Compare a value (e.g. "x"). Next sentence.'), 'Compare a value.');
    assert.equal(leadSentence('Values such as e.g. "mena" are fine. Next.'), 'Values such as e.g. "mena" are fine.');
  });

  it('every curated inline summary restates each numeric limit its component names', () => {
    const { spec, compactKeyStats } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    for (const [name, summary] of Object.entries(INLINE_SUMMARY_OVERRIDES)) {
      // The served bundle shortens component keys after the restore has run.
      const served = compactKeyStats.renames[`#/components/parameters/${name}`]?.split('/').at(-1) ?? name;
      const component = spec.components.parameters[served];
      assert.ok(component, `override for a component that no longer exists: ${name}`);
      const limits = component.description.match(/\d[\d,]*\s?(?:UTF-8 bytes|bytes|KB|MB)\b/g) ?? [];
      assert.ok(limits.length > 0, `${name} names no limit, so it does not need a curated summary`);
      for (const limit of limits) assert.ok(summary.includes(limit), `${name} summary drops the limit "${limit}"`);
    }
  });

  it('leaves an already short description untouched on the restored copy', () => {
    const spec = {
      openapi: '3.1.0',
      paths: { '/only-ref': { get: { parameters: [{ $ref: '#/components/parameters/CursorParam' }] } } },
      components: {
        parameters: {
          CursorParam: { name: 'cursor', in: 'query', description: 'Opaque page cursor.', schema: { type: 'string' } },
        },
      },
    };

    ensureInlineTypedInput(spec);
    assert.equal(spec.paths['/only-ref'].get.parameters[0].description, 'Opaque page cursor.');
  });

  it('cuts an over-budget lead at a word boundary and marks the cut', () => {
    // No sentence break and no curated summary: the lead is the whole text, so
    // only the truncation loop can bring it under the cap. Mixed word lengths
    // keep the byte cap off a word boundary, so a cut that ignores words ends
    // mid-word here (one repeated word can line the cap up with a word end).
    const vocabulary = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const full = Array.from({ length: 80 }, (_, i) => vocabulary[i % vocabulary.length]).join(' ');
    const spec = {
      openapi: '3.1.0',
      paths: { '/only-ref': { get: { parameters: [{ $ref: '#/components/parameters/LongParam' }] } } },
      components: {
        parameters: {
          LongParam: { name: 'long', in: 'query', description: full, schema: { type: 'string' } },
        },
      },
    };

    ensureInlineTypedInput(spec);
    const restored = spec.paths['/only-ref'].get.parameters[0].description;
    assert.ok(
      Buffer.byteLength(restored, 'utf8') <= INLINE_DESCRIPTION_MAX_BYTES,
      `restored description is ${Buffer.byteLength(restored, 'utf8')} bytes`,
    );
    const [lead, pointer] = restored.split('… ');
    assert.equal(pointer, 'Full text: #/components/parameters/LongParam.');
    const fullWords = full.split(' ');
    const leadWords = lead.split(' ');
    // Whole words from the start of the text: no partial word, no trailing space.
    assert.deepEqual(leadWords, fullWords.slice(0, leadWords.length), `cut mid-word: "…${lead.slice(-20)}"`);
    // As many whole words as fit: one more would break the cap.
    assert.ok(Buffer.byteLength(`${lead} ${fullWords[leadWords.length]}… ${pointer}`, 'utf8') > INLINE_DESCRIPTION_MAX_BYTES);
    assert.equal(spec.components.parameters.LongParam.description, full);
  });
});

describe('public OpenAPI dedupe (real bundle)', () => {
  const original = loadUnifiedOpenApiSpec();
  const deduped = structuredClone(original);
  const stats = dedupeErrorResponses(deduped);
  const headerStats = dedupeSharedResponseHeaders(deduped);
  const schemaStats = dedupeSharedChinaProvenanceSchemas(deduped);
  const chinaDateStats = dedupeRepeatedChinaDateSchemas(deduped);
  const int64Stats = dedupeRepeatedInt64Schemas(deduped);
  const subtreeComponentStats = dedupeSharedSubtreeComponents(deduped);
  const paramStats = dedupeSharedParameters(deduped);

  // Schema components this file's own transforms add, in the order the passes
  // run. The shared-subtree names are dynamic ordinals, so they are collected
  // from the prefix rather than pinned; header components resolve generically
  // (the source YAML carries no components.headers at all).
  const refNames = {
    schemaNames: [
      'WorldMonitorChinaDatePrecision',
      'WorldMonitorInt64',
      ...Object.keys(deduped.components.schemas)
        .filter((name) => name.startsWith(SHARED_SUBTREE_COMPONENT_PREFIX)),
    ],
  };

  it('is lossless: resolving the $refs reproduces the original spec exactly', () => {
    // Two resolveAddedComponentRefs rounds. The corridor value pointers land on
    // subtrees that can themselves carry shared-subtree refs, so the named
    // components have to be expanded again AFTER pointer resolution; the second
    // round's name list only keeps components the first round has not deleted
    // yet, so resolving into a removed target cannot happen.
    let clone = structuredClone(deduped);
    clone = resolveAddedComponentRefs(clone, refNames);
    clone = resolveParameterRefs(clone);
    clone = resolveSharedChinaProvenanceRefs(clone);
    clone = resolveAddedComponentRefs(clone, {
      schemaNames: refNames.schemaNames.filter((name) => clone.components?.schemas?.[name]),
    });
    assert.deepEqual(resolveResponseRefs(clone), original);
  });

  it('keeps every 2xx response inline (orank credits only the inline responses["200"])', () => {
    for (const site of operationResponses(deduped)) {
      if (!/^2/.test(site.statusCode)) continue;
      assert.equal(
        site.response.$ref,
        undefined,
        `${site.method.toUpperCase()} ${site.path} ${site.statusCode} must stay inline`,
      );
    }
  });

  it('actually engages on the injected error docs (429 et al.)', () => {
    assert.ok(
      deduped.components.responses.E429,
      'the per-op 429 rate-limit block must dedupe into components.responses.E429',
    );
    assert.ok(stats.replacedRefs >= 500, `expected wide dedup, got ${stats.replacedRefs} refs`);
  });

  it('actually engages on repeated response-header documentation', () => {
    assert.ok(headerStats.replacedRefs >= 20, `expected repeated header dedup, got ${headerStats.replacedRefs} refs`);
  });

  it('reuses the shared China provenance value schemas only after exact comparison', () => {
    assert.equal(schemaStats.compared, 17);
    assert.equal(schemaStats.replacedRefs, 17);
  });

  it('engages the exact repeated headers and generated scalar/date schemas', () => {
    // #9093 adds two POST operations to the YAML bundle; only submit carries
    // the 2 idempotency headers (review is exempt from replay). #8721 adds
    // feedback submit-report, which carries the same 2 headers.
    // #11556 adds three POST investigation actions, each carrying 2 idempotency headers (+6).
    // #11763 adds POST verify-claim-physical, carrying the same 2 idempotency headers (+2).
    assert.deepEqual(headerStats, { hoisted: 4, replacedRefs: 51 });
    // 54: list-security-advisories fetchedAt (travel advisory map) shares it.
    // 56: the orbital point-passes and country-evidence operations add two more.
    // 68: InvestigationsService timestamps/counters add 12 more.
    // 69: UserInvestigationVote.updated_at adds 1 more (#11556).
    // 94: IncidentsService timestamps/counters add 25 more (#12538).
    assert.equal(int64Stats.replacedRefs, 94);
    // Described int64 fields (own comment + generated warning) keep their
    // comment beside the shared $ref; a regression to zero would silently give
    // back ~4 KB of the scanner budget.
    assert.ok(int64Stats.describedRefs >= 100, `described int64 dedup: ${int64Stats.describedRefs} refs`);
    assert.equal(chinaDateStats.replacedRefs, 9);
  });

  it('hoists the deep repeated subtrees into shared components', () => {
    // The inline-target pass keeps every group whose shortest occurrence yields
    // a short $ref; what survives it sits under long generated names, where
    // only a compact component ref wins. Engagement here is the proof the
    // artifact still has that shape to reclaim — if it drops to zero, the
    // newest injection has grown somewhere else and this pass went silent.
    assert.ok(
      subtreeComponentStats.groups >= 5,
      `expected several shared-subtree groups, got ${subtreeComponentStats.groups}`,
    );
    assert.ok(
      subtreeComponentStats.replacedRefs >= 20,
      `expected wide subtree hoisting, got ${subtreeComponentStats.replacedRefs} refs`,
    );
    assert.ok(
      subtreeComponentStats.bytesFreed >= 2_000,
      `expected at least 2 KB reclaimed, got ${subtreeComponentStats.bytesFreed}`,
    );
    assert.ok(
      deduped.components.schemas[`${SHARED_SUBTREE_COMPONENT_PREFIX}1`],
      'the first hoisted group must land in components.schemas',
    );
  });

  it('actually engages on the fleet-wide injected parameters (jmespath et al.)', () => {
    assert.ok(
      deduped.components.parameters.Jmespath,
      'the injector-stamped jmespath param must dedupe into components.parameters.Jmespath',
    );
    assert.ok(paramStats.replacedRefs >= 200, `expected fleet-wide dedup, got ${paramStats.replacedRefs} refs`);
  });

  it('gives every JSON operation an inline typed parameter or requestBody without following parameter $refs', () => {
    // ora.ai / orank fetch /openapi.json and score "partially documented" when
    // every typed input is a components.parameters $ref. Schema $refs for
    // requestBody/200 remain resolver-credited; parameter $refs are not.
    const { spec, inlineTypedStats } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    assert.ok(inlineTypedStats.inlined >= 50, `expected GETs restored to inline typed input, got ${inlineTypedStats.inlined}`);

    const issues = [];
    for (const [path, pathItem] of Object.entries(spec.paths ?? {})) {
      for (const [method, operation] of Object.entries(pathItem ?? {})) {
        if (!HTTP_METHODS.has(method.toLowerCase()) || !operation) continue;
        const inlineTypedParam = (operation.parameters ?? []).some((param) =>
          param && !param.$ref && param.schema && (
            param.schema.type
            || param.schema.$ref
            || param.schema.properties
            || param.schema.anyOf
            || param.schema.oneOf
            || param.schema.allOf
          ),
        );
        const body = operation.requestBody?.content?.['application/json']?.schema;
        const typedBody = Boolean(body && (body.type || body.$ref || body.properties || body.anyOf || body.oneOf || body.allOf));
        if (!inlineTypedParam && !typedBody) {
          issues.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    assert.deepEqual(issues, [], `JSON operations missing inline typed input:\n${issues.join('\n')}`);
  });

  it('keeps the restored copies short while the component keeps the authoritative text', () => {
    // Carrying Jmespath's whole 403-byte description on all 62 restored
    // operations spent ~25 KB of a 950,000-byte budget to say the same thing 62
    // times. The lead sentence plus a pointer keeps a JSON-only scanner's prose
    // and the component keeps the caveats, the limits and the doc link.
    const { spec } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    // compactComponentKeys serves the Jmespath component as `J`.
    const component = spec.components.parameters.J;
    assert.match(component.description, /1024 UTF-8 bytes/, 'the component must keep the full description');
    assert.match(component.description, /docs\/mcp-jmespath/, 'the component must keep the documentation link');

    const restored = [];
    for (const pathItem of Object.values(spec.paths ?? {})) {
      for (const [method, operation] of Object.entries(pathItem ?? {})) {
        if (!HTTP_METHODS.has(method.toLowerCase()) || !operation) continue;
        for (const param of operation.parameters ?? []) {
          if (param && !param.$ref && param.name === 'jmespath') restored.push(param);
        }
      }
    }
    assert.ok(restored.length >= 50, `expected restored inline jmespath copies, got ${restored.length}`);
    for (const param of restored) {
      assert.ok(param.schema?.type, 'a restored copy must stay typed or the scanner stops crediting it');
      assert.ok(param.description, 'a restored copy must still carry prose');
      // tests/openapi-jmespath-contract.test.mjs requires both limits on every
      // GET of the YAML; the served copies must not lose them.
      assert.match(param.description, /1024 UTF-8 bytes/);
      assert.match(param.description, /256 KB output cap/);
      assert.doesNotMatch(param.description, /\(e\.g\. Full text/);
      const bytes = Buffer.byteLength(param.description, 'utf8');
      assert.ok(bytes <= INLINE_DESCRIPTION_MAX_BYTES, `restored description is ${bytes} bytes, over the ${INLINE_DESCRIPTION_MAX_BYTES} cap`);
      assert.ok(bytes < Buffer.byteLength(component.description, 'utf8'), 'the restored copy must not restate the component');
    }
  });

  it('documents Deprecation/Sunset header objects and the static policy URL on the JSON bundle', () => {
    const { spec } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    assert.match(String(spec.info?.description ?? ''), /api-versioning\.md/);
    assert.ok(spec.components?.headers?.Deprecation, 'JSON bundle must declare components.headers.Deprecation');
    assert.ok(spec.components?.headers?.Sunset, 'JSON bundle must declare components.headers.Sunset');
    assert.match(spec.components.headers.Deprecation.description, /RFC 9745/);
    assert.match(spec.components.headers.Sunset.description, /RFC 8594/);
  });

  it('the budget is 950,000 bytes and raising it is not the remedy', () => {
    // A literal pin, not a restatement: the guard below reads the shared
    // constant, so without this a crossing could be "fixed" by editing one
    // number in one file. The cap belongs to the scanner (#4852) — moving our
    // number does not move it.
    assert.equal(SIZE_BUDGET_BYTES, 950_000);
  });

  it(`keeps the served JSON under the ${SIZE_BUDGET_BYTES}-byte scanner budget`, () => {
    // Measured through buildBundle — the same call that writes the artifact —
    // so the gate can never guard a document the build does not emit. It
    // applies one transform this file's `deduped` fixture does not (the
    // unreachable-schema drop), and it counts UTF-8 BYTES: `String#length` is
    // UTF-16 code units and undercut the served size by 264 bytes on the
    // 2026-08-13 bundle, against a cap expressed in bytes.
    const { bytes } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    assert.ok(
      bytes <= SIZE_BUDGET_BYTES,
      `public/openapi.json is ${bytes} bytes (budget ${SIZE_BUDGET_BYTES}). ` +
        'Scanners cap spec bodies around 1 MB (orank function-calling-compat degrades to ' +
        '"couldn\'t validate" above it). Extend scripts/openapi-dedup-responses.mjs or slim ' +
        'the newest per-op injection instead of raising this budget. ' +
        '`node scripts/openapi-capacity-report.mjs` ranks what is worth collapsing next.',
    );
  });

  it('keeps popup network enrichment in the full spec while excluding it from the scanner bundle', () => {
    const path = '/api/cyber/v1/get-network-info';
    const full = loadUnifiedOpenApiSpec();
    assert.ok(full.paths[path]?.get, 'the endpoint remains documented in the YAML bundle');
    const { spec } = buildBundle({ spec: full });
    assert.equal(spec.paths[path], undefined);
    assert.ok(spec.paths['/api/cyber/v1/list-cyber-threats']?.get, 'the cyber data API remains discoverable');
  });
});

function referencedSecuritySchemes(spec) {
  const names = new Set();
  const collect = (security) => {
    for (const requirement of security ?? []) for (const name of Object.keys(requirement)) names.add(name);
  };
  collect(spec.security);
  for (const ops of Object.values(spec.paths ?? {})) {
    for (const op of Object.values(ops ?? {})) {
      if (op && typeof op === 'object') collect(op.security);
    }
  }
  return names;
}

describe('dropUnreferencedSecuritySchemes', () => {
  it('drops a scheme only excluded operations used and keeps the rest', () => {
    const spec = {
      security: [{ WorldMonitorKey: [] }],
      paths: { '/a': { get: { security: [{ WorldMonitorKey: [] }, { BearerAuth: [] }] } } },
      components: {
        securitySchemes: { WorldMonitorKey: {}, BearerAuth: {}, TrustReviewKey: {} },
      },
    };
    assert.deepEqual(dropUnreferencedSecuritySchemes(spec), { dropped: 1 });
    assert.deepEqual(Object.keys(spec.components.securitySchemes), ['WorldMonitorKey', 'BearerAuth']);
  });

  it('declares only schemes the served JSON references (#9192)', () => {
    // The review-key operations are excluded from this artifact, so their
    // TrustReviewKey scheme would be an orphan spending scanner budget.
    const { spec } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    const declared = Object.keys(spec.components?.securitySchemes ?? {}).sort();
    assert.ok(declared.includes('WorldMonitorKey'));
    assert.deepEqual(declared, [...referencedSecuritySchemes(spec)].sort());
  });
});

/** Rules that undo a compactComponentKeys run, from the renames it reported. */
function inverseCompactRules(renames) {
  const byBucket = {};
  for (const [from, to] of Object.entries(renames)) {
    const [, , bucket, oldKey] = from.split('/');
    const newKey = to.split('/')[3];
    (byBucket[bucket] ??= new Map()).set(newKey, oldKey);
  }
  return Object.fromEntries(
    Object.entries(byBucket).map(([bucket, map]) => [bucket, (key) => map.get(key) ?? key]),
  );
}

/** Every `#/components/...` $ref in the document resolves to an existing node. */
function danglingComponentRefs(spec) {
  const dangling = [];
  const walk = (node, parentKey) => {
    if (Array.isArray(node)) return node.forEach((item) => walk(item, null));
    if (!node || typeof node !== 'object') return;
    if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/')) {
      let target = spec;
      for (const part of node.$ref.slice(2).split('/')) {
        target = target?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
      }
      if (target === undefined) dangling.push(node.$ref);
    }
    for (const [key, value] of Object.entries(node)) {
      // Example payloads are data; a property NAMED example is a schema.
      if ((key === 'example' || key === 'examples') && parentKey !== 'properties') continue;
      walk(value, key);
    }
  };
  walk(spec, null);
  return dangling;
}

describe('compactComponentKeys', () => {
  const fixture = () => ({
    paths: {
      '/a': {
        get: {
          parameters: [{ $ref: '#/components/parameters/Jmespath' }, { $ref: '#/components/parameters/P' }],
          responses: {
            200: {
              description: 'OK',
              headers: { 'Idempotent-Replayed': { $ref: '#/components/headers/IdempotentReplayedHeader' } },
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      count: { $ref: '#/components/schemas/WorldMonitorInt64' },
                      // A property NAMED example is a schema, not a payload.
                      example: { $ref: '#/components/schemas/WorldMonitorInt64' },
                    },
                  },
                  // Payload data that happens to look like a pointer stays as written.
                  example: { $ref: '#/components/responses/E429' },
                },
              },
            },
            400: { $ref: '#/components/responses/E400_2' },
            429: { $ref: '#/components/responses/E429' },
            default: { $ref: '#/components/responses/EDEF' },
          },
        },
      },
      '/b': { get: { responses: { 403: { $ref: '#/components/responses/E403/headers/X' } } } },
    },
    components: {
      schemas: { WorldMonitorInt64: { type: 'integer', format: 'int64' }, Keep: { type: 'string' } },
      parameters: { Jmespath: { name: 'jmespath', in: 'query', schema: { type: 'string' } }, P: { name: 'p', in: 'query' } },
      headers: { IdempotentReplayedHeader: { schema: { type: 'string' } }, Deprecation: { schema: { type: 'string' } } },
      responses: {
        E400_2: { description: 'Bad' },
        E403: { description: 'Forbidden', headers: { X: { schema: { type: 'string' } } } },
        E429: { description: 'Slow' },
        EDEF: { description: 'Error' },
      },
    },
  });

  it('shortens the emitted keys and rewrites every pointer to them', () => {
    const spec = fixture();
    const stats = compactComponentKeys(spec);
    // Integer-like keys ("403") enumerate first in JavaScript; order is not semantic.
    assert.deepEqual(Object.keys(spec.components.responses).sort(), ['400_2', '403', '429', 'DEF']);
    assert.deepEqual(Object.keys(spec.components.parameters), ['J', 'P']);
    assert.deepEqual(Object.keys(spec.components.headers), ['IdempotentReplayed', 'Deprecation']);
    assert.deepEqual(Object.keys(spec.components.schemas), ['Int64', 'Keep']);
    const op = spec.paths['/a'].get;
    assert.equal(op.parameters[0].$ref, '#/components/parameters/J');
    assert.equal(op.responses[429].$ref, '#/components/responses/429');
    assert.equal(op.responses.default.$ref, '#/components/responses/DEF');
    assert.equal(op.responses[400].$ref, '#/components/responses/400_2');
    assert.equal(op.responses[200].headers['Idempotent-Replayed'].$ref, '#/components/headers/IdempotentReplayed');
    const media = op.responses[200].content['application/json'];
    assert.equal(media.schema.properties.count.$ref, '#/components/schemas/Int64');
    assert.equal(media.schema.properties.example.$ref, '#/components/schemas/Int64');
    assert.equal(media.example.$ref, '#/components/responses/E429', 'example payloads are data');
    assert.equal(spec.paths['/b'].get.responses[403].$ref, '#/components/responses/403/headers/X');
    assert.equal(stats.renamed, 7);
    assert.equal(stats.rewrittenRefs, 8);
    assert.deepEqual(danglingComponentRefs(spec), []);
  });

  it('skips a rename whose target key is taken, so the mapping stays one-to-one', () => {
    const spec = {
      paths: { '/a': { get: { responses: { 429: { $ref: '#/components/responses/E429' }, 500: { $ref: '#/components/responses/429' } } } } },
      components: { responses: { E429: { description: 'a' }, 429: { description: 'b' } } },
    };
    const before = structuredClone(spec);
    const stats = compactComponentKeys(spec);
    assert.equal(stats.renamed, 0);
    assert.deepEqual(spec, before);
  });

  it('is undone exactly by inverting its own renames', () => {
    const spec = fixture();
    const original = structuredClone(spec);
    const stats = compactComponentKeys(spec);
    compactComponentKeys(spec, inverseCompactRules(stats.renames));
    assert.deepEqual(spec, original);
  });
});

describe('compactComponentKeys (real bundle)', () => {
  it('is lossless on the real deduped bundle: inverting its renames restores the input exactly', () => {
    const deduped = loadUnifiedOpenApiSpec();
    dedupeErrorResponses(deduped);
    dedupeSharedResponseHeaders(deduped);
    dedupeRepeatedInt64Schemas(deduped);
    dedupeSharedParameters(deduped);
    const original = structuredClone(deduped);
    const stats = compactComponentKeys(deduped);
    assert.ok(stats.renamed >= 15, `renamed ${stats.renamed} keys`);
    assert.ok(stats.rewrittenRefs >= 1500, `rewrote ${stats.rewrittenRefs} refs`);
    assert.deepEqual(danglingComponentRefs(deduped), []);
    compactComponentKeys(deduped, inverseCompactRules(stats.renames));
    assert.deepEqual(deduped, original);
  });

  it('engages on the served bundle and leaves no pointer dangling', () => {
    const { spec, json, compactKeyStats } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    assert.ok(compactKeyStats.renamed >= 15, `renamed ${compactKeyStats.renamed} keys`);
    assert.ok(compactKeyStats.rewrittenRefs >= 1500, `rewrote ${compactKeyStats.rewrittenRefs} refs`);
    for (const name of ['E429', 'EDEF', 'Jmespath', 'WorldMonitorInt64', 'IdempotentReplayedHeader']) {
      assert.equal(json.includes(`/${name}"`), false, `${name} is still referenced in the served JSON`);
    }
    assert.ok(spec.components.responses['429'] && spec.components.parameters.J && spec.components.schemas.Int64);
    assert.deepEqual(danglingComponentRefs(spec), []);
  });
});

describe('build-openapi-json wiring', () => {
  it('keeps the transform source reviewable as text', () => {
    const src = readFileSync(resolve(root, 'scripts/openapi-dedup-responses.mjs'));
    assert.equal(src.includes(0), false, 'literal NUL bytes make Git treat the JavaScript source as binary');
  });

  it('the build script applies response and shared-provenance dedupe before writing JSON', () => {
    const src = readFileSync(buildScriptPath, 'utf8');
    assert.match(src, /from '\.\/openapi-dedup-responses\.mjs'/);
    assert.match(src, /from '\.\/openapi-dedup-schemas\.mjs'/);
    assert.match(src, /dedupeErrorResponses\(spec\)/);
    assert.match(src, /dedupeSharedResponseHeaders\(spec\)/);
    assert.match(src, /dedupeSharedChinaProvenanceSchemas\(spec\)/);
    assert.match(src, /dedupeSharedSchemaSubtrees\(spec\)/);
    assert.match(src, /dedupeRepeatedChinaDateSchemas\(spec\)/);
    assert.match(src, /dedupeRepeatedInt64Schemas\(spec\)/);
    assert.match(src, /dedupeSharedParameters\(spec\)/);
    assert.match(src, /ensureInlineTypedInput\(spec\)/);
    assert.match(src, /injectDeprecationPolicyMetadata\(spec\)/);
    assert.match(src, /compactComponentKeys\(spec\)/);
  });

  it('every transform actually engaged on the bundle it emits', () => {
    // The source match above proves the calls are written down; this proves
    // they did something. A transform that silently stops finding work is the
    // regression the byte budget notices last and from the wrong direction.
    const {
      spec: builtSpec,
      stats,
      schemaStats,
      schemaSubtreeStats,
      chinaDateStats,
      int64Stats,
      headerStats,
      paramStats,
      inlineTypedStats,
      unreachableStats,
    } = buildBundle({
      spec: loadUnifiedOpenApiSpec(),
    });
    assert.ok(stats.replacedRefs >= 500, `error-response dedup: ${stats.replacedRefs} refs`);
    assert.ok(paramStats.replacedRefs >= 200, `parameter dedup: ${paramStats.replacedRefs} refs`);
    assert.ok(inlineTypedStats.inlined >= 50, `inline typed-input restore: ${inlineTypedStats.inlined}`);
    // `replacedRefs === compared` alone passes at 0 === 0, which is exactly the
    // silent-disengagement case this test exists for.
    assert.ok(schemaStats.compared > 0, 'China provenance dedup compared nothing');
    assert.equal(schemaStats.replacedRefs, schemaStats.compared);
    assert.ok(chinaDateStats.replacedRefs >= 5, `China date dedup: ${chinaDateStats.replacedRefs} refs`);
    assert.ok(int64Stats.replacedRefs >= 30, `int64 dedup: ${int64Stats.replacedRefs} refs`);
    assert.ok(int64Stats.describedRefs >= 100, `described int64 dedup: ${int64Stats.describedRefs} refs`);
    assert.ok(headerStats.replacedRefs >= 30, `response-header dedup: ${headerStats.replacedRefs} refs`);
    assert.ok(
      schemaSubtreeStats.replacedRefs > 0,
      `shared schema-subtree dedup: ${schemaSubtreeStats.replacedRefs} refs`,
    );
    assert.ok(unreachableStats.dropped >= 150, `unreachable drop: ${unreachableStats.dropped} schemas`);
    // Excluded operations' schemas must be dropped before dedupeSharedSchemaSubtrees so a
    // shared property description cannot resurrect them into the scanner bundle.
    assert.equal(builtSpec.components?.schemas?.worldmonitor_news_v1_HeadlineMatch, undefined);
    assert.equal(builtSpec.components?.schemas?.worldmonitor_news_v1_HeadlineOutlet, undefined);
  });
});

describe('JSON-only description and parameter compaction', () => {
  it('collapses proto wrap points to spaces but keeps block-level line breaks', () => {
    const spec = {
      paths: { '/x': { get: { description: 'Applied tariff on one\n product between\n two countries.' } } },
      components: {
        schemas: {
          S: {
            description: 'Values:\n - first\n * second\n 1. third\n   indented\n | a | b |\n ```\n # heading\n > quote',
            properties: { f: { type: 'string', description: 'Lead\n continues here.' } },
          },
        },
      },
    };
    const stats = collapseSoftLineBreaks(spec);
    assert.equal(spec.paths['/x'].get.description, 'Applied tariff on one product between two countries.');
    assert.equal(spec.components.schemas.S.properties.f.description, 'Lead continues here.');
    assert.equal(
      spec.components.schemas.S.description,
      'Values:\n - first\n * second\n 1. third\n   indented\n | a | b |\n ```\n # heading\n > quote',
      'list, quote, heading, table, fence and indented lines keep their break',
    );
    assert.equal(stats.collapsed, 3);
  });

  it('never joins lines inside a fenced code block', () => {
    const fenced = 'Run:\n ```sh\n curl -s https://x\n echo done\n ```\n then\n read it.';
    const spec = { paths: { '/x': { get: { description: fenced } } } };
    collapseSoftLineBreaks(spec);
    assert.equal(
      spec.paths['/x'].get.description,
      'Run:\n ```sh\n curl -s https://x\n echo done\n ``` then read it.',
    );
  });

  it('protects tilde fences and longer backtick fences the same way', () => {
    const spec = {
      paths: {
        '/t': { get: { description: 'A\n ~~~\n one\n two\n ~~~\n b\n c.' } },
        '/q': { get: { description: 'A\n ````md\n one\n ```\n two\n ````\n b\n c.' } },
      },
    };
    collapseSoftLineBreaks(spec);
    assert.equal(spec.paths['/t'].get.description, 'A\n ~~~\n one\n two\n ~~~ b c.');
    assert.equal(spec.paths['/q'].get.description, 'A\n ````md\n one\n ```\n two\n ```` b c.');
  });

  it('drops only the default required:false, never from path parameters', () => {
    const spec = {
      paths: {
        '/a/{id}': {
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          get: {
            parameters: [
              { name: 'q', in: 'query', required: false, schema: { type: 'string' } },
              { name: 'must', in: 'query', required: true, schema: { type: 'string' } },
              { $ref: '#/components/parameters/P' },
            ],
          },
        },
      },
      components: { parameters: { P: { name: 'h', in: 'header', required: false, schema: { type: 'string' } } } },
    };
    const stats = dropDefaultParameterRequired(spec);
    const [q, must] = spec.paths['/a/{id}'].get.parameters;
    assert.equal('required' in q, false);
    assert.equal(must.required, true);
    assert.equal(spec.paths['/a/{id}'].parameters[0].required, true);
    assert.equal('required' in spec.components.parameters.P, false);
    assert.equal(stats.dropped, 2);
  });

  it('shortens only the generated 2xx description, and keeps every 2xx response inline', () => {
    const ok = { description: 'Successful response', content: { 'application/json': { schema: { type: 'object' } } } };
    const spec = {
      paths: {
        '/a': {
          get: { responses: { 200: structuredClone(ok), 400: { description: 'Successful response' } } },
          post: { responses: { 201: { description: 'Created with a hand-written note' }, 202: { $ref: '#/components/responses/R' } } },
        },
      },
      components: { responses: { R: { description: 'Successful response' } } },
    };
    const stats = shortenGeneratedSuccessDescriptions(spec);
    const get = spec.paths['/a'].get.responses;
    assert.equal(get[200].description, 'OK');
    assert.deepEqual(get[200].content, ok.content);
    assert.equal(get[400].description, 'Successful response', 'non-2xx left alone');
    assert.equal(spec.paths['/a'].post.responses[201].description, 'Created with a hand-written note');
    assert.equal(spec.components.responses.R.description, 'Successful response', 'components left alone');
    assert.equal(stats.shortened, 1);
  });

  it('keeps one item of each object list in a response example, and leaves scalar lists and schemas alone', () => {
    const example = {
      rows: [{ id: 'a', tags: [{ k: 1 }, { k: 2 }] }, { id: 'b' }],
      bbox: [1, 2, 3, 4],
      empty: [],
    };
    const spec = {
      paths: {
        '/a': {
          get: {
            responses: {
              200: { description: 'OK', content: { 'application/json': { example: structuredClone(example), schema: { type: 'object', example: structuredClone(example) } } } },
              202: { $ref: '#/components/responses/R' },
            },
          },
        },
      },
      components: { responses: { R: { description: 'OK', content: { 'application/json': { example: structuredClone(example) } } } } },
    };
    const stats = trimResponseExampleLists(spec);
    const served = spec.paths['/a'].get.responses[200].content['application/json'];
    assert.deepEqual(served.example, { rows: [{ id: 'a', tags: [{ k: 1 }] }], bbox: [1, 2, 3, 4], empty: [] });
    assert.deepEqual(served.schema.example, example, 'schema examples left alone');
    assert.deepEqual(spec.components.responses.R.content['application/json'].example, example, 'components left alone');
    assert.equal(stats.trimmed, 2);
  });

  it('drops only a leading operationId copy from operation descriptions', () => {
    const spec = {
      paths: {
        '/a': {
          get: { operationId: 'ListThings', description: 'ListThings returns things.' },
          post: { operationId: 'PostThing', description: 'Posts a thing. PostThing is idempotent.' },
          put: { operationId: 'PutThing', description: 'PutThingAlias writes.' },
          'x-meta': { operationId: 'Meta', description: 'Meta returns metadata.' },
        },
      },
      components: { schemas: { S: { description: 'ListThings returns things.' } } },
    };
    assert.deepEqual(dropOperationIdDescriptionPrefixes(spec), { dropped: 1 });
    assert.equal(spec.paths['/a'].get.description, 'Returns things.');
    assert.equal(spec.paths['/a'].post.description, 'Posts a thing. PostThing is idempotent.');
    assert.equal(spec.paths['/a'].put.description, 'PutThingAlias writes.');
    assert.equal(spec.paths['/a']['x-meta'].description, 'Meta returns metadata.');
    assert.equal(spec.components.schemas.S.description, 'ListThings returns things.');
    assert.deepEqual(dropOperationIdDescriptionPrefixes(spec), { dropped: 0 });
  });

  it('compacts the injected entitlement note and keeps the tier', () => {
    const spec = {
      paths: {
        '/a': {
          get: { description: 'Returns data. PRO-gated. Requires entitlement tier >= 2.' },
          post: { description: 'Pro-gated feed. Requires entitlement tier >= 1.' },
          put: { description: 'Free data.' },
        },
      },
    };
    assert.deepEqual(compactEntitlementNotes(spec), { compacted: 2 });
    assert.equal(spec.paths['/a'].get.description, 'Returns data. PRO tier 2+.');
    assert.equal(spec.paths['/a'].post.description, 'Pro-gated feed. PRO tier 1+.');
    assert.equal(spec.paths['/a'].put.description, 'Free data.');
  });

  it('every emit-time pass engages on the real bundle', () => {
    const {
      json, softBreakStats, defaultRequiredStats, successDescriptionStats, exampleListStats,
      descriptionPrefixStats, entitlementNoteStats,
    } = buildBundle({ spec: loadUnifiedOpenApiSpec() });
    assert.ok(descriptionPrefixStats.dropped >= 180, `operationId prefixes dropped: ${descriptionPrefixStats.dropped}`);
    assert.ok(entitlementNoteStats.compacted >= 30, `entitlement notes compacted: ${entitlementNoteStats.compacted}`);
    assert.equal(json.includes('Requires entitlement tier'), false, 'no long entitlement note survives');
    assert.ok(softBreakStats.collapsed >= 500, `soft breaks collapsed: ${softBreakStats.collapsed}`);
    assert.ok(defaultRequiredStats.dropped >= 200, `default required dropped: ${defaultRequiredStats.dropped}`);
    assert.ok(successDescriptionStats.shortened >= 200, `success descriptions shortened: ${successDescriptionStats.shortened}`);
    assert.equal(json.includes('"Successful response"'), false, 'no generated success description survives');
    assert.ok(exampleListStats.trimmed >= 5, `example lists trimmed: ${exampleListStats.trimmed}`);
  });
});
