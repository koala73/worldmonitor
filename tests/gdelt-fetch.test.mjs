// Executable transport regressions for the GDELT production route.
//
// The outage this guards against was amplification, not a missing retry:
// Railway direct was blocked, the shared proxy was also failing, and one DOC
// query repeated those paths before the seeder launched more DOC queries.

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

import {
  _PROXY_DEFAULTS,
  classifyGdeltFetchError,
  fetchGdeltJson,
  resolveGdeltProxy,
  resolveGdeltProxyRoute,
} from '../scripts/_gdelt-fetch.mjs';
import { curlFetch, resolveProxy } from '../scripts/_seed-utils.mjs';

const URL = 'https://api.gdeltproject.org/api/v2/doc/doc?query=climate&mode=ArtList&format=json';
const PAYLOAD = { articles: [{ url: 'https://example.com/x', title: 'foo' }] };
const savedProxyEnv = {
  GDELT_PROXY_URL: process.env.GDELT_PROXY_URL,
  PROXY_URL: process.env.PROXY_URL,
  PROXY_ALLOW_INSECURE_HTTP: process.env.PROXY_ALLOW_INSECURE_HTTP,
};

function setProxyEnv(values = {}) {
  delete process.env.GDELT_PROXY_URL;
  delete process.env.PROXY_URL;
  Object.assign(process.env, values);
}

afterEach(() => {
  for (const [name, value] of Object.entries(savedProxyEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test('production defaults bind the GDELT-specific resolver and curl transport', () => {
  assert.equal(_PROXY_DEFAULTS.curlProxyResolver, resolveGdeltProxy);
  assert.equal(_PROXY_DEFAULTS.proxyRouteResolver, resolveGdeltProxyRoute);
  assert.equal(_PROXY_DEFAULTS.curlFetcher, curlFetch);
});

test('GDELT_PROXY_URL wins over PROXY_URL and skips the known-blocked direct route', async () => {
  setProxyEnv({
    GDELT_PROXY_URL: 'http://gdelt-user:gdelt-pass@gdelt-proxy.test:8100',
    PROXY_URL: 'http://shared-user:shared-pass@shared-proxy.test:8200',
  });
  const proxyAuths = [];
  let directCalls = 0;

  const result = await fetchGdeltJson(URL, {
    label: 'military',
    _fetch: async () => {
      directCalls += 1;
      throw new Error('direct route must not run when a proxy is configured');
    },
    _proxyCurlFetcher: (_url, proxyAuth) => {
      proxyAuths.push(proxyAuth);
      return JSON.stringify(PAYLOAD);
    },
  });

  assert.deepEqual(result, PAYLOAD);
  assert.equal(directCalls, 0);
  assert.equal(proxyAuths.length, 1, 'selected route is attempted exactly once');
  assert.match(proxyAuths[0], /@gdelt-proxy\.test:8100$/);
  assert.doesNotMatch(proxyAuths[0], /shared-proxy/);
});

test('the GDELT proxy path gives curl 30 seconds for slow residential TLS handshakes', async () => {
  setProxyEnv({ GDELT_PROXY_URL: 'http://user:pass@gdelt-proxy.test:8100' });
  let transportOptions;

  await fetchGdeltJson(URL, {
    label: 'military',
    _proxyCurlFetcher: (_url, _proxyAuth, _headers, options) => {
      transportOptions = options;
      return JSON.stringify(PAYLOAD);
    },
  });

  assert.deepEqual(transportOptions, { timeoutMs: 30_000 });
});

test('curlFetch applies its caller timeout to curl and leaves a bounded process grace period', () => {
  let invocation;
  const result = curlFetch(
    URL,
    'user:pass@gdelt-proxy.test:8100',
    { Accept: 'application/json' },
    {
      timeoutMs: 30_000,
      exec: (command, args, options) => {
        invocation = { command, args, options };
        return `${JSON.stringify(PAYLOAD)}\n200`;
      },
    },
  );

  const maxTimeIndex = invocation.args.indexOf('--max-time');
  assert.equal(invocation.command, 'curl');
  assert.equal(invocation.args[maxTimeIndex + 1], '30');
  assert.equal(invocation.options.timeout, 35_000);
  assert.deepEqual(JSON.parse(result), PAYLOAD);
});

test('curlFetch forwards an explicit maxBuffer to execFileSync', () => {
  let invocation;
  curlFetch(URL, null, {}, {
    maxBuffer: 20 * 2 ** 20,
    exec: (_command, _args, options) => {
      invocation = options;
      return `${JSON.stringify(PAYLOAD)}\n200`;
    },
  });
  assert.equal(invocation.maxBuffer, 20 * 2 ** 20);
});

test('curlFetch default maxBuffer rejects a body larger than 1 MiB, and a raised buffer accepts it', async () => {
  // curlFetch uses execFileSync, so the HTTP server must live in another
  // process. A same-process server cannot answer while curl is running.
  const child = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const body = 'x'.repeat(2000000);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => {
      process.stdout.write(String(server.address().port));
    });
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('local HTS fixture server did not start')), 5_000);
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        const parsed = Number(buf);
        if (Number.isInteger(parsed) && parsed > 0) {
          clearTimeout(timer);
          resolve(parsed);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        if (!buf) {
          clearTimeout(timer);
          reject(new Error(`local HTS fixture server exited ${code}`));
        }
      });
    });
    const localUrl = `http://127.0.0.1:${port}/hts-notes`;
    assert.throws(
      () => curlFetch(localUrl, null, {}, { timeoutMs: 10_000 }),
      /curl failed/,
    );
    const got = curlFetch(localUrl, null, {}, {
      timeoutMs: 10_000,
      maxBuffer: 20 * 2 ** 20,
    });
    assert.equal(got.length, 2_000_000);
  } finally {
    child.kill('SIGTERM');
  }
});

test('curlFetch keeps the 15-second ceiling for callers that do not override it', () => {
  let invocation;
  curlFetch(URL, null, {}, {
    exec: (_command, args, options) => {
      invocation = { args, options };
      return `${JSON.stringify(PAYLOAD)}\n200`;
    },
  });

  const maxTimeIndex = invocation.args.indexOf('--max-time');
  assert.equal(invocation.args[maxTimeIndex + 1], '15');
  assert.equal(invocation.options.timeout, 20_000);
});

test('curlFetch preserves proxy TLS from configuration through the curl invocation', () => {
  for (const raw of [
    'https://user:pass@proxy.test:8443',
    'user:pass@proxy.test:8443',
    'proxy.test:8443:user:pass',
  ]) {
    let proxyUrl;
    curlFetch(URL, resolveProxy(raw), {}, {
      exec: (_command, args) => {
        proxyUrl = args[args.indexOf('-x') + 1];
        return '{}\n200';
      },
    });
    assert.equal(proxyUrl, 'https://user:pass@proxy.test:8443');
  }
  let proxyUrl;
  curlFetch(URL, 'user:pass@proxy.test:8443', {}, {
    exec: (_command, args) => {
      proxyUrl = args[args.indexOf('-x') + 1];
      return '{}\n200';
    },
  });
  assert.equal(proxyUrl, 'https://user:pass@proxy.test:8443');
});

test('curlFetch rejects plain HTTP proxies before execution unless explicitly allowed', () => {
  const proxy = resolveProxy('http://user:pass@proxy.test:8080');
  assert.equal(proxy, 'http://user:pass@proxy.test:8080');
  let calls = 0;
  const exec = (_command, args) => {
    calls += 1;
    assert.equal(args[args.indexOf('-x') + 1], proxy);
    return '{}\n200';
  };
  for (const value of ['', '0', 'true']) {
    process.env.PROXY_ALLOW_INSECURE_HTTP = value;
    assert.throws(() => curlFetch(URL, proxy, {}, { exec }), /PROXY_ALLOW_INSECURE_HTTP=1/);
  }
  assert.equal(calls, 0);
  process.env.PROXY_ALLOW_INSECURE_HTTP = '1';
  assert.equal(curlFetch(URL, proxy, {}, { exec }), '{}');
  assert.equal(calls, 1);
});

test('PROXY_URL remains the compatibility route when GDELT_PROXY_URL is absent', async () => {
  setProxyEnv({ PROXY_URL: 'http://user:pass@shared-proxy.test:8200' });
  const proxyAuths = [];

  await fetchGdeltJson(URL, {
    label: 'military',
    _fetch: async () => { throw new Error('direct route must not run'); },
    _proxyCurlFetcher: (_url, proxyAuth) => {
      proxyAuths.push(proxyAuth);
      return JSON.stringify(PAYLOAD);
    },
  });

  assert.equal(proxyAuths.length, 1);
  assert.match(proxyAuths[0], /@shared-proxy\.test:8200$/);
});

test('malformed configured proxies fail closed instead of falling through to direct', async () => {
  for (const [env, expectedCode] of [
    [{ GDELT_PROXY_URL: 'not-a-proxy' }, 'GDELT_SOURCE_PROXY_CONFIG'],
    [{ PROXY_URL: 'not-a-proxy' }, 'GDELT_SHARED_PROXY_CONFIG'],
  ]) {
    setProxyEnv(env);
    let directCalls = 0;
    await assert.rejects(
      fetchGdeltJson(URL, {
        label: 'military',
        _fetch: async () => {
          directCalls += 1;
          throw new Error('known-blocked direct route must not run');
        },
      }),
      (error) => {
        assert.equal(error.code, expectedCode);
        return true;
      },
    );
    assert.equal(directCalls, 0);
  }
});

test('a caller cannot opt into direct while a proxy route is configured', async () => {
  setProxyEnv({ GDELT_PROXY_URL: 'http://user:pass@gdelt-proxy.test:8100' });
  let directCalls = 0;
  await assert.rejects(
    fetchGdeltJson(URL, {
      proxyMaxAttempts: 0,
      _fetch: async () => {
        directCalls += 1;
        throw new Error('known-blocked direct route must not run');
      },
    }),
    /direct fallback is disabled when a proxy is configured/,
  );
  assert.equal(directCalls, 0);
});

test('without a configured proxy, direct is attempted once', async () => {
  setProxyEnv();
  let directCalls = 0;
  const result = await fetchGdeltJson(URL, {
    label: 'military',
    _fetch: async () => {
      directCalls += 1;
      return new Response(JSON.stringify(PAYLOAD), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    _proxyCurlFetcher: () => { throw new Error('proxy must not run'); },
  });
  assert.deepEqual(result, PAYLOAD);
  assert.equal(directCalls, 1);
});

test('proxy HTTP 429 is classified and not retried', async () => {
  setProxyEnv({ GDELT_PROXY_URL: 'http://user:pass@gdelt-proxy.test:8100' });
  let proxyCalls = 0;
  await assert.rejects(
    fetchGdeltJson(URL, {
      label: 'military',
      _fetch: async () => { throw new Error('direct must not run'); },
      _proxyCurlFetcher: () => {
        proxyCalls += 1;
        throw Object.assign(new Error('HTTP 429'), { status: 429 });
      },
    }),
    (error) => {
      assert.equal(error.code, 'GDELT_SOURCE_PROXY_HTTP_429');
      assert.equal(error.route, 'source-proxy');
      return true;
    },
  );
  assert.equal(proxyCalls, 1);
});

test('proxy SSL_ERROR_SYSCALL is classified as TLS and not retried', async () => {
  setProxyEnv({ GDELT_PROXY_URL: 'http://user:pass@gdelt-proxy.test:8100' });
  let proxyCalls = 0;
  await assert.rejects(
    fetchGdeltJson(URL, {
      label: 'military',
      _proxyCurlFetcher: () => {
        proxyCalls += 1;
        throw new Error('curl failed: OpenSSL SSL_connect: SSL_ERROR_SYSCALL');
      },
    }),
    (error) => {
      assert.equal(error.code, 'GDELT_SOURCE_PROXY_TLS');
      return true;
    },
  );
  assert.equal(proxyCalls, 1);
});

test('direct 429 and timeout failures retain bounded route-specific codes', async () => {
  setProxyEnv();
  for (const [failure, expected] of [
    [Object.assign(new Error('HTTP 429'), { status: 429 }), 'GDELT_DIRECT_HTTP_429'],
    [Object.assign(new Error('connect timed out'), { code: 'UND_ERR_CONNECT_TIMEOUT' }), 'GDELT_DIRECT_TIMEOUT'],
  ]) {
    let directCalls = 0;
    await assert.rejects(
      fetchGdeltJson(URL, {
        _fetch: async () => {
          directCalls += 1;
          throw failure;
        },
      }),
      (error) => {
        assert.equal(error.code, expected);
        return true;
      },
    );
    assert.equal(directCalls, 1);
  }
});

test('malformed JSON is distinct from transport failure on both routes', async () => {
  assert.equal(
    classifyGdeltFetchError(new SyntaxError('Unexpected token <'), 'proxy'),
    'GDELT_PROXY_INVALID_JSON',
  );

  setProxyEnv();
  await assert.rejects(
    fetchGdeltJson(URL, {
      _fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => { throw new SyntaxError('Unexpected token <'); },
      }),
    }),
    (error) => {
      assert.equal(error.code, 'GDELT_DIRECT_INVALID_JSON');
      return true;
    },
  );
});

test('same-route retry knobs fail closed instead of restoring the retry storm', async () => {
  await assert.rejects(
    fetchGdeltJson(URL, { maxRetries: 1 }),
    /same-route direct retries are disabled/,
  );
  await assert.rejects(
    fetchGdeltJson(URL, { proxyMaxAttempts: 2 }),
    /same-route proxy retries are disabled/,
  );
});
