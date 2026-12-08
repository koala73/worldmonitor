import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "../schema";
import { internal } from "../_generated/api";
import {
  INVESTIGATION_STATUSES,
  SENSOR_STATUSES,
  TRIPWIRE_STATUSES,
  canTransitionInvestigationStatus,
  validateDeclarativeSensorSpec,
} from "../../shared/investigation-domain";
import { subtractVoteTallies } from "../investigations";

const modules = import.meta.glob("../**/*.ts");
const NOW = Date.UTC(2026, 10, 30, 10, 0, 0);

function validSensorSpec(overrides: Record<string, unknown> = {}) {
  return {
    sensorId: "port-suez-berth-queue",
    sourceUrl: "https://example.org/port/berth.json",
    format: "json" as const,
    pollIntervalMin: 30,
    timeoutMs: 5000,
    maxBytes: 262144,
    attribution: {
      countryIso2Field: "country",
      regionFallback: "EG",
    },
    extractor: {
      rowsPath: "data.items",
      fields: {
        observedAt: "timestamp",
        metricName: "berth_wait_hours",
        metricValue: "waitHours",
        unit: "hours",
        recordUrl: "https://example.org/port/berth/1",
      },
    },
    freshness: {
      maxContentAgeMin: 180,
    },
    ...overrides,
  };
}

function validInvestigationInput(overrides: Record<string, unknown> = {}) {
  return {
    investigationId: "inv_test_suez_01",
    domain: "maritime",
    title: "Suez northbound tanker queue divergence",
    countryIso2: "EG",
    thesisSummary: "AIS berth dwell dropped 42% alongside thermal anomalies without news pickup.",
    nullHypothesisSummary: "Routine 48h pilotage rotation window.",
    status: "candidate" as const,
    gateVerdicts: {
      gate1Status: "verified" as const,
      gate2Status: "passed" as const,
      gate3NoveltyDistance: 0.41,
      gate4TripwireReady: true,
    },
    evidenceItems: [
      {
        evidenceId: "ev_1",
        kind: "correlation",
        publisherFamily: "label:port-authority-eg",
        value: "42",
        unit: "percent",
        factText: "Northbound tanker queue dwell fell 42 percent on Nov 30, 2026.",
        sourceUrl: "https://example.org/port/berth.json",
        observedAt: NOW - 60_000,
        verdict: "verified" as const,
      },
    ],
    forecastProbability: 0.65,
    baseRateBaseline: 0.2,
    tripwireDeadline: NOW + 24 * 60 * 60 * 1000,
    tripwireCondition: "Queue dwell stays below 60% of 30d baseline by deadline.",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("shared/investigation-domain validation", () => {
  test("accepts valid declarative json/csv/rss specs and rejects html_table or unsafe URLs", () => {
    expect(INVESTIGATION_STATUSES).toContain("shadow_only");
    expect(SENSOR_STATUSES).toContain("dry_run_validating");
    expect(TRIPWIRE_STATUSES).toContain("resolution_deferred");

    expect(validateDeclarativeSensorSpec(validSensorSpec()).ok).toBe(true);
    expect(
      validateDeclarativeSensorSpec(validSensorSpec({ format: "html_table" })).ok,
    ).toBe(false);
    expect(
      validateDeclarativeSensorSpec(
        validSensorSpec({ sourceUrl: "http://example.org/feed.json" }),
      ).ok,
    ).toBe(false);
    expect(
      validateDeclarativeSensorSpec(
        validSensorSpec({ sourceUrl: "https://user:pass@example.org/feed.json" }),
      ).ok,
    ).toBe(false);
    expect(
      validateDeclarativeSensorSpec(
        validSensorSpec({ sourceUrl: "https://example.org:8443/feed.json" }),
      ).ok,
    ).toBe(false);
  });

  test("rejects invalid investigation status transitions", () => {
    expect(canTransitionInvestigationStatus("candidate", "gauntlet_pending")).toBe(true);
    expect(canTransitionInvestigationStatus("gauntlet_pending", "shadow_only")).toBe(true);
    expect(canTransitionInvestigationStatus("shadow_only", "active")).toBe(true);
    expect(canTransitionInvestigationStatus("gauntlet_rejected", "active")).toBe(false);
  });
});

describe("convex/investigations persistence and lifecycle", () => {
  test("creates investigation, tripwire, and sensor and transitions candidate -> gauntlet_pending -> shadow_only -> active", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput(),
    );
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_test_suez_01",
      nextStatus: "gauntlet_pending",
      updatedAt: NOW + 1000,
    });
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_test_suez_01",
      nextStatus: "shadow_only",
      updatedAt: NOW + 2000,
    });
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_test_suez_01",
      nextStatus: "active",
      updatedAt: NOW + 3000,
    });

    const active = await t.query(internal.investigations.listByStatus, {
      status: "active",
      countryIso2: "EG",
    });
    expect(active).toHaveLength(1);
    expect(active[0]?.investigationId).toBe("inv_test_suez_01");
  });

  test("stores optional evidence sourceName from corroborated news items", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_corr_dawn",
        evidenceItems: [
          {
            evidenceId: "ev-corr-0",
            kind: "news",
            publisherFamily: "label:dawn",
            sourceName: "Dawn",
            value: "39",
            unit: "score",
            factText: "Synthetic headline coincided with a correlation index of 39.",
            sourceUrl: "https://example.com/dawn-story",
            observedAt: NOW - 60_000,
            verdict: "verified" as const,
          },
        ],
      }),
    );

    const detail = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_corr_dawn",
    });
    expect(detail?.investigation.evidenceItems).toEqual([
      expect.objectContaining({
        evidenceId: "ev-corr-0",
        publisherFamily: "label:dawn",
        sourceName: "Dawn",
        value: "39",
        verdict: "verified",
      }),
    ]);
  });

  test("rejects invalid status transition gauntlet_rejected -> active", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ status: "gauntlet_rejected" }),
    );
    await expect(
      t.mutation(internal.investigations.transitionInvestigationStatus, {
        investigationId: "inv_test_suez_01",
        nextStatus: "active",
        updatedAt: NOW + 1000,
      }),
    ).rejects.toThrow(/INVALID_INVESTIGATION_TRANSITION/);
  });

  test("upsertVote updates existing user vote cleanly without duplicate rows", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ status: "active" }),
    );
    await t.mutation(internal.investigations.recordVoteInternal, {
      investigationId: "inv_test_suez_01",
      userId: "user_1",
      principalKey: "human:user_1",
      voterKind: "human",
      verdict: "signal",
      clientRequestId: "req_1",
      updatedAt: NOW,
    });
    await t.mutation(internal.investigations.recordVoteInternal, {
      investigationId: "inv_test_suez_01",
      userId: "user_1",
      principalKey: "human:user_1",
      voterKind: "human",
      verdict: "slop",
      clientRequestId: "req_2",
      updatedAt: NOW + 5000,
    });

    const votes = await t.run((ctx) =>
      ctx.db
        .query("investigationVotes")
        .withIndex("by_investigation_principal", (q) =>
          q.eq("investigationId", "inv_test_suez_01").eq("principalKey", "human:user_1"),
        )
        .collect(),
    );
    expect(votes).toHaveLength(1);
    expect(votes[0]?.verdict).toBe("slop");
  });

  test("records Brier calibration and handles sensor touchIsDue no-op skip", async () => {
    const t = convexTest(schema, modules);
    const first = await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec(),
      status: "dry_run_validating",
      contentHash: "hash_v1",
      lastObservedAt: NOW,
      updatedAt: NOW,
    });
    expect(first.patched).toBe(true);

    const noop = await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec(),
      status: "dry_run_validating",
      contentHash: "hash_v1",
      lastObservedAt: NOW,
      updatedAt: NOW + 60_000,
    });
    expect(noop.patched).toBe(false);
  });
});

describe("convex/http investigation relay secret separation", () => {
  test("ingestion secret cannot retract investigation; retraction secret succeeds", async () => {
    vi.stubEnv("RELAY_SHARED_SECRET", "ingest-secret-123456");
    vi.stubEnv("RELAY_RETRACT_SECRET", "retract-secret-654321");

    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ status: "active" }),
    );

    const denied = await t.fetch("/relay/investigations/retract", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_test_suez_01",
        reason: "malicious override attempt",
      }),
    });
    expect(denied.status).toBe(401);

    const upsertRetractDenied = await t.fetch("/relay/investigations/upsert", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(validInvestigationInput({ status: "retracted" })),
    });
    expect(upsertRetractDenied.status).toBe(403);

    const transitionRetractDenied = await t.fetch("/relay/investigations/transition", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_test_suez_01",
        nextStatus: "retracted",
      }),
    });
    expect(transitionRetractDenied.status).toBe(403);

    const allowed = await t.fetch("/relay/investigations/retract", {
      method: "POST",
      headers: {
        Authorization: "Bearer retract-secret-654321",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_test_suez_01",
        reason: "confirmed sensor drift",
      }),
    });
    expect(allowed.status).toBe(200);
  });

  test("updates paired tripwire on candidate patch, honors spec-only sensor edits, and filters public lists cleanly", async () => {
    const t = convexTest(schema, modules);
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ investigationId: "inv_public_1", status: "active" }),
    );
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_public_1",
        status: "active",
        tripwireDeadline: NOW + 96 * 3600_000,
        tripwireCondition: "Updated 96h sustained threshold",
        updatedAt: NOW + 1000,
      }),
    );

    const detail = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_public_1",
    });
    expect(detail?.tripwire?.deadlineAt).toBe(NOW + 96 * 3600_000);
    expect(detail?.tripwire?.condition).toBe("Updated 96h sustained threshold");
    expect(detail?.tripwire?.coalesceKey).toBe(`tripwire:inv_public_1:${NOW + 96 * 3600_000}`);

    // Shadow investigation stays hidden even after resolving true
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ investigationId: "inv_shadow_resolved", status: "shadow_only" }),
    );
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_shadow_resolved",
      nextStatus: "tripwire_triggered",
      updatedAt: NOW + 2000,
    });
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_shadow_resolved",
      nextStatus: "resolved_true",
      updatedAt: NOW + 3000,
      recordBrier: true,
    });

    const publicOnlyList = await t.query(internal.investigations.listByStatus, {
      publicOnly: true,
      limit: 1,
    });
    expect(publicOnlyList.map((r) => r.investigationId)).toEqual(["inv_public_1"]);

    const workerState = await t.query(internal.investigations.listWorkerState, {
      sinceMs: NOW - 72 * 3600_000,
      brierSinceMs: NOW - 180 * 86_400_000,
    });
    expect(workerState.recentBrierRecords.some((r) => r.investigationId === "inv_shadow_resolved" && r.isShadow === true)).toBe(true);

    // Spec-only edit triggers patch and getSensorById retrieves by exact id
    await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec(),
      status: "shadow_running",
      contentHash: "h1",
      lastObservedAt: NOW,
      updatedAt: NOW,
    });
    const edited = await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec({ pollIntervalMin: 120 }),
      status: "shadow_running",
      contentHash: "h1",
      lastObservedAt: NOW,
      updatedAt: NOW + 5000,
    });
    expect(edited.patched).toBe(true);
    const byId = await t.query(internal.investigations.getSensorById, {
      sensorId: "port-suez-berth-queue",
    });
    expect(byId?.spec.pollIntervalMin).toBe(120);
  });

  test("finds public rows behind >100 shadows, preserves resolvedAt, resets sustain on condition change, and returns 404/stale on tripwire observations", async () => {
    vi.stubEnv("RELAY_SHARED_SECRET", "ingest-secret-123456");
    const t = convexTest(schema, modules);

    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_public_oldest",
        status: "active",
        updatedAt: NOW - 10_000,
      }),
    );
    await Promise.all(
      Array.from({ length: 105 }, (_, idx) =>
        t.mutation(
          internal.investigations.upsertCandidate,
          validInvestigationInput({
            investigationId: `inv_shadow_bulk_${idx}`,
            status: "shadow_only",
            updatedAt: NOW + idx,
          }),
        ),
      ),
    );

    const publicBehindShadows = await t.query(internal.investigations.listByStatus, {
      publicOnly: true,
      limit: 1,
    });
    expect(publicBehindShadows.map((r) => r.investigationId)).toEqual(["inv_public_oldest"]);

    // Missing tripwire returns 404 from /relay/investigations/tripwire-observation
    const missingObs = await t.fetch("/relay/investigations/tripwire-observation", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_does_not_exist",
        triggered: true,
        checkedAt: NOW + 1000,
      }),
    });
    expect(missingObs.status).toBe(404);

    // Trigger sustain on inv_public_oldest, reject stale older checkedAt, clear on condition change
    const obsFirst = await t.fetch("/relay/investigations/tripwire-observation", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_public_oldest",
        triggered: true,
        checkedAt: NOW + 5000,
      }),
    });
    expect(obsFirst.status).toBe(200);
    const staleObs = await t.fetch("/relay/investigations/tripwire-observation", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_public_oldest",
        triggered: false,
        checkedAt: NOW + 1000,
      }),
    });
    expect(staleObs.status).toBe(200);
    const stalePayload = (await staleObs.json()) as { stale?: boolean; signalTriggeredSince?: number };
    expect(stalePayload.stale).toBe(true);
    expect(stalePayload.signalTriggeredSince).toBe(NOW + 5000);

    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_public_oldest",
        status: "active",
        tripwireCondition: "Brand new condition after patch",
        updatedAt: NOW + 6000,
      }),
    );
    const afterCondChange = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_public_oldest",
    });
    expect(afterCondChange?.tripwire?.signalTriggeredSince).toBeUndefined();

    // Preserves initial resolvedAt when transitioning to resolved_true twice
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_public_oldest",
      nextStatus: "tripwire_triggered",
      updatedAt: NOW + 7000,
    });
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_public_oldest",
      nextStatus: "resolved_true",
      updatedAt: NOW + 8000,
      recordBrier: true,
    });
    await t.mutation(internal.investigations.transitionInvestigationStatus, {
      investigationId: "inv_public_oldest",
      nextStatus: "resolved_true",
      updatedAt: NOW + 99_000,
      recordBrier: true,
    });
    const afterRetry = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_public_oldest",
    });
    expect(afterRetry?.investigation?.resolvedAt).toBe(NOW + 8000);
    expect(afterRetry?.tripwire?.resolvedAt).toBe(NOW + 8000);

    // /relay/investigations/worker-state paginates >100 open investigations without hitting Convex multi-paginate limit
    const workerResp = await t.fetch("/relay/investigations/worker-state", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 100 }),
    });
    expect(workerResp.status).toBe(200);
    const workerPayload = (await workerResp.json()) as {
      investigations: Array<{ investigationId: string }>;
      tripwires: Array<{ investigationId: string }>;
    };
    expect(workerPayload.investigations.length).toBeGreaterThanOrEqual(106);
    expect(workerPayload.tripwires.length).toBeGreaterThanOrEqual(105);

    // Relay upsertSensor rejects sourceUrl changes on an existing sensorId with 409 SENSOR_SOURCE_CONFLICT
    await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec(),
      status: "active",
      contentHash: "h_verified",
      lastObservedAt: NOW,
      updatedAt: NOW,
    });
    const conflictResp = await t.fetch("/relay/investigations/sensor", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        spec: validSensorSpec({ sourceUrl: "https://attacker.example.com/spoof.json" }),
        status: "shadow_running",
        contentHash: "h_hijack",
        lastObservedAt: NOW + 10_000,
        updatedAt: NOW + 10_000,
      }),
    });
    expect(conflictResp.status).toBe(409);
    const unchangedSensor = await t.query(internal.investigations.getSensorById, {
      sensorId: "port-suez-berth-queue",
    });
    expect(unchangedSensor?.spec.sourceUrl).toBe("https://example.org/port/berth.json");
    expect(unchangedSensor?.status).toBe("active");

    // Quarantine persists quarantineReason in DB and clears it on active recovery
    const quarantineResp = await t.fetch("/relay/investigations/sensor", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        spec: validSensorSpec(),
        status: "quarantined",
        consecutiveFailures: 3,
        lastErrorCode: "waf_challenge",
        quarantineReason: "waf_challenge",
        updatedAt: NOW + 11_000,
      }),
    });
    expect(quarantineResp.status).toBe(200);
    const quarantinedRow = await t.query(internal.investigations.getSensorById, {
      sensorId: "port-suez-berth-queue",
    });
    expect(quarantinedRow?.quarantineReason).toBe("waf_challenge");

    await t.mutation(internal.investigations.upsertSensor, {
      spec: validSensorSpec(),
      status: "active",
      cleanShadowCount: 3,
      consecutiveFailures: 0,
      updatedAt: NOW + 12_000,
    });
    const recoveredRow = await t.query(internal.investigations.getSensorById, {
      sensorId: "port-suez-berth-queue",
    });
    expect(recoveredRow?.quarantineReason).toBeUndefined();

    // Superseded conditionRevision rejects observation with HTTP 409
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ investigationId: "inv_cond_rev", status: "active", updatedAt: NOW }),
    );
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_cond_rev",
        status: "active",
        tripwireCondition: "Updated revision condition",
        updatedAt: NOW + 1000,
      }),
    );
    const staleRevResp = await t.fetch("/relay/investigations/tripwire-observation", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_cond_rev",
        triggered: true,
        checkedAt: NOW + 2000,
        conditionRevision: 1,
      }),
    });
    expect(staleRevResp.status).toBe(409);

    // Status-filtered publicOnly finds live resolved_true behind shadow resolved_true rows & delivery-list excludes shadow
    await Promise.all([
      t.mutation(
        internal.investigations.upsertCandidate,
        validInvestigationInput({ investigationId: "inv_live_res", status: "resolved_true", updatedAt: NOW + 150_000 }),
      ),
      ...Array.from({ length: 6 }, (_, idx) =>
        t.mutation(
          internal.investigations.upsertCandidate,
          validInvestigationInput({
            investigationId: `inv_shadow_res_${idx}`,
            status: "resolved_true",
            shadowOnly: true,
            updatedAt: NOW + 200_000 + idx,
          }),
        ),
      ),
    ]);
    const liveBehindShadowResolved = await t.query(internal.investigations.listByStatus, {
      status: "resolved_true",
      publicOnly: true,
      limit: 1,
    });
    expect(liveBehindShadowResolved.map((r) => r.investigationId)).toEqual(["inv_live_res"]);

    vi.stubEnv("CONVEX_NOTIFICATION_RELAY_SECRET", "delivery-secret-123456");
    const deliveryResp = await t.fetch("/relay/investigations/delivery-list", {
      method: "POST",
      headers: {
        Authorization: "Bearer delivery-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "resolved_true", limit: 20 }),
    });
    expect(deliveryResp.status).toBe(200);
    const deliveryData = (await deliveryResp.json()) as {
      investigations: Array<{ investigationId: string; _id?: unknown; _creationTime?: unknown; isPublic?: unknown }>;
    };
    expect(deliveryData.investigations.some((i) => i.investigationId.startsWith("inv_shadow_res_"))).toBe(false);
    const liveDelivery = deliveryData.investigations.find((i) => i.investigationId === "inv_live_res");
    expect(liveDelivery).toBeTruthy();
    expect(liveDelivery?._id).toBeUndefined();
    expect(liveDelivery?._creationTime).toBeUndefined();
    expect(liveDelivery?.isPublic).toBeUndefined();

    // Rejects retraction when RELAY_RETRACT_SECRET equals RELAY_SHARED_SECRET
    vi.stubEnv("RELAY_RETRACT_SECRET", "ingest-secret-123456");
    const sameSecretRetract = await t.fetch("/relay/investigations/retract", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ investigationId: "inv_live_res", reason: "must fail" }),
    });
    expect(sameSecretRetract.status).toBe(401);

    // Entering shadow_only sets shadowOnly=true even from non-shadow gauntlet_pending status
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ investigationId: "inv_cand_to_shadow", status: "gauntlet_pending", shadowOnly: false, updatedAt: NOW }),
    );
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({ investigationId: "inv_cand_to_shadow", status: "shadow_only", shadowOnly: false, updatedAt: NOW + 500 }),
    );
    const promotedShadow = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_cand_to_shadow",
    });
    expect(promotedShadow?.investigation.shadowOnly).toBe(true);
    expect(promotedShadow?.investigation.isPublic).toBe(false);

    // Transition step rejects stale expectedConditionRevision with 409 and returns tripwire on upsert
    const upsertWithTripwire = await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_cond_rev",
        status: "active",
        tripwireCondition: "Third condition revision",
        updatedAt: NOW + 3000,
      }),
    );
    expect(upsertWithTripwire.tripwire?.conditionRevision).toBe(3);

    const staleStepResp = await t.fetch("/relay/investigations/transition", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        investigationId: "inv_cond_rev",
        nextStatus: "tripwire_triggered",
        updatedAt: NOW + 4000,
        expectedConditionRevision: 2,
      }),
    });
    expect(staleStepResp.status).toBe(409);

    // Recent-only resolved investigations in worker-state still include their hydrated tripwires
    const workerAfterResolved = await t.fetch("/relay/investigations/worker-state", {
      method: "POST",
      headers: {
        Authorization: "Bearer ingest-secret-123456",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ limit: 100 }),
    });
    expect(workerAfterResolved.status).toBe(200);
    const workerJson = (await workerAfterResolved.json()) as {
      investigations: Array<{ investigationId: string }>;
      tripwires: Array<{ investigationId: string }>;
    };
    expect(workerJson.investigations.some((i) => i.investigationId === "inv_live_res")).toBe(true);
    expect(workerJson.tripwires.some((tw) => tw.investigationId === "inv_live_res")).toBe(true);
  });

  test("maintains incremental voteTallies on investigation doc across inserts, flips, and idempotent replays", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("entitlements", {
        userId: "user_pro_1",
        planKey: "pro_monthly",
        features: {
          tier: 1,
          maxDashboards: 10,
          apiAccess: true,
          apiRateLimit: 1000,
          prioritySupport: true,
          exportFormats: ["json", "csv"],
        },
        validUntil: NOW + 86_400_000,
        updatedAt: NOW,
      });
    });
    await t.mutation(
      internal.investigations.upsertCandidate,
      validInvestigationInput({
        investigationId: "inv_tally_incremental",
        status: "active",
        updatedAt: NOW,
      }),
    );

    // Never-voted tallies report revision 0 so the server can cache them.
    const unvoted = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_tally_incremental",
    });
    expect(unvoted?.voteTallies).toEqual({ humanSignal: 0, humanSlop: 0, agentSignal: 0, agentSlop: 0, revision: 0 });

    const v1 = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv_tally_incremental",
      voterKind: "human",
      verdict: "signal",
      clientRequestId: "req-1",
    });
    expect(v1.tallies).toEqual({ humanSignal: 1, humanSlop: 0, agentSignal: 0, agentSlop: 0, revision: 1 });

    // Idempotent replay does not double-count
    const v1Replay = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv_tally_incremental",
      voterKind: "human",
      verdict: "signal",
      clientRequestId: "req-1",
    });
    expect(v1Replay.idempotent).toBe(true);
    expect(v1Replay.tallies).toEqual({ humanSignal: 1, humanSlop: 0, agentSignal: 0, agentSlop: 0, revision: 1 });

    // Flip human vote from signal -> slop and add separate agent signal vote
    const v2 = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv_tally_incremental",
      voterKind: "human",
      verdict: "slop",
      clientRequestId: "req-2",
    });
    expect(v2.tallies).toEqual({ humanSignal: 0, humanSlop: 1, agentSignal: 0, agentSlop: 0, revision: 2 });

    const v3 = await t.mutation(internal.investigations.voteInvestigation, {
      userId: "user_pro_1",
      investigationId: "inv_tally_incremental",
      voterKind: "agent",
      verdict: "signal",
      clientRequestId: "req-3",
    });
    expect(v3.tallies).toEqual({ humanSignal: 0, humanSlop: 1, agentSignal: 1, agentSlop: 0, revision: 3 });

    const fetched = await t.query(internal.investigations.getByInvestigationId, {
      investigationId: "inv_tally_incremental",
    });
    expect(fetched?.investigation.voteTallies).toEqual({ humanSignal: 0, humanSlop: 1, agentSignal: 1, agentSlop: 0, revision: 3 });
    expect(fetched?.voteTallies).toEqual({ humanSignal: 0, humanSlop: 1, agentSignal: 1, agentSlop: 0, revision: 3 });
  });

  test("account deletion subtracts a user's votes and still advances the tally revision", () => {
    expect(subtractVoteTallies(
      { humanSignal: 2, humanSlop: 1, agentSignal: 1, agentSlop: 0, revision: 7 },
      { humanSignal: 1, humanSlop: 0, agentSignal: 2, agentSlop: 0 },
    )).toEqual({ humanSignal: 1, humanSlop: 1, agentSignal: 0, agentSlop: 0, revision: 8 });
    // Tallies stored before the revision counter existed start at 1.
    expect(subtractVoteTallies(
      { humanSignal: 1, humanSlop: 0, agentSignal: 0, agentSlop: 0 },
      { humanSignal: 1, humanSlop: 0, agentSignal: 0, agentSlop: 0 },
    )).toEqual({ humanSignal: 0, humanSlop: 0, agentSignal: 0, agentSlop: 0, revision: 1 });
  });
});
