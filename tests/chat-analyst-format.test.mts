// #12161 step 1: the formatting, sanitization and capping helpers the WM
// Analyst dataset catalog and its payload builders share live in one module,
// so a wording fix (a capped list read as complete, #12104) reaches every
// block instead of one copy of the helper.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';

import {
  MAX_DATASET_BLOCK_CHARS,
  againstBaseline,
  andList,
  cappedList,
  clean,
  countryName,
  fitRows,
  int,
  isRow,
  num,
  rows,
  shownOf,
  signed,
  snapshotLine,
  tally,
  utcDay,
  utcMinute,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-format.ts';
import {
  MAX_DATASET_BLOCK_CHARS as catalogMaxBlockChars,
  clean as catalogClean,
  countryName as catalogCountryName,
  int as catalogInt,
  isRow as catalogIsRow,
  num as catalogNum,
  rows as catalogRows,
  snapshotLine as catalogSnapshotLine,
  utcDay as catalogUtcDay,
  utcMinute as catalogUtcMinute,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-datasets.ts';
import {
  fitRows as builderFitRows,
  shownOf as builderShownOf,
  signed as builderSigned,
  tally as builderTally,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-data-tool-builders.ts';

const MOVED = [
  'againstBaseline',
  'andList',
  'cappedList',
  'clean',
  'countryName',
  'fitRows',
  'int',
  'isRow',
  'num',
  'rows',
  'shownOf',
  'signed',
  'snapshotLine',
  'tally',
  'utcDay',
  'utcMinute',
] as const;

const MODULES = {
  'chat-analyst-datasets.ts': new URL('../server/worldmonitor/intelligence/v1/chat-analyst-datasets.ts', import.meta.url),
  'chat-analyst-data-tool-builders.ts': new URL(
    '../server/worldmonitor/intelligence/v1/chat-analyst-data-tool-builders.ts',
    import.meta.url,
  ),
  'chat-analyst-data-tool-builders-more.ts': new URL(
    '../server/worldmonitor/intelligence/v1/chat-analyst-data-tool-builders-more.ts',
    import.meta.url,
  ),
  'chat-analyst-data-tool-builders-rpc.ts': new URL(
    '../server/worldmonitor/intelligence/v1/chat-analyst-data-tool-builders-rpc.ts',
    import.meta.url,
  ),
  'chat-analyst-data-tool-builders-seeded.ts': new URL(
    '../server/worldmonitor/intelligence/v1/chat-analyst-data-tool-builders-seeded.ts',
    import.meta.url,
  ),
};

const formatSource = readFileSync(
  new URL('../server/worldmonitor/intelligence/v1/chat-analyst-format.ts', import.meta.url),
  'utf8',
);

const definitionsOf = (source: string, name: string): number =>
  (source.match(new RegExp(`\\b(?:function\\s+${name}\\b|(?:const|let|var)\\s+${name}\\s*=)`, 'g')) ?? []).length;

describe('#12161 — the analyst formatting helpers live in one module', () => {
  it('defines every shared helper exactly once', () => {
    for (const name of MOVED) {
      assert.equal(definitionsOf(formatSource, name), 1, `${name} is defined once in chat-analyst-format.ts`);
    }
  });

  it('leaves no copy of a helper in the catalog or the payload builders', () => {
    for (const [file, url] of Object.entries(MODULES)) {
      const source = readFileSync(url, 'utf8');
      for (const name of MOVED) {
        assert.equal(definitionsOf(source, name), 0, `${file} imports ${name} from chat-analyst-format.ts instead of defining it`);
      }
    }
  });

  it('keeps the helpers on the surfaces other modules import them from', () => {
    assert.equal(catalogClean, clean);
    assert.equal(catalogCountryName, countryName);
    assert.equal(catalogInt, int);
    assert.equal(catalogIsRow, isRow);
    assert.equal(catalogNum, num);
    assert.equal(catalogRows, rows);
    assert.equal(catalogSnapshotLine, snapshotLine);
    assert.equal(catalogUtcDay, utcDay);
    assert.equal(catalogUtcMinute, utcMinute);
    assert.equal(catalogMaxBlockChars, MAX_DATASET_BLOCK_CHARS);
    assert.equal(builderFitRows, fitRows);
    assert.equal(builderShownOf, shownOf);
    assert.equal(builderSigned, signed);
    assert.equal(builderTally, tally);
  });

  it('keeps the capping and baseline wording the blocks rely on', () => {
    assert.equal(andList(['a', 'b', 'c']), 'a, b and c');
    assert.equal(cappedList('Ports', 3, 3), 'Ports:');
    assert.equal(cappedList('Ports', 3, 10, { ranked: 'are no larger' }), 'Ports, 3 of 10 (the other 7 are no larger):');
    assert.equal(againstBaseline(110, 100), '10% above');
    assert.equal(againstBaseline(100, 0), null);
    assert.deepEqual(fitRows(['Head'], ['a', 'b', 'c'], 'ports', 2, 3), ['Head', 'a', 'b', 'Shows 2 of 3 ports.']);
  });
});
