// Thin server-digest re-export over the single canonical keyword threat
// classifier in `shared/threat-keyword-classifier.ts`. Keeping one set of
// keyword tables, idioms, exclusions, and retrospective rules prevents drift
// between the browser/country-panel classifier and the digest pre-classifier.
export {
  classifyByKeywordDetailed as classifyByKeyword,
  hasHistoricalMarker,
  type EventCategory,
  type KeywordClassificationResult as ClassificationResult,
  type ThreatLevel,
} from '../../../../shared/threat-keyword-classifier';
