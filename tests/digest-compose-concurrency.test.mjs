// The digest cron composed one user's brief at a time, and most of each
// compose is waiting on Redis, Convex and the LLM. It now composes a few users
// at once. This runs the real cron script against in-memory services and
// checks that nobody's brief changes and nothing shared is paid for twice.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createKeyedTurns } from '../scripts/lib/keyed-turns.mjs';

const script = fileURLToPath(new URL('../scripts/seed-digest-notifications.mjs', import.meta.url));
const stub = new URL('./helpers/digest-compose-stub.mjs', import.meta.url).href;

async function run(fixture, env = {}, expectedCode = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'digest-compose-'));
  try {
    const statsFile = join(dir, 'stats.json');
    const { code, out } = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', stub, script], {
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          STUB_STATS_FILE: statsFile,
          STUB_FIXTURE: JSON.stringify({
            now: Date.parse('2026-12-20T08:10:00Z'), frozen: true, latencyMs: { redis: 2, convex: 4, llm: 6 }, ...fixture,
          }),
          UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
          UPSTASH_REDIS_REST_TOKEN: 'test',
          CONVEX_SITE_URL: 'https://convex.invalid',
          CONVEX_NOTIFICATION_RELAY_SECRET: 'test',
          BRIEF_URL_SIGNING_SECRET: 'x'.repeat(40),
          OPENROUTER_API_KEY: 'test',
          RESEND_API_KEY: 'test',
          ...env,
        },
      });
      let text = '';
      child.stdout.on('data', (chunk) => { text += chunk; });
      child.stderr.on('data', (chunk) => { text += chunk; });
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on('error', reject);
      child.on('close', (exitCode) => { clearTimeout(timer); resolve({ code: exitCode, out: text }); });
    });
    assert.equal(code, expectedCode, out);
    const stats = JSON.parse(await readFile(statsFile, 'utf8'));
    for (const [to, sends] of Object.entries(stats.emails)) assert.equal(sends.length, 1, `${to} mailed once`);
    return { out, stats };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const USERS = [
  { id: 'user_a', tz: 'UTC', countries: ['IR'], ticker: 'AAPL', prior: 'reuse', rules: [{ variant: 'full', sensitivity: 'high', due: true, lastSentHoursAgo: 24 }] },
  { id: 'user_b', tz: 'Asia/Tokyo', tier: 2, countries: ['CN', 'TW'], ticker: 'TSM', briefLanguage: 'fr', rules: [{ variant: 'full', sensitivity: 'high', due: true, lastSentHoursAgo: 24 }] },
  { id: 'user_c', tz: 'America/New_York', countries: ['UA'], prior: 'reuse', rules: [{ variant: 'full', sensitivity: 'all', due: false, lastSentHoursAgo: 60 }] },
  { id: 'user_d', tz: 'Europe/Paris', briefLanguage: 'fr', prior: 'stale', rules: [
    { variant: 'finance', sensitivity: 'high', due: false, lastSentHoursAgo: 30 }, { variant: 'full', sensitivity: 'critical', due: true }] },
  { id: 'user_e', tz: 'Asia/Kolkata', ticker: 'INFY', briefLanguage: 'fr', rules: [{ variant: 'full', sensitivity: 'high', due: false, lastSentHoursAgo: 24 }] },
  { id: 'user_f', briefOnly: true, tz: 'UTC', prior: 'reuse', briefLanguage: 'es' },
  { id: 'user_g', briefOnly: true, tz: 'UTC', ticker: 'XOM', countries: ['GR'] },
  { id: 'user_h', briefOnly: true, tz: 'UTC', countries: ['TR', 'EG'] },
];

const sum = (counts) => Object.values(counts).reduce((a, b) => a + b, 0);
const stage = (id) => id.split(':')[0];

test('each user gets the brief and email they get when composed alone, and shared prose is paid for once', async () => {
  const [together, ...alone] = await Promise.all([run({ users: USERS }), ...USERS.map((user) => run({ users: [user] }))]);

  assert.equal(together.stats.maxComposing, 2);
  for (const [i, { id }] of USERS.entries()) {
    assert.ok(Object.keys(together.stats.briefs[id]).length >= 2, id);
    assert.deepEqual(together.stats.briefs[id], alone[i].stats.briefs[id], id);
  }
  assert.deepEqual(together.stats.emails, Object.assign({}, ...alone.map(({ stats }) => stats.emails)));
  assert.equal(Object.keys(together.stats.emails).length, 3);

  // Personal prose costs what each user costs alone. Everything else is one
  // call per distinct prompt, however many users wait for it.
  const personal = {};
  for (const { stats } of alone) {
    for (const [id, n] of Object.entries(stats.llm)) if (stage(id) === 'digest') personal[id] = (personal[id] ?? 0) + n;
  }
  for (const [id, n] of Object.entries(together.stats.llm)) assert.equal(n, personal[id] ?? 1, id);
  assert.deepEqual([...new Set(Object.keys(together.stats.llm).map(stage))].sort(), ['description', 'digest', 'public-digest', 'translate', 'why']);
});

test('a run that crosses the hour while users compose together judges everyone by its start hour', async () => {
  const now = Date.parse('2026-12-20T08:55:00Z');
  // With a brief to reuse, only a user judged due gets new prose.
  const user = (name, rule) => ({ id: `user_${name}`, tz: 'UTC', ticker: name, prior: 'reuse', rules: [{ variant: 'full', sensitivity: 'high', lastSentHoursAgo: 24, ...rule }] });
  const users = [
    user('a', { due: true }), user('b', { due: true }), user('next', { dueInHours: 1 }),
    user('c', { due: true }), user('d', { due: true }), user('e', { due: true }),
  ];
  // 09:05 from the moment the first brief is stored, with another user half done.
  const [onTime, late] = await Promise.all([
    run({ users, now }), run({ users, now, jumpMs: 10 * 60_000 }),
  ]);
  assert.equal(late.stats.maxComposing, 2);
  assert.equal(late.stats.composingAtJump.length, 1);
  const storedLate = Object.entries(late.stats.storedAt).filter(([, at]) => at >= Date.parse('2026-12-20T09:00:00Z'));
  assert.equal(storedLate.length, 5);

  // Same mail, in rule order. 09:00's user waits for a run that starts in that hour.
  const due = ['a', 'b', 'c', 'd', 'e'].map((name) => `user_${name}@example.com`);
  assert.deepEqual(Object.keys(late.stats.emails), due);
  assert.deepEqual(late.stats.emails, onTime.stats.emails);
  assert.deepEqual(late.stats.briefs, onTime.stats.briefs);
  assert.deepEqual(late.stats.llm, onTime.stats.llm);
  assert.match(late.out, /compose_success=6 compose_failed=0 deferred=0 total_users=6/);
  assert.match(late.out, /Cron run complete: 5 digest\(s\) sent/);
});

test('a user without channel ownership neither crashes the tick nor changes the user composed beside them', async () => {
  const user = (name, due) => ({ id: `user_${name}`, tz: 'UTC', ticker: name, prior: 'reuse', rules: [{ variant: 'full', sensitivity: 'high', due, lastSentHoursAgo: 24 }] });
  const quiet = [user('unowned', true), user('b', false)];
  const busy = [user('unowned', true), user('b', true), user('c', true)];
  const channels = { user_unowned: 'unowned' };
  const [quietOk, quietRun, busyOk, busyRun, outage] = await Promise.all([
    run({ users: quiet }), run({ users: quiet, channels }),
    run({ users: busy }), run({ users: busy, channels }),
    run({ users: quiet.map((u) => ({ ...u, rules: [{ ...u.rules[0], due: true }] })), channels: { ...channels, user_b: 500 } }, {}, 1),
  ]);
  for (const { stats } of [quietRun, busyRun, outage]) assert.equal(stats.maxComposing, 2);

  // Nobody else due: the tick stays green and health counts the user apart
  // from delivery failures.
  assert.deepEqual(quietRun.stats.briefs, quietOk.stats.briefs);
  assert.deepEqual(quietRun.stats.emails, {});
  assert.equal(quietRun.stats.runMeta.status, 'ok');
  assert.equal(quietRun.stats.runMeta.errorReason, undefined);
  assert.equal(quietRun.stats.runMeta.ownershipMissingRules, 1);

  // Others due: each gets the mail they would have got, and is counted once.
  assert.deepEqual(busyRun.stats.briefs, busyOk.stats.briefs);
  const { 'user_unowned@example.com': unsent, ...others } = busyOk.stats.emails;
  assert.ok(unsent);
  assert.deepEqual(busyRun.stats.emails, others);
  assert.equal(busyRun.stats.runMeta.status, 'ok');
  assert.equal(busyRun.stats.runMeta.ownershipMissingRules, 1);

  // A real failure beside it still fails a tick that sent nothing.
  assert.equal(outage.stats.runMeta.errorReason, 'send_failed:1:sent:0');
  assert.equal(outage.stats.runMeta.ownershipMissingRules, 1);
});

test('one user\'s failed store leaves the others unchanged and is counted', async () => {
  // 1 failure in 8 is over the run's failure threshold, so it exits 1 as before.
  const [ok, failed] = await Promise.all([run({ users: USERS }), run({ users: USERS, failStore: ['user_c'] }, {}, 1)]);
  const { user_c: lost, ...others } = ok.stats.briefs;
  assert.ok(lost);
  assert.deepEqual(failed.stats.briefs, others);
  assert.deepEqual(failed.stats.emails, ok.stats.emails);
  assert.equal(sum(failed.stats.llm), sum(ok.stats.llm));
  assert.match(failed.out, /compose_success=4 compose_failed=1 deferred=0 total_users=5/);
});

test('a user whose Convex calls are refused or time out gets the brief they get alone, and nobody else changes', async () => {
  const failConvex = { user_a: 429, user_c: 'timeout', user_f: 429, user_g: 'timeout' };
  const [ok, failed, ...alone] = await Promise.all([
    run({ users: USERS }), run({ users: USERS, failConvex }),
    ...USERS.map((user) => run({ users: [user], failConvex })),
  ]);
  for (const [i, { id }] of USERS.entries()) {
    assert.deepEqual(failed.stats.briefs[id], alone[i].stats.briefs[id], id);
    if (!failConvex[id]) assert.deepEqual(failed.stats.briefs[id], ok.stats.briefs[id], id);
  }
  // The failures did reach the users they were aimed at.
  assert.notDeepEqual(failed.stats.briefs.user_a, ok.stats.briefs.user_a);
  assert.notDeepEqual(failed.stats.briefs.user_g, ok.stats.briefs.user_g);
});

test('a failed shared generation is retried by the next user, not shared with everyone waiting', async () => {
  // Same pool and no prior brief: all four ask for the same shared prose at once.
  const users = ['w', 'x', 'y', 'z'].map((name) => ({ id: `user_${name}`, briefOnly: true, tz: 'UTC', ticker: name }));
  const lacks = {
    'public-digest': (data) => !data.digest.publicLead,
    description: (data) => data.stories.some((story) => !story.description.includes('under file')),
    why: (data) => data.stories.some((story) => !story.whyMatters.includes('under file')),
  };
  await Promise.all(Object.entries(lacks).map(async ([failing, lacksProse]) => {
    const { stats } = await run({ users, failLlmOnce: [failing] });
    const calls = Object.entries(stats.llm).filter(([id]) => stage(id) === failing).map(([, n]) => n).sort();
    assert.deepEqual(calls, [...Array(calls.length - 1).fill(1), 2], failing);
    const briefs = Object.values(stats.briefs).map((keys) => JSON.parse(Object.entries(keys).find(([key]) => /^brief:user_/.test(key))[1]));
    assert.equal(briefs.length, 4);
    assert.equal(briefs.filter(({ data }) => lacksProse(data)).length, 1, failing);
  }));
});

test('the default-brief pass starts no user after its deadline', async () => {
  const users = Array.from({ length: 6 }, (_, i) => ({ id: `user_${i}`, briefOnly: true, tz: 'UTC', prior: 'reuse' }));
  // The clock passes the 2 min budget when the first brief is stored. The user
  // already composing finishes; the other four wait for the next run.
  const { out, stats } = await run({ users, jumpMs: 3 * 60_000 }, { DIGEST_BRIEF_ONLY_BUDGET_MIN: '2' });
  assert.match(out, /compose_success=2 compose_failed=0 deferred=4 total_users=6/);
  assert.equal(Object.keys(stats.briefs).length, 2);
});

test('a spent localization budget still ships every brief, in English', async () => {
  const readers = (briefLanguage) => Array.from({ length: 4 }, (_, i) => ({ id: `user_${i}`, briefOnly: true, tz: 'UTC', prior: 'reuse', briefLanguage }));
  // The first French reader's translation takes the whole budget.
  const [spent, english] = await Promise.all([
    run({ users: readers('fr'), translateMs: 10_000 }, { BRIEF_L10N_PASS_BUDGET_MS: '10000' }), run({ users: readers('en') }),
  ]);
  // A French copy is stored beside the English brief. Only that reader has one;
  // the other three store exactly what an English reader does.
  const french = Object.keys(spent.stats.briefs).filter((id) => Object.keys(spent.stats.briefs[id]).some((key) => key.startsWith('brief:l10n:')));
  assert.equal(french.length, 1);
  const { [french[0]]: _, ...rest } = spent.stats.briefs;
  const { [french[0]]: __, ...restInEnglish } = english.stats.briefs;
  assert.equal(Object.keys(rest).length, 3);
  assert.deepEqual(rest, restInEnglish);
  assert.match(spent.out, /pass budget exhausted after \d+ms; skipped=3 users sent English/);
});

test('readers of different languages do not spend the same remaining budget twice', async () => {
  const users = ['fr', 'es'].map((briefLanguage) => ({ id: `user_${briefLanguage}`, briefOnly: true, tz: 'UTC', prior: 'reuse', briefLanguage }));
  // A translation starts only with 3 s of budget left. The clock is frozen except
  // that each language takes 7.5 s, so 10 s fits one reader and not the other.
  const { out, stats } = await run({ users, translateMs: 7_500 }, { BRIEF_L10N_PASS_BUDGET_MS: '10000' });
  const outcomes = [...out.matchAll(/brief l10n user=\S+ lang=\S+ outcome=(\w+)/g)].map((match) => match[1]);
  assert.deepEqual(outcomes, ['ok', 'fallback']);
  assert.equal(Object.keys(stats.briefs).length, 2);
});

test('createKeyedTurns runs one key in order, other keys freely, and survives a failure', async () => {
  const inTurn = createKeyedTurns();
  const log = [];
  let release;
  const first = inTurn('a', async () => { await new Promise((resolve) => { release = resolve; }); log.push('a1'); throw new Error('a1 failed'); });
  const second = inTurn('a', async () => { log.push('a2'); return 2; });
  await inTurn('b', async () => { log.push('b'); });
  assert.deepEqual(log, ['b']);
  release();
  await assert.rejects(first, /a1 failed/);
  assert.equal(await second, 2);
  assert.deepEqual(log, ['b', 'a1', 'a2']);
});
