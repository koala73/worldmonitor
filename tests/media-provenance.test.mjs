// Media provenance, perceptual repost collapse, and uploader-held-out evaluation tests (#11762).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  assessPhysicalCorroboration,
} from '../shared/physical-corroboration.ts';
import {
  DEFAULT_DHASH_HAMMING_THRESHOLD,
  MIN_UNSEEN_LOCATION_CONFIDENCE,
  assertZeroUploaderLeakage,
  buildUploaderHoldoutSplit,
  calibrateMinLocationConfidence,
  canonicalizeMediaUrl,
  collapseMediaProvenance,
  computeDHash64FromGrayscale,
  dHashBandKeys,
  evaluateLocationConfidenceThreshold,
  gateLocationConfidence,
  hammingDistance64,
  normalizeDHash64,
  toMediaProvenanceInput,
} from '../server/_shared/media-provenance.ts';
import {
  SUPPORTED_SCHEMA_VERSION,
  loadUploaderHoldoutFixtures,
  runMediaProvenanceEval,
} from '../scripts/eval-media-provenance.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeGradientRaster(width, height, tweak = null) {
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Non-monotonic stripe gradient so bits differ cleanly across columns.
      const wave = ((x * 29 + y * 13) % 200) + ((x % 3) * 15);
      pixels[y * width + x] = Math.min(255, wave);
    }
  }
  if (tweak) tweak(pixels);
  return pixels;
}

describe('Media URL canonicalization and SSRF safety', () => {
  it('strips tracking and resize parameters, sorts query params, and unwraps cdn-cgi proxies', () => {
    assert.equal(
      canonicalizeMediaUrl(
        'HTTPS://CDN.Example.COM:443//photos//depot.jpg?utm_source=x&w=800&b=2&a=1&fbclid=abc#frag',
      ),
      'https://cdn.example.com/photos/depot.jpg?a=1&b=2',
    );
    assert.equal(
      canonicalizeMediaUrl(
        'https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=small',
      ),
      'https://pbs.twimg.com/media/AbCdEfG',
    );
    assert.equal(
      canonicalizeMediaUrl(
        'https://edge.site.example/cdn-cgi/image/width=640,quality=80/https://media.origin.example/fire.png?utm_medium=tg&id=42',
      ),
      'https://media.origin.example/fire.png?id=42',
    );
    assert.equal(
      canonicalizeMediaUrl(
        'https://edge.site.example/cdn-cgi/image/width=640/assets/fire.png?quality=70',
      ),
      'https://edge.site.example/assets/fire.png',
    );
  });

  it('rejects non-https schemes, credentials, and private/loopback/metadata SSRF hosts', () => {
    const blocked = [
      'http://cdn.example.com/image.jpg',
      'https://user:pass@cdn.example.com/image.jpg',
      'https://localhost/image.jpg',
      'https://sub.localhost/image.jpg',
      'https://metadata.internal/latest',
      'https://127.0.0.1/image.jpg',
      'https://10.0.0.5/image.jpg',
      'https://172.16.4.2/image.jpg',
      'https://192.168.1.10/image.jpg',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/image.jpg',
      'https://[::ffff:127.0.0.1]/image.jpg',
      'https://[fc00::1]/image.jpg',
      'https://[fe80::1]/image.jpg',
      'https://edge.site.example/cdn-cgi/image/w=300/https://127.0.0.1/secret.png',
      'https://edge.site.example/cdn-cgi/image/w=300///127.0.0.1/secret.png',
    ];
    for (const raw of blocked) {
      assert.equal(canonicalizeMediaUrl(raw), null, `expected SSRF/unsafe URL blocked: ${raw}`);
    }
  });
});

describe('Perceptual 64-bit dHash computation and Hamming matching', () => {
  it('computes identical hashes across resolution downsampling and small Hamming distance for minor edits', () => {
    const base = makeGradientRaster(18, 16);
    const smallNoise = makeGradientRaster(18, 16, (buf) => {
      buf[0] = 255;
      buf[1] = 0;
    });
    const inverted = Uint8Array.from(base, (v) => 255 - v);

    const hBase = computeDHash64FromGrayscale(base, 18, 16);
    const hNoise = computeDHash64FromGrayscale(smallNoise, 18, 16);
    const hInverted = computeDHash64FromGrayscale(inverted, 18, 16);

    assert.ok(hBase && /^[0-9a-f]{16}$/.test(hBase));
    assert.equal(normalizeDHash64(`0x${hBase.toUpperCase()}`), hBase);

    const nearDist = hammingDistance64(hBase, hNoise);
    assert.notEqual(nearDist, null);
    assert.ok(nearDist <= DEFAULT_DHASH_HAMMING_THRESHOLD, `expected minor edit <= 6 bits, got ${nearDist}`);

    const farDist = hammingDistance64(hBase, hInverted);
    assert.notEqual(farDist, null);
    assert.ok(farDist > 20, `expected inverted image distance >> 20, got ${farDist}`);
    assert.equal(dHashBandKeys(hBase).length, 4);
  });

  it('returns null for undersized dimensions or non-finite pixel arrays', () => {
    assert.equal(computeDHash64FromGrayscale(new Uint8Array(64), 8, 8), null);
    const badPixels = new Array(72).fill(128);
    badPixels[10] = Number.NaN;
    assert.equal(computeDHash64FromGrayscale(badPixels, 9, 8), null);
    assert.equal(hammingDistance64('not-hex', '0123456789abcdef'), null);
    assert.deepEqual(dHashBandKeys('bad'), []);
  });
});

describe('Perceptual repost collapse and recycled-window provenance', () => {
  it('collapses URL/dHash repost chains to originCount = 1 preserving earliest origin and order invariance', () => {
    const tEarly = Date.parse('2026-10-10T06:00:00Z');
    const tMid = Date.parse('2026-10-10T06:20:00Z');
    const tLate = Date.parse('2026-10-10T07:05:00Z');

    const repostChain = [
      {
        id: 'rep-late',
        url: 'https://mirror.example/photo.jpg?fbclid=track1&w=1080',
        dHash: 'a0f0a0f0a0f0a0f3',
        seenAtMs: tLate,
        uploader: 'reposter_channel',
        outlet: 'Channel B',
      },
      {
        id: 'orig-early',
        url: 'https://origin.example/photo.jpg?utm_source=tg',
        dHash: 'a0f0a0f0a0f0a0f0',
        seenAtMs: tEarly,
        uploader: 'eyewitness_alpha',
        outlet: 'Local Wire',
      },
      {
        id: 'rep-mid-url-match',
        url: 'https://origin.example/photo.jpg?quality=75',
        dHash: 'a0f0a0f0a0f0a0f1',
        seenAtMs: tMid,
        uploader: 'aggregator_beta',
        outlet: 'News Mirror',
      },
    ];

    const forward = collapseMediaProvenance(repostChain);
    const reversed = collapseMediaProvenance([...repostChain].reverse());

    assert.deepEqual(reversed, forward);
    assert.equal(forward.originCount, 1);
    assert.equal(forward.totalItems, 3);
    assert.equal(forward.repostCount, 2);
    assert.equal(forward.recycledAcrossWindows, false);
    assert.equal(forward.origins[0]?.firstSeenAt, '2026-10-10T06:00:00.000Z');
    assert.equal(forward.origins[0]?.firstSeenUploader, 'eyewitness_alpha');
    assert.deepEqual(forward.origins[0]?.outlets, ['Local Wire', 'News Mirror', 'Channel B']);
  });

  it('keeps perceptually distinct media separate and integrates recycled historical sightings with Phase 1 override', () => {
    const currentMs = Date.parse('2026-10-12T10:00:00Z');
    const priorOldMs = Date.parse('2024-05-01T08:00:00Z');
    const withinWindowMs = Date.parse('2026-10-12T07:00:00Z');

    const currentItems = [
      {
        url: 'https://news.example/strike-1.jpg',
        dHash: 'f0f0f0f0f0f0f0f0',
        seenAtMs: currentMs,
        uploader: 'chan_1',
        outlet: 'Outlet 1',
      },
      {
        url: 'https://news.example/strike-2.jpg',
        dHash: '0f0f0f0f0f0f0f0f',
        seenAtMs: currentMs + 60_000,
        uploader: 'chan_2',
        outlet: 'Outlet 2',
      },
    ];

    const freshOnly = collapseMediaProvenance(currentItems, {
      currentClaimAtMs: currentMs,
      historicalSightings: [
        {
          dHash: 'f0f0f0f0f0f0f0f1',
          firstSeenAtMs: withinWindowMs,
          title: 'Same-day sighting 3h earlier',
        },
      ],
    });
    assert.equal(freshOnly.originCount, 2);
    assert.equal(freshOnly.recycledAcrossWindows, false);

    const recycled = collapseMediaProvenance(currentItems, {
      currentClaimAtMs: currentMs,
      historicalSightings: [
        {
          dHash: 'f0f0f0f0f0f0f0f2',
          firstSeenAtMs: priorOldMs,
          title: '2024 warehouse blaze',
        },
      ],
    });
    assert.equal(recycled.recycledAcrossWindows, true);
    assert.equal(recycled.priorSeenAt, '2024-05-01T08:00:00.000Z');
    assert.equal(recycled.priorTitle, '2024 warehouse blaze');

    const verdict = assessPhysicalCorroboration(
      [
        {
          modality: 'thermal',
          state: 'corroborated',
          observedAtMs: currentMs,
          summary: 'FIRMS hotspot matched',
          sourceKey: 'wildfire:fires:v1',
          evidenceIds: ['firms:1'],
          reasonCode: 'thermal_anomaly_matched',
        },
      ],
      toMediaProvenanceInput(recycled),
      {
        claim: 'Strike sparks depot fire tonight',
        claimCategory: 'fire_industrial',
        resolvedSpacetime: {
          lat: 44.1,
          lon: 39.1,
          radiusKm: 15,
          windowStartMs: currentMs - 3_600_000,
          windowEndMs: currentMs + 3_600_000,
          source: 'explicit',
          locationConfidence: 0.95,
        },
        hasTextOrMediaEvidence: true,
      },
    );
    assert.equal(verdict.state, 'contested-or-recycled');
    assert.equal(verdict.trace.overrides[0]?.ruleId, 'rule:recycled_media_override');
  });
});

describe('Uploader-held-out evaluation split, leakage guard, and confidence calibration', () => {
  it('groups shared uploaders and reposted origins into non-leaking splits and catches synthetic leakage', () => {
    const samples = [
      { id: 's1', uploader: 'Uploader_A', dHash: 'a0f0a0f0a0f0a0f0', predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.9 },
      { id: 's2', uploader: 'Uploader_B', dHash: 'a0f0a0f0a0f0a0f1', predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.85 },
      { id: 's3', uploader: 'Uploader_C', dHash: '00ff00ff00ff00ff', predictedCountry: 'SD', actualCountry: 'SD', confidence: 0.88 },
      { id: 's4', uploader: 'Uploader_C', dHash: '55aa55aa55aa55aa', predictedCountry: 'SD', actualCountry: 'SD', confidence: 0.82 },
      { id: 's5', uploader: 'Uploader_D', dHash: 'cccc3333cccc3333', predictedCountry: 'YE', actualCountry: 'YE', confidence: 0.86 },
    ];

    const split = buildUploaderHoldoutSplit(samples, { evalFraction: 0.4 });
    assert.ok(split.reference.length > 0 && split.evaluation.length > 0);
    const check = assertZeroUploaderLeakage(split.reference, split.evaluation);
    assert.equal(check.valid, true, `unexpected leakage: ${JSON.stringify(check)}`);

    const leakedUploader = assertZeroUploaderLeakage(
      [samples[0]],
      [{ ...samples[2], uploader: 'uploader_a' }],
    );
    assert.equal(leakedUploader.valid, false);
    assert.deepEqual(leakedUploader.overlappingUploaders, ['uploader_a']);

    const leakedOrigin = assertZeroUploaderLeakage([samples[0]], [samples[1]]);
    assert.equal(leakedOrigin.valid, false);
    assert.ok(leakedOrigin.overlappingOrigins.length > 0);
  });

  it('passes offline uploader-holdout evaluation via scripts/eval-media-provenance.mjs', () => {
    const report = runMediaProvenanceEval();
    assert.equal(report.schemaVersion, SUPPORTED_SCHEMA_VERSION);
    assert.equal(report.passed, true);
    assert.equal(report.leakage.valid, true);
    assert.equal(report.minUnseenLocationConfidence, DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE);
    assert.equal(report.calibration.recommendedThreshold, MIN_UNSEEN_LOCATION_CONFIDENCE);
    assert.equal(report.heldOutAtMinConfidence.confidentWrongCount, 0);
    assert.ok(report.heldOutAtMinConfidence.pinnedCount > 0);
    assert.ok(report.unseenAtUnsafeLowFloor.confidentWrongCount > 0);
    assert.equal(report.randomControl.leakage.valid, false);
  });

  it('fails closed below MIN_UNSEEN_LOCATION_CONFIDENCE and accepts non-leaking values at or above threshold', () => {
    assert.equal(gateLocationConfidence(0.749).abstained, true);
    assert.equal(gateLocationConfidence(Number.NaN).abstained, true);
    assert.equal(gateLocationConfidence(null).abstained, true);
    assert.equal(gateLocationConfidence(undefined).abstained, true);
    assert.equal(gateLocationConfidence(-0.1).abstained, true);
    assert.equal(gateLocationConfidence(1.2).abstained, true);

    const accepted = gateLocationConfidence(0.75);
    assert.equal(accepted.allowed, true);
    assert.equal(accepted.abstained, false);

    const calibratedFailClosed = calibrateMinLocationConfidence([]);
    assert.equal(calibratedFailClosed.recommendedThreshold, 1);
    const metrics = evaluateLocationConfidenceThreshold([], 0.75);
    assert.equal(metrics.abstentionRate, 1);
  });
});

describe('Fixture versioning and runtime isolation for media-provenance', () => {
  it('rejects missing, non-integer, or unsupported holdout fixture schemaVersion values', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'wm-media-prov-'));
    try {
      const missingPath = join(tempDir, 'missing.json');
      writeFileSync(missingPath, JSON.stringify({ referenceSamples: [], evaluationSamples: [] }));
      assert.throws(() => loadUploaderHoldoutFixtures(missingPath), /Unsupported holdout fixture schemaVersion/);

      const strPath = join(tempDir, 'string.json');
      writeFileSync(
        strPath,
        JSON.stringify({ schemaVersion: '1', referenceSamples: [], evaluationSamples: [] }),
      );
      assert.throws(() => loadUploaderHoldoutFixtures(strPath), /Unsupported holdout fixture schemaVersion/);

      const futurePath = join(tempDir, 'v2.json');
      writeFileSync(
        futurePath,
        JSON.stringify({ schemaVersion: 2, referenceSamples: [], evaluationSamples: [] }),
      );
      assert.throws(() => loadUploaderHoldoutFixtures(futurePath), /Unsupported holdout fixture schemaVersion/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps server/_shared/media-provenance.ts free of Node/UI imports and non-erasable syntax', () => {
    const source = readFileSync(resolve(repoRoot, 'server/_shared/media-provenance.ts'), 'utf8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.equal(/\bnode:|src\/components\/|src\/app\//.test(codeOnly), false);
    assert.equal(/\benum\s+|\bnamespace\s+/.test(codeOnly), false);
    assert.match(codeOnly, /from '\.\.\/\.\.\/shared\/physical-corroboration\.js'/);
  });
});
