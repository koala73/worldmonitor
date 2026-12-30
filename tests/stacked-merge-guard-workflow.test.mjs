// #7006 — the stacked-merge guard must run on every PR (including a change of
// base) and the post-merge monitor must file a visible alarm instead of only
// red-xing a closed PR. These tests pin the workflow wiring; the decision
// functions live in tests/check-stacked-merge.test.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guardPath = resolve(repoRoot, '.github/workflows/stacked-merge-guard.yml');
const monitorPath = resolve(repoRoot, '.github/workflows/orphaned-stacked-merge-monitor.yml');
const guard = YAML.parse(readFileSync(guardPath, 'utf8'));
const monitor = YAML.parse(readFileSync(monitorPath, 'utf8'));

function pin(uses) {
  assert.match(uses, /@[0-9a-f]{40}$/i, `${uses} must be pinned to a commit SHA`);
}

describe('stacked merge guard workflow', () => {
  it('runs on pull_request base edits and on push to main so the deploy gate can require it', () => {
    assert.equal(guard.name, 'Stacked Merge Guard');
    assert.deepEqual(guard.on.pull_request.types, [
      'opened',
      'synchronize',
      'reopened',
      'edited',
      'ready_for_review',
    ]);
    assert.deepEqual(guard.on.push.branches, ['main']);
    assert.ok(Object.hasOwn(guard.jobs, 'stacked-merge-guard'));
    assert.equal(guard.jobs['stacked-merge-guard'].name, undefined, 'job id is the check-run name the gate matches');
  });

  it('invokes the pre-merge checker with the event payload, not interpolated branch names', () => {
    const step = guard.jobs['stacked-merge-guard'].steps.find((entry) => entry.name === 'Guard stacked PR base');
    assert.ok(step, 'workflow must define the pre-merge checker step');
    assert.match(step.run, /node scripts\/check-stacked-merge\.mjs --mode pre-merge/);
    assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
    assert.doesNotMatch(step.run, /github\.event\.pull_request\.base\.ref/);
  });

  it('checks out the PR with a pinned Node 24 toolchain and read-only permissions', () => {
    assert.deepEqual(guard.permissions, { contents: 'read', 'pull-requests': 'read' });
    const checkout = guard.jobs['stacked-merge-guard'].steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    const setupNode = guard.jobs['stacked-merge-guard'].steps.find((step) => step.uses?.startsWith('actions/setup-node@'));
    assert.ok(checkout, 'workflow must check out the repo');
    assert.ok(setupNode, 'workflow must set up Node');
    pin(checkout.uses);
    pin(setupNode.uses);
    assert.equal(setupNode.with['node-version'], '24');
  });

  it('sparse-checks out exactly the checker and every local module it imports', () => {
    const checkout = guard.jobs['stacked-merge-guard'].steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with.filter, 'blob:none');
    assert.equal(checkout.with['sparse-checkout-cone-mode'], false);
    const sparse = checkout.with['sparse-checkout'].trim().split('\n');
    const seen = new Set();
    const queue = ['scripts/check-stacked-merge.mjs'];
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(resolve(repoRoot, file), 'utf8');
      for (const [, spec] of source.matchAll(/^\s*import\b[^'"]*['"](\.{1,2}\/[^'"]+)['"]/gm)) {
        queue.push(posix.join(posix.dirname(file), spec));
      }
    }
    assert.deepEqual(sparse.sort(), [...seen].sort(), 'a local import missing from the sparse list fails the required check');
  });
});

describe('orphaned stacked merge monitor workflow', () => {
  it('runs after any PR closure and can reconcile integration alarms', () => {
    assert.equal(monitor.name, 'Orphaned Stacked Merge Monitor');
    assert.deepEqual(monitor.on.pull_request.types, ['closed']);
    assert.equal(monitor.jobs.monitor.if, undefined);
    assert.deepEqual(monitor.permissions, {
      contents: 'read',
      issues: 'write',
      'pull-requests': 'write',
      actions: 'write',
    });
  });

  it('retargets open children first, then still reconciles when the retarget fails (#8518)', () => {
    const steps = monitor.jobs.monitor.steps;
    const retarget = steps.findIndex((step) => step.name === 'Retarget open children of the closed PR');
    const reconcile = steps.findIndex((step) => step.name === 'Reconcile closed PR and merged descendants');
    assert.ok(retarget !== -1, 'workflow must retarget children of a merged parent');
    assert.ok(retarget < reconcile, 'retarget is time-critical and must run before the slow reconcile');
    assert.equal(steps[retarget].run, 'node scripts/check-stacked-merge.mjs --mode retarget');
    assert.equal(steps[retarget].env.GH_TOKEN, '${{ github.token }}');
    assert.equal(steps[reconcile].if, '${{ !cancelled() }}');
    assert.equal(monitor.on.pull_request_target, undefined, 'must not run under pull_request_target');
    const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    assert.equal(checkouts.length, 1);
    assert.equal(checkouts[0].with.ref, '${{ github.event.repository.default_branch }}', 'never execute PR-head code with a write token');
  });

  it('checks out the default branch and reconciles the closed stack', () => {
    const checkout = monitor.jobs.monitor.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    const runStep = monitor.jobs.monitor.steps.find((step) => step.name === 'Reconcile closed PR and merged descendants');
    assert.ok(checkout, 'workflow must run trusted code even when the parent closes without merging');
    assert.equal(checkout.with.ref, '${{ github.event.repository.default_branch }}');
    assert.equal(checkout.with['fetch-depth'], 0);
    assert.equal(checkout.with.filter, 'blob:none');
    pin(checkout.uses);
    assert.ok(runStep, 'workflow must define the post-merge checker step');
    assert.match(runStep.run, /git fetch --quiet origin "\$DEFAULT_BRANCH"/);
    assert.match(runStep.run, /node scripts\/check-stacked-merge\.mjs --mode post-merge/);
    assert.equal(runStep.env.GH_TOKEN, '${{ github.token }}');
  });
});
