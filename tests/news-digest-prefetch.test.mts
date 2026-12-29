import assert from 'node:assert/strict';
import { afterEach, before, describe, it } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// App.init starts the news digest as soon as i18n picks the language, and the
// data loader adopts that request instead of issuing a second one. Measured on
// a throttled production build, this moved the first live news item earlier
// by about 1.7 s.

type Harness = {
  primeNewsDigest: () => void;
  cancelPrimedNewsDigest: () => void;
  adoptPrimedNewsDigest: (url: string, signal: AbortSignal) => Promise<Response> | null;
  primedNewsDigestBudgetUsedMs: (url: string) => number;
  newsDigestUrl: (variant: string, language: string) => string;
  resetPrimedNewsDigestForTests: () => void;
};

type FetchCall = { url: string; signal: AbortSignal | undefined; credentials: RequestCredentials | undefined };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const originalFetch = globalThis.fetch;
let harness: Harness;

function stubFetch(respond: (call: FetchCall) => Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), signal: init?.signal ?? undefined, credentials: init?.credentials };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return calls;
}

const digestResponse = () => new Response('{"categories":{}}', { status: 200 });

before(async () => {
  const result = await build({
    stdin: {
      contents: "export * from './src/services/news-digest-prefetch.ts';",
      loader: 'ts',
      resolveDir: root,
      sourcefile: 'news-digest-prefetch-test-entry.ts',
    },
    bundle: true,
    // i18n.ts loads its locales through import.meta.glob, which only Vite
    // understands. The digest language is the only thing this module reads.
    plugins: [{
      name: 'i18n-stub',
      setup(b) {
        b.onResolve({ filter: /^@\/services\/i18n$/ }, () => ({ path: 'i18n-stub', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: "export const getCurrentLanguage = () => 'en'; export const t = (key) => key;", loader: 'js' }));
      },
    }],
    define: { 'import.meta.env': '{"DEV":false}' },
    format: 'esm',
    logLevel: 'silent',
    platform: 'node',
    target: 'node20',
    write: false,
  });
  const source = result.outputFiles[0]?.text;
  assert.ok(source, 'esbuild must emit the digest prefetch harness');
  harness = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as Harness;
});

afterEach(() => {
  harness.resetPrimedNewsDigestForTests();
  globalThis.fetch = originalFetch;
});

describe('news digest prefetch', () => {
  it('hands the primed request to the loader without a second fetch', async () => {
    const calls = stubFetch(async () => digestResponse());
    harness.primeNewsDigest();
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/api\/news\/v1\/list-feed-digest\?variant=\w+&lang=en&public=1/);
    assert.equal(calls[0]!.credentials, 'omit', 'the primed digest is the public, credential-less request');

    const url = harness.newsDigestUrl('full', 'en');
    const adopted = harness.adoptPrimedNewsDigest(url, new AbortController().signal);
    assert.ok(adopted, 'a matching request is adopted');
    assert.equal((await adopted).status, 200);
    assert.equal(calls.length, 1);

    assert.equal(harness.adoptPrimedNewsDigest(url, new AbortController().signal), null, 'the primed request is adopted once');
  });

  it('aborts the primed request and returns null for another language', () => {
    const calls = stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    const adopted = harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'fr'), new AbortController().signal);
    assert.equal(adopted, null);
    assert.equal(calls[0]!.signal?.aborted, true);
  });

  it('forwards the loader deadline abort and reason to the primed request', () => {
    const calls = stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    const deadline = new AbortController();
    assert.ok(harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), deadline.signal));
    assert.equal(calls[0]!.signal?.aborted, false);
    const reason = new DOMException('signal timed out', 'TimeoutError');
    deadline.abort(reason);
    assert.equal(calls[0]!.signal?.aborted, true);
    assert.equal(calls[0]!.signal?.reason, reason);
  });

  it('does not attach an AbortSignal.timeout or abort a received response when adoption waits past 30 s', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const timeoutSpy = t.mock.method(AbortSignal, 'timeout');
    const calls = stubFetch(async () => digestResponse());
    harness.primeNewsDigest();
    assert.equal(timeoutSpy.mock.callCount(), 0, 'primed fetch must not attach an uncancelable AbortSignal.timeout');
    // Let the response resolve so headers have arrived.
    await Promise.resolve();
    await Promise.resolve();

    // Simulate a slow boot loading chunks for >30 s before tryFetchDigest runs.
    t.mock.timers.tick(60_000);
    assert.equal(calls[0]!.signal?.aborted, false, 'received response must not be aborted while awaiting adoption');

    const adopted = harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal);
    assert.ok(adopted);
    const resp = await adopted;
    assert.equal(resp.status, 200);
    assert.deepEqual(await resp.json(), { categories: {} });
  });

  it('does not abort an adopted in-flight request via the pre-header timer', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    const deadline = new AbortController();
    assert.ok(harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), deadline.signal));

    t.mock.timers.tick(60_000);
    assert.equal(calls[0]!.signal?.aborted, false, 'once adopted, only the loader deadline owns cancellation');
  });

  it('aborts and drops an unadopted request whose headers never arrive after 30 s', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const calls = stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    assert.equal(calls[0]!.signal?.aborted, false);

    t.mock.timers.tick(30_000);
    assert.equal(calls[0]!.signal?.aborted, true);
    assert.equal(
      harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal),
      null,
      'timed-out unadopted prime is cleared so the loader fetches afresh',
    );
  });

  it('charges the elapsed wait against the deadline only until headers arrive', async () => {
    let respond!: (r: Response) => void;
    stubFetch(() => new Promise<Response>((r) => { respond = r; }));
    assert.equal(harness.primedNewsDigestBudgetUsedMs(harness.newsDigestUrl('full', 'en')), 0, 'no primed request spends no budget');
    harness.primeNewsDigest();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(harness.primedNewsDigestBudgetUsedMs(harness.newsDigestUrl('full', 'en')) >= 15);
    respond(digestResponse());
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(harness.primedNewsDigestBudgetUsedMs(harness.newsDigestUrl('full', 'en')), 0);
  });

  it('does not surface an unadopted failure as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      stubFetch(async () => { throw new TypeError('network down'); });
      harness.primeNewsDigest();
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('charges the primed wait only against a request for the same digest', async () => {
    stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(harness.primedNewsDigestBudgetUsedMs(harness.newsDigestUrl('full', 'en')) >= 15);
    assert.equal(harness.primedNewsDigestBudgetUsedMs(harness.newsDigestUrl('full', 'fr')), 0,
      'a language switch fetches afresh and gets the full deadline');
  });

  it('drops a failed primed request so the loader fetches afresh', async () => {
    stubFetch(async () => { throw new TypeError('network down'); });
    harness.primeNewsDigest();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal), null);
  });

  it('aborts and clears an unadopted primed request on cancel', async () => {
    const calls = stubFetch(() => new Promise<Response>(() => undefined));
    harness.primeNewsDigest();
    assert.equal(calls.length, 1);
    harness.cancelPrimedNewsDigest();
    assert.equal(calls[0]!.signal?.aborted, true);
    assert.equal(harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal), null);

    // A subsequent init can prime a fresh request instead of adopting a stale one.
    const nextCalls = stubFetch(async () => digestResponse());
    harness.primeNewsDigest();
    assert.equal(nextCalls.length, 1);
    const adopted = harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal);
    assert.ok(adopted);
    assert.equal((await adopted).status, 200);
  });

  it('skips priming when offline', () => {
    const calls = stubFetch(async () => digestResponse());
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { value: { onLine: false, languages: ['en'] }, configurable: true });
    try {
      harness.primeNewsDigest();
      assert.equal(calls.length, 0);
      assert.equal(harness.adoptPrimedNewsDigest(harness.newsDigestUrl('full', 'en'), new AbortController().signal), null);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});
