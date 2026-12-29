// The exact path takes precedence over [rpc]. Every call makes several round
// trips to Redis and the relay, both in Virginia, so run it there. Ohio is
// about 13 ms from Redis and keeps the route off a single region. Same gateway,
// same URL; the other aviation routes keep running near the caller.
export const config = { runtime: 'edge', regions: ['iad1', 'cle1'] };

export { default } from './[rpc]';
