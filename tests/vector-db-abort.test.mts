// Regression guard for vector-db transactions that abort at commit.
//
// IndexedDB fires only the transaction's `abort` event when a readwrite
// transaction fails at commit (for example QuotaExceededError or a closed
// connection). Hanging on that event leaves worker calls pending forever.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

type Handler = null | (() => void);

type FakeRequest = {
  result?: number;
  error?: unknown;
  onsuccess: Handler;
  onerror: Handler;
};

type FakeCursor = {
  result: null;
  onsuccess: Handler;
  onerror: Handler;
  continue: () => void;
};

type FakeTx = {
  oncomplete: Handler;
  onerror: Handler;
  onabort: Handler;
  error: DOMException | null;
  objectStore: () => {
    put: () => void;
    clear: () => void;
    count: () => FakeRequest;
    index: () => { openCursor: () => FakeCursor };
    openCursor: () => FakeCursor;
  };
};

type FakeDb = {
  onclose: Handler;
  objectStoreNames: { contains: () => boolean };
  transaction: () => FakeTx;
  close: () => void;
};

type Behavior =
  | { kind: 'abort'; error?: DOMException | null }
  | { kind: 'complete' }
  | { kind: 'count'; value: number };

const originalIndexedDB = (globalThis as { indexedDB?: unknown }).indexedDB;

function createCursor(): FakeCursor {
  return { result: null, onsuccess: null, onerror: null, continue: () => {} };
}

function scriptedTransaction(behavior: Behavior): FakeTx {
  const tx: FakeTx = {
    oncomplete: null,
    onerror: null,
    onabort: null,
    error: null,
    objectStore: () => ({
      put: () => {},
      clear: () => {},
      count: () => {
        const request: FakeRequest = {
          result: behavior.kind === 'count' ? behavior.value : 0,
          onsuccess: null,
          onerror: null,
        };
        if (behavior.kind === 'count') setTimeout(() => request.onsuccess?.(), 0);
        return request;
      },
      index: () => ({ openCursor: createCursor }),
      openCursor: createCursor,
    }),
  };
  if (behavior.kind === 'abort') {
    setTimeout(() => {
      tx.error = behavior.error ?? null;
      tx.onabort?.();
    }, 0);
  } else if (behavior.kind === 'complete') {
    setTimeout(() => tx.oncomplete?.(), 0);
  }
  return tx;
}

function installScriptedIndexedDB(transactions: Behavior[]): void {
  const remaining = [...transactions];
  const fakeDb: FakeDb = {
    onclose: null,
    objectStoreNames: { contains: () => true },
    transaction: () => scriptedTransaction(remaining.shift() ?? { kind: 'abort' }),
    close: () => {},
  };
  (globalThis as { indexedDB?: unknown }).indexedDB = {
    open: () => {
      const request: { result?: unknown; error?: unknown; onsuccess: Handler; onerror: Handler; onupgradeneeded: Handler } = {
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        request.result = fakeDb;
        request.onsuccess?.();
      });
      return request;
    },
  };
}

async function freshVectorDb() {
  return import(`../src/workers/vector-db.ts?case=${Math.random()}`);
}

function settleWithin<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for transaction to settle')), ms)),
  ]);
}

const storedEntry = {
  text: 'stored item',
  embedding: new Float32Array([1, 2, 3]),
  pubDate: 1,
  source: 'test',
  url: 'https://example.com',
};

afterEach(() => {
  (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
});

describe('vector-db transaction aborts', () => {
  it('storeVectors rejects with the transaction error when a commit abort fires only onabort', async () => {
    const quota = new DOMException('Quota exceeded', 'QuotaExceededError');
    installScriptedIndexedDB([{ kind: 'abort', error: quota }]);
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.storeVectors([storedEntry])),
      (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError' && err.message === 'Quota exceeded',
    );
  });

  it('storeVectors rejects with AbortError when the abort carries no transaction error', async () => {
    installScriptedIndexedDB([{ kind: 'abort', error: null }]);
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.storeVectors([storedEntry])),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
  });

  it('storeVectors rejects when the trim transaction aborts after a successful write', async () => {
    const quota = new DOMException('Quota exceeded while trimming', 'QuotaExceededError');
    installScriptedIndexedDB([
      { kind: 'complete' },
      { kind: 'count', value: 5001 },
      { kind: 'abort', error: quota },
    ]);
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.storeVectors([storedEntry])),
      (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError',
    );
  });

  it('searchVectors rejects when the search transaction aborts', async () => {
    installScriptedIndexedDB([{ kind: 'abort', error: null }]);
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.searchVectors([new Float32Array([1, 2, 3])], 1, 0, () => 1)),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
  });

  it('resetStore rejects instead of hanging when clear aborts', async () => {
    installScriptedIndexedDB([{ kind: 'abort', error: null }]);
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.resetStore()),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
  });
});
