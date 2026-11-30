import { register } from 'node:module';

// nonRetryable: withRetry and the seeders' own retry loops rethrow it at once
// instead of sleeping through backoff on a fetch that can never succeed.
globalThis.fetch = () => Promise.reject(Object.assign(new Error('runseed-probe: network disabled'), { nonRetryable: true }));
register('./hooks.mjs', import.meta.url);
