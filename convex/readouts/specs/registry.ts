import {
  type ReadoutSpecDefinition,
  type SpecMetadata,
  buildSpecSchedule,
  isReservedExperimentId,
} from "../types";
import { alertPreclassifierLossSpec } from "./alertPreclassifierLoss";
import { alertQualitySpec } from "./alertQuality";
import { checkoutAvailabilitySpec } from "./checkoutAvailability";
import { criticalPageShadowSpec } from "./criticalPageShadow";
import { headlineDecisionsSpec } from "./headlineDecisions";
import { lifecycleExperimentSpec } from "./lifecycleExperiment";
import { liveNewsBloombergHlsSpec } from "./liveNewsBloombergHls";
import { liveVideoSourcesSpec } from "./liveVideoSources";
import { livingInvestigationsShadowSpec } from "./livingInvestigationsShadow";
import { mcpHostHealthSpec } from "./mcpHostHealth";
import { openRouterCreditsSpec } from "./openRouterCredits";
import { proCheckoutChooserSpec } from "./proCheckoutChooser";
import { rssCountryCompressionSpec } from "./rssCountryCompression";
import { seoAnswerPagesSpec } from "./seoAnswerPages";
import { signUpEscapeSpec } from "./signUpEscape";
import { signupToTrialRateSpec } from "./signupToTrialRate";
import { wmAnalystAdoptionSpec } from "./wmAnalystAdoption";
import { xPostsSpec } from "./xPosts";

/**
 * Validates a spec registry list: rejects duplicate IDs, empty IDs, and
 * reserved `__`-prefixed IDs (which belong to `__digest__` and `__alert__/*`
 * delivery rows).
 */
export function validateSpecRegistry(
  specs: readonly ReadoutSpecDefinition[],
): readonly ReadoutSpecDefinition[] {
  const seen = new Set<string>();
  for (const spec of specs) {
    if (!spec.id || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(spec.id) || isReservedExperimentId(spec.id)) {
      throw new Error(`Invalid readout spec id: "${spec.id}"`);
    }
    if (seen.has(spec.id)) {
      throw new Error(`Duplicate readout spec id: "${spec.id}"`);
    }
    if (!spec.schedule?.upstream?.trim()) {
      throw new Error(`Readout spec "${spec.id}" must declare a non-empty schedule.upstream`);
    }
    seen.add(spec.id);
  }
  return specs;
}

/**
 * Single registration point for every scheduled experiment/acceptance readout.
 * Adding a new experiment requires adding one entry here — no edits to
 * `convex/crons.ts`, `convex/schema.ts`, or Resend idempotency key code.
 */
export const READOUT_SPECS: readonly ReadoutSpecDefinition[] = validateSpecRegistry([
  alertPreclassifierLossSpec,
  signUpEscapeSpec,
  signupToTrialRateSpec,
  lifecycleExperimentSpec,
  alertQualitySpec,
  seoAnswerPagesSpec,
  livingInvestigationsShadowSpec,
  proCheckoutChooserSpec,
  checkoutAvailabilitySpec,
  wmAnalystAdoptionSpec,
  liveNewsBloombergHlsSpec,
  mcpHostHealthSpec,
  rssCountryCompressionSpec,
  criticalPageShadowSpec,
  headlineDecisionsSpec,
  xPostsSpec,
  liveVideoSourcesSpec,
  openRouterCreditsSpec,
]);

export const REGISTERED_SPEC_IDS: ReadonlySet<string> = new Set(READOUT_SPECS.map((s) => s.id));

export function getSpecById(
  id: string,
  specs: readonly ReadoutSpecDefinition[] = READOUT_SPECS,
): ReadoutSpecDefinition | undefined {
  return specs.find((s) => s.id === id);
}

export function toSpecMetadata(spec: ReadoutSpecDefinition): SpecMetadata {
  return {
    id: spec.id,
    title: spec.title,
    linkedIssue: spec.linkedIssue,
    hypothesis: spec.hypothesis,
    primaryMetric: spec.primaryMetric,
    guardrails: spec.guardrails,
    passLine: spec.passLine,
    killLine: spec.killLine,
    window: spec.window,
    retireOnFinal: spec.retireOnFinal,
    frozenBaseline: spec.frozenBaseline,
    minimumSample: spec.minimumSample,
    dataSources: spec.dataSources,
    cadence: spec.cadence,
    schedule: buildSpecSchedule(spec),
  };
}
