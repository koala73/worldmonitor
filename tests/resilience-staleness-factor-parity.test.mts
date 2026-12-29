import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { STALENESS_CONFIDENCE_COVERAGE_FACTOR } from '../shared/resilience-constants';

const here = dirname(fileURLToPath(import.meta.url));
const SERVER_SHARED_PATH = resolve(here, '../server/worldmonitor/resilience/v1/_shared.ts');
const WIDGET_UTILS_PATH = resolve(here, '../src/components/resilience-widget-utils.ts');

describe('staleness confidence coverage factor single source of truth', () => {
  it('server and widget both import STALENESS_CONFIDENCE_COVERAGE_FACTOR from shared/resilience-constants', () => {
    const serverSrc = readFileSync(SERVER_SHARED_PATH, 'utf8');
    const widgetSrc = readFileSync(WIDGET_UTILS_PATH, 'utf8');

    assert.match(serverSrc, /STALENESS_CONFIDENCE_COVERAGE_FACTOR[\s\S]*?from ['"]\.\.\/\.\.\/\.\.\/\.\.\/shared\/resilience-constants['"]/);
    assert.match(widgetSrc, /STALENESS_CONFIDENCE_COVERAGE_FACTOR[\s\S]*?from ['"]\.\.\/\.\.\/shared\/resilience-constants['"]/);
    assert.deepEqual(STALENESS_CONFIDENCE_COVERAGE_FACTOR, {
      '': 1.0,
      fresh: 1.0,
      aging: 0.7,
      stale: 0.4,
    });
  });
});
