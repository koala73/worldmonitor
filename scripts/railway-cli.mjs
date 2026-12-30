// The Railway CLI calls this repository's operational scripts share.
//
// Three scripts talk to the same production project — the watch-path audit, the
// deploy-drift check and the deploy trigger — and they had begun to carry
// private copies of the same invocations. A duplicated `railway deployment
// list` is not a style problem: the flags encode the WINDOW each script reads,
// and two copies that drift read different amounts of history and answer
// "which deployment is running" differently.
//
// I/O only. The meaning of what comes back lives in
// scripts/railway-deployments.mjs (record semantics) and
// scripts/railway-deploy-closure.mjs (what a change can reach), both pure.

import { execFile, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';

import { limitDeploymentHistory, withActiveDeployments } from './railway-deployments.mjs';

const execFileAsync = promisify(execFile);

export const REPOSITORY = 'koala73/worldmonitor';
export const DEPLOYMENT_READ_DEADLINE_ERROR = 'run deadline reached before deployment history read';
const EXPECTED_REPOSITORY_FLEET_URL = new URL('./railway-native-autodeploy-fleet.json', import.meta.url);

const GIT_CALL_TIMEOUT_MS = 30_000;
const RAILWAY_CLI_ENV_KEYS = Object.freeze([
  'CI',
  'FORCE_COLOR',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'LC_ALL',
  'NODE_EXTRA_CA_CERTS',
  'NO_COLOR',
  'NO_PROXY',
  'PATH',
  'RAILWAY_API_TOKEN',
  'RAILWAY_API_URL',
  'RAILWAY_PROJECT_ID',
  'RAILWAY_TOKEN',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
]);

export function createRailwayCliEnv(env = process.env) {
  return Object.fromEntries(RAILWAY_CLI_ENV_KEYS.flatMap((key) => (
    typeof env?.[key] === 'string' ? [[key, env[key]]] : []
  )));
}

/**
 * Run git, throwing an error that PRESERVES the exit status.
 *
 * The status is not decoration: `git merge-base --is-ancestor` answers "no"
 * with exit 1 and "that object is not here" with 128, and a caller that cannot
 * tell those apart has to collapse them into one guess. For an ancestry
 * question feeding a deploy decision, guessing "no" means deploying over a
 * commit you could not evaluate.
 *
 * maxBuffer is generous because `git diff --name-only` across a service weeks
 * behind runs to thousands of paths, and the default 1MB cap would turn that
 * into a thrown error for exactly the services that most need classifying.
 */
export function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: GIT_CALL_TIMEOUT_MS,
    ...options,
  });
  if (result.signal) throw new Error(`git ${args.join(' ')} timed out`);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr.trim()}`);
    error.status = result.status;
    throw error;
  }
  return result.stdout.trim();
}

// A hung Railway call must not consume the whole job budget: these run inside
// scheduled workflows with a wall-clock timeout, and a subprocess with no bound
// turns one unresponsive API call into a cancelled monitor.
export const RAILWAY_CALL_TIMEOUT_MS = 60_000;

// `railway service list` returns the whole project (~90 services, ~78 KB) in
// one call, and Railway's latency on it swings far more than on a per-service
// read: on 2026-10-22 the same call took 2 s to 72 s, and three Deploy Drift
// runs died at the per-call ceiling above with valid credentials. Every slow
// call completed, so a longer bound fixes it where a retry would not. Callers
// with a run deadline still cap this by their remaining budget.
export const RAILWAY_INVENTORY_TIMEOUT_MS = 3 * 60_000;

// One `railway deployment list` per service, run serially, took over ten
// minutes against the 77-service production fleet — longer than the interval
// these checks run on. The calls are independent read-only round trips, so they
// fan out; the cap keeps us from opening 77 CLI processes and being rate
// limited or starved of file descriptors.
export const DEFAULT_CONCURRENCY = 8;

/** Charge workflow prerequisites and the script itself to one monotonic budget. */
export function resolveRunDeadlineAt({
  budgetMs,
  jobStartedAtMs,
  epochNow = Date.now(),
  monotonicNow = performance.now(),
}) {
  if (!Number.isFinite(budgetMs) || budgetMs < 0) {
    throw new TypeError('run budget must be a non-negative finite number');
  }
  const elapsedBeforeScriptMs = Number.isFinite(jobStartedAtMs)
    ? Math.max(0, epochNow - jobStartedAtMs)
    : 0;
  return monotonicNow + Math.max(0, budgetMs - elapsedBeforeScriptMs);
}

export function runRailway(args, options = {}, spawnImpl = spawnSync) {
  const { env: sourceEnv = process.env, ...spawnOptions } = options;
  const timeout = spawnOptions.timeout ?? RAILWAY_CALL_TIMEOUT_MS;
  const result = spawnImpl('railway', args, {
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    timeout,
    ...spawnOptions,
    // The CLI applies its own per-request HTTP timeout (90 s in 5.30.1) and
    // fails with "operation timed out" before a longer bound here expires.
    // Match it to this call's bound so `timeout` is the one that decides.
    env: {
      ...createRailwayCliEnv(sourceEnv),
      RAILWAY_HTTP_TIMEOUT: String(Math.ceil(timeout / 1000)),
    },
  });
  // An oversized response and an outside kill also set `signal`.
  if (result.error?.code === 'ETIMEDOUT') {
    throw Object.assign(
      new Error(`railway ${args.join(' ')} timed out after ${timeout}ms`),
      { code: 'ETIMEDOUT' },
    );
  }
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`railway ${args.join(' ')} was stopped by ${result.signal}`);
  if (result.status !== 0) {
    throw Object.assign(
      new Error(`railway ${args.join(' ')} failed (${result.status}): ${result.stderr.trim()}`),
      { stderr: result.stderr },
    );
  }
  return result.stdout;
}

// Every live service Railway builds from this repository, which is a broader
// set than the seeders: it also covers the relays, the workers, the
// consumer-prices trio and the collector. One definition of "ours", so the
// audit, the drift check and the trigger cannot each have their own idea of
// which services count.
export function isRepositoryService(service) {
  return service?.source?.repo === REPOSITORY;
}

/** Every service in the environment, unfiltered. */
export function readServices(
  environment,
  {
    projectId = process.env.RAILWAY_PROJECT_ID,
    timeoutMs = RAILWAY_INVENTORY_TIMEOUT_MS,
    spawnImpl,
  } = {},
) {
  const services = JSON.parse(runRailway([
    'service',
    'list',
    ...(projectId ? ['--project', projectId] : []),
    '--environment',
    environment,
    '--json',
  ], { timeout: timeoutMs }, spawnImpl));
  if (!Array.isArray(services)) throw new Error('railway service list must return an array');
  return services;
}

function validateExpectedRepositoryFleet(services) {
  if (!Array.isArray(services) || services.length === 0) {
    throw new Error('expected Railway repository fleet must contain services');
  }
  const ids = new Set();
  const names = new Set();
  for (const [index, service] of services.entries()) {
    if (!service || typeof service !== 'object' || Array.isArray(service)
      || typeof service.id !== 'string' || service.id.length === 0
      || typeof service.name !== 'string' || service.name.length === 0) {
      throw new Error(`expected Railway repository fleet service ${index} is malformed`);
    }
    if (ids.has(service.id)) {
      throw new Error(`expected Railway repository fleet repeats service id ${service.id}`);
    }
    if (names.has(service.name)) {
      throw new Error(`expected Railway repository fleet repeats service name ${service.name}`);
    }
    ids.add(service.id);
    names.add(service.name);
  }
  return services;
}

/**
 * The immutable repository-service identity roster captured by the last
 * terminally accepted production reconciliation.
 *
 * This is not an acceptance baseline: every mismatch is red. It prevents an
 * expected service whose GitHub source was detached from disappearing before
 * repository filtering and making both read-only monitors look healthy.
 */
export function readExpectedRepositoryFleet(url = EXPECTED_REPOSITORY_FLEET_URL) {
  const manifest = JSON.parse(readFileSync(url, 'utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.version !== 1 || manifest.repository !== REPOSITORY
    || typeof manifest.acceptedHead !== 'string'
    || !/^[0-9a-f]{40}$/.test(manifest.acceptedHead)
    || !Number.isSafeInteger(manifest.acceptedRunId)) {
    throw new Error('expected Railway repository fleet manifest is malformed');
  }
  return validateExpectedRepositoryFleet(manifest.services);
}

/**
 * Prove the complete live repository fleet before returning any service.
 *
 * The caller must pass the unfiltered environment inventory. Matching only
 * `source.repo` first would silently omit exactly the detached-service failure
 * this guard exists to detect.
 */
export function selectExpectedRepositoryServices(inventory, expectedServices) {
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new Error('Railway service inventory was empty');
  }
  const expected = validateExpectedRepositoryFleet(expectedServices);
  const byId = new Map();
  const byName = new Map();
  for (const [index, service] of inventory.entries()) {
    if (!service || typeof service !== 'object' || Array.isArray(service)
      || typeof service.id !== 'string' || service.id.length === 0
      || typeof service.name !== 'string' || service.name.length === 0) {
      throw new Error(`Railway service inventory contains malformed service ${index}`);
    }
    if (byId.has(service.id)) throw new Error(`Railway service inventory repeats id ${service.id}`);
    if (byName.has(service.name)) throw new Error(`Railway service inventory repeats name ${service.name}`);
    byId.set(service.id, service);
    byName.set(service.name, service);
  }

  const selected = [];
  const expectedIds = new Set(expected.map((service) => service.id));
  for (const service of expected) {
    const live = byId.get(service.id);
    if (!live) {
      const replacement = byName.get(service.name);
      if (replacement) {
        throw new Error(
          `${service.name} has service id ${replacement.id}; expected ${service.id}`,
        );
      }
      throw new Error(`${service.name} is missing from the Railway service inventory`);
    }
    if (live.name !== service.name) {
      throw new Error(
        `Railway service id ${service.id} is named ${live.name}; expected ${service.name}`,
      );
    }
    if (!isRepositoryService(live) || live.source?.image != null) {
      throw new Error(`${service.name} no longer has the expected repository source ${REPOSITORY}`);
    }
    selected.push(live);
  }

  const unexpected = inventory
    .filter((service) => isRepositoryService(service) && !expectedIds.has(service.id))
    .map((service) => service.name)
    .sort();
  if (unexpected.length > 0) {
    throw new Error(`unexpected repository service(s): ${unexpected.join(', ')}`);
  }
  return selected;
}

/** Just the ones this repository deploys. */
export function readRepositoryServices(environment, options) {
  return readServices(environment, options).filter(isRepositoryService);
}

/**
 * The environment's service configuration, keyed by service id.
 *
 * Fails closed on an unexpected payload. A `?? {}` here would turn a renamed
 * key or a CLI output-shape change into "no live service is described", which
 * resolveServiceClosure reads as "watches everything" — widening every closure,
 * which reports the whole fleet behind and would make the trigger deploy it.
 */
export function readEnvironmentConfig(environment) {
  const config = JSON.parse(runRailway([
    'environment', 'config', '--environment', environment, '--json',
  ]));
  if (!config?.services || typeof config.services !== 'object' || Array.isArray(config.services)) {
    throw new Error('Railway environment config must contain a services object');
  }
  return config;
}

/**
 * Prove that an explicit Railway status read resolved the requested target.
 *
 * Mutating callers must not infer a project from the checkout link or accept a
 * same-named environment from an ambiguous payload. Keep this pure so bounded
 * operator tools can test every fail-closed status shape without invoking the
 * CLI.
 */
export function resolveRailwayTarget(status, expectedProjectId, environmentName) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    throw new Error('Railway status must return an object');
  }
  if (typeof status.id !== 'string' || status.id !== expectedProjectId) {
    throw new Error(
      `Railway status resolved project id ${String(status.id ?? 'missing')}; expected ${expectedProjectId}`,
    );
  }
  const edges = status?.environments?.edges;
  if (!Array.isArray(edges)) {
    throw new Error('Railway status must contain an environments connection');
  }
  const matches = edges
    .map((edge) => edge?.node)
    .filter((node) => node?.name === environmentName);
  if (matches.length !== 1 || typeof matches[0]?.id !== 'string' || matches[0].id.length === 0) {
    throw new Error(
      `Railway status must resolve exactly one environment ${environmentName}; found ${matches.length}`,
    );
  }
  return {
    environmentId: matches[0].id,
  };
}

/**
 * Resolve one explicit environment id on a clean runner.
 *
 * `--project` is not optional on a CI runner. A clean runner has no `.railway`
 * link, and a bare `railway status --json` answers "No linked project found" —
 * which would otherwise fail or resolve an unrelated local context. Read-only
 * monitors and bounded operator tools share this explicit target proof.
 */
export function resolveEnvironmentId(
  environmentName,
  projectId = process.env.RAILWAY_PROJECT_ID,
  { timeoutMs = RAILWAY_CALL_TIMEOUT_MS } = {},
) {
  const status = JSON.parse(runRailway([
    'status',
    ...(projectId ? ['--project', projectId] : []),
    '--environment', environmentName,
    '--json',
  ], { timeout: timeoutMs }));
  const nodes = (status?.environments?.edges ?? []).map((edge) => edge?.node).filter(Boolean);
  const match = nodes.find((node) => node.name === environmentName);
  if (!match?.id) {
    throw new Error(
      `no environment named ${environmentName} in this Railway project (saw ${nodes.map((node) => node.name).join(', ') || 'none'})`,
    );
  }
  return match.id;
}

/**
 * One service's deployment history, newest first, up to `window` records.
 *
 * Railway can return fewer rows than `window` while more exist: on 2026-12-30
 * it returned 100 for `--limit 400` and `--limit 1000`. A short answer is not a
 * complete history. Use `readAllDeployments` for more than 100 rows or for
 * proof that nothing older exists.
 */
export async function readDeployments(service, environment, window, {
  env = process.env,
  projectId = env.RAILWAY_PROJECT_ID,
  execFileImpl = execFileAsync,
  timeoutMs = RAILWAY_CALL_TIMEOUT_MS,
} = {}) {
  const { stdout } = await execFileImpl('railway', [
    'deployment',
    'list',
    '--service',
    service.id ?? service.name,
    ...(projectId ? ['--project', projectId] : []),
    '--environment',
    environment,
    '--limit',
    String(window),
    '--json',
  ], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    env: createRailwayCliEnv(env),
  });
  return JSON.parse(stdout);
}

// Rows to ask for per page of the fleet-wide stream. Railway decides how many it
// returns: 500 until 2026-12-29, then 100 on 2026-12-30. So the budget below
// counts records, not pages.
// Declaration order below is not call order: readDeploymentsForFleet uses
// readDeployments and mapWithConcurrency, which are hoisted function
// declarations defined further down.
export const FLEET_PAGE_SIZE = 500;

// Bounded so a pathological fleet cannot page forever. Whatever is still
// unresolved at the cap falls back to a direct read rather than being guessed.
// The measured 78-service fleet needed about 3,000 records to surface every
// service's newest running deployment. The page cap allows the full record
// budget at 100 rows per page and stops a stream of short or empty pages.
export const FLEET_MAX_RECORDS = 5000;
export const FLEET_MAX_PAGES = 50;

const FLEET_QUERY = `query FleetDeployments($input: DeploymentListInput!, $first: Int, $after: String) {
  deployments(input: $input, first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    edges { node { id status createdAt serviceId meta } }
  }
}`;

export function parseRailwayApiOutput(stdout) {
  // `railway api` can print advisory lines before the payload; the JSON document
  // is the first line that parses.
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    const parsed = JSON.parse(line);
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      throw new Error(parsed.errors.map((error) => error?.message ?? String(error)).join('; '));
    }
    if (parsed?.data) return parsed.data;
  }
  throw new Error('railway api returned no JSON payload');
}

/** Run one GraphQL document through the Railway CLI and return `data`. */
export function runRailwayApi(query, variables, { timeoutMs = RAILWAY_CALL_TIMEOUT_MS } = {}) {
  const stdout = runRailway(
    ['api', query, '--variables', JSON.stringify(variables), '--compact'],
    { timeout: timeoutMs },
  );
  return parseRailwayApiOutput(stdout);
}

/**
 * Async form for bounded-concurrency Viewer projections.
 *
 * The deployment-only audit reads one small projection per service. Using the
 * async child-process API lets its shared deadline and subprocess timeout stay
 * effective without blocking the workflow process between reads.
 */
export async function runRailwayApiAsync(query, variables, {
  timeoutMs = RAILWAY_CALL_TIMEOUT_MS,
  env = process.env,
  execFileImpl = execFileAsync,
} = {}) {
  let stdout;
  try {
    ({ stdout } = await execFileImpl('railway', [
      'api', query, '--variables', JSON.stringify(variables), '--compact',
    ], {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs,
      env: createRailwayCliEnv(env),
    }));
  } catch (error) {
    // Node reports its own timeout kill with no code. An oversized response is
    // also killed, but carries one.
    if (error?.killed && error.code == null) {
      throw Object.assign(
        new Error(`railway api timed out after ${timeoutMs}ms`, { cause: error }),
        { code: 'ETIMEDOUT' },
      );
    }
    throw error;
  }
  return parseRailwayApiOutput(stdout);
}

/**
 * Read one service's deployment history with cursor pagination.
 *
 * Returns only after Railway says there is no next page, or once it holds the
 * newest `maxRecords`. The row count of one response proves neither, because
 * Railway can return fewer rows than requested. A repeated cursor or the
 * defensive page budget fails closed.
 *
 * `excludeStatuses` filters on the server. A status it does not name, including
 * one Railway adds later, is still returned.
 */
export async function readAllDeployments(service, environmentId, {
  pageSize = 500,
  maxPages = 200,
  maxRecords = Number.POSITIVE_INFINITY,
  excludeStatuses = [],
  api = runRailwayApiAsync,
  deadline = Number.POSITIVE_INFINITY,
  now = () => performance.now(),
} = {}) {
  if (!service?.id || !environmentId) {
    throw new Error('service id and environment id are required for complete deployment history');
  }
  const deployments = [];
  const seenCursors = new Set();
  let after = null;
  for (let page = 1; page <= maxPages; page += 1) {
    const remainingMs = deadline - now();
    if (!(remainingMs > 0)) {
      throw Object.assign(
        new Error(`Railway deployment history deadline expired before page ${page} for ${service.name}`),
        { code: 'ETIMEDOUT' },
      );
    }
    const data = await api(FLEET_QUERY, {
      input: {
        serviceId: service.id,
        environmentId,
        ...(excludeStatuses.length > 0 ? { status: { notIn: excludeStatuses } } : {}),
      },
      first: pageSize,
      ...(after ? { after } : {}),
    }, {
      timeoutMs: Math.min(RAILWAY_CALL_TIMEOUT_MS, Math.max(1, Math.floor(remainingMs))),
    });
    const connection = data?.deployments;
    if (!Array.isArray(connection?.edges)
      || typeof connection?.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error(`Railway returned an incomplete deployment history page for ${service.name}`);
    }
    const pageDeployments = connection.edges.map((edge) => edge?.node);
    if (pageDeployments.some((deployment) => !deployment
      || typeof deployment.id !== 'string'
      || typeof deployment.status !== 'string'
      || deployment.serviceId !== service.id)) {
      throw new Error(`Railway returned a malformed deployment history record for ${service.name}`);
    }
    deployments.push(...pageDeployments);
    if (deployments.length >= maxRecords) return deployments.slice(0, maxRecords);
    if (connection.pageInfo.hasNextPage !== true) return deployments;
    const next = connection.pageInfo.endCursor;
    if (typeof next !== 'string' || next === '' || seenCursors.has(next)) {
      throw new Error(`Railway deployment history cursor did not advance for ${service.name}`);
    }
    seenCursors.add(next);
    after = next;
  }
  throw new Error(`Railway deployment history exceeded ${maxPages} pages for ${service.name}`);
}

/**
 * Every repository service's recent deployment history, in a handful of calls
 * instead of one per service.
 *
 * `deployments(input: {projectId, environmentId})` is a single newest-first
 * stream across the whole environment, so it replaces the 77 per-service round
 * trips that made a sweep take ~7 minutes. That is what makes running the
 * reconciler often affordable.
 *
 * Returns `unresolved` for histories the stream did not prove complete; the
 * caller reads those directly. This is an optimisation with a proven fallback,
 * never a new hard dependency — a project id we cannot determine, or a query
 * that fails, degrades to the per-service path rather than to a wrong answer.
 */
export async function readFleetDeployments({
  projectId,
  environmentId,
  serviceIds,
  notBefore,
  pageSize = FLEET_PAGE_SIZE,
  maxPages = FLEET_MAX_PAGES,
  maxRecords = FLEET_MAX_RECORDS,
  api = runRailwayApi,
  accumulatorFactory,
  deadlineAt = Number.POSITIVE_INFINITY,
  monotonicNow = Date.now,
}) {
  const accumulator = accumulatorFactory({
    serviceIds,
    notBefore,
  });
  let after = null;
  let pages = 0;
  let records = 0;
  const seenCursors = new Set();
  while (pages < maxPages && records < maxRecords) {
    const remainingMs = deadlineAt - monotonicNow();
    if (!(remainingMs > 0)) {
      throw new Error(DEPLOYMENT_READ_DEADLINE_ERROR);
    }
    const data = api(FLEET_QUERY, {
      input: { projectId, environmentId },
      first: pageSize,
      ...(after ? { after } : {}),
    }, {
      timeoutMs: Math.min(RAILWAY_CALL_TIMEOUT_MS, Math.max(1, Math.floor(remainingMs))),
    });
    const connection = data?.deployments;
    if (!Array.isArray(connection?.edges)) {
      throw new Error('railway api returned no deployments connection');
    }
    if (typeof connection.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('railway deployments pageInfo.hasNextPage must be a boolean');
    }
    const nextCursor = connection.pageInfo.endCursor;
    if (connection.pageInfo.hasNextPage
      && (typeof nextCursor !== 'string' || nextCursor.length === 0 || seenCursors.has(nextCursor))) {
      throw new Error('railway deployments cursor did not advance');
    }
    const nodes = connection.edges.map((edge, index) => {
      if (!edge?.node || typeof edge.node !== 'object' || Array.isArray(edge.node)
        || typeof edge.node.id !== 'string' || edge.node.id.length === 0
        || typeof edge.node.status !== 'string' || edge.node.status.length === 0
        || typeof edge.node.serviceId !== 'string' || edge.node.serviceId.length === 0) {
        throw new Error(`railway deployment edge ${index} is malformed`);
      }
      return edge.node;
    });
    pages += 1;
    records += connection.edges.length;
    accumulator.absorb(nodes);
    if (!connection.pageInfo.hasNextPage) {
      accumulator.markExhausted();
      break;
    }
    if (accumulator.done) break;
    seenCursors.add(nextCursor);
    after = nextCursor;
  }
  const result = accumulator.result();
  const complete = accumulator.done;
  return {
    ...result,
    // Reaching either cap without satisfying the stopping rule proves
    // nothing about ANY service, including one that appeared with a RUNNING
    // record. A later page may still contain its head/refusal record or a
    // newer running record, so the caller must use the proven direct path for
    // every partial history rather than silently accepting an incomplete one.
    unresolved: complete ? result.unresolved : [...serviceIds],
    pages,
    records,
  };
}

/**
 * Deployment history for every service, by whichever route is available.
 *
 * Given an `accumulatorFactory`, tries the one-query fleet stream, then fills
 * any gap with direct per-service reads. Both callers use this so neither
 * carries its own fetch strategy — the duplication that had already let them
 * disagree about which record is running.
 *
 * Returns a Map of serviceId -> { deployments, error }. `error` non-null means
 * that service could not be read at all; callers must report it rather than
 * treat it as an empty history.
 *
 * `activeDeploymentsByService` (serviceId -> Viewer active deployments) is
 * applied to direct reads only. The fleet route gets the same evidence through
 * `accumulatorFactory`. Records the fleet stream saw before it was capped or
 * failed are merged in, so a direct read cannot hide them.
 */
export async function readDeploymentsForFleet({
  services,
  environment,
  environmentId = null,
  projectId = process.env.RAILWAY_PROJECT_ID,
  window,
  concurrency = DEFAULT_CONCURRENCY,
  notBefore = Number.NEGATIVE_INFINITY,
  accumulatorFactory,
  activeDeploymentsByService = new Map(),
  onRoute = () => {},
  deadlineAt = Number.POSITIVE_INFINITY,
  monotonicNow = Date.now,
  readFleet = readFleetDeployments,
  readDirect = readDeployments,
}) {
  const byId = new Map(services.map((service) => [service.id, service]));
  const results = new Map();
  let needDirect = services;
  let fleetAccumulator = null;
  const startedAt = monotonicNow();
  // A slow stream may spend half the time left. The rest is for the direct
  // reads that replace it.
  const streamDeadlineAt = startedAt + (deadlineAt - startedAt) / 2;

  if (startedAt >= deadlineAt) {
    onRoute({ route: 'per-service', reason: DEPLOYMENT_READ_DEADLINE_ERROR });
  } else if (projectId && environmentId && accumulatorFactory) {
    try {
      const fleet = await readFleet({
        projectId,
        environmentId,
        serviceIds: [...byId.keys()],
        notBefore,
        accumulatorFactory: (args) => {
          fleetAccumulator = accumulatorFactory(args);
          return fleetAccumulator;
        },
        deadlineAt: streamDeadlineAt,
        monotonicNow,
      });
      if (fleet.unresolved.length === byId.size) {
        // A capped, non-exhausted stream leaves every history partial. None is
        // safe to classify until the proven path has read that service.
        fleet.byService.clear();
      } else {
        for (const [serviceId, deployments] of fleet.byService) {
          if (fleet.unresolved.includes(serviceId)) continue;
          // Trim to the SAME per-service window the direct read uses. The fleet
          // stream is bounded globally, not per service, so a busy service can
          // arrive with hundreds of records where `readDeployments` would have
          // returned `window`. Leaving them in silently changes what the
          // classifier sees — and every extra SKIPPED record costs a `git show`,
          // which is what actually dominates a sweep's wall clock.
          results.set(serviceId, {
            deployments: limitDeploymentHistory(deployments, window),
            error: null,
          });
        }
      }
      needDirect = fleet.unresolved.map((serviceId) => byId.get(serviceId)).filter(Boolean);
      onRoute({ route: 'fleet', pages: fleet.pages, records: fleet.records, fellBack: needDirect.length });
    } catch (error) {
      // The proven path is still there. Degrade to it rather than to a guess.
      const message = error instanceof Error ? error.message : String(error);
      const outOfTime = message === DEPLOYMENT_READ_DEADLINE_ERROR || error?.code === 'ETIMEDOUT';
      const now = monotonicNow();
      onRoute({
        route: 'per-service',
        reason: outOfTime && now >= streamDeadlineAt && now < deadlineAt
          ? 'the fleet stream used half of the time left in the run'
          : message,
      });
      needDirect = services;
      results.clear();
    }
  } else {
    onRoute({ route: 'per-service', reason: 'no project/environment id available' });
  }

  const fleetHistories = activeDeploymentsByService.size > 0
    ? fleetAccumulator?.result().byService
    : null;
  await mapWithConcurrency(needDirect, concurrency, async (service) => {
    if (monotonicNow() >= deadlineAt) {
      results.set(service.id, {
        deployments: null,
        error: DEPLOYMENT_READ_DEADLINE_ERROR,
      });
      return;
    }
    try {
      const deployments = await readDirect(service, environment, window, { projectId });
      const active = activeDeploymentsByService.get(service.id);
      results.set(service.id, {
        deployments: active
          ? withActiveDeployments(deployments, active, {
            serviceId: service.id,
            window,
            fleetDeployments: fleetHistories?.get(service.id),
          })
          : deployments,
        error: null,
      });
    } catch (error) {
      results.set(service.id, {
        deployments: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  return results;
}

/** Run `worker` over `items` with at most `limit` in flight, preserving order. */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  let firstError = null;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length && firstError === null) {
      const index = next;
      next += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
  });
  await Promise.all(runners);
  if (firstError !== null) throw firstError;
  return results;
}

// Accepts both `--flag value` and `--flag=value`. The equals form matters: an
// exact indexOf match silently misses it, and this value selects which Railway
// environment a mutating run targets, so a missed `--environment=staging` would
// patch production with no error and no signal.
export function readArgument(argv, name, fallback) {
  const inline = argv.find((arg) => arg.startsWith(`${name}=`));
  if (inline) {
    const value = inline.slice(name.length + 1);
    if (!value) throw new Error(`${name} requires a value`);
    return value;
  }
  const index = argv.indexOf(name);
  if (index < 0) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}
