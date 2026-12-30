import type {
  ServerContext,
  GetEconomicCalendarRequest,
  GetEconomicCalendarResponse,
} from '../../../../src/generated/server/worldmonitor/economic/v1/service_server';
import { ECONOMIC_CALENDAR_KEY, isConfirmedGdpRelease } from '../../../../scripts/shared/economic-calendar-seed.mjs';
import { filterCalendarRange, resolveCalendarRange } from '../../../_shared/calendar-range';
import { getCachedEnvelopeJson } from '../../../_shared/redis';
import { unwrapEnvelope } from '../../../_shared/seed-envelope';

function buildFallbackResult(req?: GetEconomicCalendarRequest): GetEconomicCalendarResponse {
  return {
    events: [],
    fromDate: req?.fromDate ?? '',
    toDate: req?.toDate ?? '',
    total: 0,
    unavailable: true,
    asOf: '',
  };
}

export function buildEconomicCalendarResponse(
  result: GetEconomicCalendarResponse,
  req: GetEconomicCalendarRequest,
): GetEconomicCalendarResponse {
  const range = resolveCalendarRange(req.fromDate, req.toDate, result.fromDate, result.toDate);
  const events = filterCalendarRange(result.events ?? [], range, (event) => event.date);
  return {
    events,
    ...range,
    total: events.length,
    unavailable: false,
    asOf: result.asOf ?? '',
  };
}

export function projectEconomicCalendarSeed(raw: unknown, nowMs: number): GetEconomicCalendarResponse | null {
  const { _seed, data } = unwrapEnvelope(raw);
  const calendar = data as GetEconomicCalendarResponse | null;
  if (!Array.isArray(calendar?.events)) return null;
  const events = calendar.events.map((event) => {
    if (event?.event === 'GDP' && event.country === 'US' && !isConfirmedGdpRelease(_seed, event.releaseAt, nowMs)) {
      return { ...event, actual: '', previous: '' };
    }
    return event;
  });
  return { ...calendar, events };
}

export async function getEconomicCalendar(
  _ctx: ServerContext,
  req: GetEconomicCalendarRequest,
): Promise<GetEconomicCalendarResponse> {
  try {
    const raw = await getCachedEnvelopeJson(ECONOMIC_CALENDAR_KEY, true);
    const result = projectEconomicCalendarSeed(raw, Date.now());
    if (result && !result.unavailable) return buildEconomicCalendarResponse(result, req);
    return buildFallbackResult(req);
  } catch {
    return buildFallbackResult(req);
  }
}
