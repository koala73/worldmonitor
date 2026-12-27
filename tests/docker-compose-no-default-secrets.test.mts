import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';

// Regression coverage for issue #3804: the self-hosted Docker stack must
// not ship default Redis credentials. Earlier releases defaulted SRH_TOKEN
// and UPSTASH_REDIS_REST_TOKEN to the publicly documented literal
// "wm-local-token"; flipping the redis-rest binding from 127.0.0.1 to
// 0.0.0.0 instantly exposed an authenticated interface with a known token.
//
// Most tests grep the relevant repo files for forbidden patterns rather
// than starting containers, while cross-platform execution paths use
// hermetic command stubs. This keeps the suite deterministic because:
//   - the dangerous shape is a literal default in YAML / shell, which a
//     literal-absence regex catches deterministically without any harness;
//   - any future contributor who reintroduces the default in any of the
//     three files (compose, manual seeder docs, or the wrapper script) is
//     blocked at CI time, not at deploy time.

const REPO_ROOT = new URL('..', import.meta.url);

async function read(rel: string): Promise<string> {
  return readFile(new URL(rel, REPO_ROOT), 'utf8');
}

function serviceBlock(compose: string, serviceName: string): string {
  const normalizedCompose = compose.replaceAll('\r\n', '\n');
  const match = normalizedCompose.match(
    new RegExp(`^  ${serviceName}:\\n([\\s\\S]*?)(?=^  [a-zA-Z0-9_-]+:\\n|^volumes:)`, 'm'),
  );
  assert.ok(match, `docker-compose.yml must define ${serviceName} service`);
  return match[1];
}

interface ComposeService {
  environment?: Record<string, unknown>;
}

interface ComposeConfig {
  services?: Record<string, ComposeService>;
}

function assertRequiredRelaySecretWiring(compose: string): void {
  const parsed = parse(compose) as ComposeConfig;
  const requiredSecret = /^\$\{RELAY_SHARED_SECRET:\?[^}\r\n]+\}$/;
  const worldmonitorSecret = parsed.services?.worldmonitor?.environment?.RELAY_SHARED_SECRET;
  const relaySecret = parsed.services?.['ais-relay']?.environment?.RELAY_SHARED_SECRET;
  const allRelaySecretExpansions = compose.match(/\$\{RELAY_SHARED_SECRET[^}\r\n]*\}/g) ?? [];

  assert.equal(
    typeof worldmonitorSecret,
    'string',
    'worldmonitor must receive RELAY_SHARED_SECRET through its environment mapping',
  );
  assert.match(
    worldmonitorSecret,
    requiredSecret,
    'worldmonitor RELAY_SHARED_SECRET must use a ${RELAY_SHARED_SECRET:?...} guard',
  );
  assert.equal(
    typeof relaySecret,
    'string',
    'ais-relay must receive RELAY_SHARED_SECRET through its environment mapping',
  );
  assert.match(
    relaySecret,
    requiredSecret,
    'ais-relay RELAY_SHARED_SECRET must use a ${RELAY_SHARED_SECRET:?...} guard',
  );
  assert.equal(
    worldmonitorSecret,
    relaySecret,
    'worldmonitor and ais-relay must receive the same required secret expansion',
  );
  assert.deepEqual(
    allRelaySecretExpansions,
    [worldmonitorSecret, relaySecret],
    'the two consumer mappings must be the only RELAY_SHARED_SECRET expansions, with no bare or defaulted bypass',
  );
}

async function writeExecutable(path: string, contents: string): Promise<void> {
  await writeFile(path, contents);
  await chmod(path, 0o755);
}

// Allow a documentation note that EXPLAINS the historical default while
// scanning for live shipped defaults. The note has the literal in prose
// (e.g. "shipped `wm-local-token` as a default") rather than as a YAML
// scalar or shell assignment.
const WM_LOCAL_TOKEN = /wm-local-token/;

// A shipped default has the literal on the right-hand side of an env
// assignment, a YAML mapping, or a parameter-expansion default — NOT in
// a Markdown code-comment, prose paragraph, or backtick-quoted reference.
const SHIPPED_DEFAULT_PATTERNS: RegExp[] = [
  // YAML:     SRH_TOKEN: "${REDIS_TOKEN:-wm-local-token}"
  /:-\s*wm-local-token/,
  // Shell:    UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-wm-local-token}"
  /=\s*"?\$\{[^}]*:-wm-local-token/,
  // Bare assignment: UPSTASH_REDIS_REST_TOKEN=wm-local-token (export line)
  /UPSTASH_REDIS_REST_TOKEN\s*=\s*wm-local-token\b/,
  // YAML literal value (no parameter expansion): TOKEN: wm-local-token
  /^\s*(SRH_TOKEN|UPSTASH_REDIS_REST_TOKEN|REDIS_TOKEN)\s*:\s*["']?wm-local-token/m,
];

describe('docker self-hosting — no default credentials (#3804)', () => {
  it('parses service blocks from CRLF Compose input', () => {
    const compose = [
      'services:',
      '  ais-relay:',
      '    environment:',
      '      AISSTREAM_API_KEY: optional',
      '  redis:',
      '    image: redis:7',
      'volumes:',
      '  redis-data:',
      '',
    ].join('\r\n');

    assert.match(serviceBlock(compose, 'ais-relay'), /AISSTREAM_API_KEY: optional/);
  });

  it('docker-compose.yml does not default REDIS_TOKEN or UPSTASH_REDIS_REST_TOKEN to a literal', async () => {
    const compose = await read('docker-compose.yml');
    assert.ok(
      !WM_LOCAL_TOKEN.test(compose),
      'docker-compose.yml must not contain the literal wm-local-token — see #3804',
    );
    // Belt-and-braces: any future "default" of any shape on either token name fails the test.
    assert.ok(
      !/\$\{REDIS_TOKEN:-/.test(compose),
      'docker-compose.yml must not provide a default for ${REDIS_TOKEN}; require fail-closed via ${REDIS_TOKEN:?...}',
    );
    assert.ok(
      !/\$\{REDIS_PASSWORD:-/.test(compose),
      'docker-compose.yml must not provide a default for ${REDIS_PASSWORD}; require fail-closed via ${REDIS_PASSWORD:?...}',
    );
    // The fail-closed assertion: EVERY expansion of either var must use
    // the ${VAR:?...} form. A bare ${VAR} silently expands to empty if
    // the upstream guard ever moves or gets deleted (PR #3829 reviewer
    // P2 — SRH_CONNECTION_STRING used a bare ${REDIS_PASSWORD} before fix).
    const bareTokenExpansions = compose.match(/\$\{REDIS_TOKEN(?![:?])/g) ?? [];
    assert.equal(
      bareTokenExpansions.length,
      0,
      `docker-compose.yml must use \${REDIS_TOKEN:?...} at every expansion (found ${bareTokenExpansions.length} bare \${REDIS_TOKEN})`,
    );
    const barePasswordExpansions = compose.match(/\$\{REDIS_PASSWORD(?![:?])/g) ?? [];
    assert.equal(
      barePasswordExpansions.length,
      0,
      `docker-compose.yml must use \${REDIS_PASSWORD:?...} at every expansion (found ${barePasswordExpansions.length} bare \${REDIS_PASSWORD})`,
    );
    // Both vars must appear in at least one fail-closed expansion (i.e. the
    // file actually requires them somewhere, not just by total absence).
    assert.ok(
      /\$\{REDIS_TOKEN:\?/.test(compose),
      'docker-compose.yml must require REDIS_TOKEN via ${REDIS_TOKEN:?...} fail-closed syntax',
    );
    assert.ok(
      /\$\{REDIS_PASSWORD:\?/.test(compose),
      'docker-compose.yml must require REDIS_PASSWORD via ${REDIS_PASSWORD:?...} fail-closed syntax',
    );
    // Redis itself must be authenticated.
    assert.ok(
      /--requirepass\s+"\$\{REDIS_PASSWORD/.test(compose),
      'docker-compose.yml redis service must pass --requirepass using REDIS_PASSWORD',
    );
  });

  it('docker-compose.yml wires redis-rest into the ais-relay seed loops', async () => {
    const compose = await read('docker-compose.yml');
    const relay = serviceBlock(compose, 'ais-relay');

    assert.match(
      relay,
      /UPSTASH_REDIS_REST_URL:\s*"http:\/\/redis-rest:80"/,
      'ais-relay must point UPSTASH_REDIS_REST_URL at the in-network redis-rest proxy',
    );
    assert.match(
      relay,
      /UPSTASH_REDIS_REST_TOKEN:\s*"\$\{REDIS_TOKEN:\?/,
      'ais-relay must pass the fail-closed REDIS_TOKEN to redis-rest',
    );
    assert.match(
      relay,
      /UPSTASH_ALLOW_INSECURE_HTTP:\s*"true"/,
      'ais-relay must explicitly opt into the plain-http redis-rest proxy inside the compose network',
    );
    assert.match(
      relay,
      /depends_on:\s*\n\s+redis-rest:\s*\n\s+condition:\s*service_started/,
      'ais-relay must wait for redis-rest so Redis-backed seed loops can start in the bundled stack',
    );
  });

  it('docker-compose.yml forwards operator MCP/REST keys to the app container (#5449)', async () => {
    const compose = await read('docker-compose.yml');
    const worldmonitor = serviceBlock(compose, 'worldmonitor');

    assert.match(
      worldmonitor,
      /WORLDMONITOR_VALID_KEYS:\s*"\$\{WORLDMONITOR_VALID_KEYS:-\}"/,
      'worldmonitor must receive WORLDMONITOR_VALID_KEYS so the self-hosted MCP X-WorldMonitor-Key path documented in SELF_HOSTING.md works',
    );
  });

  it('docker-compose.yml points ais-relay Classify at the in-network app (#7437)', async () => {
    const compose = await read('docker-compose.yml');
    const relay = serviceBlock(compose, 'ais-relay');
    const worldmonitor = serviceBlock(compose, 'worldmonitor');

    assert.match(
      relay,
      /API_BASE_URL:\s*"\$\{API_BASE_URL:-http:\/\/worldmonitor:8080\}"/,
      'ais-relay must default API_BASE_URL to the compose-network worldmonitor service',
    );
    assert.match(
      relay,
      /WORLDMONITOR_RELAY_KEY:\s*"\$\{WORLDMONITOR_RELAY_KEY:-\}"/,
      'ais-relay must receive WORLDMONITOR_RELAY_KEY so Classify can send X-WorldMonitor-Key',
    );
    assert.match(
      worldmonitor,
      /WORLDMONITOR_RELAY_KEY:\s*"\$\{WORLDMONITOR_RELAY_KEY:-\}"/,
      'worldmonitor must receive the same WORLDMONITOR_RELAY_KEY so the gateway can accept the Classify digest fetch',
    );
    assert.doesNotMatch(
      relay,
      /depends_on:[\s\S]*worldmonitor/,
      'ais-relay must not depend_on worldmonitor — that would cycle with the app depends_on',
    );
  });

  it('docker-compose.yml points the seeders profile at the in-network app', async () => {
    const seeders = (parse(await read('docker-compose.yml')) as ComposeConfig).services?.seeders?.environment;
    assert.equal(seeders?.API_BASE_URL, '${API_BASE_URL:-http://worldmonitor:8080}');
    assert.ok(seeders && !('WORLDMONITOR_RELAY_KEY' in seeders), 'seeders read this stack with an anonymous session, not the relay key');
  });

  it('docker-compose.yml bounds redis-rest memory against its per-request body buffer (#7099)', async () => {
    const compose = await read('docker-compose.yml');
    const redisRest = serviceBlock(compose, 'redis-rest');

    // The proxy buffers each accepted body in full (SRH_MAX_BODY_BYTES, 16MB
    // default), and those Buffers are off-heap so a Node heap flag cannot cap
    // them. Measured: 64 concurrent 16MB POSTs reached ~933MB RSS. Without a
    // container limit an unbounded proxy sits next to a Redis capped at 256mb
    // and can starve the whole stack.
    const limit = redisRest.match(/mem_limit:\s*(\d+)([mg])/i);
    assert.ok(limit, 'redis-rest must declare a mem_limit');

    const megabytes = limit[2].toLowerCase() === 'g' ? Number(limit[1]) * 1024 : Number(limit[1]);
    // One max-size publish costs ~64MB transient (16MB body + concat + UTF-16
    // string). Too low turns a legitimate 16MB seeder publish into an OOM kill.
    assert.ok(megabytes >= 256, `mem_limit ${limit[0]} is too low to serve one max-size publish`);
    assert.ok(megabytes <= 2048, `mem_limit ${limit[0]} is high enough to defeat the point of bounding it`);
  });

  it('docker-compose.yml passes one fail-closed relay secret to both consumers (#6537)', async () => {
    const compose = await read('docker-compose.yml');
    assertRequiredRelaySecretWiring(compose);
  });

  it('rejects a relay secret guard outside a service environment mapping', () => {
    const misplacedSecret = '${RELAY_SHARED_SECRET:?RELAY_SHARED_SECRET required}';
    const compose = [
      'services:',
      '  worldmonitor:',
      '    environment:',
      '      LOCAL_API_MODE: docker',
      '    labels:',
      `      RELAY_SHARED_SECRET: "${misplacedSecret}"`,
      '  ais-relay:',
      '    environment:',
      `      RELAY_SHARED_SECRET: "${misplacedSecret}"`,
      '',
    ].join('\n');

    assert.throws(
      () => assertRequiredRelaySecretWiring(compose),
      /worldmonitor must receive RELAY_SHARED_SECRET through its environment mapping/,
    );
  });

  it('SELF_HOSTING.md instructions reference $REDIS_TOKEN, not the literal wm-local-token', async () => {
    const md = await read('SELF_HOSTING.md');
    for (const pat of SHIPPED_DEFAULT_PATTERNS) {
      assert.ok(
        !pat.test(md),
        `SELF_HOSTING.md must not show wm-local-token as a default or assigned value (matched ${pat}) — see #3804`,
      );
    }
    // Either both new env vars are explicitly required, or the doc was
    // restructured to point at .env.example. Accept either, fail closed
    // on both being absent.
    const documentsTokens = /REDIS_TOKEN/.test(md) && /REDIS_PASSWORD/.test(md);
    assert.ok(
      documentsTokens,
      'SELF_HOSTING.md must document REDIS_TOKEN and REDIS_PASSWORD as required env vars',
    );
  });

  it('scripts/run-seeders.sh does not silently fall back to wm-local-token', async () => {
    const sh = await read('scripts/run-seeders.sh');
    for (const pat of SHIPPED_DEFAULT_PATTERNS) {
      assert.ok(
        !pat.test(sh),
        `scripts/run-seeders.sh must not default UPSTASH_REDIS_REST_TOKEN to wm-local-token (matched ${pat}) — see #3804`,
      );
    }
    assert.ok(
      /REDIS_TOKEN/.test(sh),
      'scripts/run-seeders.sh must reference REDIS_TOKEN so it picks up the value from .env',
    );
    // Precedence guard for PR #3829 reviewer P1: a developer with BOTH
    // tokens in .env (Vercel/Upstash token + local Docker proxy token)
    // would otherwise have UPSTASH_REDIS_REST_TOKEN populated from .env
    // and the script would silently pass the Vercel bearer to
    // localhost:8079 → 401 with no hint. Inversion: REDIS_TOKEN wins
    // unconditionally if set, then fall back to UPSTASH_REDIS_REST_TOKEN.
    assert.ok(
      !/if \[ -z "\$\{UPSTASH_REDIS_REST_TOKEN[^}]*}" \] && \[ -n "\$\{REDIS_TOKEN/.test(sh),
      'scripts/run-seeders.sh must not gate REDIS_TOKEN copy on UPSTASH_REDIS_REST_TOKEN being absent (PR #3829 P1)',
    );
    assert.ok(
      /if \[ -n "\$\{REDIS_TOKEN[^}]*}" \]/.test(sh),
      'scripts/run-seeders.sh must unconditionally prefer REDIS_TOKEN when set (PR #3829 P1)',
    );
  });

  it('scripts/run-seeders.sh passes converted MSYS paths to Node with and without timeout', async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'wm-run-seeders-msys-'));
    const scriptsDir = join(fixtureRoot, 'scripts');
    const binDir = join(fixtureRoot, 'bin');
    const nodeArgLog = join(fixtureRoot, 'node-args.log');

    try {
      await mkdir(scriptsDir);
      await mkdir(binDir);
      await writeFile(join(fixtureRoot, '.env'), 'REDIS_TOKEN=fixture-token\n');
      await writeFile(join(scriptsDir, 'run-seeders.sh'), await read('scripts/run-seeders.sh'));
      await writeFile(join(scriptsDir, 'seed-probe.mjs'), '// fixture seeder\n');
      await writeExecutable(join(binDir, 'cygpath'), `#!/bin/sh
[ "$1" = "-w" ] || exit 64
printf '%s\n' 'C:\\fixture\\seed-probe.mjs'
`);
      await writeExecutable(join(binDir, 'node'), `#!/bin/sh
printf '%s\n' "$1" >> "$NODE_ARG_LOG"
printf '%s\n' 'probe ok'
`);
      await writeExecutable(join(binDir, 'timeout'), `#!/bin/sh
if [ "$1" = "-k" ]; then shift 2; fi
shift
exec "$@"
`);

      const env = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
        NODE_ARG_LOG: nodeArgLog,
      };
      for (const seedTimeout of ['0', '30']) {
        const result = spawnSync('sh', [join(scriptsDir, 'run-seeders.sh')], {
          encoding: 'utf8',
          env: { ...env, SEED_TIMEOUT: seedTimeout },
        });
        assert.equal(
          result.status,
          0,
          `run-seeders.sh failed with SEED_TIMEOUT=${seedTimeout}\nstdout=${result.stdout}\nstderr=${result.stderr}`,
        );
      }

      assert.deepEqual(
        (await readFile(nodeArgLog, 'utf8')).trim().split('\n'),
        ['C:\\fixture\\seed-probe.mjs', 'C:\\fixture\\seed-probe.mjs'],
      );
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('scripts/run-seeders.sh picks API_BASE_URL from the caller, then .env, then this stack', async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), 'wm-run-seeders-api-base-'));
    try {
      await mkdir(join(fixtureRoot, 'scripts'));
      await writeFile(join(fixtureRoot, 'scripts/run-seeders.sh'), await read('scripts/run-seeders.sh'));
      await writeFile(join(fixtureRoot, 'scripts/seed-probe.mjs'), '// fixture seeder\n');
      await writeExecutable(join(fixtureRoot, 'node'), '#!/bin/sh\nprintf %s "$API_BASE_URL" > "$SEEN"\necho ok\n');
      const seen = join(fixtureRoot, 'seen');
      const cases: Array<[string, Record<string, string>, string]> = [
        ['', {}, 'http://localhost:3000'],
        ['API_BASE_URL=\nWM_PORT=8088\n', {}, 'http://localhost:8088'],
        ['API_BASE_URL=https://from-env.example\n', {}, 'https://from-env.example'],
        ['API_BASE_URL=\n', { API_BASE_URL: 'https://caller.example' }, 'https://caller.example'],
        ['API_BASE_URL=https://from-env.example\n', { API_BASE_URL: 'https://caller.example' }, 'https://caller.example'],
      ];
      for (const [dotenv, env, expected] of cases) {
        await writeFile(join(fixtureRoot, '.env'), `REDIS_TOKEN=fixture-token\n${dotenv}`);
        const result = spawnSync('sh', [join(fixtureRoot, 'scripts/run-seeders.sh')], {
          encoding: 'utf8',
          env: { PATH: `${fixtureRoot}${delimiter}${process.env.PATH || ''}`, SEEN: seen, SEED_TIMEOUT: '0', ...env },
        });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(await readFile(seen, 'utf8'), expected, JSON.stringify([dotenv, env]));
      }
    } finally {
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('.env.example documents REDIS_PASSWORD and REDIS_TOKEN as self-hosted Docker vars', async () => {
    const env = await read('.env.example');
    assert.ok(
      /^REDIS_PASSWORD=/m.test(env),
      '.env.example must include a REDIS_PASSWORD= line for Docker self-hosting',
    );
    assert.ok(
      /^REDIS_TOKEN=/m.test(env),
      '.env.example must include a REDIS_TOKEN= line for Docker self-hosting',
    );
    assert.ok(
      !/REDIS_PASSWORD=wm-local-token/.test(env) && !/REDIS_TOKEN=wm-local-token/.test(env),
      '.env.example must not pre-fill the credentials with a literal value',
    );
  });

  it('meta — the SHIPPED_DEFAULT_PATTERNS regexes match the historical bad shapes', () => {
    const cases: Array<[string, boolean]> = [
      ['SRH_TOKEN: "${REDIS_TOKEN:-wm-local-token}"', true],
      ['UPSTASH_REDIS_REST_TOKEN="${UPSTASH_REDIS_REST_TOKEN:-wm-local-token}"', true],
      ['export UPSTASH_REDIS_REST_TOKEN=wm-local-token', true],
      ['  SRH_TOKEN: wm-local-token', true],
      // Negative cases — prose mentions of the literal should NOT match.
      ['Earlier releases shipped `wm-local-token` as a default.', false],
      ['// the literal wm-local-token was the dangerous default — see #3804', false],
      ['SRH_TOKEN: "${REDIS_TOKEN:?REDIS_TOKEN required}"', false],
    ];
    for (const [sample, shouldMatch] of cases) {
      const matched = SHIPPED_DEFAULT_PATTERNS.some((p) => p.test(sample));
      assert.equal(
        matched,
        shouldMatch,
        `pattern coverage broke for input: ${JSON.stringify(sample)} (expected match=${shouldMatch}, got ${matched})`,
      );
    }
  });
});
