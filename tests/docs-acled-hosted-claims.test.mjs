// worldmonitor.app has no ACLED credentials or licence, so it holds no ACLED
// data (#9286, #9266). The unrest feed is GDELT alone, and the CII Conflict and
// Unrest components read GDELT terms while ACLED returns no events. Public docs
// must not describe ACLED as a hosted source, and must not describe a
// cross-source ACLED/GDELT merge: deduplicateEvents in
// scripts/seed-unrest-events.mjs keys on sourceType, so rows from the two
// sources are never merged and neither takes precedence.
//
// Self-host setup (ACLED_* env vars), route and key names, and formula text
// that already says "while ACLED returns no events" stay allowed.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readDataSourcesDocs } from './helpers/data-sources-docs.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const HOSTED_PAGES = [
  'docs/about.mdx',
  'docs/architecture.mdx',
  'docs/zh/architecture.mdx',
  'docs/country-instability-index.mdx',
  'docs/zh/country-instability-index.mdx',
  'docs/features.mdx',
  'docs/zh/features.mdx',
];

const FALSE_CLAIMS = [
  [/Haversine[- ](?:deduplicated|deduplication|去重|半正矢)/i, 'cross-source Haversine deduplication of ACLED and GDELT'],
  [/ACLED (?:events|data) takes? (?:priority|precedence)|ACLED 事件因更高的编辑置信度而优先|ACLED 数据优先/i, 'ACLED taking precedence over GDELT'],
  [/UCDP \+ ACLED|UCDP and ACLED events/, 'ACLED listed beside UCDP as a hosted conflict source'],
  [/ACLED protests \+ GDELT|ACLED 抗议 \+ GDELT|from ACLED and GDELT|来自 ACLED 和 GDELT|merges ACLED \+ GDELT|合并 ACLED \+ GDELT/i, 'an ACLED + GDELT protest feed'],
  [/real-time conflict source|\*\*ACLED\*\* \(real-time\)|\*\*ACLED\*\*（实时）|实时冲突来源/, 'ACLED as the real-time conflict source'],
  [/falls back to UCDP alone|回退到仅 UCDP|degrades the conflict signal to UCDP-only|降级为仅 UCDP/, 'a UCDP-only fallback (GDELT terms stand in since CII v10)'],
  [/\| ACLED \| Armed conflict and protest event data|\| ACLED \| 武装冲突和抗议事件数据/, 'ACLED in a key-providers table'],
  // setProtests in src/components/DeckGLMap.ts receives every event; only the
  // pulse is limited to clusters with a high-severity row or a riot.
  [/displays only \*\*high-severity protests|Not shown on map|仅显示\*\*高严重性|不在地图上显示/, 'a map that hides medium and low severity protests'],
];

function assertNoFalseClaims(label, text) {
  for (const [pattern, what] of FALSE_CLAIMS) {
    const match = text.match(pattern);
    assert.equal(match, null, `${label} claims ${what}: "${match?.[0]}"`);
  }
}

describe('docs do not describe ACLED as a worldmonitor.app source', () => {
  for (const lang of ['en', 'zh']) {
    it(`data-sources catalog (${lang}) states that worldmonitor.app holds no ACLED data`, () => {
      const text = readDataSourcesDocs(lang);
      assertNoFalseClaims(`data-sources (${lang})`, text);
      const holdsNone = lang === 'zh' ? /worldmonitor\.app 不持有任何 ACLED 数据/ : /worldmonitor\.app holds no ACLED data/;
      assert.match(text, holdsNone);
    });
  }

  for (const path of HOSTED_PAGES) {
    it(`${path} makes no hosted-ACLED claim`, () => {
      assertNoFalseClaims(path, read(path));
    });
  }
});
