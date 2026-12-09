import { strict as assert } from 'node:assert';
import { test, describe } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { derivePipelinePublicBadge } from '../src/shared/pipeline-evidence';
import { deriveStoragePublicBadge } from '../src/shared/storage-evidence';

// Regression tests for the bootstrap-first-paint path of PipelineStatusPanel.
// The exact bug this guards against: bootstrap hydrates raw JSON from
// scripts/data/pipelines-{gas,oil}.json, which does NOT include publicBadge.
// Before this fix, the panel passed raw entries straight into badgeChip()
// and crashed on `undefined.charAt(0)`. Ensure EVERY curated pipeline
// produces a valid badge client-side.

const __dirname = dirname(fileURLToPath(import.meta.url));
const gasRaw = JSON.parse(readFileSync(resolve(__dirname, '../scripts/data/pipelines-gas.json'), 'utf-8')) as { pipelines: Record<string, any> };
const oilRaw = JSON.parse(readFileSync(resolve(__dirname, '../scripts/data/pipelines-oil.json'), 'utf-8')) as { pipelines: Record<string, any> };
const storageRaw = JSON.parse(readFileSync(resolve(__dirname, '../scripts/data/storage-facilities.json'), 'utf-8')) as { facilities: Record<string, any> };

const VALID_BADGES = new Set(['flowing', 'reduced', 'offline', 'disputed', 'cancelled', 'closed']);

describe('PipelineStatusPanel bootstrap path — every raw pipeline yields a valid badge', () => {
  test('gas registry — every entry produces a valid public badge', () => {
    for (const [id, p] of Object.entries(gasRaw.pipelines)) {
      const badge = derivePipelinePublicBadge(p.evidence);
      assert.ok(VALID_BADGES.has(badge), `gas ${id}: badge=${badge}`);
    }
  });

  test('oil registry — every entry produces a valid public badge', () => {
    for (const [id, p] of Object.entries(oilRaw.pipelines)) {
      const badge = derivePipelinePublicBadge(p.evidence);
      assert.ok(VALID_BADGES.has(badge), `oil ${id}: badge=${badge}`);
    }
  });

  test('raw bootstrap entry never has a pre-computed publicBadge (it is derived)', () => {
    for (const p of Object.values(gasRaw.pipelines)) {
      assert.equal(p.publicBadge, undefined, `gas ${p.id} should not ship with a pre-computed publicBadge`);
    }
    for (const p of Object.values(oilRaw.pipelines)) {
      assert.equal(p.publicBadge, undefined, `oil ${p.id} should not ship with a pre-computed publicBadge`);
    }
  });

  test('undefined/null evidence on a raw entry does not crash the deriver', () => {
    // If a future data curator accidentally removes the evidence block,
    // the deriver must return "disputed" instead of throwing — which is
    // what caused the original crash (undefined.charAt(0)).
    assert.equal(derivePipelinePublicBadge(undefined), 'disputed');
    assert.equal(derivePipelinePublicBadge(null), 'disputed');
    assert.equal(derivePipelinePublicBadge({}), 'disputed');
  });

  test('Nord Stream 1 is offline with fresh evidence and disputed after 14 days', () => {
    const ns1 = gasRaw.pipelines['nord-stream-1'];
    assert.ok(ns1, 'nord-stream-1 should exist in curated registry');
    assert.equal(derivePipelinePublicBadge(ns1.evidence, Date.parse('2026-11-25T12:00:00Z')), 'offline');
    const evidenceTime = Date.parse(ns1.evidence.lastEvidenceUpdate);
    const freshnessWindow = 14 * 24 * 60 * 60 * 1000;
    assert.equal(derivePipelinePublicBadge(ns1.evidence, evidenceTime + freshnessWindow), 'offline');
    assert.equal(derivePipelinePublicBadge(ns1.evidence, evidenceTime + freshnessWindow + 1), 'disputed');
  });

  test('known Greenstream entry derives "reduced" while fresh and "disputed" once stale', () => {
    // Greenstream evidence is the ENTSOG Gela entry reading for gas day
    // 4 December 2026 (lastEvidenceUpdate 2026-12-05), physical state reduced.
    const greenstream = gasRaw.pipelines['greenstream'];
    assert.ok(greenstream, 'greenstream should exist in curated registry');
    assert.equal(derivePipelinePublicBadge(greenstream.evidence, Date.parse('2026-12-06T12:00:00Z')), 'reduced');
    // And demote to disputed if we pretend 60 days have passed with no update.
    assert.equal(derivePipelinePublicBadge(greenstream.evidence, Date.parse('2027-02-03T12:00:00Z')), 'disputed');
  });

  test('NEL agrees with Nord Stream 1: both offline on the same zero-flow ENTSOG reading (#11885)', () => {
    const nel = gasRaw.pipelines['nel-pipeline-germany'];
    const at = Date.parse('2026-12-06T12:00:00Z');
    assert.equal(derivePipelinePublicBadge(nel.evidence, at), 'offline');
    assert.match(nel.evidence.operatorStatement.url, /operatorKey=DE-TSO-0017&pointKey=ITP-00247/);
  });

  test('Keystone XL, Kirkuk–Haifa, IPSA-2, and Brent System keep their terminal lifecycle long after the evidence date', () => {
    const later = Date.parse('2026-12-08T12:00:00Z');
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['keystone-xl-cancelled'].evidence, later), 'cancelled');
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['kirkuk-haifa-idle'].evidence, later), 'closed');
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['ipsa-2'].evidence, later), 'closed');
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['brent-pipeline'].evidence, later), 'closed');
  });

  test('re-verified #12218 state corrections hold without stale Caesar Act or dormant EUGAL text', () => {
    const at = Date.parse('2026-12-08T12:00:00Z');
    assert.equal(derivePipelinePublicBadge(gasRaw.pipelines['eugal-pipeline-germany'].evidence, at), 'flowing');
    assert.equal(derivePipelinePublicBadge(gasRaw.pipelines['escravos-lagos-gas'].evidence, at), 'flowing');
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['trans-andino'].evidence, at), 'flowing');
    const agp = gasRaw.pipelines['arab-gas-pipeline'].evidence;
    assert.equal(agp.physicalState, 'reduced');
    assert.deepEqual(agp.sanctionRefs, []);
    assert.match(gasRaw.pipelines['opal-pipeline-germany'].evidence.operatorStatement.text, /hydrogen/i);
  });

  test('second #12218 pass: Tuxpan–Azcapotzalco flows, Khafji and Odesa–Brody carry their dated shutdown evidence', () => {
    const later = Date.parse('2027-06-01T12:00:00Z');
    // A sealed clandestine tap found through a flow variation is a line in service, not a reduced one.
    assert.equal(derivePipelinePublicBadge(oilRaw.pipelines['mexico-gulf-coast-pipeline'].evidence, later), 'flowing');
    const khafji = oilRaw.pipelines['khafji-neutral-zone'].evidence;
    assert.equal(khafji.physicalState, 'offline');
    assert.equal(khafji.lastEvidenceUpdate, '2026-06-17T00:00:00Z');
    assert.equal(derivePipelinePublicBadge(khafji, Date.parse('2026-06-20T00:00:00Z')), 'offline');
    const odesa = oilRaw.pipelines['odesa-brody'].evidence;
    assert.equal(odesa.lastEvidenceUpdate, '2026-03-31T00:00:00Z');
    assert.match(odesa.operatorStatement.url, /^https:\/\/zaxid\.net\//);
    assert.doesNotMatch(gasRaw.pipelines['arab-gas-pipeline'].evidence.operatorStatement.text, /Caesar/);
  });

  test('operator labels carry no missing-share or missing-owner placeholders', () => {
    for (const p of [...Object.values(gasRaw.pipelines), ...Object.values(oilRaw.pipelines)]) {
      assert.doesNotMatch(p.operator, /unknown/i, `${p.id}: operator=${p.operator}`);
    }
  });
});

describe('curated storage rows re-verified for #12218', () => {
  test('Es Sider and José are operational, a state that does not decay with evidence age', () => {
    const later = Date.parse('2027-06-01T12:00:00Z');
    for (const id of ['es-sider-ly', 'jose-terminal-ve']) {
      assert.equal(deriveStoragePublicBadge(storageRaw.facilities[id].evidence, later), 'operational', id);
    }
    // A loading plan alone is not movement; the Es Sider row must cite tracked deliveries.
    assert.match(storageRaw.facilities['es-sider-ly'].evidence.operatorStatement.text, /Vortexa and Kpler/);
  });

  test('Nigeria LNG and Kochi LNG stay reduced on their newest dated sources', () => {
    const nlng = storageRaw.facilities['nlng-bonny'].evidence;
    assert.equal(nlng.lastEvidenceUpdate, '2026-11-30T00:00:00Z');
    assert.equal(deriveStoragePublicBadge(nlng, Date.parse('2026-12-09T12:00:00Z')), 'reduced');
    assert.equal(storageRaw.facilities['kochi-lng'].evidence.lastEvidenceUpdate, '2026-11-04T00:00:00Z');
  });

  test('every cited storage statement carries text, an https URL and a calendar date matching lastEvidenceUpdate', () => {
    for (const id of ['es-sider-ly', 'jose-terminal-ve', 'nlng-bonny', 'kochi-lng']) {
      const ev = storageRaw.facilities[id].evidence;
      assert.ok(ev.operatorStatement?.text, id);
      assert.match(ev.operatorStatement.url, /^https:\/\//, id);
      assert.equal(`${ev.operatorStatement.date}T00:00:00Z`, ev.lastEvidenceUpdate, id);
    }
  });
});
