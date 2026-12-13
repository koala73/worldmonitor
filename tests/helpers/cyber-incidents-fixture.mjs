import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CYBER_INCIDENTS_KEY, prepareCyberIncidents } from '../../scripts/seed-cyber-incidents.mjs';

export const cyberIncidentsFixture = name => JSON.parse(readFileSync(new URL(`../fixtures/cyber-incidents/${name}.json`, import.meta.url), 'utf8'));

/** In-memory stand-in for the Upstash REST command endpoint. */
export function fakeRedis(initial = {}) {
  const store = new Map(Object.entries(initial).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]));
  const commands = [];
  const command = async (_url, _token, cmd) => {
    commands.push(cmd);
    if (cmd[0] === 'GET') return { result: store.get(cmd[1]) ?? null };
    if (cmd[0] === 'SMEMBERS') return { result: store.has(cmd[1]) ? JSON.parse(store.get(cmd[1])) : [] };
    if (cmd[0] === 'MGET') return { result: cmd.slice(1).map(key => store.get(key) ?? null) };
    if (cmd[0] === 'SET') {
      store.set(cmd[1], cmd[2]);
      return { result: 'OK' };
    }
    throw new Error(`unexpected command ${cmd[0]}`);
  };
  return { store, commands, command, writes: () => commands.filter(cmd => cmd[0] === 'SET') };
}

/**
 * Answers each prompt with the reply the live provider chain gave when the
 * fixture was recorded. A prompt with no recorded reply fails that call, which
 * the seeder absorbs as a partial failure, so every replay must end with
 * `assertAllMatched()`.
 */
export function recordedLlm(name) {
  const { replies } = cyberIncidentsFixture(name);
  const calls = [];
  const unmatched = [];
  const llm = async (system, user, opts) => {
    calls.push(opts);
    const sha = createHash('sha256').update(`${system}\n${user}`).digest('hex');
    const hit = replies.find(entry => entry.promptSha256 === sha);
    if (!hit) {
      unmatched.push(sha);
      throw new Error(`no recorded reply for prompt ${sha}`);
    }
    return hit.reply;
  };
  const assertAllMatched = () => assert.deepEqual(unmatched, [], 'the prompt or the fixture changed: record the live replies again');
  return { llm, calls, assertAllMatched };
}

/**
 * The snapshot the seeder builds from the two 2026-12-11 live captures, run
 * as two consecutive ticks: the news digest, then the victim-side feeds merged
 * into it. Every timestamp is moved so the capture time is `now`, which keeps
 * the incidents inside the 7-day window whenever this runs.
 */
export async function recordedCyberIncidentsSnapshot(now = Date.now()) {
  const digest = cyberIncidentsFixture('digest-2026-12-11');
  const feeds = cyberIncidentsFixture('victim-feeds-2026-12-11');
  const capturedAt = Date.parse(feeds.capturedAt);
  const digestReplies = recordedLlm('llm-replies-2026-12-11');
  const first = await prepareCyberIncidents({
    url: 'u', token: 't', command: fakeRedis(digest.digests).command, llm: digestReplies.llm, now: Date.parse(digest.capturedAt),
  });
  digestReplies.assertAllMatched();
  const feedReplies = recordedLlm('llm-replies-victim-feeds-2026-12-11');
  const { snapshot } = await prepareCyberIncidents({
    url: 'u', token: 't', now: capturedAt, llm: feedReplies.llm,
    command: fakeRedis({ ...feeds.digests, [CYBER_INCIDENTS_KEY]: { _seed: { fetchedAt: capturedAt }, data: first.snapshot } }).command,
  });
  feedReplies.assertAllMatched();
  const shift = now - capturedAt;
  return {
    ...snapshot,
    generatedAt: snapshot.generatedAt + shift,
    incidents: snapshot.incidents.map(incident => ({
      ...incident,
      firstReportedAt: incident.firstReportedAt + shift,
      lastReportedAt: incident.lastReportedAt + shift,
      sources: incident.sources.map(source => ({ ...source, publishedAt: source.publishedAt + shift })),
    })),
  };
}
