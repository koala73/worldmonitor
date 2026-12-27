// Preload for `node -r <this> scripts/notification-relay.cjs`: the real poll loop
// and SIGTERM handler against an in-memory Redis, Convex and Telegram. Prints one
// line per fact and a JSON summary when the process exits.
const { writeSync } = require('node:fs');
const Module = require('node:module');

// Installed only for the Railway service, not at the repository root.
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'resend' ? { Resend: class {} } : load.call(this, request, ...rest);
};

const { queue = [], held = {}, rules = [], popMs = 0, sendMs = 20, brokenClaims = false } = JSON.parse(process.env.RELAY_WORLD);

// The shutdown bounds are tens of seconds: run them, and only them, 100 times faster.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms >= 10_000 && ms <= 60_000 ? ms / 100 : ms, ...args);

const wait = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const say = (line) => writeSync(1, `${line}\n`);
const claims = new Map();
const sent = [];
let popped = 0;

function redis([name, key, ...args]) {
  switch (name) {
    case 'RPOP': {
      if (key !== 'wm:events:queue' || queue.length === 0) return null;
      popped += 1;
      return queue.pop();
    }
    case 'LPUSH': queue.unshift(args[0]); return queue.length;
    case 'GET': return key.startsWith('relay:entitlement:') ? '1' : claims.get(key) ?? null;
    case 'MGET': return [key, ...args].map((name) => claims.get(name) ?? null);
    case 'SET':
      if (args.includes('NX') && claims.has(key)) return null;
      claims.set(key, args[0]);
      return 'OK';
    case 'LLEN': return held[key]?.length ?? 0;
    case 'LRANGE': return held[key] ?? [];
    case 'LREM': {
      const at = held[key].indexOf(args[1]);
      if (at < 0) return 0;
      held[key].splice(at, 1);
      return 1;
    }
    default: return null;
  }
}

globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === 'api.telegram.org') {
    const chatId = JSON.parse(init.body).chat_id;
    say(`sending ${chatId}`);
    await wait(sendMs);
    sent.push(chatId);
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  if (url.hostname === 'redis.test') {
    const body = init?.body ? JSON.parse(init.body) : url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (Array.isArray(body[0])) return Response.json(body.map((command) => ({ result: redis(command) })));
    if (brokenClaims && body[0] === 'SET' && body.includes('NX')) return new Response('down', { status: 500 });
    const result = redis(body);
    if (body[0] === 'RPOP' && result) {
      say('popped');
      await wait(popMs);
    }
    if (body[0] === 'RPOP' && !result) say('idle');
    return Response.json({ result });
  }
  if (url.pathname === '/relay/enabled-rules') return Response.json(rules);
  if (url.pathname === '/relay/channels') {
    const { userId } = JSON.parse(init.body);
    return Response.json([{ channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: userId }]);
  }
  return Response.json({ ok: true });
};

process.on('exit', () => {
  const claimed = [...claims.keys()].filter((key) => key.startsWith('wm:notif:dedup:')).length;
  say(`summary ${JSON.stringify({ sent, claimed, popped, queue, held })}`);
});
