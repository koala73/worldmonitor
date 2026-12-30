import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { APT_GROUPS } from '../src/config/apt-groups.ts';

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

describe('APT_GROUPS', () => {
  it('lists each group id once', () => {
    assert.deepEqual(duplicates(APT_GROUPS.map(group => group.id)), []);
  });

  it('lists each MITRE ATT&CK group once', () => {
    assert.deepEqual(duplicates(APT_GROUPS.map(group => group.mitreId).filter((id): id is string => Boolean(id))), []);
  });
});
