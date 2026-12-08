import type { ActionCtx } from "../../_generated/server";
import {
  collectLifecycleExperimentReadout,
  type LifecycleExperimentReadout,
  READOUT_MAX_PAGES_PER_COHORT,
  READOUT_PAGE_SIZE,
} from "../../lifecycle/readout";
import type { AdapterResult } from "../types";
import { errorAdapterResult, okAdapterResult, toAdapterError } from "./index";

export type LifecycleQueryRunner = Pick<ActionCtx, "runQuery">;

export interface FetchLifecycleCohortParams {
  ctx: LifecycleQueryRunner;
  now?: number;
  budgetMs?: number;
  pageSize?: number;
  maxPagesPerCohort?: number;
  collector?: (
    ctx: LifecycleQueryRunner,
    opts?: { now?: number; pageSize?: number; maxPagesPerCohort?: number; deadlineMs?: number },
  ) => Promise<LifecycleExperimentReadout>;
}

/**
 * Wraps the bounded paginated Convex query across `lifecycleEnrollments` and
 * its 8 joined tables (`users`, `digestTrials`, `followedCountries`,
 * `entitlements`, `subscriptions`, `lifecycleEmails`, `emailEngagementEvents`,
 * `emailSuppressions`) behind the unified AdapterResult contract.
 */
export async function fetchLifecycleCohortMetrics(
  params: FetchLifecycleCohortParams,
): Promise<AdapterResult<LifecycleExperimentReadout>> {
  const now = params.now ?? Date.now();
  const collector = params.collector ?? collectLifecycleExperimentReadout;
  const deadlineMs = params.budgetMs !== undefined ? Date.now() + params.budgetMs : undefined;
  try {
    const readout = await collector(params.ctx, {
      now,
      pageSize: params.pageSize ?? READOUT_PAGE_SIZE,
      maxPagesPerCohort: params.maxPagesPerCohort ?? READOUT_MAX_PAGES_PER_COHORT,
      deadlineMs,
    });
    const notes: string[] = [];
    if (readout.treatmentTruncated) notes.push("treatment arm hit pagination cap");
    if (readout.holdoutTruncated) notes.push("holdout arm hit pagination cap");

    return okAdapterResult(
      "convex-table",
      readout,
      {
        complete: !readout.truncated,
        partial: readout.truncated,
        truncated: readout.truncated,
        notes,
      },
      { asOfMs: readout.generatedAt, ageMs: Math.max(0, now - readout.generatedAt), stale: false },
    );
  } catch (err) {
    return errorAdapterResult("convex-table", toAdapterError(err, "convex-table"));
  }
}
