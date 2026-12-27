// The exact path takes precedence over [rpc]. Every call makes several round
// trips to Redis and the relay, both in Virginia, so run it there. Same gateway,
// same URL; the other aviation routes keep running near the caller.
export const config = { runtime: 'edge', regions: ['iad1'] };

export { default } from './[rpc]';
