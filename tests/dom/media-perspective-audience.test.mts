import { expect, it, vi } from 'vitest';

vi.mock('@/services/i18n', () => ({ t: (key: string) => key }));

import { audienceLabel } from '@/services/media-perspective';
import { OUTLET_AUDIENCES } from '../../server/_shared/outlet-profile';
import en from '../../src/locales/en.json';

it('names every outlet audience the server returns', () => {
  const strings = (en as { components: { mediaPerspective: Record<string, unknown> } }).components.mediaPerspective;
  for (const audience of OUTLET_AUDIENCES) {
    const key = audienceLabel(audience);
    expect(key, audience).not.toBe('components.mediaPerspective.audienceUnknown');
    expect(strings[key.replace('components.mediaPerspective.', '')], key).toEqual(expect.any(String));
  }
  expect(audienceLabel('')).toBe('components.mediaPerspective.audienceUnknown');
});
