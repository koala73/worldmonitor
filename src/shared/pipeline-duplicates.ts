// GEM-imported registry entries that duplicate a whole single-project curated
// pipeline (the curated entry maps to a single GEM ProjectID in
// scripts/data/pipeline-route-map.json, and src/data/pipeline-routes-{gas,oil}.json
// records the GEM entry in `duplicates`).
//
// Unlike sections of multi-project curated routes (for example Bovanenkovo–Ukhta
// inside Yamal-Europe, or Druzhba Mozyr–Brest inside Druzhba North), a whole-pipeline
// copy represents the exact same physical pipeline listed twice. Consumers omit the
// GEM copy whenever its curated entry is present in the same registry snapshot so no
// reader sees a pipeline reported in two contradicting states.
//
// Pinned against src/data/pipeline-routes-{gas,oil}.json and
// scripts/data/pipeline-route-map.json by tests/pipeline-duplicates.test.mts.

export const WHOLE_PIPELINE_DUPLICATES: Readonly<Record<string, string>> = Object.freeze({
  // Gas
  'blue-stream-gas-pipeline-ru': 'blue-stream',
  'franpipe-gas-pipeline-no': 'franpipe',
  'gasbol-gas-pipeline-bo': 'gasbol',
  'langeled-gas-pipeline-no': 'langeled',
  'maghreb-europe-gas-pipeline-dz': 'meg-maghreb-europe',
  'megal-gas-pipeline-de': 'megal-pipeline',
  'mozambique-south-africa-gas-pipeline-mz': 'mozambique-rompco',
  'progress-gas-pipeline-ru': 'progress-urengoy-uzhhorod',
  'sino-myanmar-gas-pipeline-trunk-line-myanmar-segment-mm': 'myanmar-china-gas',
  'statpipe-gas-pipeline-no': 'statpipe',
  'trans-adriatic-gas-pipeline-tr': 'tap',
  'trans-anatolian-gas-pipeline-main-line-phase-0-and-1-ge': 'tanap',
  'turkstream-gas-pipeline-1-ru': 'turkstream',
  'urengoy-pomary-uzhgorod-gas-pipeline-ru': 'brotherhood-soyuz',
  'west-east-gas-pipeline-1-cn': 'west-east-1',
  'west-east-gas-pipeline-2-cn': 'west-east-2',
  'west-east-gas-pipeline-3-cn': 'west-east-3',
  'zeepipe-gas-pipeline-zeepipe-i-no': 'zeepipe',
  // Oil
  'bab-habshan-fujairah-oil-pipeline-ae': 'habshan-fujairah',
  'baku-tbilisi-ceyhan-pipeline-az': 'btc',
  'caspian-pipeline-kz': 'cpc',
  'chad-cameroon-oil-pipeline-td': 'chad-cameroon-cotco',
  'east-west-crude-oil-pipeline-sa': 'east-west-saudi',
  'kirkuk-ceyhan-oil-pipeline-iq': 'kirkuk-ceyhan',
  'trans-mountain-oil-pipeline-ca': 'trans-mountain',
  'transalpine-oil-pipeline-it': 'tal-trieste-ingolstadt',
});

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * True when `id` is a GEM copy of a whole single-project curated pipeline whose
 * curated entry is present in `registryPipelines`.
 */
export function isShadowedWholePipelineDuplicate(
  id: string,
  registryPipelines: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!registryPipelines || !hasOwn(WHOLE_PIPELINE_DUPLICATES, id)) return false;
  const curatedId = WHOLE_PIPELINE_DUPLICATES[id];
  return curatedId !== undefined && hasOwn(registryPipelines, curatedId);
}

/**
 * Omits GEM copies of whole single-project curated pipelines whenever their
 * curated counterpart is present in the same snapshot. Multi-project route
 * sections are untouched.
 */
export function excludeWholePipelineDuplicates<T extends { id?: unknown }>(
  pipelines: readonly T[],
): T[] {
  const presentIds = new Set<string>();
  for (const p of pipelines) {
    if (typeof p.id === 'string' && p.id.length > 0) presentIds.add(p.id);
  }
  return pipelines.filter((p) => {
    if (typeof p.id !== 'string') return true;
    const curatedId = hasOwn(WHOLE_PIPELINE_DUPLICATES, p.id)
      ? WHOLE_PIPELINE_DUPLICATES[p.id]
      : undefined;
    return !curatedId || !presentIds.has(curatedId);
  });
}
