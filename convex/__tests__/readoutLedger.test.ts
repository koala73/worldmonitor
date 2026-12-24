import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { internal } from "../_generated/api";
import { ResendSendError } from "../lib/resendEmail";
import {
  BLOB_RETENTION_DAYS,
  MAX_DIGEST_PAYLOAD_BYTES,
  READOUT_RETRY_DELAYS_MS,
  READOUT_RETRY_MAX_AGE_MS,
  enforceDigestSizeBound,
  isRetryableResendError,
  utf8ByteLength,
} from "../readouts/ledger";
import { DIGEST_EXPERIMENT_ID, type DigestRenderedData, type StoredEmailPayload } from "../readouts/types";
import schema from "../schema";

const modules = import.meta.glob("../**/*.ts");

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.parse("2026-12-08T14:35:00Z");

function sampleDigestData(date = "2026-12-08"): DigestRenderedData {
  return {
    date,
    generatedAt: BASE_NOW,
    subject: `[WM] Daily readout ${date}: 4 running`,
    counts: {
      readyToClose: 0,
      kill: 0,
      broken: 0,
      guardrailAlerts: 0,
      inconclusiveAction: 0,
      running: 4,
    },
    needsYou: [],
    activeRows: [],
    finalReadouts: [],
    detailSections: [],
  };
}

function samplePayload(date = "2026-12-08"): StoredEmailPayload {
  return {
    to: "elie@worldmonitor.app",
    subject: `[WM] Daily readout ${date}: 4 running`,
    html: "<html><body>digest</body></html>",
    text: "digest\n",
  };
}

describe("readoutRuns unified ledger", () => {
  test("isRetryableResendError classifies 408/429/5xx/network/concurrent-409 as retryable and permanent 4xx as non-retryable", () => {
    expect(isRetryableResendError(new Error("socket hangup"))).toBe(true);
    expect(isRetryableResendError(new ResendSendError(408, "timeout"))).toBe(true);
    expect(isRetryableResendError(new ResendSendError(429, "rate limit"))).toBe(true);
    expect(isRetryableResendError(new ResendSendError(503, "unavailable"))).toBe(true);
    expect(
      isRetryableResendError(
        new ResendSendError(409, JSON.stringify({ name: "concurrent_idempotent_requests" })),
      ),
    ).toBe(true);
    expect(
      isRetryableResendError(
        new ResendSendError(409, JSON.stringify({ name: "invalid_idempotent_request" })),
      ),
    ).toBe(false);
    expect(isRetryableResendError(new ResendSendError(422, "bad address"))).toBe(false);
    expect(isRetryableResendError(new ResendSendError(401, "unauthorized"))).toBe(false);
  });

  test("claimSendPayload enforces claim -> byte-identical reuse -> already_sent -> 20h expiry", async () => {
    const t = convexTest(schema, modules);
    const p1 = samplePayload("2026-12-08");
    const d1 = sampleDigestData("2026-12-08");

    const first = await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      kind: "digest",
      now: BASE_NOW,
      payload: p1,
      renderedData: d1,
    });
    expect(first.outcome).toBe("claimed");
    expect(first.payload).toEqual(p1);

    // Re-claiming within 20h with different text MUST return the byte-identical first payload
    const second = await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      kind: "digest",
      now: BASE_NOW + 60_000,
      payload: { ...p1, text: "CHANGED" },
      renderedData: d1,
    });
    expect(second.outcome).toBe("reused");
    expect(second.payload).toEqual(p1);

    // Marking delivered transitions to already_sent
    const marked = await t.mutation(internal.readouts.ledger.markSendDelivered, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      now: BASE_NOW + 120_000,
      resendId: "re_123",
      keepPayload: true,
    });
    expect(marked).toBe(true);

    const third = await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-08",
      kind: "digest",
      now: BASE_NOW + 180_000,
      payload: p1,
      renderedData: d1,
    });
    expect(third.outcome).toBe("already_sent");

    // Claiming an expired pending row (>20h) marks it abandoned
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-09",
      kind: "digest",
      now: BASE_NOW,
      payload: samplePayload("2026-12-09"),
      renderedData: sampleDigestData("2026-12-09"),
    });
    const expired = await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-12-09",
      kind: "digest",
      now: BASE_NOW + READOUT_RETRY_MAX_AGE_MS + 1_000,
      payload: samplePayload("2026-12-09"),
      renderedData: sampleDigestData("2026-12-09"),
    });
    expect(expired.outcome).toBe("retry_window_expired");
    const row = await t.query(internal.readouts.ledger.getDigestByDate, { date: "2026-12-09" });
    expect(row?.status).toBe("abandoned");
  });

  test("scheduleReadoutRetry uses 15m/1h/3h/6h backoff, deduplicates fromAttempt, and exhausts cleanly", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(BASE_NOW);
      const t = convexTest(schema, modules);
      await t.mutation(internal.readouts.ledger.claimSendPayload, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: "2026-12-10",
        kind: "digest",
        now: BASE_NOW,
        payload: samplePayload("2026-12-10"),
        renderedData: sampleDigestData("2026-12-10"),
      });

      let cursorNow = BASE_NOW;
      for (let i = 0; i < READOUT_RETRY_DELAYS_MS.length; i++) {
        const res = await t.mutation(internal.readouts.ledger.scheduleReadoutRetry, {
          experimentId: DIGEST_EXPERIMENT_ID,
          period: "2026-12-10",
          now: cursorNow,
          fromAttempt: i,
        });
        expect(res.outcome).toBe("scheduled");
        if (res.outcome === "scheduled") {
          expect(res.nextAttempt).toBe(i + 1);
          expect(res.nextRetryAt).toBe(cursorNow + READOUT_RETRY_DELAYS_MS[i]!);
        }

        // Duplicate call with same fromAttempt before nextRetryAt -> already_scheduled
        const dup = await t.mutation(internal.readouts.ledger.scheduleReadoutRetry, {
          experimentId: DIGEST_EXPERIMENT_ID,
          period: "2026-12-10",
          now: cursorNow + 1_000,
          fromAttempt: i,
        });
        expect(dup.outcome).toBe("already_scheduled");
        cursorNow += READOUT_RETRY_DELAYS_MS[i]!;
      }

      // 5th failure exhausts retries and abandons the row
      const exhausted = await t.mutation(internal.readouts.ledger.scheduleReadoutRetry, {
        experimentId: DIGEST_EXPERIMENT_ID,
        period: "2026-12-10",
        now: cursorNow,
        fromAttempt: READOUT_RETRY_DELAYS_MS.length,
      });
      expect(exhausted.outcome).toBe("exhausted");
      const row = await t.query(internal.readouts.ledger.getDigestByDate, { date: "2026-12-10" });
      expect(row?.status).toBe("abandoned");
    } finally {
      vi.useRealTimers();
    }
  });

  test("enforceDigestSizeBound trims oversized detail rows and caps serialized size <= 512 KB", () => {
    const bigRows = Array.from({ length: 400 }, (_, i) => [
      `row-${i}`,
      "x".repeat(400),
      "y".repeat(400),
    ]);
    const bigData: DigestRenderedData = {
      ...sampleDigestData("2026-12-08"),
      detailSections: [
        {
          experimentId: "alert-quality",
          title: "Alert quality",
          linkedIssue: null,
          period: "2026-W50",
          verdict: "PASS",
          phase: "running",
          slots: [
            {
              kind: "table",
              title: "Huge table",
              headers: ["A", "B", "C"],
              rows: bigRows,
            },
          ],
        },
      ],
    };
    const bigPayload: StoredEmailPayload = {
      ...samplePayload("2026-12-08"),
      html: `<html>${"z".repeat(400_000)}</html>`,
      text: "t".repeat(150_000),
    };

    const bounded = enforceDigestSizeBound(bigPayload, bigData, MAX_DIGEST_PAYLOAD_BYTES);
    expect(bounded.trimmed).toBe(true);
    expect(
      utf8ByteLength(JSON.stringify({ p: bounded.payload, d: bounded.renderedData })),
    ).toBeLessThanOrEqual(MAX_DIGEST_PAYLOAD_BYTES);
    const trimmedSlot = bounded.renderedData.detailSections[0]!.slots[0]!;
    expect(trimmedSlot.kind).toBe("table");
    if (trimmedSlot.kind === "table") {
      expect(trimmedSlot.rows.length).toBe(10);
      expect(trimmedSlot.note).toContain("390 rows omitted for storage budget");
    }

    // Pathological 530 KB note slot + multi-byte non-ASCII still fits <= 512 KB with valid HTML
    const hugeNoteData: DigestRenderedData = {
      ...sampleDigestData("2026-12-08"),
      detailSections: [
        {
          experimentId: "alert-quality",
          title: "Alert quality",
          linkedIssue: null,
          period: "2026-W50",
          verdict: "PASS",
          phase: "running",
          slots: [{ kind: "note", title: "Huge", lines: ["🔥".repeat(160_000)] }],
        },
      ],
    };
    const boundedNote = enforceDigestSizeBound(samplePayload("2026-12-08"), hugeNoteData, MAX_DIGEST_PAYLOAD_BYTES);
    expect(boundedNote.trimmed).toBe(true);
    expect(
      utf8ByteLength(JSON.stringify({ p: boundedNote.payload, d: boundedNote.renderedData })),
    ).toBeLessThanOrEqual(MAX_DIGEST_PAYLOAD_BYTES);
    expect(boundedNote.payload.html).toContain("</html>");
  });

  test("a delayed digest cannot retire a running period or its replacement final", async () => {
    const t = convexTest(schema, modules);
    const spec = { experimentId: "alert-preclassifier-loss", period: "2026-12-24" };
    for (const [i, phase] of (["final", "running", "final"] as const).entries()) {
      await t.mutation(internal.readouts.ledger.recordEvaluation, {
        ...spec, evaluatedAt: BASE_NOW + i, verdict: i === 2 ? "PASS" : "KILL",
        phase, needsAction: true, evaluation: { ...spec, phase },
      });
      if (i > 0) {
        expect(await t.mutation(internal.readouts.ledger.markSpecsFinalDelivered, {
          digestDate: spec.period, specs: [{ ...spec, evaluatedAt: BASE_NOW }],
        })).toBe(0);
      }
    }
    expect(await t.query(internal.readouts.ledger.getFinalDeliveredRow, {
      experimentId: spec.experimentId,
    })).toBeNull();
  });

  test("markSpecsFinalDelivered stamps finalDeliveredDate and pruneOldReadoutBlobs strips only >90d raw payloads", async () => {
    const t = convexTest(schema, modules);

    await t.mutation(internal.readouts.ledger.recordEvaluation, {
      experimentId: "sign-up-escape",
      period: "2026-W51",
      evaluatedAt: BASE_NOW,
      verdict: "PASS",
      phase: "final",
      needsAction: true,
      nextAction: "Close #11510",
      evaluation: { experimentId: "sign-up-escape", verdict: "PASS" },
    });

    const stamped = await t.mutation(internal.readouts.ledger.markSpecsFinalDelivered, {
      digestDate: "2026-12-14",
      specs: [{ experimentId: "sign-up-escape", period: "2026-W51", evaluatedAt: BASE_NOW }],
    });
    expect(stamped).toBe(1);

    const finalRow = await t.query(internal.readouts.ledger.getFinalDeliveredRow, {
      experimentId: "sign-up-escape",
    });
    expect(finalRow?.finalDeliveredDate).toBe("2026-12-14");

    // Seed one old digest (100d old) and one recent digest (10d old)
    const oldAt = BASE_NOW - (BLOB_RETENTION_DAYS + 10) * DAY_MS;
    const recentAt = BASE_NOW - 10 * DAY_MS;

    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-08-30",
      kind: "digest",
      now: oldAt,
      payload: samplePayload("2026-08-30"),
      renderedData: sampleDigestData("2026-08-30"),
    });
    await t.mutation(internal.readouts.ledger.claimSendPayload, {
      experimentId: DIGEST_EXPERIMENT_ID,
      period: "2026-11-28",
      kind: "digest",
      now: recentAt,
      payload: samplePayload("2026-11-28"),
      renderedData: sampleDigestData("2026-11-28"),
    });

    const pruneRes = await t.mutation(internal.readouts.ledger.pruneOldReadoutBlobs, {
      now: BASE_NOW,
    });
    expect(pruneRes.pruned).toBe(1);

    const oldRow = await t.query(internal.readouts.ledger.getDigestByDate, { date: "2026-08-30" });
    expect(oldRow?.payload).toBeUndefined();
    expect(oldRow?.renderedData).toBeDefined();
    expect(oldRow?.blobsPrunedAt).toBe(BASE_NOW);

    const recentRow = await t.query(internal.readouts.ledger.getDigestByDate, { date: "2026-11-28" });
    expect(recentRow?.payload).toBeDefined();
  });
});
