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

const {
  queue = [], held = {}, rules = [], popMs = 0, sendMs = 20, firstSendMs = sendMs, pollEveryMs = 0,
  channels = 'up', lateClaim = false, claimed = {}, failedPushes = 0, pushMs = 0,
} = JSON.parse(process.env.RELAY_WORLD);

// The shutdown bounds are tens of seconds: run them, and only them, 100 times faster.
const realSetTimeout = globalThis.setTimeout;
// The longest one is the wait for the event in progress.
let deadlinePassed;
const deadline = new Promise((resolve) => { deadlinePassed = resolve; });
globalThis.setTimeout = (fn, ms, ...args) => {
  if (!(ms >= 10_000 && ms <= 60_000)) return realSetTimeout(fn, ms, ...args);
  return realSetTimeout(() => {
    fn(...args);
    if (ms >= 30_000) deadlinePassed();
  }, ms / 100);
};

// Moves the clock on at each poll, for work the relay repeats every few minutes.
const realNow = Date.now;
let skippedMs = 0;
Date.now = () => realNow() + skippedMs;

const wait = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const say = (line) => writeSync(1, `${line}\n`);
const claims = new Map(Object.entries(claimed));
let pushesToFail = failedPushes;
const sent = [];
let popped = 0;
let sends = 0;

function redis([name, key, ...args]) {
  switch (name) {
    case 'RPOP': {
      if (key !== 'wm:events:queue' || queue.length === 0) return null;
      popped += 1;
      return queue.pop();
    }
    case 'LPUSH':
      if (key === 'wm:events:queue') say('requeued');
      queue.unshift(args[0]);
      return queue.length;
    case 'GET': return key.startsWith('relay:entitlement:') ? '1' : claims.get(key) ?? null;
    case 'MGET': return [key, ...args].map((name) => claims.get(name) ?? null);
    case 'SET':
      if (args.includes('NX') && claims.has(key)) return null;
      claims.set(key, args[0]);
      return 'OK';
    case 'RPUSH': return (held[key] ??= []).push(args[0]);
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
    sends += 1;
    await wait(sends === 1 ? firstSendMs : sendMs);
    sent.push(chatId);
    return Response.json({ ok: true, result: { message_id: 1 } });
  }
  if (url.hostname === 'redis.test') {
    const body = init?.body ? JSON.parse(init.body) : url.pathname.slice(1).split('/').map(decodeURIComponent);
    if (Array.isArray(body[0])) return Response.json(body.map((command) => ({ result: redis(command) })));
    // Answered just after the deadline, with an error.
    if (lateClaim && body[0] === 'SET' && body.includes('NX')) {
      say('claiming');
      await deadline;
      await wait(20);
      return new Response('down', { status: 500 });
    }
    if (body[0] === 'LPUSH' && pushesToFail-- > 0) return new Response('down', { status: 503 });
    const result = redis(body);
    if (body[0] === 'RPOP' && result) {
      say('popped');
      await wait(popMs);
    }
    if (body[0] === 'LPUSH') await wait(pushMs);
    if (body[0] === 'LPUSH' && channels.startsWith('late')) await wait(100);
    if (body[0] === 'RPOP' && !result) {
      say('idle');
      skippedMs += pollEveryMs;
    }
    return Response.json({ result });
  }
  if (url.pathname === '/relay/enabled-rules') return Response.json(rules);
  if (url.pathname === '/relay/channels') {
    const { userId } = JSON.parse(init.body);
    if (channels !== 'up') say('reading channels');
    if (channels.startsWith('late')) {
      await deadline;
      await wait(20);
    }
    if (channels.endsWith('down')) return new Response('down', { status: 500 });
    return Response.json([{ channelType: 'telegram', verified: true, telegramOwnership: 'verified_callback', chatId: userId }]);
  }
  return Response.json({ ok: true });
};

process.on('exit', () => {
  const claimed = [...claims.keys()].filter((key) => key.startsWith('wm:notif:dedup:')).length;
  say(`summary ${JSON.stringify({ sent, claimed, popped, queue, held })}`);
});
