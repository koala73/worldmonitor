/**
 * The answer to a flight lookup, drawn inside the search palette: a flight's
 * live status, fares for a route, or an airport's delays. Loaded on first
 * selection so the palette does not carry the aviation client.
 */
import { fetchAirportOpsSummary, fetchFlightPrices, fetchFlightStatus, fetchGoogleFlights } from '@/services/aviation';
import {
  effectiveArrival,
  effectiveDeparture,
  formatDelayMinutes,
  formatFlightCarrier,
  formatFlightClock,
  formatFlightStatusLabel,
  formatIsoDayOffset,
  resolveFlightStatus,
} from '@/services/aviation/flight-display';
import type { FlightLookup } from '@/services/aviation/flight-intent';
import { getAuthState, subscribeAuthState } from '@/services/auth-state';
import { onEntitlementChange } from '@/services/entitlements';
import { getLocale } from '@/services/i18n';
import { hasPremiumAccess } from '@/services/panel-gating';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';

export interface FlightAnswerHandle {
  /** Stop a running lookup from drawing into a container the palette has left. */
  cancel(): void;
}

function fmtDur(m: number): string {
  if (!m) return '';
  const h = Math.floor(m / 60);
  const min = m % 60;
  return min > 0 ? `${h}h ${min}m` : `${h}h`;
}

// Use local calendar arithmetic, never toISOString() which truncates at UTC midnight
function addLocalDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function googleFlightsUrl(origin: string, destination: string, date: string): string {
  return sanitizeUrl(`https://www.google.com/travel/flights/search?q=Flights+from+${encodeURIComponent(origin)}+to+${encodeURIComponent(destination)}+on+${encodeURIComponent(date)}`);
}

function stopLabel(stops: number): string {
  return stops === 0 ? 'nonstop' : `${stops} stop${stops > 1 ? 's' : ''}`;
}

const empty = (message: string): string => `<div class="flight-answer-empty">${message}</div>`;

async function renderAirportStatus(airports: string[]): Promise<string> {
  const summaries = await fetchAirportOpsSummary(airports);
  if (!summaries.length) return empty('No airport status found.');
  const rows = summaries.map((s) => {
    // #3707: 'unknown' = no telemetry. Render desaturated grey + 'NO DATA'
    // so users don't conflate uncovered airports with healthy ones.
    const sev = s.severity === 'unknown' || s.severity === 'normal' || s.severity === 'minor' ? s.severity : 'major';
    const sevLabel = s.severity === 'unknown' ? 'NO DATA' : escapeHtml(s.severity.toUpperCase());
    // A NOTAM-sourced row only knows the airport is open, not its delays.
    const delayLabel = formatDelayMinutes(s.avgDelayMinutes);
    const detail = s.severity === 'unknown'
      ? ''
      : `<span>${delayLabel ? `${delayLabel} delay` : s.source === 'notam' ? 'Open' : 'Normal ops'}</span>`;
    return `
      <div class="flight-answer-row">
        <strong>${escapeHtml(s.iata)}</strong>
        <span class="flight-answer-sev flight-answer-sev--${sev}">${sevLabel}</span>
        ${detail}
        ${s.closureStatus ? '<span class="flight-answer-sev flight-answer-sev--major">CLOSED</span>' : ''}
      </div>`;
  }).join('');
  return `<div class="flight-answer-section">${rows}</div>`;
}

async function renderFlightStatus(flightNumber: string, date?: string): Promise<string> {
  const flights = await fetchFlightStatus(flightNumber, date);
  if (!flights.length) return empty(`No results for ${escapeHtml(flightNumber)}.`);
  const f = flights[0]!;
  const now = new Date();
  const status = resolveFlightStatus(f, now.getTime());
  const statusLabel = formatFlightStatusLabel(status);
  const statusClass = status === 'airborne' || status === 'cancelled' || status === 'diverted'
    ? ` class="flight-answer-status--${status}"`
    : '';
  const { depStr, arrStr } = formatFlightClock(effectiveDeparture(f), effectiveArrival(f), getLocale(), now);
  const delayLabel = formatDelayMinutes(f.delayMinutes);
  const carrierLabel = f.carrier.name || f.carrier.iata;
  const gateLine = (f.gate || f.terminal)
    ? `<div class="flight-answer-meta">Gate ${escapeHtml(f.gate || '—')}${f.terminal ? ` · Terminal ${escapeHtml(f.terminal)}` : ''}</div>`
    : '';
  const acLine = f.aircraftType ? `<div class="flight-answer-meta">${escapeHtml(f.aircraftType)}</div>` : '';
  return `<div class="flight-answer-section">
      <div><strong>${escapeHtml(f.flightNumber)}</strong>${carrierLabel ? ` <span class="flight-answer-meta">(${escapeHtml(carrierLabel)})</span>` : ''}</div>
      <div>${escapeHtml(f.origin.iata)} → ${escapeHtml(f.destination.iata)} · <span${statusClass}>${escapeHtml(statusLabel)}</span>${depStr ? ` · ${escapeHtml(depStr)}` : ''}${arrStr ? ` · ${escapeHtml(arrStr)}` : ''}</div>
      ${acLine}${gateLine}
      ${delayLabel ? `<div class="flight-answer-delay">${escapeHtml(delayLabel)} delay</div>` : ''}
    </div>`;
}

async function renderFares(origin: string, destination: string, requestedDate?: string): Promise<string> {
  const date = requestedDate ?? addLocalDays(1); // default: tomorrow in user's local timezone
  const dateLabel = new Date(`${date}T12:00:00`).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
  const dateChips = ([1, 3, 7, 14, 30] as const).map((days) => {
    const d = addLocalDays(days);
    const label = days === 1 ? 'Tomorrow' : `+${days}d`;
    return `<button type="button" class="flight-answer-chip${d === date ? ' active' : ''}" data-flight-date="${escapeHtml(d)}" aria-pressed="${d === date}">${label}</button>`;
  }).join('');
  const header = `<div class="flight-answer-dates"><span class="flight-answer-meta">${escapeHtml(dateLabel)}</span>${dateChips}</div>`;
  const gflLink = googleFlightsUrl(origin, destination, date);

  // Try Google Flights first: nonstop first, then by price
  const gfResult = await fetchGoogleFlights({ origin, destination, departureDate: date });
  if (gfResult.flights.length) {
    const sorted = [...gfResult.flights].sort((a, b) => a.stops !== b.stops ? a.stops - b.stops : a.price - b.price);
    const rows = sorted.map((f) => {
      const leg = f.legs[0];
      const { name: airlineName, callsign } = formatFlightCarrier(leg?.airlineCode, leg?.flightNumber);
      const carrier = airlineName
        ? `${escapeHtml(airlineName)} <span class="flight-answer-meta">${escapeHtml(callsign)}</span>`
        : escapeHtml(callsign);
      const depTime = escapeHtml(leg?.departureDatetime?.slice(11, 16) ?? '');
      const lastLeg = f.legs[f.legs.length - 1];
      const arrTime = escapeHtml(lastLeg?.arrivalDatetime?.slice(11, 16) ?? '');
      const dayOffset = escapeHtml(formatIsoDayOffset(leg?.departureDatetime, lastLeg?.arrivalDatetime));
      return `<a class="flight-answer-row flight-answer-fare" href="${gflLink}" target="_blank" rel="noopener">
          <span class="flight-answer-fare-carrier">${carrier}<span class="flight-answer-stops${f.stops === 0 ? ' flight-answer-stops--nonstop' : ''}">${stopLabel(f.stops)}</span></span>
          <span class="flight-answer-meta">${depTime}${arrTime ? `–${arrTime}${dayOffset}` : ''} · ${escapeHtml(fmtDur(f.durationMinutes))}</span>
          <span class="flight-answer-price">$${escapeHtml(Math.round(f.price).toLocaleString(getLocale()))}</span>
        </a>`;
    }).join('');
    return `<div class="flight-answer-section">${header}${rows}${gfResult.degraded ? '<div class="flight-answer-warning">Partial results</div>' : ''}</div>`;
  }

  // Fallback to TravelPayouts. Demo data is gated behind an explicit
  // server-side AVIATION_DEMO_PRICES=1 (issue #3756), so the distinct
  // degraded states are named, not folded into one "Indicative prices" note.
  const { quotes, isDemoMode, degraded, error } = await fetchFlightPrices({ origin, destination, departureDate: date });
  const gflFallbackLink = `<a href="${gflLink}" target="_blank" rel="noopener">Search Google Flights instead →</a>`;
  if (!quotes.length) {
    const route = `${escapeHtml(origin)} → ${escapeHtml(destination)}`;
    let msg: string;
    if (error === 'missing_credentials') {
      msg = `Live flight pricing requires TRAVELPAYOUTS_API_TOKEN. ${gflFallbackLink}`;
    } else if (error === 'upstream_error') {
      msg = `Flight pricing provider temporarily unavailable. ${gflFallbackLink}`;
    } else if (error === 'no_results') {
      msg = `No live prices found for ${route}.`;
    } else if (degraded) {
      msg = `Flight pricing unavailable (${escapeHtml(error || 'unknown')}). ${gflFallbackLink}`;
    } else {
      msg = `No prices found for ${route}.`;
    }
    return `<div class="flight-answer-section">${header}${empty(msg)}</div>`;
  }
  const rows = [...quotes].sort((a, b) => a.stops !== b.stops ? a.stops - b.stops : a.priceAmount - b.priceAmount).map((q) => {
    const code = q.carrierIata.trim();
    const rawName = q.carrierName.trim();
    const { name: mappedName } = formatFlightCarrier(code, '');
    const displayName = rawName && (!code || rawName.toUpperCase() !== code.toUpperCase())
      ? rawName
      : (mappedName || rawName);
    const carrierLabel = displayName && code && displayName.toUpperCase() !== code.toUpperCase()
      ? `${escapeHtml(displayName)} <span class="flight-answer-meta">${escapeHtml(code)}</span>`
      : escapeHtml(displayName || code);
    return `<a class="flight-answer-row flight-answer-fare" href="${gflLink}" target="_blank" rel="noopener">
        <span class="flight-answer-fare-carrier">${carrierLabel}<span class="flight-answer-stops${q.stops === 0 ? ' flight-answer-stops--nonstop' : ''}">${stopLabel(q.stops)}</span></span>
        <span class="flight-answer-price">$${escapeHtml(Math.round(q.priceAmount).toLocaleString(getLocale()))}</span>
      </a>`;
  }).join('');
  // Demo mode is opt-in only. When it fires, show an unmistakable banner
  // above the result set, not a small footnote.
  const demoBanner = isDemoMode
    ? '<div class="flight-answer-demo">⚠ DEMO DATA — synthetic distance-based estimates, not live market quotes</div>'
    : '';
  return `<div class="flight-answer-section">${demoBanner}${header}${rows}</div>`;
}

/** Live flight status is a metered Pro route: the prompt is drawn and the request is never sent. */
function renderUpgrade(container: HTMLElement, flightNumber: string): void {
  const gate = document.createElement('div');
  gate.className = 'panel-locked-state flight-answer-gate';
  gate.dataset.flightAnswerGate = '';
  const desc = document.createElement('div');
  desc.className = 'panel-locked-desc';
  desc.textContent = `Live status for ${flightNumber} (departure, arrival, gate and delay) is part of Pro.`;
  const cta = document.createElement('button');
  cta.type = 'button';
  cta.className = 'panel-locked-cta';
  cta.textContent = 'Upgrade to Pro';
  cta.dataset.dashboardInteraction = 'upgrade';
  cta.addEventListener('click', () => {
    import('@/services/upgrade-flow').then((m) => m.openUpgradePlans()).catch(() => {
      window.open('https://worldmonitor.app/pro', '_blank', 'noopener,noreferrer');
    });
  });
  gate.append(desc, cta);
  container.replaceChildren(gate);
}

function render(lookup: FlightLookup): Promise<string> {
  switch (lookup.kind) {
    case 'status': return renderFlightStatus(lookup.flightNumber, lookup.date);
    case 'route': return renderFares(lookup.origin, lookup.destination, lookup.date);
    case 'airport': return renderAirportStatus(lookup.airports);
  }
}

export function mountFlightAnswer(container: HTMLElement, lookup: FlightLookup): FlightAnswerHandle {
  let generation = 0;
  // The lookup the upgrade prompt is standing in for, while it is on screen.
  let gated: FlightLookup | null = null;
  let stopWatchingPlan: (() => void) | null = null;

  // The plan can still be loading when a row is selected, and can change
  // while the prompt is up (sign-in, checkout): run the lookup once it allows.
  const onPlanChange = (): void => {
    if (gated && hasPremiumAccess(getAuthState())) run(gated);
  };

  const run = (current: FlightLookup): void => {
    const mine = ++generation;
    gated = null;
    if (current.kind === 'status' && !hasPremiumAccess(getAuthState())) {
      renderUpgrade(container, current.flightNumber);
      gated = current;
      if (!stopWatchingPlan) {
        const stopAuth = subscribeAuthState(onPlanChange);
        const stopEntitlement = onEntitlementChange(onPlanChange);
        stopWatchingPlan = () => { stopAuth(); stopEntitlement(); };
      }
      return;
    }
    // Replacing a focused date chip drops focus to <body>, where the palette
    // no longer hears Esc. Hold it on the container, then give it back.
    const hadFocus = container.contains(document.activeElement);
    if (hadFocus) {
      container.tabIndex = -1;
      container.focus({ preventScroll: true });
    }
    setTrustedHtml(container, trustedHtml('<div class="flight-answer-loading" role="status">Loading…</div>', 'static flight answer loading state'));
    render(current).then(
      (html) => html,
      (err: unknown) => `<div class="flight-answer-error" role="alert">Could not load this: ${err instanceof Error ? escapeHtml(err.message) : 'unknown error'}</div>`,
    ).then((html) => {
      if (mine !== generation) return;
      setTrustedHtml(container, trustedHtml(html, 'flight answer built from escaped service fields'));
      if (hadFocus && document.activeElement === container && current.kind === 'route' && current.date) {
        container.querySelector<HTMLElement>(`[data-flight-date="${current.date}"]`)?.focus({ preventScroll: true });
      }
    });
  };

  const onClick = (event: Event): void => {
    const chip = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-flight-date]');
    const date = chip?.dataset.flightDate;
    if (date && lookup.kind === 'route') run({ ...lookup, date });
  };
  container.addEventListener('click', onClick);
  run(lookup);

  return {
    cancel: () => {
      generation += 1;
      container.removeEventListener('click', onClick);
      gated = null;
      stopWatchingPlan?.();
      stopWatchingPlan = null;
    },
  };
}
