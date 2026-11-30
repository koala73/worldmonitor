#!/usr/bin/env node
// Scores the seeder's framing classifier against docs/research/media-framing-eval/headlines.jsonl.
// Usage: OPENROUTER_API_KEY=... node scripts/eval-media-framing.mjs [--out report.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { FRAMING_LABELS } from './shared/media-framing.js';
import { classifyFramingBatch, HEADLINES_PER_CALL } from './seed-media-framing.mjs';

const EVAL_SET = new URL('../docs/research/media-framing-eval/headlines.jsonl', import.meta.url);

export function loadEvalSet(path = EVAL_SET) {
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

/** Cohen's kappa of two label sequences over `labels`. */
export function cohensKappa(a, b, labels) {
  const n = a.length;
  if (!n) return NaN;
  const observed = a.filter((label, index) => label === b[index]).length / n;
  const expected = labels.reduce((sum, label) =>
    sum + (a.filter(value => value === label).length / n) * (b.filter(value => value === label).length / n), 0);
  return expected === 1 ? (observed === 1 ? 1 : 0) : (observed - expected) / (1 - expected);
}

/** Accuracy and kappa overall and per label (each label against the rest). Unlabelled predictions count as wrong. */
export function agreement(reference, predicted) {
  const overall = {
    n: reference.length,
    accuracy: reference.filter((label, index) => label === predicted[index]).length / reference.length,
    kappa: cohensKappa(reference, predicted, [...FRAMING_LABELS, '']),
  };
  const perLabel = Object.fromEntries(FRAMING_LABELS.map(label => {
    const ref = reference.map(value => (value === label ? label : 'other'));
    const pred = predicted.map(value => (value === label ? label : 'other'));
    const truePositive = ref.filter((value, index) => value === label && pred[index] === label).length;
    return [label, {
      support: ref.filter(value => value === label).length,
      predicted: pred.filter(value => value === label).length,
      precision: truePositive / Math.max(1, pred.filter(value => value === label).length),
      recall: truePositive / Math.max(1, ref.filter(value => value === label).length),
      accuracy: ref.filter((value, index) => value === pred[index]).length / ref.length,
      kappa: cohensKappa(ref, pred, [label, 'other']),
    }];
  }));
  const confusion = Object.fromEntries(FRAMING_LABELS.map(label => [label, Object.fromEntries(
    [...FRAMING_LABELS, ''].map(guess => [guess || 'unlabeled', reference.filter((value, index) => value === label && predicted[index] === guess).length]),
  )]));
  return { overall, perLabel, confusion };
}

async function main() {
  const rows = loadEvalSet();
  const predicted = new Map();
  const models = new Set();
  const bySubject = Map.groupBy(rows, row => row.subject);
  for (const [subject, items] of bySubject) {
    for (let index = 0; index < items.length; index += HEADLINES_PER_CALL) {
      const batch = items.slice(index, index + HEADLINES_PER_CALL);
      for (const { item, framing, model } of await classifyFramingBatch(subject, batch)) {
        predicted.set(item.id, framing);
        models.add(model);
      }
    }
  }
  const report = { evaluatedAt: new Date().toISOString(), models: [...models], ...agreement(rows.map(row => row.reference), rows.map(row => predicted.get(row.id) ?? '')) };
  const outIndex = process.argv.indexOf('--out');
  if (outIndex > 0) writeFileSync(process.argv[outIndex + 1], `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
