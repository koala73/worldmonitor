import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  NGA_BROADCAST_WARN_URL,
  NGA_DAILY_MEMO_MAX_AGE_MS,
  NGA_DAILY_MEMO_URLS,
  fetchNgaBroadcastWarnings,
  fetchNgaWarningEvidence,
  ngaWarningSetTtlSeconds,
  parseNgaDailyMemo,
} from '../server/_shared/nga-broadcast-warnings.ts';
import { processNgaSignals } from '../server/worldmonitor/infrastructure/v1/get-cable-health.ts';

// Memoranda are "IN FORCE AS OF 061440Z NOV 26".
const AS_OF = Date.UTC(2026, 10, 6, 14, 40);
const NOW = AS_OF + 6 * 60 * 60 * 1000;

const MEMO_FIXTURES: Record<string, string> = Object.fromEntries(NGA_DAILY_MEMO_URLS.map((url) => {
  const file = url.slice(url.lastIndexOf('/') + 1);
  return [url, readFileSync(new URL(`./fixtures/nga-daily-memos/${file}`, import.meta.url), 'utf8')];
}));

const MAINTENANCE_PAGE = '<html><body>MSI IS CURRENTLY UNDER MAINTENANCE</body></html>';

function maintenanceFetch(overrides: Record<string, Response | (() => Response)> = {}) {
  const requested: string[] = [];
  const fetchImpl = async (url: string): Promise<Response> => {
    requested.push(url);
    const override = overrides[url];
    if (override) return typeof override === 'function' ? override() : override;
    if (url === NGA_BROADCAST_WARN_URL) return new Response(MAINTENANCE_PAGE, { status: 503 });
    const memo = MEMO_FIXTURES[url];
    if (memo !== undefined) return new Response(memo);
    throw new Error(`unexpected fetch: ${url}`);
  };
  return { requested, fetchImpl };
}

describe('NGA daily memo fallback', () => {
  it('parses dated and undated memo warnings into broadcast-warn records', () => {
    const pac = parseNgaDailyMemo(MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[3]!]!, 'P', 'HYDROPAC', NOW);
    assert.ok(pac);
    assert.deepEqual(pac.map((w) => [w.msgNumber, w.msgYear, w.subregion, w.issueDate]), [
      [3229, 2026, '', '061306Z NOV 2026'],
      [3228, 2026, '', '061224Z NOV 2026'],
      [3155, 2026, '', '300251Z OCT 2026'],
      [311, 2024, '62', '251548Z JAN 2024'],
    ]);
    const hormuz = pac.find((w) => w.msgNumber === 3155)!;
    assert.equal(hormuz.navArea, 'P');
    assert.match(hormuz.text, /^STRAIT OF HORMUZ\.\nOMAN\.\nM\/V RITI SUFFERED A SECURITY INCIDENT/);

    const iv = parseNgaDailyMemo(MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[0]!]!, '4', 'NAVAREA IV', NOW);
    assert.deepEqual(iv?.map((w) => [w.msgNumber, w.subregion, w.issueDate]), [
      [1070, '', '052129Z NOV 2026'],
      // Legacy MSGID/RMKS notices carry no date-time group.
      [227, '25', ''],
    ]);
    assert.match(iv![1]!.text, /^WESTERN NORTH ATLANTIC\.\nDOMINICAN REPUBLIC\./);
  });

  it('rejects a memo for another area, a stale memo, and a non-memo body', () => {
    const pac = MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[3]!]!;
    assert.equal(parseNgaDailyMemo(pac, 'A', 'HYDROLANT', NOW), null);
    assert.equal(parseNgaDailyMemo(pac, 'P', 'HYDROPAC', AS_OF + 5 * 24 * 60 * 60 * 1000), null);
    assert.equal(parseNgaDailyMemo(MAINTENANCE_PAGE, 'P', 'HYDROPAC', NOW), null);
  });

  it('reads a header that omits the year, as NGA has published since 2026-11-10', () => {
    const yearless = (text: string) => text.replace(/(IN FORCE AS OF \d{6}Z [A-Z]{3}) \d{2}\./, '$1.');
    for (const [index, [navArea, authority]] of [['4', 'NAVAREA IV'], ['12', 'NAVAREA XII'], ['A', 'HYDROLANT'], ['P', 'HYDROPAC'], ['C', 'HYDROARC']].entries()) {
      const memo = MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[index]!]!;
      assert.match(yearless(memo), /IN FORCE AS OF 061440Z NOV\.\n/);
      assert.deepEqual(parseNgaDailyMemo(yearless(memo), navArea!, authority!, NOW), parseNgaDailyMemo(memo, navArea!, authority!, NOW), authority);
    }
    const pac = yearless(MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[3]!]!);
    assert.equal(parseNgaDailyMemo(pac, 'P', 'HYDROPAC', AS_OF + 5 * 24 * 60 * 60 * 1000), null, 'stale yearless memo');

    const newYearEve = pac.replace('061440Z NOV.', '311440Z DEC.');
    assert.ok(parseNgaDailyMemo(newYearEve, 'P', 'HYDROPAC', Date.UTC(2027, 0, 1, 6)), 'Dec 31 memo read on Jan 1 belongs to the previous year');
    assert.equal(parseNgaDailyMemo(newYearEve, 'P', 'HYDROPAC', Date.UTC(2026, 11, 20)), null, 'a yearless date in the future is not this year');
    const newYearMidnight = pac.replace('061440Z NOV.', '010000Z JAN.');
    assert.ok(parseNgaDailyMemo(newYearMidnight, 'P', 'HYDROPAC', Date.UTC(2026, 11, 31, 23, 30)), 'Jan 1 memo seen within the clock-skew hour before midnight is next year');
  });

  it('skips the area\'s own in-force summary notice, which carries no warning number', () => {
    // NAVAREA IV began listing its in-force summary as a block of its own on
    // 2026-11-09 (Sentry WORLDMONITOR-1C4): a date-time group, the bare
    // authority, then the list of warning numbers. It is an index of the
    // warnings already in the memo, not a hazard.
    const iv = MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[0]!]!;
    const summary = [
      '061615Z NOV 26',
      'NAVAREA IV',
      '1. NAVAREA IV WARNINGS IN FORCE AS OF 061615Z NOV. ',
      '   ALL THE INFORCE WARNINGS ARE LISTED HERE.',
      '   1070/2026, 227/2025.',
      '2. CANCEL NAVAREA IV 1060/26.',
    ].join('\n');
    const withSummary = iv.replace('052129Z NOV 26\n', `${summary}\n\n052129Z NOV 26\n`);
    assert.notEqual(withSummary, iv);
    const parsed = parseNgaDailyMemo(withSummary, '4', 'NAVAREA IV', NOW);
    assert.deepEqual(parsed?.map((w) => [w.msgNumber, w.subregion]), [[1070, ''], [227, '25']]);

    // Only that exact notice is skipped: a bare-authority block saying anything
    // else is still a format change, and another area's summary is not ours.
    const unknownBare = withSummary.replace('WARNINGS IN FORCE AS OF 061615Z NOV.', 'NEW FORMAT NOTICE.');
    assert.equal(parseNgaDailyMemo(unknownBare, '4', 'NAVAREA IV', NOW), null);
    const otherArea = withSummary.replace('1. NAVAREA IV WARNINGS IN FORCE', '1. HYDROLANT WARNINGS IN FORCE');
    assert.equal(parseNgaDailyMemo(otherArea, '4', 'NAVAREA IV', NOW), null);
    // Without the blank line after it, the next warning joins the summary
    // block; skipping that block would return a short list as complete.
    const unseparated = iv.replace('052129Z NOV 26\n', `${summary}\n052129Z NOV 26\n`);
    assert.equal(parseNgaDailyMemo(unseparated, '4', 'NAVAREA IV', NOW), null);
    // The same holds for a following notice with no warning id of its own.
    const unseparatedBare = iv.replace('052129Z NOV 26\n', `${summary}\n061700Z NOV 26\nNAVAREA IV\n1. NOTICE.\n\n052129Z NOV 26\n`);
    assert.equal(parseNgaDailyMemo(unseparatedBare, '4', 'NAVAREA IV', NOW), null);
    // Undated notices with no date-time group: another area's warning id,
    // another area's bare authority, and a legacy MSGID preamble.
    for (const joined of [
      'HYDROLANT 123/26.\nNORTH ATLANTIC.',
      'HYDROLANT\n1. NOTICE.',
      'MSGID/GENADMIN/NGA NAVSAFETY WASHINGTON DC//\nRMKS/\nNAVAREA IV 228/22(25).',
    ]) {
      const memo = iv.replace('052129Z NOV 26\n', `${summary}\n${joined}\n\n052129Z NOV 26\n`);
      assert.equal(parseNgaDailyMemo(memo, '4', 'NAVAREA IV', NOW), null, joined);
    }
  });

  it('rejects a memo with an unrecognized block or no warnings instead of reading it as quiet', () => {
    const pac = MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[3]!]!;
    const reformatted = pac.replace('HYDROPAC 3229/26', 'HYDROPAC WARNING 3229-26');
    assert.equal(parseNgaDailyMemo(reformatted, 'P', 'HYDROPAC', NOW), null);
    const headerOnly = pac.slice(0, pac.indexOf('061306Z NOV 26'));
    assert.equal(parseNgaDailyMemo(headerOnly, 'P', 'HYDROPAC', NOW), null);
  });

  it('keeps time for the memoranda when the API hangs, within one total budget', async () => {
    const { fetchImpl: memoFetch } = maintenanceFetch();
    const fetchImpl = (url: string, init?: RequestInit): Promise<Response> => url === NGA_BROADCAST_WARN_URL
      ? new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
      : memoFetch(url);
    const started = performance.now();
    const set = await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 400, fetchImpl, nowMs: NOW });
    const elapsed = performance.now() - started;
    assert.equal(set?.warnings.length, 9);
    assert.ok(elapsed >= 180 && elapsed < 400, `elapsed ${elapsed}`);
  });

  it('serves the memoranda when the broadcast-warn API is in maintenance', async () => {
    const { requested, fetchImpl } = maintenanceFetch();
    const set = await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW });
    assert.ok(set);
    const { warnings } = set;
    assert.deepEqual(requested, [NGA_BROADCAST_WARN_URL, ...NGA_DAILY_MEMO_URLS]);
    assert.deepEqual(
      [...new Set(warnings.map((w) => w.navArea))],
      ['4', '12', 'A', 'P', 'C'],
    );
    assert.equal(warnings.length, 9);
    assert.equal(set.expiresAtMs, AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS, 'the set expires with its memoranda');
  });

  it('expires a memo set with its oldest memorandum, wherever that memo sits', async () => {
    const lan = NGA_DAILY_MEMO_URLS[2]!;
    const older = MEMO_FIXTURES[lan]!.replace('IN FORCE AS OF 061440Z NOV 26.', 'IN FORCE AS OF 051440Z NOV 26.');
    const newer = MEMO_FIXTURES[NGA_DAILY_MEMO_URLS[4]!]!.replace('IN FORCE AS OF 061440Z NOV 26.', 'IN FORCE AS OF 061500Z NOV 26.');
    const { fetchImpl } = maintenanceFetch({
      [lan]: () => new Response(older),
      [NGA_DAILY_MEMO_URLS[4]!]: () => new Response(newer),
    });
    const set = await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW });
    assert.equal(set?.expiresAtMs, AS_OF - 24 * 60 * 60 * 1000 + NGA_DAILY_MEMO_MAX_AGE_MS);
  });

  it('caps a memo set\'s cache lifetime at its memoranda\'s expiry', () => {
    const memoSet = { warnings: [], expiresAtMs: AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS };
    assert.equal(ngaWarningSetTtlSeconds(memoSet, 86400, NOW), 86400);
    assert.equal(ngaWarningSetTtlSeconds(memoSet, 86400, AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS - 90_000), 90);
    assert.equal(ngaWarningSetTtlSeconds(memoSet, 86400, AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS + 1), 1);
    assert.equal(ngaWarningSetTtlSeconds({ warnings: [], expiresAtMs: null }, 3600, NOW), 3600);
  });

  it('feeds memo cable notices into cable-health signals', async () => {
    const { fetchImpl } = maintenanceFetch();
    const set = await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW });
    const signals = processNgaSignals(set!.warnings, NOW);
    assert.ok(signals.length > 0);
    assert.ok(signals.every((s) => s.evidence.every((e) => e.source === 'NGA')));
  });

  it('keeps usable areas and their individual clocks when siblings fail, without a global set', async () => {
    const [iv, xii, lan, pac] = NGA_DAILY_MEMO_URLS;
    const { fetchImpl } = maintenanceFetch({
      [iv!]: () => { throw new Error('offline'); },
      [xii!]: () => new Response('invalid'),
      [lan!]: () => new Response(MEMO_FIXTURES[lan!]!.replace('061440Z NOV 26.', '011440Z NOV 26.')),
      [pac!]: () => new Response(MEMO_FIXTURES[pac!]!.replace('061440Z NOV 26.', '051440Z NOV 26.')),
    });
    const options = { userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW };
    const result = await fetchNgaWarningEvidence(options);
    assert.equal(result.coverage, 'partial');
    assert.equal(result.source, 'daily-memo');
    assert.equal('set' in result, false);
    assert.deepEqual(result.missingAreas, ['4', '12', 'A']);
    assert.deepEqual(result.areas.map(a => [a.authority, a.asOfMs, a.expiresAtMs]), [
      ['HYDROPAC', AS_OF - 86_400_000, AS_OF - 86_400_000 + NGA_DAILY_MEMO_MAX_AGE_MS],
      ['HYDROARC', AS_OF, AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS],
    ]);
    assert.ok(result.areas[0]!.warnings.some(w => w.navArea === 'P' && w.msgNumber === 3229));
    assert.equal(await fetchNgaBroadcastWarnings(options), null);
  });

  it('distinguishes expired fallback from a successful empty API response', async () => {
    const options = { userAgent: 'test', timeoutMs: 1000, nowMs: AS_OF + NGA_DAILY_MEMO_MAX_AGE_MS + 1 };
    const expired = await fetchNgaWarningEvidence({ ...options, fetchImpl: maintenanceFetch().fetchImpl });
    assert.equal(expired.coverage, 'unavailable');
    assert.deepEqual(expired.areas, []);
    assert.equal('set' in expired, false);
    const empty = await fetchNgaWarningEvidence({ ...options, fetchImpl: async () => Response.json([]) });
    assert.deepEqual(empty, { source: 'broadcast-warn', coverage: 'complete', set: { warnings: [], expiresAtMs: null } });
  });

  it('returns null when any memo is missing rather than reporting that area as quiet', async () => {
    const { fetchImpl } = maintenanceFetch({ [NGA_DAILY_MEMO_URLS[2]!]: () => new Response('gone', { status: 404 }) });
    assert.equal(await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW }), null);
  });

  it('does not touch the memoranda while the API answers', async () => {
    const { requested, fetchImpl } = maintenanceFetch({ [NGA_BROADCAST_WARN_URL]: () => Response.json({ 'broadcast-warn': [] }) });
    assert.deepEqual(
      await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW }),
      { warnings: [], expiresAtMs: null },
    );
    assert.deepEqual(requested, [NGA_BROADCAST_WARN_URL]);
  });

  it('falls back when the API answers 200 with an unparseable body', async () => {
    const { fetchImpl } = maintenanceFetch({ [NGA_BROADCAST_WARN_URL]: () => new Response(MAINTENANCE_PAGE) });
    const set = await fetchNgaBroadcastWarnings({ userAgent: 'test', timeoutMs: 1000, fetchImpl, nowMs: NOW });
    assert.equal(set?.warnings.length, 9);
  });
});
