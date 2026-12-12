import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';

import { publicRpcFetch } from '../src/services/public-rpc-fetch.ts';
import { isPublicSharedRpcRequest } from '../src/shared/public-rpc-cache.ts';
import { NewsServiceClient } from '../src/generated/client/worldmonitor/news/v1/service_client.ts';
import { createSourceItemsClient, fetchSourceItems } from '../src/app/news-source-fill.ts';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('publicRpcFetch', () => {
  it('allows the Swahili digest through the shared public cache contract', () => {
    assert.equal(
      isPublicSharedRpcRequest('https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=full&lang=sw&public=1'),
      true,
    );
  });

  it('allows canonical sorted list-source-items queries through the shared public cache contract', () => {
    assert.equal(
      isPublicSharedRpcRequest(
        'https://api.worldmonitor.app/api/news/v1/list-source-items?editions=full&category=europe&sources=BBC+World&sources=Reuters&lang=en&public=1',
      ),
      true,
    );
    assert.equal(
      isPublicSharedRpcRequest(
        'https://api.worldmonitor.app/api/news/v1/list-source-items?editions=full&category=europe&sources=Reuters&sources=BBC+World&lang=en&public=1',
      ),
      false,
      'unsorted sources must not fragment the public CDN key space',
    );
    assert.equal(
      isPublicSharedRpcRequest(
        'https://api.worldmonitor.app/api/news/v1/list-source-items?editions=full&category=europe&sources=Reuters&sources=Reuters&lang=en&public=1',
      ),
      false,
      'duplicate sources must not fragment the public CDN key space',
    );
    assert.equal(
      isPublicSharedRpcRequest(
        'https://api.worldmonitor.app/api/news/v1/list-source-items?editions=full&category=europe&sources=Reuters&lang=en',
      ),
      false,
      'requests without public=1 stay credentialed',
    );
  });

  it('accepts edge-normalized list-source-items shapes while rejecting non-canonical values', () => {
    const base = 'https://api.worldmonitor.app/api/news/v1/list-source-items?';
    const canonical = 'editions=full&editions=tech&category=europe&sources=BBC+World&sources=Reuters&lang=en&public=1';
    assert.equal(isPublicSharedRpcRequest(base + canonical), true);
    // Cloudflare Query String Sort on api.worldmonitor.app sorts keys alphabetically,
    // and Vercel's [rpc].ts router normalizes `+` spaces to `%20` and echoes `rpc=list-source-items`.
    assert.equal(
      isPublicSharedRpcRequest(
        `${base}category=europe&editions=full&editions=tech&lang=en&public=1&rpc=list-source-items&sources=BBC%20World&sources=Reuters`,
      ),
      true,
      'Cloudflare-sorted keys + Vercel %20 space encoding + router rpc echo must pass',
    );
    assert.equal(
      isPublicSharedRpcRequest(
        `${base}editions=full&category=europe&sources=BBC%20World&sources=Reuters&lang=en&public=1`,
      ),
      true,
      'percent-encoded spaces from Vercel router normalization must pass',
    );
    // A 24-source, 120-character request is the largest the server accepts.
    const maxSources = Array.from({ length: 24 }, (_, i) => `S${String(i).padStart(2, '0')}${'x'.repeat(117)}`);
    assert.equal(
      isPublicSharedRpcRequest(`${base}editions=full&category=europe&${maxSources.map((s) => `sources=${s}`).join('&')}&lang=en&public=1`),
      true,
    );

    const rejected: Array<[string, string]> = [
      // The server trims each source, so a padded name returns the canonical body under a new key.
      ['editions=full&category=europe&sources=Reuters+&lang=en&public=1', 'trailing-space source'],
      ['editions=full&category=europe&sources=+Reuters&lang=en&public=1', 'leading-space source'],
      ['editions=full&category=europe&sources=%20Reuters&lang=en&public=1', 'percent-encoded leading-space source'],
      ['editions=full&category=europe&sources=Reuters&lang=en&public=1&extra=1', 'extra key'],
      ['editions=full&category=europe&sources=Reuters&lang=en&public=1&rpc=other', 'non-echo rpc key'],
      ['editions=full&category=euro_pe&sources=Reuters&lang=en&public=1', 'bad category'],
      ['editions=full&category=europe&sources=Reuters&lang=EN&public=1', 'uppercase lang'],
      ['editions=full&category=europe&sources=Reuters&lang=xx&public=1', 'unknown lang'],
      ['editions=full&editions=full&category=europe&sources=Reuters&lang=en&public=1', 'duplicate edition'],
      ['editions=world&category=europe&sources=Reuters&lang=en&public=1', 'unknown edition'],
      [`editions=full&category=europe&sources=${'x'.repeat(121)}&lang=en&public=1`, '121-character source'],
      [
        `editions=full&category=europe&${[...maxSources, 'Zz'].map((s) => `sources=${s}`).join('&')}&lang=en&public=1`,
        '25 sources',
      ],
    ];
    for (const [query, label] of rejected) {
      assert.equal(isPublicSharedRpcRequest(base + query), false, label);
    }
  });

  it('builds the canonical public list-source-items URL from the generated client request', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify({ items: [], sources: [], generatedAt: '2026-12-06T00:00:00Z' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const client = createSourceItemsClient(NewsServiceClient);
    await fetchSourceItems(
      ['full', 'tech', 'full'],
      'europe',
      ['Reuters', 'BBC World', 'Reuters'],
      'en',
      client,
    );

    assert.ok(capturedUrl.length > 0, 'expected generated NewsServiceClient.listSourceItems to invoke fetch');
    assert.equal(isPublicSharedRpcRequest(capturedUrl), true, `outgoing URL must satisfy canonical public cache contract: ${capturedUrl}`);
    const parsed = new URL(capturedUrl, 'https://api.worldmonitor.app');
    assert.equal(parsed.pathname, '/api/news/v1/list-source-items');
    assert.deepEqual(parsed.searchParams.getAll('editions'), ['full', 'tech']);
    assert.deepEqual(parsed.searchParams.getAll('sources'), ['BBC World', 'Reuters']);
    assert.equal(parsed.searchParams.get('public'), '1');
    assert.equal(capturedInit?.credentials, 'omit');
  });

  it('keeps the allowlist-only transport scoped to the displacement summary call', () => {
    const source = readFileSync(new URL('../src/services/displacement/index.ts', import.meta.url), 'utf8');

    assert.doesNotMatch(source, /const client = new DisplacementServiceClient[^;]+publicRpcFetch/);
    assert.match(source, /async function fetchPublicDisplacementSummary/);
    assert.match(source, /new DisplacementServiceClient[^;]+publicRpcFetch/);
  });

  it('adds the isolated public cache marker and strips credential-bearing request state', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    await publicRpcFetch('https://api.worldmonitor.app/api/news/v1/list-feed-digest?variant=full&lang=en', {
      credentials: 'include',
      headers: {
        Authorization: 'Bearer secret',
        'X-WorldMonitor-Key': 'wm_secret',
        'X-Api-Key': 'legacy-secret',
        Accept: 'application/json',
      },
    });

    const url = new URL(capturedUrl);
    assert.equal(url.searchParams.get('public'), '1');
    assert.equal(capturedInit?.credentials, 'omit');
    const headers = new Headers(capturedInit?.headers);
    assert.equal(headers.get('Authorization'), null);
    assert.equal(headers.get('X-WorldMonitor-Key'), null);
    assert.equal(headers.get('X-Api-Key'), null);
    assert.equal(headers.get('Accept'), 'application/json');
  });

  it('rejects routes outside the narrow shared-RPC allowlist before fetching', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    await assert.rejects(
      publicRpcFetch('https://api.worldmonitor.app/api/intelligence/v1/get-risk-scores'),
      /not an allowlisted public RPC/,
    );
    assert.equal(calls, 0);
  });
});
