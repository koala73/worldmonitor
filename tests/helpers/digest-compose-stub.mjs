// Preload (`node --import`) for running scripts/seed-digest-notifications.mjs
// against an in-memory Redis, Convex relay and OpenRouter. STUB_FIXTURE is JSON:
//   users: [{ id, briefOnly?, rules?: [{ variant, sensitivity, due, dueInHours?, lastSentHoursAgo? }],
//             tz, tier, countries, beats, ticker, briefLanguage, prior: 'reuse' | 'stale' }]
//   latencyMs: { redis, convex, llm }  mean wait; each request gets 0.5x to 1.5x of it
//   now: epoch ms; frozen: true pins the clock there; clockSpeed runs it faster
//   jumpMs: moves the clock by this much once, when the first brief is stored
//   translateMs: moves the clock by this much once per language translated, as its calls run together
//   failStore: [userId]   failLlmOnce: [stage]
//   failConvex: { userId: 429 | 'timeout' }  for that user's preferences and follows
//   channels: { userId: 'unowned' | 500 }  a channel without ownership proof, or a failed lookup
// Writes the counters and every stored brief to STUB_STATS_FILE on exit.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import Module from 'node:module';

const F = JSON.parse(process.env.STUB_FIXTURE);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const stats = { llm: {}, convex: {}, redis: 0, emails: {}, briefs: {}, storedAt: {}, runMeta: null, passMs: [], maxLlm: 0, maxComposing: 0 };

const RealDate = Date;
const realStart = RealDate.now();
let jumpedMs = 0;
const nowMs = () => (F.frozen ? F.now : F.now + (RealDate.now() - realStart) * (F.clockSpeed ?? 1)) + jumpedMs;
globalThis.Date = class extends RealDate {
  constructor(...args) { if (args.length > 0) super(...args); else super(nowMs()); }
  static now() { return nowMs(); }
};

// scripts/package.json dependencies are not installed in the unit shards.
const load = Module._load;
Module._load = function (request, ...rest) {
  if (request !== 'resend') return load.call(this, request, ...rest);
  return { Resend: class {
    emails = { send: async ({ to, subject, html, text }) => {
      (stats.emails[to] ??= []).push(sha(JSON.stringify([subject, html, text])));
      return { data: { id: 'sent' } };
    } };
  } };
};

const HOUR = 3_600_000;
const users = new Map(F.users.map((user) => [user.id, user]));
const PLACES = ['Iran', 'Israel', 'Russia', 'Ukraine', 'China', 'Taiwan', 'Turkey', 'Greece', 'Sudan', 'Egypt'];
const EVENTS = ['missile strike', 'port blockade', 'cyber attack', 'troop buildup', 'oil sanctions', 'drone raid', 'border clash'];
const stories = new Map();
for (const variant of ['full', 'finance']) {
  for (let i = 0; i < 70; i++) {
    const seen = F.now - 600_000 - i * 1.9 * HOUR;
    stories.set(sha(`${variant}${i}`), {
      variant, seen,
      track: {
        title: `${PLACES[i % 10]} reports ${EVENTS[i % 7]} near ${PLACES[(i * 3 + 1) % 10]}`,
        severity: ['critical', 'high', 'medium'][i % 3], publishedAt: String(seen), link: `https://example.com/${variant}/${i}`,
        description: `Officials in ${PLACES[i % 10]} described the ${EVENTS[i % 7]} and asked for calm.`,
        mentionCount: '4', firstSeen: String(seen - HOUR), lastSeen: String(F.now - 60_000), currentScore: String(95 - i),
        category: i % 2 ? 'conflict' : 'economy', isOpinion: '0', isFeelGood: '0', isEphemeralLiveCoverage: '0',
      },
    });
  }
}

const store = new Map();
for (const user of F.users) {
  for (const rule of user.rules ?? []) {
    if (rule.lastSentHoursAgo) {
      store.set(`digest:last-sent:v1:${user.id}:${rule.variant}`, JSON.stringify({ sentAt: F.now - rule.lastSentHoursAgo * HOUR }));
    }
  }
  if (!user.prior) continue;
  const synthesizedAt = F.now - (user.prior === 'reuse' ? 1 : 9) * HOUR;
  store.set(`brief:latest:${user.id}`, JSON.stringify({ issueSlot: 'prior', synthesizedAt, composedAt: synthesizedAt }));
  store.set(`brief:${user.id}:prior`, JSON.stringify({ issuedAt: synthesizedAt, data: { digest: {
    lead: `Iran, Israel, Russia and Ukraine lead the earlier brief written for ${user.id}.`,
    threads: [{ tag: 'Security', teaser: 'Iran and Israel traded warnings.' }], signals: [`Watch Iran for ${user.id}`],
    publicLead: 'Iran, Israel, Russia and Ukraine lead the earlier public brief today.',
    publicThreads: [{ tag: 'Security', teaser: 'Iran and Israel traded warnings.' }], publicSignals: ['Watch Iran'],
  } } }));
}

// Users between their language lookup (early in a compose) and their stored brief.
const composing = new Set();
let passStart = null;

function redis([name, key, ...args]) {
  const command = name.toUpperCase();
  stats.redis++;
  if (command === 'GET') return store.get(key) ?? null;
  if (command === 'MGET') return [key, ...args].map((k) => store.get(k) ?? null);
  if (command === 'DEL') return store.delete(key) ? 1 : 0;
  if (command === 'SMEMBERS') return [`Wire ${parseInt(sha(key).slice(0, 2), 16) % 9}`, `Post ${parseInt(sha(key).slice(2, 4), 16) % 9}`];
  if (command === 'EVAL') return 1;
  if (command === 'HMGET') return args.map((field) => stories.get(key.split(':').pop())?.track[field] ?? null);
  if (command === 'ZRANGEBYSCORE') {
    if (!key.startsWith('digest:accumulator:')) return [];
    const variant = key.split(':')[3];
    return [...stories].filter(([, s]) => s.variant === variant && s.seen >= Number(args[0]) && s.seen <= Number(args[1]))
      .flatMap(([hash, s]) => [hash, String(s.seen)]);
  }
  if (command === 'SETEX') {
    const userId = /^brief:(?:l10n:|latest:)?(user_[^:]+)/.exec(key)?.[1];
    if (userId && F.failStore?.includes(userId)) throw new Error('OOM');
    if (key.startsWith('brief:latest:')) {
      composing.delete(userId);
      stats.storedAt[userId] = nowMs();
      if (F.jumpMs && !jumpedMs) {
        jumpedMs = F.jumpMs;
        stats.composingAtJump = [...composing];
      }
    }
    if (userId) (stats.briefs[userId] ??= {})[key] = args[1];
    store.set(key, args[1]);
    return 'OK';
  }
  if (command === 'SET') {
    store.set(key, args[0]);
    if (key.startsWith('seed-meta:') && key.includes('digest')) stats.runMeta = JSON.parse(args[0]);
  }
  return 'OK';
}

const STAGES = [['chief editor', 'digest'], ['professional news translator', 'translate'], ['describes the development', 'description']];
const failOnce = new Set(F.failLlmOnce ?? []);
function chat({ messages: [{ content: system }, { content: user }] }) {
  let stage = STAGES.find(([marker]) => system.includes(marker))?.[1] ?? 'why';
  if (stage === 'digest' && !user.includes('Open the lead with')) stage = 'public-digest';
  const id = `${stage}:${sha(system + user).slice(0, 12)}`;
  stats.llm[id] = (stats.llm[id] ?? 0) + 1;
  if (failOnce.delete(stage)) return null;
  const token = id.split(':')[1];
  if (stage === 'translate') {
    return JSON.stringify(JSON.parse(user.slice(user.indexOf('['), user.lastIndexOf(']') + 1))
      .map((item) => ({ id: item.id, text: `FR ${item.text.replace(/\b(the|and|with|that|this|from|after|for|in|of)\b/gi, 'le')}` })));
  }
  if (stage === 'description') return `Officials confirmed the development and opened a review under file ${token} on the same day.`;
  if (stage === 'why') return `The development raises costs for shippers and tests regional alliances under file ${token} this week.`;
  const headlines = [...user.matchAll(/^\d+\. \[h:(\w+)\] \[\w+\] (.*?) — /gm)];
  const greeting = /Open the lead with: "(.*?)"/.exec(user)?.[1] ?? '';
  return JSON.stringify({
    lead: `${greeting} ${headlines[0][2]}. ${headlines[1]?.[2] ?? headlines[0][2]}.`.trim(),
    threads: [{ tag: 'Security', teaser: `${headlines[0][2]}.` }],
    signals: [`Watch file ${token}`],
    rankedStoryHashes: headlines.map((h) => h[1]).reverse(),
  });
}

function localHour(tz) {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(new RealDate(F.now))) % 24;
}
function convex(path, body) {
  if (path === '/relay/digest-rules') {
    return F.users.flatMap((user) => (user.rules ?? []).map((rule) => ({
      userId: user.id, variant: rule.variant, enabled: true, digestMode: 'daily', channels: ['email'], aiDigestEnabled: true,
      sensitivity: rule.sensitivity, digestTimezone: user.tz, digestHour: (localHour(user.tz) + (rule.due ? 0 : rule.dueInHours ?? 5)) % 24,
      updatedAt: 1,
    })));
  }
  if (path === '/relay/brief-only-users') return F.users.filter((user) => user.briefOnly).map((user) => user.id);
  if (path === '/relay/brief-l10n-config') return { enabled: true, langs: ['fr', 'es', 'de'] };
  const user = users.get(body?.userId);
  if (path === '/relay/entitlement') return { tier: user.tier ?? 1 };
  if (path === '/relay/followed-countries') return { countries: user.countries ?? [] };
  if (path === '/relay/followed-beats') return { beats: user.beats ?? [] };
  if (path === '/relay/ai-routing-policy') return { policy: null };
  if (path === '/relay/channels') {
    const proof = F.channels?.[user.id] === 'unowned' ? { ownershipMissing: true } : { emailOwnership: 'verified_account' };
    return [{ userId: user.id, channelType: 'email', email: `${user.id}@example.com`, verified: true, ...proof }];
  }
  if (path === '/relay/user-preferences') {
    const data = user.ticker ? { 'wm-market-watchlist-v1': [{ symbol: user.ticker }] } : null;
    return body.includeBriefLanguage ? { data, briefLanguage: user.briefLanguage ?? 'en' } : data;
  }
  return {};
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const cell = (command) => { try { return { result: redis(command) }; } catch (err) { return { error: err.message }; } };
const wait = (kind, seed) => new Promise((resolve) => {
  setTimeout(resolve, (F.latencyMs?.[kind] ?? 0) * (0.5 + parseInt(sha(seed).slice(0, 4), 16) / 65_536));
});
let llmInFlight = 0;
const translated = new Set();
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  const text = init.body ? String(init.body) : '';
  if (url.hostname === 'redis.invalid') {
    await wait('redis', url.pathname + text);
    if (url.pathname === '/pipeline' || url.pathname === '/multi-exec') return json(JSON.parse(text).map(cell));
    return json(cell(url.pathname.slice(1).split('/').map(decodeURIComponent)));
  }
  if (url.hostname === 'convex.invalid') {
    const body = text ? JSON.parse(text) : null;
    if (url.pathname === '/relay/user-preferences') {
      passStart ??= RealDate.now();
      stats.maxComposing = Math.max(stats.maxComposing, composing.add(body.userId).size);
    }
    stats.convex[url.pathname] = (stats.convex[url.pathname] ?? 0) + 1;
    await wait('convex', url.pathname + text);
    const failure = /preferences|followed/.test(url.pathname) && F.failConvex?.[body?.userId];
    if (url.pathname === '/relay/channels' && F.channels?.[body.userId] === 500) return json({ error: 'failed' }, 500);
    if (failure === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    if (failure) return json({ error: 'rate limited' }, failure);
    return json(convex(url.pathname, body));
  }
  if (url.pathname.endsWith('/embeddings')) {
    await wait('llm', text);
    return json({ data: [].concat(JSON.parse(text).input).map((title, index) => {
      const seed = sha(title);
      return { index, embedding: Array.from({ length: 512 }, (_, j) => Math.sin(parseInt(seed.slice(j % 60, (j % 60) + 4), 16) * (j + 1))) };
    }) });
  }
  if (url.pathname.endsWith('/chat/completions')) {
    stats.maxLlm = Math.max(stats.maxLlm, ++llmInFlight);
    const content = chat(JSON.parse(text));
    await wait('llm', text);
    llmInFlight--;
    const system = JSON.parse(text).messages[0].content;
    if (F.translateMs && system.includes('professional news translator') && !translated.has(system)) {
      translated.add(system);
      jumpedMs += F.translateMs;
    }
    if (content === null) return json({ error: 'overloaded' }, 429);
    return json({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: {} });
  }
  return json({}, 404);
};

// Wall time of each compose pass, first language lookup to summary line.
const log = console.log;
console.log = (...args) => {
  if (passStart !== null && /brief: compose_success=/.test(String(args[0]))) {
    stats.passMs.push(RealDate.now() - passStart);
    passStart = null;
  }
  log(...args);
};
process.on('exit', () => writeFileSync(process.env.STUB_STATS_FILE, JSON.stringify(stats)));
