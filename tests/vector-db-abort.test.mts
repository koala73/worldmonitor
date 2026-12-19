// Regression guard for vector-db transactions that abort at commit.
//
// IndexedDB fires only the transaction's `abort` event when a readwrite
// transaction fails at commit (for example QuotaExceededError or a closed
// connection). Hanging on that event leaves worker calls pending forever.

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

type Handler = null | (() => void);

type FakeTx = {
  oncomplete: Handler;
  onerror: Handler;
  onabort: Handler;
  error: DOMException | null;
  objectStore: () => {
    put: () => void;
    clear: () => void;
    index: () => { openCursor: () => { onsuccess: Handler; result: null; continue: () => void } };
  };
};

type FakeDb = {
  onclose: Handler;
  objectStoreNames: { contains: () => boolean };
  transaction: () => FakeTx;
  close: () => void;
};

const originalIndexedDB = (globalThis as { indexedDB?: unknown }).indexedDB;

function abortingTransaction(error: DOMException | null): FakeTx {
  const tx: FakeTx = {
    oncomplete: null,
    onerror: null,
    onabort: null,
    error: null,
    objectStore: () => ({
      put: () => {},
      clear: () => {},
      index: () => ({ openCursor: () => ({ onsuccess: null, result: null, continue: () => {} }) }),
    }),
  };
  setTimeout(() => {
    tx.error = error;
    tx.onabort?.();
  }, 0);
  return tx;
}

function installAbortingIndexedDB(transaction: () => FakeTx): void {
  const fakeDb: FakeDb = {
    onclose: null,
    objectStoreNames: { contains: () => true },
    transaction,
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

afterEach(() => {
  (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDB;
});

describe('vector-db transaction aborts', () => {
  it('storeVectors rejects with the transaction error when a commit abort fires only onabort', async () => {
    const quota = new DOMException('Quota exceeded', 'QuotaExceededError');
    installAbortingIndexedDB(() => abortingTransaction(quota));
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.storeVectors([{
        text: 'stored item',
        embedding: new Float32Array([1, 2, 3]),
        pubDate: 1,
        source: 'test',
        url: 'https://example.com',
      }])),
      (err: unknown) => err instanceof DOMException && err.name === 'QuotaExceededError' && err.message === 'Quota exceeded',
    );
  });

  it('storeVectors rejects with AbortError when the abort carries no transaction error', async () => {
    installAbortingIndexedDB(() => abortingTransaction(null));
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.storeVectors([{
        text: 'stored item',
        embedding: new Float32Array([1, 2, 3]),
        pubDate: 1,
        source: 'test',
        url: 'https://example.com',
      }])),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
  });

  it('resetStore rejects instead of hanging when clear aborts', async () => {
    installAbortingIndexedDB(() => abortingTransaction(null));
    const vectorDb = await freshVectorDb();
    await assert.rejects(
      settleWithin(vectorDb.resetStore()),
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError',
    );
  });
});
