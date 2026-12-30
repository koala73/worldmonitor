#!/usr/bin/env node
/**
 * Emit a JSON copy of the unified OpenAPI bundle at public/openapi.json.
 *
 * The sebuf generator only produces a YAML bundle
 * (docs/api/worldmonitor.openapi.yaml). `build:openapi` copies that to
 * public/openapi.yaml, and the site advertises it via the `service-desc`
 * Link header + /.well-known/api-catalog. But some agent-readiness scanners
 * (e.g. ora.ai / orank) fetch the spec and run it straight through a JSON
 * parser — YAML input trips them with a generic "found but failed to parse
 * for complexity analysis" warning even though the spec itself is valid
 * OpenAPI 3.1 (both @apidevtools/swagger-parser and @scalar/openapi-parser
 * validate it with zero errors). The minified JSON is also ~40% smaller than
 * the YAML (~752 KB vs ~1.25 MB), which sidesteps the ~1 MB body caps such
 * fetchers sometimes impose.
 *
 * This step deserializes the YAML bundle and writes it back out as minified
 * JSON so `/openapi.json` serves a parseable, self-describing spec alongside
 * the human-readable YAML. Wired into `build:openapi` (and therefore every
 * web-variant build + the default prebuild hook). Idempotent.
 *
 * Emit-time transforms keep the served JSON below its guarded scanner
 * budget with identical semantics. The 2026-07-05 rate-limit/idempotency/example
 * doc injections grew the minified JSON from ~752 KB to ~1.04 MB, crossing the
 * ~1 MB cap and flipping orank's function-calling check to "couldn't validate":
 *
 *   - repeated non-2xx error responses      -> components.responses $refs
 *   - repeated response headers             -> components.headers $refs
 *   - fleet-wide injected parameters        -> components.parameters $refs
 *     (then one inline typed param restored on ops that would otherwise
 *     have only $refs — JSON-only scanners often skip parameter $refs)
 *   - shared China provenance value schemas -> reused $refs
 *   - byte-identical nested Schema Objects  -> reused local $refs
 *   - repeated response headers, generated int64 warnings, and China
 *     date-precision unions                  -> components $refs
 *     (described int64 fields keep their own comment and numeric bounds
 *     as OpenAPI 3.1 $ref siblings; the warning lives in the component)
 *     (all in openapi-dedup-schemas.mjs; every dedup transform is resolved
 *     back to the source document in tests, proving they are lossless)
 *   - repeated subtrees too deep for an inline-target ref to pay for
 *     (the pointer into the document is longer than the subtree itself)
 *                                            -> shared WMShared<N> components
 *   - component schemas nothing can reach   -> removed
 *     (openapi-drop-unreachable-schemas.mjs)
 *   - the emit-time component keys above    -> shorter keys (E429 -> 429,
 *     Jmespath -> J, WorldMonitorInt64 -> Int64), every $ref rewritten
 *     (compactComponentKeys; each key is paid once per pointer)
 *
 * `scripts/openapi-capacity-report.mjs` measures what is left and ranks what to
 * collapse next; docs/perf/openapi-bundle-capacity-2026-08-13.md is the plan.
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  dedupeErrorResponses,
  dedupeSharedParameters,
  ensureInlineTypedInput,
} from './openapi-dedup-responses.mjs';
import {
  dedupeRepeatedChinaDateSchemas,
  dedupeRepeatedInt64Schemas,
  dedupeSharedChinaProvenanceSchemas,
  dedupeSharedResponseHeaders,
  dedupeSharedSchemaSubtrees,
  dedupeSharedSubtreeComponents,
} from './openapi-dedup-schemas.mjs';
import { dropUnreachableSchemas } from './openapi-drop-unreachable-schemas.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
// OPENAPI_YAML_PATH exists so the capacity report's "could not measure" exit can
// be exercised as a real process against a real missing/invalid source, instead
// of being asserted from a hand-built report object that never runs the CLI.
export const yamlPath = process.env.OPENAPI_YAML_PATH
  ?? resolve(scriptDir, '../docs/api/worldmonitor.openapi.yaml');
export const jsonPath = resolve(scriptDir, '../public/openapi.json');
const llmsPath = resolve(scriptDir, '../public/llms.txt');

export function withOpenApiByteSize(text, yamlBytes) {
  const annotation = /(\[OpenAPI specification\]\(https:\/\/www\.worldmonitor\.app\/openapi\.yaml\), which is )[\d,]+ bytes/g;
  if ([...text.matchAll(annotation)].length !== 1) {
    throw new Error('llms.txt must contain exactly one OpenAPI YAML byte-size annotation');
  }
  return text.replace(annotation, (_, prefix) => `${prefix}${yamlBytes.toLocaleString('en-US')} bytes`);
}

/**
 * protoc-gen-openapiv3 copies wrapped proto comments verbatim, so every wrap
 * point lands in a description as "\n " — three bytes in the minified JSON for
 * what Markdown renders as one space. Collapsing a soft break to a space is
 * lossless for rendering. A break is kept when the next line starts a block
 * that a newline delimits: a list item, quote, heading, table row, code fence,
 * or a further-indented line. Lines inside a ``` or ~~~ fence are never joined.
 *
 * JSON only. The YAML is the human copy Mintlify renders, and it keeps the
 * proto line structure. Mutates `spec` in place; returns { collapsed }.
 */
const SOFT_BREAK = /\n (?![ \t\-*+>#|`]|\d+[.)]\s)(?=\S)/g;

export function collapseSoftLineBreaks(spec) {
  const stats = { collapsed: 0 };
  const visit = (node) => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'description' && typeof value === 'string') {
        // Fenced code blocks keep their line breaks. A fence closes only on a
        // run of the same character at least as long as the one that opened
        // it, so ```` and ~~~ blocks are protected too. split() with two
        // capture groups yields [prose, fence, fenceMarker, prose, ...].
        node[key] = value
          .split(/((`{3,}|~{3,})[\s\S]*?\2[`~]*)/)
          .filter((_, index) => index % 3 !== 2)
          .map((segment, index) => (index % 2 === 1
            ? segment
            : segment.replace(SOFT_BREAK, () => {
              stats.collapsed += 1;
              return ' ';
            })))
          .join('');
      } else if (value && typeof value === 'object') {
        visit(value);
      }
    }
  };
  visit(spec);
  return stats;
}

/**
 * `required: false` is the OpenAPI default for every non-path Parameter Object
 * (path parameters must say `true`), so stating it is pure bytes: 316 copies in
 * the served artifact. ensureInlineTypedInput already drops it from restored
 * jmespath copies on the same reasoning. JSON only; the YAML keeps it for the
 * human reader and for the per-spec contract tests that assert it.
 *
 * Mutates `spec` in place; returns { dropped }.
 */
export function dropDefaultParameterRequired(spec) {
  const stats = { dropped: 0 };
  const strip = (param) => {
    if (!param || typeof param !== 'object' || param.$ref) return;
    if (param.in !== 'path' && param.required === false) {
      delete param.required;
      stats.dropped += 1;
    }
  };
  for (const param of Object.values(spec.components?.parameters ?? {})) strip(param);
  for (const pathItem of Object.values(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    (pathItem.parameters ?? []).forEach(strip);
    for (const operation of Object.values(pathItem)) {
      if (operation && typeof operation === 'object' && Array.isArray(operation.parameters)) {
        operation.parameters.forEach(strip);
      }
    }
  }
  return stats;
}

/**
 * The generator describes every 2xx response as "Successful response". The
 * description is required, but the status code already says it: 240 verbatim
 * copies, 8.6 KB of the served artifact. "OK" is the status code's own reason
 * phrase, so it says the same. The responses themselves stay inline, the rule
 * scanners credit. Only that exact generated string is replaced; a hand-written
 * description is left alone. JSON only; the YAML keeps the generated text.
 *
 * Mutates `spec` in place; returns { shortened }.
 */
export const GENERATED_SUCCESS_DESCRIPTION = 'Successful response';

export function shortenGeneratedSuccessDescriptions(spec) {
  const stats = { shortened: 0 };
  for (const pathItem of Object.values(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const operation of Object.values(pathItem)) {
      const responses = operation && typeof operation === 'object' ? operation.responses : null;
      if (!responses || typeof responses !== 'object') continue;
      for (const [code, response] of Object.entries(responses)) {
        if (!/^2\d\d$/.test(code) || !response || typeof response !== 'object' || response.$ref) continue;
        if (response.description === GENERATED_SUCCESS_DESCRIPTION) {
          response.description = 'OK';
          stats.shortened += 1;
        }
      }
    }
  }
  return stats;
}

const HTTP_METHODS = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);

// Generated summaries repeat operationId verbatim. Keep custom summaries and
// the human-readable YAML; omit only this duplicate from the compact JSON.
export function dropDuplicateOperationSummaries(spec) {
  const stats = { dropped: 0 };
  for (const pathItem of Object.values(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method)) continue;
      if (typeof operation?.operationId !== 'string' || !operation.operationId) continue;
      if (operation.summary === operation.operationId) {
        delete operation.summary;
        stats.dropped += 1;
      }
    }
  }
  return stats;
}

/**
 * Proto RPC comments open with the RPC name ("ListX returns ..."), so nearly
 * every generated description repeats its operationId: about 200 copies, 3.9 KB
 * of the served artifact. The YAML keeps the name because Mintlify uses the
 * description as the page's meta description, where the name reads as the
 * subject. In the JSON the operationId sits on the same object, so the copy is
 * dropped and the next word capitalized ("Returns ..."). JSON only.
 *
 * Mutates `spec` in place; returns { dropped }.
 */
export function dropOperationIdDescriptionPrefixes(spec) {
  const stats = { dropped: 0 };
  for (const pathItem of Object.values(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method)) continue;
      const { operationId, description } = operation ?? {};
      if (typeof operationId !== 'string' || !operationId || typeof description !== 'string') continue;
      const rest = description.startsWith(`${operationId} `) ? description.slice(operationId.length + 1) : '';
      if (!/^\S/.test(rest)) continue;
      operation.description = rest[0].toUpperCase() + rest.slice(1);
      stats.dropped += 1;
    }
  }
  return stats;
}

/**
 * openapi-inject-security.mjs appends "PRO-gated. Requires entitlement tier >= N."
 * to every entitlement-gated operation, and the per-spec contract tests pin that
 * wording in the YAML. The JSON states the same gate as "PRO tier N+."; the 403
 * response still describes the refusal in full. JSON only.
 *
 * Mutates `spec` in place; returns { compacted }.
 */
const ENTITLEMENT_NOTE = /(?:PRO-gated\. )?Requires entitlement tier >= (\d+)\./g;

export function compactEntitlementNotes(spec) {
  const stats = { compacted: 0 };
  for (const pathItem of Object.values(spec.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem ?? {})) {
      if (!HTTP_METHODS.has(method) || typeof operation?.description !== 'string') continue;
      operation.description = operation.description.replace(ENTITLEMENT_NOTE, (_, tier) => {
        stats.compacted += 1;
        return `PRO tier ${tier}+.`;
      });
    }
  }
  return stats;
}

/**
 * A 2xx response example illustrates the payload's shape; one item of each list
 * of objects shows that shape as well as nine. The two captured examples that
 * repeat whole rows (giving summary, China corridor control towers) spent 27 KB
 * of the budget on rows a reader skims past. Lists of scalars stay whole: they
 * are small, and a tuple like a bbox only makes sense complete. JSON only; the
 * YAML and the per-service specs keep every row for Mintlify and the contract
 * tests that validate them.
 *
 * Mutates `spec` in place; returns { trimmed }.
 */
export function trimResponseExampleLists(spec) {
  const stats = { trimmed: 0 };
  const trim = (value) => {
    if (Array.isArray(value)) {
      if (value.length > 1 && value.every((item) => item && typeof item === 'object')) {
        value.length = 1;
        stats.trimmed += 1;
      }
      value.forEach(trim);
    } else if (value && typeof value === 'object') {
      Object.values(value).forEach(trim);
    }
  };
  for (const pathItem of Object.values(spec.paths ?? {})) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const operation of Object.values(pathItem)) {
      const responses = operation && typeof operation === 'object' ? operation.responses : null;
      if (!responses || typeof responses !== 'object') continue;
      for (const [code, response] of Object.entries(responses)) {
        if (!/^2\d\d$/.test(code) || !response || typeof response !== 'object' || response.$ref) continue;
        for (const media of Object.values(response.content ?? {})) {
          if (media && typeof media === 'object' && 'example' in media) trim(media.example);
        }
      }
    }
  }
  return stats;
}

/**
 * Operations left out of this scanner-facing JSON. The bundle has a hard byte
 * budget (SCANNER_BUDGET_BYTES) and the owner decided (#9093) that endpoints
 * built for WorldMonitor's own pages and for operators stay out of it, so the
 * budget goes to the data APIs agents call. An excluded operation is still
 * served, still documented in its per-service spec and in the YAML bundle,
 * and still callable: only this one artifact omits it. Every entry names why.
 */
export const SCANNER_BUNDLE_EXCLUDED_OPERATIONS = Object.freeze({
  '/api/cyber/v1/get-network-info': 'Budget: the optional cyber popup enrichment (#10186) puts the scanner bundle 1,793 bytes over its cap. The endpoint remains served and fully documented in the CyberService spec and YAML bundle.',
  '/api/intelligence/v1/list-ukraine-alerts': 'Budget: the opt-in Ukraine Sirens panel (#12363) would push the scanner bundle 2,580 bytes over its 950 KB cap. The endpoint remains served and fully documented in the IntelligenceService spec and YAML bundle.',
  '/api/economic/v1/get-national-debt': 'Budget: the National Debt Clock fiscal-balance status (#11888) puts the scanner bundle 384 bytes over its cap. The endpoint remains served, fully documented in the EconomicService spec and YAML bundle, and exposed to agents by MCP.',
  '/api/economic/v1/get-food-prices': 'Budget: the dashboard food-price card (#9841) puts the scanner bundle 2,983 bytes over its cap. The endpoint remains served and fully documented in the EconomicService spec and YAML bundle.',
  '/api/maritime/v1/list-ukmto-incidents': 'Budget: the optional UKMTO dashboard dataset puts the scanner bundle 2,045 bytes over its cap. The endpoint remains served and fully documented in the MaritimeService spec and YAML bundle; worker activation is tracked in #9831.',
  '/api/supply-chain/v1/get-hormuz-monitor': 'Budget: the live Fujairah bypass, Gulf of Oman STS, and dark-gap crossing overlay (#11725) would push the scanner bundle over its 950 KB cap. Served and fully documented in the SupplyChainService spec and YAML bundle.',
  '/api/infrastructure/v1/list-internet-connectivity': 'Budget: the IODA reachability carrier for the Internet Disruptions panel (#12367) puts the scanner bundle 2,712 bytes over its cap. The endpoint remains served and fully documented in the InfrastructureService spec and YAML bundle.',
  '/api/intelligence/v1/get-country-signal-observations': 'Internal country panel observation carrier; documented in the IntelligenceService spec and YAML bundle.',
  '/api/news/v1/list-label-changes': 'Label history read by the /trust page (#9093); documented in the NewsService spec.',
  '/api/news/v1/submit-error-report': 'The /trust page "Report an error" form (#9093); documented in the NewsService spec.',
  '/api/news/v1/list-error-reports': 'Operator review queue, secret-gated (#9093).',
  '/api/news/v1/review-error-report': 'Operator review decision, secret-gated (#9093).',
  '/api/news/v1/search-fact-checks': 'Fact-check lookup for the /verify page and verify_claim (#9094); documented in the NewsService spec.',
  '/api/news/v1/search-claim-headlines': 'Claim headline search for the /verify page and verify_claim; documented in the NewsService spec.',
  '/api/news/v1/verify-claim-physical': 'Physical sensor corroboration for the /verify page and verify_claim (#11763); documented in the NewsService spec and YAML bundle.',
  '/api/news/v1/search-headlines': 'Cmd+K headline search over the last 24 hours of served headlines, built for the dashboard; documented in the NewsService spec.',
  '/api/news/v1/search-headline-archive': 'Cmd+K headline search over up to 7 days by language (Pro), built for the dashboard; documented in the NewsService spec.',
  '/api/news/v1/list-source-items': 'Cached rows for a dashboard panel\'s enabled sources below the digest category cap (#9796); documented in the NewsService spec.',
  '/api/economic/v1/get-capital-flows': 'Budget: the operation costs more than the bundle\'s remaining headroom (~2 KB on main at the time) and its full field documentation is kept rather than trimmed. Served, documented in the EconomicService spec and the YAML bundle, and exposed to agents by MCP get_capital_flows, whose tool description and schema do not depend on this artifact.',
  '/api/feedback/v1/submit-report': 'The dashboard\'s own feedback form. Budget: the country risk response\'s satellite imagery context costs about 650 bytes when about 25 were free. Served and documented in the FeedbackService spec and the YAML bundle.',
  '/api/intelligence/v1/get-pizzint-status': 'Budget: the dashboard\'s Pentagon Pizza Index and tension popup read it, and its tension evidence schemas cost about 1.4 KB when 77 bytes were free. Served and documented in the IntelligenceService spec and the YAML bundle.',
  '/api/orbital/v1/get-point-passes': 'Budget: the per-point pass and image lookup does not fit the 25 bytes of headroom left after the catalog exclusion. Served, documented in the OrbitalService spec and the YAML bundle, and exposed to agents by MCP get_point_satellite_passes.',
  '/api/orbital/v1/get-country-imagery-evidence': 'Budget: the per-country watched-site satellite evidence does not fit the 25 bytes of headroom left after the catalog exclusion. Served, documented in the OrbitalService spec and the YAML bundle, and exposed to agents by MCP get_country_imagery_evidence.',
  '/api/orbital/v1/get-watched-site-imagery': 'Budget: the map popup\'s watched-site image and next pass, read by site id; the bundle had about 25 bytes of headroom. Served and documented in the OrbitalService spec and the YAML bundle.',
  '/api/infrastructure/v1/search-place': 'Place-name search for the satellite pass lookup sheet; the bundle had about 25 bytes of headroom. Served and documented in the InfrastructureService spec and the YAML bundle.',
  '/api/trade/v1/get-monthly-sitc-trade': 'Budget: Malaysia\'s DOSM monthly trade by SITC section costs about 4.8 KB when 97 bytes were free, and its unit and index-gap field documentation is kept rather than trimmed. Served and documented in the TradeService spec and the YAML bundle.',
  '/api/orbital/v1/list-imaging-satellites': 'Budget: the imaging-satellite catalog read by the point lookup carries the full OMM element schema and puts the scanner bundle 5,552 bytes over its cap. Served and documented in the OrbitalService spec and the YAML bundle.',
  '/api/investigations/v1/list-investigations': 'Budget: shadow-mode living investigations list (PR1; War Room UI gated to PR2) would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/get-investigation': 'Budget: shadow-mode living investigation dossier read (PR1; War Room UI gated to PR2) would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/list-zero-day-sensors': 'Budget: shadow-mode zero-day sensor catalog and quarantine telemetry (PR1; internal/operator telemetry) would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/get-sensor-health': 'Budget: shadow-mode sensor probe and Brier calibration health summary (PR1; internal/operator telemetry) would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/subscribe-investigation-tripwire': 'Budget: account-private War Room tripwire subscription mutation would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/vote-investigation': 'Budget: account-private War Room Signal-vs-Slop vote mutation would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/pin-investigation': 'Budget: account-private War Room workspace pin mutation would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/investigations/v1/get-investigation-user-state': 'Budget: account-private War Room bootstrap user state read would push the scanner bundle over its 950 KB cap. Served and documented in the InvestigationsService spec and YAML bundle.',
  '/api/incidents/v1/list-incidents': 'Budget: unified public safety incidents RPC (#12538) would push the scanner bundle 23,240 bytes over its 950 KB cap. Served and fully documented in the IncidentsService spec and YAML bundle.',
  '/api/incidents/v1/list-incident-changes': 'Budget: resumable public safety incident change stream (#12538) would push the scanner bundle over its 950 KB cap. Served and fully documented in the IncidentsService spec and YAML bundle.',
  '/api/incidents/v1/get-incident-coverage': 'Budget: country and incident-class source coverage breakdown (#12538) would push the scanner bundle over its 950 KB cap. Served and fully documented in the IncidentsService spec and YAML bundle.',
});

/**
 * Remove SCANNER_BUNDLE_EXCLUDED_OPERATIONS from the spec. Runs before the
 * dedup passes, so nothing is hoisted for an operation that is not served
 * here, and before dropUnreachableSchemas, which then drops schemas only the
 * excluded operations used. Returns { excluded } (paths removed).
 */
export function excludeScannerBundleOperations(spec, excluded = SCANNER_BUNDLE_EXCLUDED_OPERATIONS) {
  const stats = { excluded: 0 };
  for (const path of Object.keys(excluded)) {
    if (spec.paths && Object.prototype.hasOwnProperty.call(spec.paths, path)) {
      delete spec.paths[path];
      stats.excluded += 1;
    }
  }
  return stats;
}

/**
 * Remove securitySchemes no root or operation `security` entry names. Runs
 * after excludeScannerBundleOperations: a scheme only excluded operations used
 * (TrustReviewKey, #9192) would otherwise ship as an orphan. Returns { dropped }.
 */
export function dropUnreferencedSecuritySchemes(spec) {
  const stats = { dropped: 0 };
  const schemes = spec.components?.securitySchemes;
  if (!schemes) return stats;
  const referenced = new Set();
  const collect = (security) => {
    for (const requirement of security ?? []) {
      for (const name of Object.keys(requirement)) referenced.add(name);
    }
  };
  collect(spec.security);
  for (const ops of Object.values(spec.paths ?? {})) {
    for (const op of Object.values(ops ?? {})) {
      if (op && typeof op === 'object') collect(op.security);
    }
  }
  for (const name of Object.keys(schemes)) {
    if (!referenced.has(name)) {
      delete schemes[name];
      stats.dropped += 1;
    }
  }
  return stats;
}

/**
 * Shorter keys for the components the dedup passes above create. Every `$ref`
 * spells its target key out in full, so the key is paid once per pointer: the
 * error responses alone take 1,499 pointers, and `WorldMonitorInt64` 125. The
 * source YAML has no `components.responses`, `parameters` or `headers`, and no
 * `WorldMonitorInt64` schema, so every key renamed here is an emit-time name
 * and no reader of the YAML or the per-service specs depends on it. The
 * component bodies are unchanged; a header or parameter keeps its wire name
 * inside the component (`name: jmespath`, the `Idempotent-Replayed` map key).
 */
export const COMPACT_COMPONENT_KEYS = Object.freeze({
  // E429 -> 429, E403_3 -> 403_3, EDEF -> DEF.
  responses: (key) => key.replace(/^E(?=\d|DEF$)/, ''),
  parameters: (key) => (key === 'Jmespath' ? 'J' : key),
  // IdempotentReplayedHeader -> IdempotentReplayed, IdempotencyKeyHeader_2 -> IdempotencyKey_2.
  headers: (key) => key.replace(/Header(?=_\d+$|$)/, ''),
  schemas: (key) => (key === 'WorldMonitorInt64' ? 'Int64' : key),
});

/**
 * Rename component keys by COMPACT_COMPONENT_KEYS and rewrite every `$ref` to
 * them, including pointers into a renamed component. A rename whose target
 * already exists, or that two keys would share, is skipped, so the mapping is
 * always one-to-one and inverting it restores the input exactly. Example
 * payloads are data, not references, and are not rewritten. Mutates `spec`;
 * returns { renamed, rewrittenRefs, renames } where `renames` maps each
 * `#/components/<bucket>/<old>` pointer to its new one.
 */
export function compactComponentKeys(spec, rules = COMPACT_COMPONENT_KEYS) {
  const stats = { renamed: 0, rewrittenRefs: 0, renames: {} };
  const components = spec?.components;
  if (!components || typeof components !== 'object') return stats;

  for (const [bucket, rename] of Object.entries(rules)) {
    const entries = components[bucket];
    if (!entries || typeof entries !== 'object') continue;
    const keys = Object.keys(entries);
    const taken = new Set(keys);
    const plan = new Map();
    for (const key of keys) {
      const next = rename(key);
      if (next === key || !next || taken.has(next)) continue;
      taken.add(next);
      plan.set(key, next);
    }
    if (plan.size === 0) continue;
    // Rebuild in the original order so only the keys change.
    components[bucket] = Object.fromEntries(keys.map((key) => [plan.get(key) ?? key, entries[key]]));
    for (const [key, next] of plan) {
      stats.renames[`#/components/${bucket}/${key}`] = `#/components/${bucket}/${next}`;
      stats.renamed += 1;
    }
  }
  if (stats.renamed === 0) return stats;

  const rewrite = (ref) => {
    const match = /^(#\/components\/[^/]+\/[^/]+)(\/.*)?$/.exec(ref);
    const next = match && stats.renames[match[1]];
    return next ? next + (match[2] ?? '') : ref;
  };
  const walk = (node, parentKey) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, null);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') {
        const next = rewrite(value);
        if (next !== value) {
          node.$ref = next;
          stats.rewrittenRefs += 1;
        }
        continue;
      }
      // `example`/`examples` hold payloads, except as a property NAME inside a
      // schema's `properties`, where the value is a schema like any other.
      if ((key === 'example' || key === 'examples') && parentKey !== 'properties') continue;
      walk(value, key);
    }
  };
  walk(spec, null);
  return stats;
}

export const DEPRECATION_POLICY_URL = 'https://www.worldmonitor.app/api-versioning.md';
const DEPRECATION_POLICY_HTML_URL = 'https://www.worldmonitor.app/docs/api-versioning';

function injectDeprecationPolicyMetadata(spec) {
  spec.components ??= {};
  spec.components.headers ??= {};
  spec.components.headers.Deprecation ??= {
    description:
      'RFC 9745. Present only when this operation or version is deprecated; omitted while the surface is current. Value is the deprecation instant as an HTTP Structured Field date (for example `@1782864000`).',
    schema: { type: 'string', examples: ['@1782864000'] },
  };
  spec.components.headers.Sunset ??= {
    description:
      'RFC 8594. Present only when this operation or version is deprecated. Final availability date in HTTP-date format (for example `Thu, 31 Dec 2026 23:59:59 GMT`).',
    schema: { type: 'string', examples: ['Thu, 31 Dec 2026 23:59:59 GMT'] },
  };
  spec.components.headers.DeprecationPolicyLink ??= {
    description:
      `RFC 8288 Link with rel="deprecation" pointing at the versioning and sunset policy (${DEPRECATION_POLICY_URL}). May appear on current, non-deprecated responses so agents can discover the policy before any surface is retired.`,
    schema: { type: 'string' },
  };

  const info = spec.info ?? (spec.info = {});
  const description = String(info.description ?? '');
  if (!description.includes('api-versioning.md')) {
    const policyNote =
      ` Static machine-readable deprecation policy: ${DEPRECATION_POLICY_URL} (HTML: ${DEPRECATION_POLICY_HTML_URL}). Current responses may carry Link rel="deprecation" for policy discovery (RFC 9745); Deprecation and Sunset headers are sent only on deprecated surfaces.`;
    info.description = description + policyNote;
  }
}

/**
 * Produce the exact artifact `public/openapi.json` receives, without writing it.
 *
 * Exported so the capacity report (#6558) measures the SAME bytes this script
 * emits rather than a re-implementation that can drift from it. `bytes` is the
 * UTF-8 length actually written to disk and served — `json.length` counts UTF-16
 * code units and undercounts every non-ASCII character in the descriptions
 * (264 bytes on the 2026-08-13 bundle), which is the wrong unit for a body cap
 * expressed in bytes.
 *
 * @param {{ spec?: object }} [options] Pre-parsed bundle. The YAML parse of the
 *   2.6 MB source costs seconds; callers that already hold the document (the
 *   contract tests, via the cached loader) pass it in. Mutated in place, exactly
 *   as the CLI path mutates its own freshly parsed copy.
 */
export function buildBundle({ spec: provided } = {}) {
  const spec = provided ?? parseYaml(readFileSync(yamlPath, 'utf8'));

  if (!spec || typeof spec !== 'object' || typeof spec.openapi !== 'string') {
    throw new Error(
      `build-openapi-json: parsed ${yamlPath} but it is not a valid OpenAPI document (missing top-level "openapi" version string)`,
    );
  }

  const excludedStats = excludeScannerBundleOperations(spec);
  dropUnreferencedSecuritySchemes(spec);
  const stats = dedupeErrorResponses(spec);
  const headerStats = dedupeSharedResponseHeaders(spec);
  const schemaStats = dedupeSharedChinaProvenanceSchemas(spec);
  // The named passes run before the generic byte-identical sweep. Reversing them
  // lets the generic pass absorb the int64/China-date shapes into anonymous
  // shared refs, and the named transforms then report zero engagement — the
  // silent-disengagement case the contract test watches for.
  const chinaDateStats = dedupeRepeatedChinaDateSchemas(spec);
  const int64Stats = dedupeRepeatedInt64Schemas(spec);
  const schemaSubtreeStats = dedupeSharedSchemaSubtrees(spec);
  // After the named passes and the inline-target pass: anything still repeated
  // here sat deep in a long-named component, where a $ref INTO the document is
  // longer than the repeated subtree itself and only a compact shared
  // component ref wins (see openapi-dedup-schemas.mjs).
  const sharedSubtreeStats = dedupeSharedSubtreeComponents(spec);
  const paramStats = dedupeSharedParameters(spec);
  const inlineTypedStats = ensureInlineTypedInput(spec);
  injectDeprecationPolicyMetadata(spec);
  // Last by convention, not by necessity. The drop seeds reachability from
  // EVERY non-schema bucket (see openapi-drop-unreachable-schemas.mjs), so the
  // responses and parameters the passes above hoist into components keep their
  // schema targets alive wherever it runs — that unconditional seeding, not
  // this ordering, is the invariant a future edit must preserve.
  const unreachableStats = dropUnreachableSchemas(spec);
  // After every pass that names or points at a component, so each of them still
  // sees the descriptive keys its own contract tests pin.
  const compactKeyStats = compactComponentKeys(spec);
  // Runs on the finished document so every surviving description, hoisted
  // component or inline copy alike, is compacted exactly once.
  const softBreakStats = collapseSoftLineBreaks(spec);
  const defaultRequiredStats = dropDefaultParameterRequired(spec);
  const successDescriptionStats = shortenGeneratedSuccessDescriptions(spec);
  const duplicateSummaryStats = dropDuplicateOperationSummaries(spec);
  const descriptionPrefixStats = dropOperationIdDescriptionPrefixes(spec);
  // Component keys already include the proto message name. Keep the full
  // description in the YAML and omit that repeated prefix in the served JSON.
  for (const [key, schema] of Object.entries(spec.components?.schemas ?? {})) {
    const prefix = `${key.split('_').at(-1)} `;
    if (typeof schema?.description !== 'string' || !schema.description.startsWith(prefix)) continue;
    const rest = schema.description.slice(prefix.length);
    if (/^\S/.test(rest)) schema.description = rest[0].toUpperCase() + rest.slice(1);
  }
  const entitlementNoteStats = compactEntitlementNotes(spec);
  const exampleListStats = trimResponseExampleLists(spec);

  // Minified: this artifact is machine-consumed (scanners/agents), and the
  // smaller payload dodges fetch-size caps. The YAML remains the human copy.
  const json = JSON.stringify(spec);

  return {
    spec,
    json,
    bytes: Buffer.byteLength(json, 'utf8'),
    stats,
    headerStats,
    schemaStats,
    schemaSubtreeStats,
    sharedSubtreeStats,
    chinaDateStats,
    int64Stats,
    paramStats,
    inlineTypedStats,
    unreachableStats,
    compactKeyStats,
    softBreakStats,
    defaultRequiredStats,
    successDescriptionStats,
    duplicateSummaryStats,
    descriptionPrefixStats,
    entitlementNoteStats,
    exampleListStats,
    excludedStats,
  };
}

function main() {
  const yaml = readFileSync(yamlPath);
  const llms = withOpenApiByteSize(readFileSync(llmsPath, 'utf8'), yaml.byteLength);
  const {
    spec,
    json,
    bytes,
    stats,
    schemaStats,
    schemaSubtreeStats,
    sharedSubtreeStats,
    chinaDateStats,
    int64Stats,
    headerStats,
    paramStats,
    inlineTypedStats,
    unreachableStats,
    compactKeyStats,
  } = buildBundle({ spec: parseYaml(yaml.toString('utf8')) });
  writeFileSync(jsonPath, json);
  writeFileSync(llmsPath, llms);

  const pathCount = spec.paths ? Object.keys(spec.paths).length : 0;
  console.log(
    `build-openapi-json: wrote ${jsonPath} (OpenAPI ${spec.openapi}, ${pathCount} paths, ` +
      `${bytes} bytes; hoisted ${stats.hoisted} shared error responses into ${stats.replacedRefs} $refs; ` +
      `hoisted ${headerStats.hoisted} shared response headers into ${headerStats.replacedRefs} $refs; ` +
      `hoisted ${paramStats.hoisted} fleet-wide parameters into ${paramStats.replacedRefs} $refs; ` +
      `reused ${int64Stats.replacedRefs} generated int64 schemas (+${int64Stats.describedRefs} described int64 fields); ` +
      `restored ${inlineTypedStats.inlined} inline typed parameters for JSON-only scanners; ` +
      `reused ${schemaStats.replacedRefs}/${schemaStats.compared} shared China provenance schemas; ` +
      `reused ${schemaSubtreeStats.replacedRefs} byte-identical schema subtrees across ${schemaSubtreeStats.groups} groups; ` +
      `hoisted ${sharedSubtreeStats.replacedRefs} deep repeated subtrees into ${sharedSubtreeStats.groups} shared components (${sharedSubtreeStats.bytesFreed} bytes); ` +
      `reused ${chinaDateStats.replacedRefs} China date-precision schemas; ` +
      `dropped ${unreachableStats.dropped} unreachable schemas worth ${unreachableStats.bytesFreed} bytes; ` +
      `shortened ${compactKeyStats.renamed} emitted component keys across ${compactKeyStats.rewrittenRefs} $refs)`,
  );
}

// Importing this module must not write the artifact: the capacity report and
// the contract tests import `buildBundle` for measurement only.
const invokedDirectly = process.argv[1]
  && pathToFileURL(realpathSync(process.argv[1])).href
    === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
if (invokedDirectly) main();
