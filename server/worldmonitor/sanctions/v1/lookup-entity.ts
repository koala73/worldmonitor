import type {
  LookupSanctionEntityRequest,
  LookupSanctionEntityResponse,
  SanctionsServiceHandler,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/sanctions/v1/service_server';
import { getCachedJson } from '../../../_shared/redis';
import { sanctionsIndexRecords, screenSanctions } from '../../../_shared/sanctions-screen';
import { authoritiesForSourceLists, normalizeSanctionsAuthority } from '../../../../shared/sanctions-attribution';

const ENTITY_INDEX_KEY = 'sanctions:entities:v1';

export const lookupSanctionEntity: SanctionsServiceHandler['lookupSanctionEntity'] = async (
  _ctx: ServerContext,
  req: LookupSanctionEntityRequest,
): Promise<LookupSanctionEntityResponse> => {
  const q = (req.q ?? '').trim();
  if (q.length < 2 || q.length > 200) return { results: [], total: 0, source: 'seeded' };
  const rawAuthority = (req.authority ?? '').trim();
  const authorityFilter = rawAuthority ? normalizeSanctionsAuthority(rawAuthority) : null;
  if (rawAuthority && !authorityFilter) return { results: [], total: 0, source: 'seeded' };
  const maxResults = Number.isFinite(req.maxResults) && req.maxResults > 0
    ? Math.min(Math.max(Math.trunc(req.maxResults), 1), 50) : 10;
  const raw = await getCachedJson(ENTITY_INDEX_KEY, true);
  if (!Array.isArray(raw)) return { results: [], total: 0, source: 'unavailable' };
  // A company under a listed party (premium US restricted-party rows, `lp`) is
  // not a listing, and this response has no field to say so. MCP screening
  // returns those rows with their empty `sl` and listed-party ids instead.
  const index = sanctionsIndexRecords(raw).filter(entry => !entry.lp?.length);
  if (!index.length) return { results: [], total: 0, source: 'unavailable' };
  const lists = [...new Set(index.flatMap(entry => entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? 'OFAC']))].sort();
  const allMatches = screenSanctions(index, q);
  const matches = authorityFilter
    ? allMatches.filter((entry) => {
      const sourceLists = entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? ''];
      return authoritiesForSourceLists(sourceLists).includes(authorityFilter);
    })
    : allMatches;
  return {
    results: matches.slice(0, maxResults).map(entry => {
      const sourceLists = entry.sl?.length ? entry.sl : [entry.id.split(':')[0] ?? ''].filter(Boolean);
      return {
        id: entry.id,
        name: entry.name,
        entityType: entry.et,
        countryCodes: entry.cc,
        programs: entry.pr,
        sourceLists,
        authorities: authoritiesForSourceLists(sourceLists),
      };
    }),
    total: matches.length,
    source: lists.join(', ') || 'seeded',
  };
};
