import assert from 'node:assert/strict';

/**
 * The text of `loadDisabledFeedList` and `repairDisabledFeedList` from src/App.ts. Tests that run a slice of
 * App.ts in a sandbox put this in front of the slice, so the slice calls the
 * real functions on top of the sandbox's own storage helpers.
 */
export function disabledFeedListSource(app: string): string {
  const start = app.indexOf('function loadDisabledFeedList(');
  const end = app.indexOf('export class App {', start);
  assert.ok(start >= 0 && end > start, 'loadDisabledFeedList not found in src/App.ts');
  return app.slice(start, end);
}
