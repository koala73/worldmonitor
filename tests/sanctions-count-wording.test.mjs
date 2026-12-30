import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SANCTIONS_COUNT_AUTHORITIES,
  SANCTIONS_COUNT_AUTHORITIES_TEXT,
  SANCTIONS_COUNT_SOURCE_AUTHORITIES,
  assertSanctionsCountSourcesMapped,
} from '../shared/sanctions-count-authorities.js';

describe('sanctions country count wording', () => {
  it('names every counted authority in the country-brief wording', () => {
    assert.equal(SANCTIONS_COUNT_AUTHORITIES_TEXT, 'US OFAC, Canada SEMA, EU, UK and UN');
    for (const authority of SANCTIONS_COUNT_AUTHORITIES) {
      assert.ok(SANCTIONS_COUNT_AUTHORITIES_TEXT.includes(authority), `wording is missing ${authority}`);
    }
  });

  it('maps every authority exactly once in the source table', () => {
    assert.deepEqual([...new Set(Object.values(SANCTIONS_COUNT_SOURCE_AUTHORITIES))], [...SANCTIONS_COUNT_AUTHORITIES]);
  });

  it('rejects unmapped, prototype-named, or missing pressure sources', () => {
    assert.equal(
      assertSanctionsCountSourcesMapped(['SDN', 'CONSOLIDATED', 'sema-ca', 'eu-fsf', 'uk-fcdo', 'un-sc']),
      SANCTIONS_COUNT_AUTHORITIES_TEXT,
    );
    assert.throws(() => assertSanctionsCountSourcesMapped(['SDN', 'new-list']), /unmapped source.*new-list/i);
    assert.throws(() => assertSanctionsCountSourcesMapped(['SDN', 'toString']), /unmapped source.*toString/i);
    assert.throws(
      () => assertSanctionsCountSourcesMapped(['SDN', 'CONSOLIDATED', 'sema-ca', 'eu-fsf', 'uk-fcdo']),
      /missing mapped source.*un-sc/i,
    );
  });
});
