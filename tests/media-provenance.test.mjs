// Media provenance, perceptual repost collapse, and uploader-held-out evaluation tests (#11762).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE,
  assessPhysicalCorroboration,
} from '../shared/physical-corroboration.ts';
import {
  DEFAULT_DHASH_HAMMING_THRESHOLD,
  MAX_MEDIA_ITEMS_PER_CLAIM,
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

function scaleGrayscaleNearest(src, width, height, scale) {
  const scaledW = width * scale;
  const scaledH = height * scale;
  const out = new Uint8Array(scaledW * scaledH);
  for (let y = 0; y < scaledH; y++) {
    const sy = Math.floor(y / scale);
    for (let x = 0; x < scaledW; x++) {
      const sx = Math.floor(x / scale);
      out[y * scaledW + x] = src[sy * width + sx];
    }
  }
  return out;
}

describe('Media URL canonicalization and SSRF safety', () => {
  it('strips tracking and resize parameters, sorts keys while preserving repeated value order, and unwraps cdn-cgi proxies', () => {
    assert.equal(
      canonicalizeMediaUrl(
        'HTTPS://CDN.Example.COM:443/photos/depot.jpg?utm_source=x&w=800&b=2&a=1&fbclid=abc#frag',
      ),
      'https://cdn.example.com/photos/depot.jpg?a=1&b=2',
    );
    assert.equal(
      canonicalizeMediaUrl('https://cdn.example.com/photos//depot.jpg'),
      'https://cdn.example.com/photos//depot.jpg',
    );
    assert.notEqual(
      canonicalizeMediaUrl('https://cdn.example.com/photos//depot.jpg'),
      canonicalizeMediaUrl('https://cdn.example.com/photos/depot.jpg'),
    );
    assert.equal(
      canonicalizeMediaUrl(
        'https://pbs.twimg.com/media/AbCdEfG?format=jpg&name=small',
      ),
      'https://pbs.twimg.com/media/AbCdEfG',
    );
    assert.notEqual(
      canonicalizeMediaUrl('https://unknown.example/image?name=depot'),
      canonicalizeMediaUrl('https://unknown.example/image?name=harbor'),
    );
    assert.equal(
      canonicalizeMediaUrl('https://cdn.example.com/img?id=2&id=1'),
      'https://cdn.example.com/img?id=2&id=1',
    );
    assert.notEqual(
      canonicalizeMediaUrl('https://cdn.example.com/img?id=2&id=1'),
      canonicalizeMediaUrl('https://cdn.example.com/img?id=1&id=2'),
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
      'https://[64:ff9b::127.0.0.1]/image.jpg',
      'https://[64:ff9b:1::1]/image.jpg',
      'https://[::ffff:0:127.0.0.1]/image.jpg',
      'https://[2002:7f00:0001::1]/image.jpg',
      'https://[::127.0.0.1]/image.jpg',
      'https://[2001::1]/image.jpg',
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
    const scaled2x = scaleGrayscaleNearest(base, 18, 16, 2);
    const scaled3x = scaleGrayscaleNearest(base, 18, 16, 3);
    const smallNoise = makeGradientRaster(18, 16, (buf) => {
      buf[0] = 255;
      buf[1] = 0;
    });
    const inverted = Uint8Array.from(base, (v) => 255 - v);

    const hBase = computeDHash64FromGrayscale(base, 18, 16);
    const hScaled2x = computeDHash64FromGrayscale(scaled2x, 36, 32);
    const hScaled3x = computeDHash64FromGrayscale(scaled3x, 54, 48);
    const hNoise = computeDHash64FromGrayscale(smallNoise, 18, 16);
    const hInverted = computeDHash64FromGrayscale(inverted, 18, 16);

    assert.ok(hBase && /^[0-9a-f]{16}$/.test(hBase));
    assert.equal(hScaled2x, hBase);
    assert.equal(hScaled3x, hBase);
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
    assert.equal(freshOnly.origins[0]?.firstSeenAt, '2026-10-12T07:00:00.000Z');
    assert.equal(freshOnly.origins[0]?.firstSeenUploader, 'unknown');

    const recycled = collapseMediaProvenance(currentItems, {
      currentClaimAtMs: currentMs,
      historicalSightings: [
        {
          dHash: 'f0f0f0f0f0f0f0f2',
          firstSeenAtMs: priorOldMs,
          firstSeenUploader: 'archive_witness',
          outlet: '2024 Local Wire',
          title: '2024 warehouse blaze',
        },
      ],
    });
    assert.equal(recycled.recycledAcrossWindows, true);
    assert.equal(recycled.priorSeenAt, '2024-05-01T08:00:00.000Z');
    assert.equal(recycled.priorTitle, '2024 warehouse blaze');
    assert.equal(recycled.origins[0]?.firstSeenAt, '2024-05-01T08:00:00.000Z');
    assert.equal(recycled.origins[0]?.firstSeenUploader, 'archive_witness');
    assert.equal(recycled.origins[0]?.firstSeenOutlet, '2024 Local Wire');
    assert.equal(recycled.origins[0]?.itemCount, 1);
    assert.equal(recycled.origins[0]?.repostCount, 0);
    assert.deepEqual(recycled.origins[0]?.uploaders, ['chan_1']);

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

  it('caps per-claim media normalization deterministically at MAX_MEDIA_ITEMS_PER_CLAIM and guards truncated projection', () => {
    const baseMs = Date.parse('2026-10-15T00:00:00Z');
    const manyItems = Array.from({ length: 40 }, (_, i) => ({
      id: `item-${i}`,
      url: `https://media.example.org/clip-${i}.jpg`,
      seenAtMs: baseMs + i * 1_000,
      uploader: `uploader_${i}`,
      outlet: `Outlet ${i}`,
    }));

    const forward = collapseMediaProvenance(manyItems);
    const reversed = collapseMediaProvenance([...manyItems].reverse());

    assert.equal(forward.totalItems, MAX_MEDIA_ITEMS_PER_CLAIM);
    assert.equal(forward.originCount, 32);
    assert.equal(forward.truncated, true);
    assert.equal(forward.droppedItemCount, 8);
    assert.equal(toMediaProvenanceInput(forward), null);
    assert.deepEqual(reversed, forward);

    const overflowRecycled = collapseMediaProvenance(manyItems, {
      currentClaimAtMs: baseMs,
      historicalSightings: [
        {
          url: 'https://media.example.org/clip-0.jpg',
          firstSeenAtMs: baseMs - 48 * 3_600_000,
          title: 'Earlier verified reuse within cap',
        },
      ],
    });
    assert.equal(overflowRecycled.truncated, true);
    assert.equal(overflowRecycled.recycledAcrossWindows, true);
    assert.deepEqual(toMediaProvenanceInput(overflowRecycled), {
      originCount: 32,
      repostCount: 0,
      recycledAcrossWindows: true,
      priorSeenAt: new Date(baseMs - 48 * 3_600_000).toISOString(),
      priorTitle: 'Earlier verified reuse within cap',
    });

    const withinCap = collapseMediaProvenance(manyItems.slice(0, 5));
    assert.equal(withinCap.truncated, false);
    assert.equal(withinCap.droppedItemCount, 0);
    assert.equal(toMediaProvenanceInput(withinCap)?.originCount, 5);
  });

  it('bridges current items linked by a shared exact historical sighting record into one origin', () => {
    const tNow = Date.parse('2026-10-20T12:00:00Z');
    const tHist = Date.parse('2026-10-20T11:00:00Z');
    const items = [
      { id: 'only-url', url: 'https://cdn.example.org/event-a.jpg', seenAtMs: tNow, uploader: 'chan_url' },
      { id: 'only-hash', url: 'https://mirror.example.org/event-b.jpg', dHash: '0f1e2d3c4b5a6978', seenAtMs: tNow + 5_000, uploader: 'chan_hash' },
    ];

    const unlinked = collapseMediaProvenance(items);
    assert.equal(unlinked.originCount, 2);

    const bridged = collapseMediaProvenance(items, {
      historicalSightings: [
        {
          url: 'https://cdn.example.org/event-a.jpg',
          dHash: '0f1e2d3c4b5a6978',
          firstSeenAtMs: tHist,
          firstSeenUploader: 'first_witness',
          outlet: 'Origin Feed',
        },
      ],
    });
    assert.equal(bridged.originCount, 1);
    assert.equal(bridged.repostCount, 1);
    assert.equal(bridged.origins[0]?.itemCount, 2);
    assert.equal(bridged.origins[0]?.firstSeenUploader, 'first_witness');
    assert.equal(bridged.origins[0]?.firstSeenAt, '2026-10-20T11:00:00.000Z');

    // Also bridge two distinct URL-only current items connected across two historical rows sharing one dHash.
    const urlOnlyCurrent = [
      { id: 'cur-a', url: 'https://cdn.example.org/url-a.jpg', seenAtMs: tNow, uploader: 'chan_a' },
      { id: 'cur-b', url: 'https://mirror.example.org/url-b.jpg', seenAtMs: tNow + 5_000, uploader: 'chan_b' },
      { id: 'unrelated', url: 'https://other.example.org/distinct.jpg', seenAtMs: tNow + 10_000, uploader: 'chan_c' },
    ];
    const multiRowBridged = collapseMediaProvenance(urlOnlyCurrent, {
      historicalSightings: [
        {
          url: 'https://cdn.example.org/url-a.jpg',
          dHash: '0f1e2d3c4b5a6978',
          firstSeenAtMs: tHist - 60_000,
          firstSeenUploader: 'early_src',
          outlet: 'Early Outlet',
        },
        {
          url: 'https://mirror.example.org/url-b.jpg',
          dHash: '0f1e2d3c4b5a6978',
          firstSeenAtMs: tHist,
          firstSeenUploader: 'later_src',
          outlet: 'Later Outlet',
        },
        {
          url: 'https://unrelated-archive.example.org/else.jpg',
          dHash: 'ffffffffffffffff',
          firstSeenAtMs: tHist - 120_000,
          firstSeenUploader: 'other_src',
        },
      ],
    });
    assert.equal(multiRowBridged.originCount, 2);
    assert.equal(multiRowBridged.repostCount, 1);
    assert.equal(multiRowBridged.origins[0]?.itemCount, 2);
    assert.equal(multiRowBridged.origins[0]?.firstSeenUploader, 'early_src');
    assert.equal(multiRowBridged.origins[1]?.itemCount, 1);
  });

  it('rejects out-of-range Date timestamps, breaks title ties deterministically, and picks older batch vs historical prior', () => {
    const claimMs = Date.parse('2026-03-10T12:00:00Z');
    const mar01Ms = Date.parse('2026-03-01T12:00:00Z');
    const mar05Ms = Date.parse('2026-03-05T12:00:00Z');

    const withInvalidTimestamps = [
      { url: 'https://cdn.example.com/over-max.jpg', seenAtMs: 8_640_000_000_000_001, uploader: 'bad_hi' },
      { url: 'https://cdn.example.com/under-min.jpg', seenAtMs: -8_640_000_000_000_001, uploader: 'bad_lo' },
      { url: 'https://cdn.example.com/valid.jpg', seenAtMs: claimMs, uploader: 'ok_user', title: 'Valid strike clip' },
    ];
    const filteredSummary = collapseMediaProvenance(withInvalidTimestamps, {
      historicalSightings: [
        { url: 'https://cdn.example.com/valid.jpg', firstSeenAtMs: 8_640_000_000_000_001, title: 'Bad hist' },
      ],
    });
    assert.equal(filteredSummary.totalItems, 1);
    assert.equal(filteredSummary.originCount, 1);
    assert.equal(filteredSummary.recycledAcrossWindows, false);

    const tieItems = [
      { id: 'same-id', url: 'https://cdn.example.com/tie.jpg', seenAtMs: mar01Ms, uploader: 'u1', outlet: 'o1', title: 'Zulu fire' },
      { id: 'same-id', url: 'https://cdn.example.com/tie.jpg', seenAtMs: mar01Ms, uploader: 'u1', outlet: 'o1', title: 'Alpha fire' },
    ];
    const tieForward = collapseMediaProvenance(tieItems, { currentClaimAtMs: claimMs });
    const tieReversed = collapseMediaProvenance([...tieItems].reverse(), { currentClaimAtMs: claimMs });
    assert.deepEqual(tieReversed, tieForward);
    assert.equal(tieForward.priorTitle, 'Alpha fire');

    const batchOlderThanHistory = collapseMediaProvenance(
      [
        { url: 'https://cdn.example.com/shared.jpg', seenAtMs: mar01Ms, uploader: 'batch_early', title: 'Batch March 1 sighting' },
        { url: 'https://cdn.example.com/shared.jpg', seenAtMs: claimMs, uploader: 'batch_now', title: 'Current claim' },
      ],
      {
        currentClaimAtMs: claimMs,
        historicalSightings: [
          { url: 'https://cdn.example.com/shared.jpg', firstSeenAtMs: mar05Ms, firstSeenUploader: 'hist_mid', title: 'History March 5 sighting' },
        ],
      },
    );
    assert.equal(batchOlderThanHistory.recycledAcrossWindows, true);
    assert.equal(batchOlderThanHistory.priorSeenAt, '2026-03-01T12:00:00.000Z');
    assert.equal(batchOlderThanHistory.priorTitle, 'Batch March 1 sighting');
  });

  it('defaults omitted currentClaimAtMs to per-origin latest member for mixed-window batches', () => {
    const mar01Ms = Date.parse('2026-03-01T12:00:00Z');
    const mar02Ms = Date.parse('2026-03-02T12:00:00Z');
    const mar10Ms = Date.parse('2026-03-10T12:00:00Z');

    // CodeRabbit March 1 / March 10 multi-row historical bridge scenario without currentClaimAtMs
    const bridgedMixedItems = [
      { id: 'cur-a', url: 'https://cdn.example.com/mixed-a.jpg', seenAtMs: mar01Ms, uploader: 'chan_a', title: 'Current March 1 clip' },
      { id: 'cur-b', url: 'https://mirror.example.com/mixed-b.jpg', seenAtMs: mar10Ms, uploader: 'chan_b', title: 'Current March 10 clip' },
    ];
    const bridgedHistory = [
      {
        url: 'https://cdn.example.com/mixed-a.jpg',
        dHash: '0f1e2d3c4b5a6978',
        firstSeenAtMs: mar01Ms,
        firstSeenUploader: 'orig_archive',
        title: 'Historical March 1 archive',
      },
      {
        url: 'https://mirror.example.com/mixed-b.jpg',
        dHash: '0f1e2d3c4b5a6978',
        firstSeenAtMs: mar02Ms,
        firstSeenUploader: 'orig_archive_2',
        title: 'Historical March 2 repost',
      },
    ];
    const omittedClaimMixed = collapseMediaProvenance(bridgedMixedItems, {
      historicalSightings: bridgedHistory,
    });
    const explicitClaimMixed = collapseMediaProvenance(bridgedMixedItems, {
      currentClaimAtMs: mar10Ms,
      historicalSightings: bridgedHistory,
    });
    assert.equal(omittedClaimMixed.originCount, 1);
    assert.equal(omittedClaimMixed.recycledAcrossWindows, true);
    assert.equal(omittedClaimMixed.priorSeenAt, '2026-03-01T12:00:00.000Z');
    assert.equal(omittedClaimMixed.priorTitle, 'Historical March 1 archive');
    assert.deepEqual(omittedClaimMixed, explicitClaimMixed);

    // Direct mixed-window batch without historical sightings
    const directMixed = collapseMediaProvenance([
      { url: 'https://cdn.example.com/direct.jpg', seenAtMs: mar01Ms, uploader: 'u_early', title: 'Batch March 1 clip' },
      { url: 'https://cdn.example.com/direct.jpg', seenAtMs: mar10Ms, uploader: 'u_late', title: 'Batch March 10 clip' },
    ]);
    assert.equal(directMixed.originCount, 1);
    assert.equal(directMixed.recycledAcrossWindows, true);
    assert.equal(directMixed.priorSeenAt, '2026-03-01T12:00:00.000Z');
    assert.equal(directMixed.priorTitle, 'Batch March 1 clip');

    // Within-window batch (23h < 24h default gap) without currentClaimAtMs stays non-recycled
    const withinWindowMs = mar01Ms + 23 * 3_600_000;
    const withinWindow = collapseMediaProvenance(
      [
        { url: 'https://cdn.example.com/recent.jpg', seenAtMs: mar01Ms, uploader: 'u_1' },
        { url: 'https://cdn.example.com/recent.jpg', seenAtMs: withinWindowMs, uploader: 'u_2' },
      ],
      {
        historicalSightings: [
          { url: 'https://cdn.example.com/recent.jpg', firstSeenAtMs: mar01Ms, title: 'Same-day source' },
        ],
      },
    );
    assert.equal(withinWindow.originCount, 1);
    assert.equal(withinWindow.recycledAcrossWindows, false);
    assert.equal(withinWindow.priorSeenAt, null);
  });
});

describe('Uploader-held-out evaluation split, leakage guard, and confidence calibration', () => {
  it('picks whole components closest to targetEvalCount without pulling oversized clusters into evaluation', () => {
    const imbalanced = [
      ...Array.from({ length: 89 }, (_, i) => ({
        id: `big-${i}`,
        uploader: 'giant_network',
        predictedCountry: 'UA',
        actualCountry: 'UA',
        confidence: 0.9,
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `med-${i}`,
        uploader: 'medium_network',
        predictedCountry: 'SD',
        actualCountry: 'SD',
        confidence: 0.85,
      })),
      {
        id: 'tiny-0',
        uploader: 'solo_reporter',
        predictedCountry: 'YE',
        actualCountry: 'YE',
        confidence: 0.8,
      },
    ];
    const split = buildUploaderHoldoutSplit(imbalanced, { evalFraction: 0.1 });
    assert.equal(split.evaluation.length, 10);
    assert.equal(split.reference.length, 90);
    assert.equal(assertZeroUploaderLeakage(split.reference, split.evaluation).valid, true);
  });
  it('groups shared uploaders and reposted origins into non-leaking splits and catches synthetic leakage or blank uploaders', () => {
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

    const missingRefUploader = assertZeroUploaderLeakage(
      [{ ...samples[0], uploader: '   ' }],
      [samples[2]],
    );
    assert.equal(missingRefUploader.valid, false);
    assert.deepEqual(missingRefUploader.missingUploaderSampleIds, ['s1']);

    const missingEvalUploader = assertZeroUploaderLeakage(
      [samples[0]],
      [{ ...samples[2], uploader: '' }],
    );
    assert.equal(missingEvalUploader.valid, false);
    assert.deepEqual(missingEvalUploader.missingUploaderSampleIds, ['s3']);
  });

  it('passes offline uploader-holdout evaluation via scripts/eval-media-provenance.mjs', () => {
    const report = runMediaProvenanceEval();
    assert.equal(report.schemaVersion, SUPPORTED_SCHEMA_VERSION);
    assert.equal(report.passed, true);
    assert.equal(report.leakage.valid, true);
    assert.equal(report.minUnseenLocationConfidence, DEFAULT_MIN_UNSEEN_LOCATION_CONFIDENCE);
    assert.equal(report.calibration.calibrated, true);
    assert.equal(report.calibration.recommendedThreshold, MIN_UNSEEN_LOCATION_CONFIDENCE);
    assert.equal(report.heldOutAtCalibrated.threshold, report.calibration.recommendedThreshold);
    assert.equal(report.heldOutAtCalibrated.confidentWrongCount, 0);
    assert.ok(report.heldOutAtCalibrated.pinnedCount > 0);
    assert.equal(report.heldOutAtMinConfidence.confidentWrongCount, 0);
    assert.ok(report.heldOutAtMinConfidence.pinnedCount > 0);
    assert.ok(report.unseenAtUnsafeLowFloor.confidentWrongCount > 0);
    assert.equal(report.randomControl.leakage.valid, false);
  });

  it('fails closed below MIN_UNSEEN_LOCATION_CONFIDENCE, on invalid thresholds, and on failed calibration', () => {
    assert.equal(gateLocationConfidence(0.749).abstained, true);
    assert.equal(gateLocationConfidence(Number.NaN).abstained, true);
    assert.equal(gateLocationConfidence(null).abstained, true);
    assert.equal(gateLocationConfidence(undefined).abstained, true);
    assert.equal(gateLocationConfidence(-0.1).abstained, true);
    assert.equal(gateLocationConfidence(1.2).abstained, true);

    const nanThresholdGate = gateLocationConfidence(1, Number.NaN);
    assert.equal(nanThresholdGate.allowed, false);
    assert.equal(nanThresholdGate.abstained, true);
    assert.equal(nanThresholdGate.threshold, null);

    const outOfRangeThresholdGate = gateLocationConfidence(1, 1.01);
    assert.equal(outOfRangeThresholdGate.allowed, false);
    assert.equal(outOfRangeThresholdGate.abstained, true);
    assert.equal(outOfRangeThresholdGate.threshold, null);

    const accepted = gateLocationConfidence(0.75);
    assert.equal(accepted.allowed, true);
    assert.equal(accepted.abstained, false);

    const emptyCalibration = calibrateMinLocationConfidence([]);
    assert.equal(emptyCalibration.calibrated, false);
    assert.equal(emptyCalibration.recommendedThreshold, null);
    assert.equal(gateLocationConfidence(1, emptyCalibration.recommendedThreshold).abstained, true);

    const zeroPinnedCalibration = calibrateMinLocationConfidence([
      { id: 'all-low', uploader: 'u_low', predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.3 },
    ]);
    assert.equal(zeroPinnedCalibration.calibrated, false);
    assert.equal(zeroPinnedCalibration.recommendedThreshold, null);
    assert.equal(gateLocationConfidence(1, zeroPinnedCalibration.recommendedThreshold).abstained, true);

    const uncalibratable = calibrateMinLocationConfidence([
      { id: 'bad-max-conf', uploader: 'u_bad', predictedCountry: 'US', actualCountry: 'CA', confidence: 1 },
    ]);
    assert.equal(uncalibratable.calibrated, false);
    assert.equal(uncalibratable.recommendedThreshold, null);
    assert.equal(uncalibratable.chosenMetrics.threshold, null);
    assert.equal(uncalibratable.chosenMetrics.pinnedCount, 0);
    assert.equal(uncalibratable.chosenMetrics.confidentWrongCount, 0);
    const gatedFailedCalibration = gateLocationConfidence(1, uncalibratable.recommendedThreshold);
    assert.equal(gatedFailedCalibration.allowed, false);
    assert.equal(gatedFailedCalibration.abstained, true);
    assert.equal(gatedFailedCalibration.threshold, null);

    const metrics = evaluateLocationConfidenceThreshold([], 0.75);
    assert.equal(metrics.abstentionRate, 1);
  });
});

describe('Fixture versioning and runtime isolation for media-provenance', () => {
  it('rejects missing, non-integer, unsupported schemaVersion values, and blank uploaders in holdout fixtures', () => {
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

      const blankUploaderPath = join(tempDir, 'blank-uploader.json');
      writeFileSync(
        blankUploaderPath,
        JSON.stringify({
          schemaVersion: 1,
          referenceSamples: [
            { id: 'r1', uploader: '  ', predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.9 },
          ],
          evaluationSamples: [],
        }),
      );
      assert.throws(() => loadUploaderHoldoutFixtures(blankUploaderPath), /non-empty uploader is required/);

      const numericOriginPath = join(tempDir, 'numeric-origin.json');
      writeFileSync(
        numericOriginPath,
        JSON.stringify({
          schemaVersion: 1,
          referenceSamples: [
            { id: 'r1', uploader: 'valid_u', originGroupId: 42, predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.9 },
          ],
          evaluationSamples: [],
        }),
      );
      assert.throws(() => loadUploaderHoldoutFixtures(numericOriginPath), /originGroupId must be a string or null/);

      const nullableOriginPath = join(tempDir, 'nullable-origin.json');
      writeFileSync(
        nullableOriginPath,
        JSON.stringify({
          schemaVersion: 1,
          referenceSamples: [
            { id: 'r1', uploader: 'valid_u', originGroupId: null, predictedCountry: 'UA', actualCountry: 'UA', confidence: 0.9 },
          ],
          evaluationSamples: [
            { id: 'e1', uploader: 'valid_v', predictedCountry: 'SD', actualCountry: 'SD', confidence: 0.8 },
          ],
        }),
      );
      assert.equal(loadUploaderHoldoutFixtures(nullableOriginPath).referenceSamples.length, 1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps server/_shared/media-provenance.ts free of Node/UI imports and non-erasable syntax', () => {
    const source = readFileSync(resolve(repoRoot, 'server/_shared/media-provenance.ts'), 'utf8');
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    const builtinSet = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, '')]));
    const specifiers = [
      ...[...codeOnly.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]),
      ...[...codeOnly.matchAll(/\bimport\s+['"]([^'"]+)['"]/g)].map((m) => m[1]),
      ...[...codeOnly.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
      ...[...codeOnly.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]),
    ];
    for (const spec of specifiers) {
      const bare = spec.replace(/^node:/, '');
      const basePkg = bare.split('/')[0];
      assert.equal(
        spec.startsWith('node:') || builtinSet.has(bare) || builtinSet.has(basePkg),
        false,
        `disallowed Node built-in import in media-provenance.ts: ${spec}`,
      );
      assert.equal(
        /src\/components\/|src\/app\//.test(spec),
        false,
        `disallowed UI import in media-provenance.ts: ${spec}`,
      );
    }
    assert.equal(/\benum\s+|\bnamespace\s+/.test(codeOnly), false);
    assert.match(codeOnly, /from '\.\.\/\.\.\/shared\/physical-corroboration\.js'/);
  });
});
