import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveR2StorageConfig,
  getR2JsonObject,
  putR2JsonObject,
  listR2CommonPrefixes,
  signS3Request,
  withSettleTimeout,
  __setS3ClientForTests,
  __setS3FetchForTests,
  __setR2S3TimeoutForTests,
} from '../scripts/_r2-storage.mjs';

describe('resolveR2StorageConfig default profile', () => {
  it('resolves CLOUDFLARE_R2_* S3 credentials and derives the R2 endpoint and trace prefix', () => {
    const config = resolveR2StorageConfig({
      CLOUDFLARE_R2_ACCOUNT_ID: 'r2-account',
      CLOUDFLARE_R2_TRACE_BUCKET: 'worldmonitor-data',
      CLOUDFLARE_R2_ACCESS_KEY_ID: 'r2-key',
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'r2-secret',
    });

    assert.deepEqual(config, {
      mode: 's3',
      accountId: 'r2-account',
      bucket: 'worldmonitor-data',
      endpoint: 'https://r2-account.r2.cloudflarestorage.com',
      region: 'auto',
      credentials: {
        accessKeyId: 'r2-key',
        secretAccessKey: 'r2-secret',
      },
      forcePathStyle: true,
      basePrefix: 'seed-data/forecast-traces',
    });
  });

  it('honors optional CLOUDFLARE_R2_ENDPOINT and CLOUDFLARE_R2_TRACE_PREFIX', () => {
    const config = resolveR2StorageConfig({
      CLOUDFLARE_R2_ACCOUNT_ID: 'r2-account',
      CLOUDFLARE_R2_ENDPOINT: 'https://r2.example.test',
      CLOUDFLARE_R2_BUCKET: 'worldmonitor-data',
      CLOUDFLARE_R2_ACCESS_KEY_ID: 'r2-key',
      CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'r2-secret',
      CLOUDFLARE_R2_TRACE_PREFIX: '/custom/traces/',
    });

    assert.equal(config?.endpoint, 'https://r2.example.test');
    assert.equal(config?.basePrefix, 'custom/traces');
  });

  it('returns null when required S3/API credentials are missing and rejects the retired bootstrap profile', () => {
    assert.equal(
      resolveR2StorageConfig({
        CLOUDFLARE_R2_ACCOUNT_ID: 'r2-account',
        CLOUDFLARE_R2_BUCKET: 'worldmonitor-data',
      }),
      null,
    );
    assert.throws(
      () => resolveR2StorageConfig({}, { profile: 'bootstrap' }),
      /Unknown R2 storage profile: bootstrap/,
    );
  });
});

// s3-mode config (mode !== 'api' → S3-SDK branch). getR2StorageClient returns
// the injected fake client, so no real network / credentials are touched.
const S3_CONFIG = { mode: 's3', bucket: 'test-bucket', endpoint: 'https://x.r2', region: 'auto', credentials: { accessKeyId: 'k', secretAccessKey: 's' }, forcePathStyle: true };

const hang = () => new Promise(() => {});

afterEach(() => {
  __setS3ClientForTests(null);
  __setS3FetchForTests(null);
  __setR2S3TimeoutForTests(null);
});

// ── withSettleTimeout helper ────────────────────────────────────────────────
describe('withSettleTimeout', () => {
  it('resolves with the value when the promise settles in time', async () => {
    const v = await withSettleTimeout(Promise.resolve(42), 1000, 'x');
    assert.equal(v, 42);
  });

  it('rejects with a "timed out" error when the promise never settles', async () => {
    await assert.rejects(() => withSettleTimeout(hang(), 20, 'x'), /timed out after 20ms/);
  });

  it('propagates the underlying rejection unchanged', async () => {
    await assert.rejects(() => withSettleTimeout(Promise.reject(new Error('boom')), 1000, 'x'), /boom/);
  });
});

// ── getR2JsonObject (S3 mode) — issue #4786 regression ──────────────────────
describe('getR2JsonObject s3-mode does not hang on a stalled read', () => {
  it('reproduces the exit-13 bug: a never-settling transformToString() now REJECTS instead of hanging', async () => {
    __setR2S3TimeoutForTests(10);
    // Pre-fix: `await response.Body.transformToString()` never settled → the
    // top-level await drained the loop → Node exit 13. Now it must reject.
    __setS3ClientForTests({ send: async () => ({ Body: { transformToString: hang } }) });
    await assert.rejects(() => getR2JsonObject(S3_CONFIG, 'k'), /timed out/);
  });

  it('rejects when client.send() itself never settles', async () => {
    __setR2S3TimeoutForTests(10);
    __setS3ClientForTests({ send: hang });
    await assert.rejects(() => getR2JsonObject(S3_CONFIG, 'k'), /timed out/);
  });

  it('still returns the parsed object on the happy path (wrapper is transparent)', async () => {
    __setS3ClientForTests({ send: async () => ({ Body: { transformToString: async () => JSON.stringify({ ok: 1 }) } }) });
    assert.deepEqual(await getR2JsonObject(S3_CONFIG, 'k'), { ok: 1 });
  });

  it('still maps NoSuchKey / 404 to null', async () => {
    __setS3ClientForTests({ send: async () => { throw Object.assign(new Error('missing'), { name: 'NoSuchKey' }); } });
    assert.equal(await getR2JsonObject(S3_CONFIG, 'k'), null);
  });

  it('returns null when the object body is empty', async () => {
    __setS3ClientForTests({ send: async () => ({ Body: { transformToString: async () => '' } }) });
    assert.equal(await getR2JsonObject(S3_CONFIG, 'k'), null);
  });
});

// ── putR2JsonObject (S3 mode) ───────────────────────────────────────────────
describe('putR2JsonObject s3-mode does not hang on a stalled write', () => {
  it('rejects when client.send() never settles instead of hanging the run', async () => {
    __setR2S3TimeoutForTests(10);
    __setS3ClientForTests({ send: hang });
    await assert.rejects(() => putR2JsonObject(S3_CONFIG, 'k', { a: 1 }), /timed out/);
  });

  it('still resolves with byte count on the happy path', async () => {
    __setS3ClientForTests({ send: async () => ({}) });
    const res = await putR2JsonObject(S3_CONFIG, 'k', { a: 1 });
    assert.equal(res.bucket, 'test-bucket');
    assert.ok(res.bytes > 0);
  });
});

it('retries SDK transient codes and nested causes under the single outer budget', async t => {
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => ms <= 1_000
    ? timer(callback, 0, ...args) : timer(callback, ms, ...args));
  for (const error of [
    Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
    Object.assign(new Error('write failed'), { code: 'EPIPE' }),
    new Error('wrapped', { cause: Object.assign(new Error('connect failed'), { code: 'ETIMEDOUT' }) }),
  ]) {
    let calls = 0;
    __setS3ClientForTests({ send: async () => {
      if (++calls === 1) throw error;
      return {};
    } });
    await putR2JsonObject(S3_CONFIG, 'fixture.json', { ok: true });
    assert.equal(calls, 2);
  }
});

// ── AWS SigV4 signing & signed fetch transport ──────────────────────────────
describe('SigV4 S3 fetch transport', () => {
  it('matches the official AWS S3 SigV4 GET Object test vector', () => {
    const signed = signS3Request(
      {
        endpoint: 'https://s3.amazonaws.com',
        bucket: 'examplebucket',
        region: 'us-east-1',
        forcePathStyle: false,
        credentials: {
          accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
          secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        },
      },
      {
        method: 'GET',
        key: 'test.txt',
        headers: { Range: 'bytes=0-9' },
        now: new Date('2013-05-24T00:00:00Z'),
      },
    );

    assert.equal(signed.url, 'https://examplebucket.s3.amazonaws.com/test.txt');
    assert.equal(
      signed.headers.Authorization,
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('signs PUT and GET requests with path-style URLs, metadata headers, and handles 404 + stalls', async () => {
    const requests = [];
    __setS3FetchForTests(async (url, init) => {
      requests.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (init.method === 'PUT') return new Response('', { status: 200 });
      if (url.endsWith('/missing.json')) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ ok: 42 }), { status: 200 });
    });

    const putRes = await putR2JsonObject(S3_CONFIG, 'dir/run 1.json', { ok: 42 }, { TraceId: 'abc' });
    assert.equal(putRes.bucket, 'test-bucket');
    assert.equal(requests[0].url, 'https://x.r2/test-bucket/dir/run%201.json');
    assert.equal(requests[0].headers['x-amz-meta-traceid'], 'abc');
    assert.match(requests[0].headers.Authorization, /^AWS4-HMAC-SHA256 Credential=k\/\d{8}\/auto\/s3\/aws4_request/);

    assert.deepEqual(await getR2JsonObject(S3_CONFIG, 'dir/run 1.json'), { ok: 42 });
    assert.equal(await getR2JsonObject(S3_CONFIG, 'missing.json'), null);

    __setR2S3TimeoutForTests(10);
    __setS3FetchForTests(async () => ({ ok: true, status: 200, text: hang }));
    await assert.rejects(() => getR2JsonObject(S3_CONFIG, 'stalled.json'), /timed out/);
  });

  it('paginates ListObjectsV2 common prefixes and unescapes XML entities', async () => {
    const seenUrls = [];
    __setS3FetchForTests(async (url) => {
      seenUrls.push(url);
      if (!url.includes('continuation-token=')) {
        return new Response(
          '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok+1/2=</NextContinuationToken>' +
          '<CommonPrefixes><Prefix>traces/2026/12/01/run-1/</Prefix></CommonPrefixes></ListBucketResult>',
          { status: 200 },
        );
      }
      return new Response(
        '<ListBucketResult><IsTruncated>false</IsTruncated>' +
        '<CommonPrefixes><Prefix>traces/2026/12/01/run&amp;2/</Prefix></CommonPrefixes>' +
        '<CommonPrefixes><Prefix>traces/2026/12/01/run&amp;lt;3/</Prefix></CommonPrefixes></ListBucketResult>',
        { status: 200 },
      );
    });

    const prefixes = await listR2CommonPrefixes(S3_CONFIG, 'traces/2026/12/01/', '/');
    assert.deepEqual(prefixes, [
      'traces/2026/12/01/run-1/',
      'traces/2026/12/01/run&2/',
      'traces/2026/12/01/run&lt;3/',
    ]);
    assert.equal(seenUrls.length, 2);
    assert.match(seenUrls[0], /delimiter=%2F&list-type=2&prefix=traces%2F2026%2F12%2F01%2F/);
    assert.match(seenUrls[1], /continuation-token=tok%2B1%2F2%3D/);
  });

  it('rejects truncated or malformed ListObjectsV2 XML instead of returning a partial list', async () => {
    for (const badXml of [
      '<ListBucketResult><IsTruncated>',
      '<ListBucketResult><CommonPrefixes><Prefix>a/</Prefix></CommonPrefixes></ListBucketResult>',
      '<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>',
    ]) {
      __setS3FetchForTests(async () => new Response(badXml, { status: 200 }));
      await assert.rejects(() => listR2CommonPrefixes(S3_CONFIG, 'a/', '/'), /R2 S3 list/);
    }
  });

  it('rejects a <CommonPrefixes> block it cannot parse instead of dropping it', async () => {
    for (const badBlock of [
      '<CommonPrefixes></CommonPrefixes>',
      '<CommonPrefixes><Prefix>a/run-1/</Prefix><Extra/></CommonPrefixes>',
      '<CommonPrefixes><Prefix>a/run-1/</CommonPrefixes>',
    ]) {
      __setS3FetchForTests(async () => new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${badBlock}</ListBucketResult>`,
        { status: 200 },
      ));
      await assert.rejects(() => listR2CommonPrefixes(S3_CONFIG, 'a/', '/'), /R2 S3 list/, badBlock);
    }
  });

  it('gives the request and the body read separate deadlines, as the SDK did', async () => {
    __setR2S3TimeoutForTests(200);
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    let calls = 0;
    __setS3FetchForTests(async (_url, init) => {
      calls += 1;
      await sleep(120);
      return {
        ok: true,
        status: 200,
        text: async () => {
          await sleep(120);
          if (init.signal?.aborted) throw init.signal.reason;
          return JSON.stringify({ slow: true });
        },
      };
    });
    // Each phase takes 120 ms of a 200 ms budget; together they take 240 ms.
    assert.deepEqual(await getR2JsonObject(S3_CONFIG, 'slow.json'), { slow: true });
    assert.equal(calls, 1);
  });

  it('retries undici UND_ERR_SOCKET failures during both fetch request and body read', async (t) => {
    const timer = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => (
      ms <= 1_000 ? timer(callback, 0, ...args) : timer(callback, ms, ...args)
    ));

    // Request-phase failure: TypeError('fetch failed', { cause: UND_ERR_SOCKET })
    let putCalls = 0;
    __setS3FetchForTests(async () => {
      if (++putCalls === 1) {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        });
      }
      return new Response('', { status: 200 });
    });
    const putRes = await putR2JsonObject(S3_CONFIG, 'retry-put.json', { ok: 1 });
    assert.equal(putCalls, 2);
    assert.equal(putRes.bucket, 'test-bucket');

    // Body-read failure: TypeError('terminated', { cause: UND_ERR_SOCKET })
    let getCalls = 0;
    __setS3FetchForTests(async () => {
      if (++getCalls === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => {
            throw new TypeError('terminated', {
              cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
            });
          },
        };
      }
      return new Response(JSON.stringify({ recovered: true }), { status: 200 });
    });
    assert.deepEqual(await getR2JsonObject(S3_CONFIG, 'retry-get.json'), { recovered: true });
    assert.equal(getCalls, 2);
  });
});
