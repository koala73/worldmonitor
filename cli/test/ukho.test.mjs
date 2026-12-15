import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/run.mjs';

const source = 'https://msi.admiralty.co.uk/RadioNavigationalWarnings';
const now = Date.parse('2026-12-15T12:00Z');
function page(rows, stamp = '150900 UTC Dec 26') {
  return `<p>The following NAVAREA 1 and UK Coastal Warnings (WZs) were in force at: ${stamp}</p>
    <tbody id="accordionAllwarning">${rows.map(([ref, body = 'PRIVATE', date = '140800 UTC Dec 26'], i) =>
    `<tr><td id="Reference_${i}">${ref}</td><td id="DateTimeGroupRnwFormat_${i}">${date}</td></tr>
    <tr><td><section><h1 id="Details_WarningType_${i}">${ref.startsWith('WZ') ? 'UK Coastal' : 'NAVAREA 1'}</h1>
    <h2 id="Details_Reference_${i}">${ref}</h2><h3 id="Details_DateTimeGroupRnwFormat_${i}">${date}</h3>
    <pre id="Details_Description_${i}">${body}</pre></section></td></tr>`).join('')}</tbody></html>`;
}

async function view(html, args = ['navarea-i'], overrides = {}) {
  let out = '', err = '';
  const requests = [];
  const code = await run(['ukho', ...args], {
    env: { WORLDMONITOR_API_KEY: 'SECRET', WM_TUI_FORCE: '1' },
    stdoutIsTTY: true, now: () => now,
    stdout: s => { out += s; }, stderr: s => { err += s; },
    fetch: async (...request) => { requests.push(request); return new Response(html); },
    ...overrides,
  });
  return { out, err, code, requests };
}

test('direct UKHO request and regional reference-only display', async () => {
  const html = page([['NAVAREA I 003/26'], ['NAVAREA I 3/26'], ['WZ 3/26']]);
  const { code, out, requests } = await view(html);
  assert.equal(code, 0);
  assert.equal(requests.length, 1);
  const [[url, init]] = requests;
  assert.equal(url, source);
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'error');
  assert.ok(init.signal instanceof AbortSignal);
  assert.ok(init.headers['user-agent']);
  assert.doesNotMatch(JSON.stringify(init), /SECRET/);
  assert.ok(out.includes(source));
  for (const pattern of [/Crown copyright/i, /2026-12-15T09:00/, /2026-12-14T08:00/,
    /regional only/i, /global/i, /official broadcasts/i, /references: 1/i]) assert.match(out, pattern);
  assert.equal(out.match(/NAVAREA I 3\/26/g)?.length, 1);
  assert.doesNotMatch(out, /PRIVATE|WZ/);
  const coastal = await view(html, ['uk-coastal']);
  assert.match(coastal.out, /UK Coastal[\s\S]*WZ 3\/26/);
  assert.doesNotMatch(coastal.out, /NAVAREA|PRIVATE/);
});

test('usage and output restrictions apply before fetching', async () => {
  for (const args of [[], ['global'], ['uk-coastal', '--raw'], ['navarea-i', '--json'], ['navarea-i', 'extra'], ['uk-coastal']]) {
    const result = await view('', args, { stdoutIsTTY: args.length !== 1 || args[0] !== 'uk-coastal' });
    assert.equal(result.code, 2);
    assert.match(result.err, /terminal only/i);
    assert.equal(result.requests.length, 0);
    assert.equal(result.out, '');
  }
});

test('remove cancelled references regardless of order, retain replacements and unexpired notices', async () => {
  const html = page([
    ['WZ 2/26', 'PRIVATE.&#xA;2. CANCEL WZ 1/26.'], ['WZ 1/26'],
    ['WZ 3/26', 'CANCEL WZ 4/26.'], ['WZ 4/26'],
    ['WZ 5/26', 'PRIVATE. CANCEL THIS MSG 151100 UTC DEC 2026.'],
    ['WZ 6/26', 'PRIVATE. CANCEL THIS MESSAGE 151300 UTC DEC 26.'],
    ['WZ 7/26', 'PRIVATE UNTIL TOMORROW'], ['WZ 8/26', 'WARNINGS IN FORCE AT 140800 UTC DEC 26'],
    ['WZ 9/26', 'PRIVATE. SUPERSEDES WZ 10/26.'], ['WZ 10/26'],
    ['WZ 11/26', 'PRIVATE FOR 12 HOURS.'], ['WZ 12/26', 'PRIVATE 14 TO 16 DEC 26.'],
    ['WZ 13/26', 'CANCEL WZ 14/26 AND WZ 15/26.'], ['WZ 14/26'], ['WZ 15/26'],
    ['WZ 16/26', 'PRIVATE FOR 12H.'], ['WZ 17/26', 'PRIVATE 14DEC26.'],
  ]);
  const { out } = await view(html, ['uk-coastal']);
  assert.deepEqual(out.match(/WZ \d+\/26/g), ['WZ 2/26', 'WZ 6/26', 'WZ 9/26']);
});

test('encoded CRLF after an expiry preserves both regional lists', async () => {
  for (const crlf of ['&#xD;&#xA;', '&#13;&#10;']) {
    const html = page([
      ['WZ 1/26', `PRIVATE. CANCEL THIS MSG 151100 UTC DEC 26.${crlf}`],
      ['WZ 2/26'], ['NAVAREA I 3/26'],
    ]);
    const coastal = await view(html, ['uk-coastal']);
    assert.deepEqual(coastal.out.match(/WZ \d+\/26/g), ['WZ 2/26']);
    assert.match((await view(html)).out, /NAVAREA I 3\/26/);
  }
});

test('an empty filtered region is never evidence of safety', async () => {
  const { code, out } = await view(page([['NAVAREA I 8/26', 'PRIVATE. CANCEL THIS MSG AT 151200 UTC DEC 26.']]));
  assert.equal(code, 0);
  assert.match(out, /references: 0/);
  assert.match(out, /cannot establish local safety/);
  assert.doesNotMatch(out, /all.clear|no warnings|PRIVATE/i);
});

test('withhold the list when a cancellation could leave another displayed reference obsolete', async () => {
  for (const body of ['CANCEL 1/26.', 'CANCEL NAVAREA 1 1/26.', 'CANCELLED BY WZ 3/26.',
    'CANCEL THIS MESSAGE AND WZ 1/26.']) {
    const result = await view(page([['WZ 1/26'], ['WZ 2/26', body]]), ['uk-coastal']);
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
  }
});

test('reject conflicting duplicate content and ambiguous snapshot boundaries', async () => {
  const good = page([['NAVAREA I 2/26']]);
  for (const html of [page([['NAVAREA I 2/26'], ['NAVAREA I 02/26', 'OTHER']]),
    good.replace('NAVAREA 1 and UK Coastal', 'OTHER'), good.replace('</html>', good.slice(good.indexOf('<tbody')))]) {
    assert.equal((await view(html)).code, 1);
  }
});

test('reject incomplete, stale, future, unsafe and invalid data without leaking source text', async () => {
  const row = [['NAVAREA I 1/26']];
  const good = page(row);
  for (const html of [page([]), good.replace('</tbody>', ''), good.replace('Details_Description', 'missing'),
    good.replace('Details_Reference_0', 'Details_Reference_1'), page([['NAVAREA I 1/26\x1b[2J']]),
    page(row, '141159 UTC Dec 26'), page(row, '151201 UTC Dec 26'), page(row, '312400 UTC Nov 26'),
    page([['NAVAREA I 1/26', 'PRIVATE', '310800 UTC Nov 26']]), page([['NAVAREA I 1/26', 'PRIVATE', '151000 UTC Dec 26']])]) {
    const result = await view(html);
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.doesNotMatch(result.err, /PRIVATE|\x1b|all.clear/i);
  }
  assert.equal((await view(page(row, '141200 UTC Dec 26'))).code, 0);
});

test('month prefixes in ordinary words do not hide warning references', async () => {
  const html = page([
    ['WZ 1/26', '1 MARKER BUOY UNLIT.'], ['WZ 2/26', '2 DECEMBER 2026.'],
    ['WZ 3/26', '14DEC26.'], ['WZ 4/26', '16 DEC 26.'],
  ]);
  const { out } = await view(html, ['uk-coastal']);
  assert.deepEqual(out.match(/WZ \d+\/26/g), ['WZ 1/26']);
});

test('a stalled UKHO error body is cancelled without waiting for its contents', async () => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const result = await view('', undefined, { fetch: async () => new Response(body, { status: 503 }) });
  assert.equal(result.code, 1);
  assert.equal(cancelled, true);
  assert.equal(result.out, '');
});

test('transport errors never print response bodies or exception text', async () => {
  for (const fetch of [async () => new Response('PRIVATE', { status: 503 }), async () => { throw Error('PRIVATE'); }]) {
    const result = await view('', undefined, { fetch });
    assert.equal(result.code, 1);
    assert.equal(result.out, '');
    assert.doesNotMatch(result.err, /PRIVATE/);
  }
});
