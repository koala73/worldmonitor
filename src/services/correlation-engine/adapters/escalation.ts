// boundary-ignore: AppContext is an aggregate type that lives in app/ by design
import type { AppContext } from '@/app/app-context';
import type { DomainAdapter, SignalEvidence } from '../types';
import { matchCountryNamesInText, getCountryNameByCode } from '@/services/country-geometry';
import { normalizeToCountryCode } from '../country-normalization';
import type { ProtestEventType } from '@/types';

// v1 weights: displacement and cii_delta deferred — renormalized to sum to 1.0.
const WEIGHTS: Record<string, number> = {
  conflict_event: 0.45,
  escalation_outage: 0.25,
  news_severity: 0.30,
};

const UNREST_EVENT_LABELS: Record<ProtestEventType, string> = {
  protest: 'Protest',
  riot: 'Riot',
  strike: 'Strike',
  demonstration: 'Demonstration',
  civil_unrest: 'Civil unrest',
};

const ESCALATION_KEYWORDS = /\b((?:military|armed|air|missile|drone)\s*(?:strikes?|attacks?|offensives?)|invasions?|invade[ds]?|bombings?|missiles?|airstrikes?|shelling|war(?:fare)?|ceasefires?|martial\s+law|(?:armed|border|violent|deadly|police|military|street)\s+clash(?:es)?|clashes\s+(?:in|erupt|break\s+out|leave|kill)|gunfire|coups?(?:\s+attempt)?|insurgents?|rebels?|militias?|militants?|terror(?:ists?|ism)?|hostages?|sieges?|blockades?|mobiliz(?:ation|ing|e[ds]?)|escalat(?:ion|ing|e[ds]?)|retaliat(?:ion|ing|e[ds]?|ory)|deploy(?:ment|ing|ed|s)?|incursions?|annex(?:ation|ing|ed)|occupations?|humanitarian\s+cris(?:is|es)|refugees?|evacuat(?:ion|ing|e[ds]?)|nuclear\s+(?:weapons?|arms|strikes?|warheads?|tests?|missiles?|threats?|deterren\w*|arsenals?|escalation|proliferation)|chemical\s+weapons?|biological\s+weapons?)\b/i;

export const escalationAdapter: DomainAdapter = {
  domain: 'escalation',
  label: 'Escalation Monitor',
  clusterMode: 'country',
  spatialRadius: 0,
  timeWindow: 48,
  threshold: 20,
  weights: WEIGHTS,

  collectSignals(ctx: AppContext): SignalEvidence[] {
    const signals: SignalEvidence[] = [];
    const now = Date.now();
    const windowMs = 48 * 60 * 60 * 1000;
    const cache = ctx.intelligenceCache;

    // Conflict/unrest events (GDELT + structured unrest) — ProtestSeverity is 'low' | 'medium' | 'high'
    const protests = cache.protests?.events ?? [];
    for (const p of protests) {
      const age = now - (p.time?.getTime?.() ?? now);
      if (age > windowMs) continue;

      const normalizedCountry = normalizeToCountryCode(p.country, p.lat, p.lon);
      if (!normalizedCountry) continue;

      const isGdelt = p.sourceType === 'gdelt';
      const severityMap: Record<string, number> = { high: 85, medium: 55, low: 30 };
      // GDELT rows are media-derived unrest signals (severity 30 so GDELT alone
      // scores 13.5 < 20 and only fires on cross-domain convergence).
      const severity = isGdelt ? 30 : (severityMap[p.severity] ?? 30);
      const labelPrefix = isGdelt
        ? 'Unrest signal'
        : (UNREST_EVENT_LABELS[p.eventType] ?? 'Unrest event');

      signals.push({
        type: 'conflict_event',
        source: isGdelt ? 'gdelt' : 'signal-aggregator',
        severity,
        lat: p.lat,
        lon: p.lon,
        country: normalizedCountry,
        timestamp: p.time?.getTime?.() ?? now,
        label: `${labelPrefix}: ${p.title}`,
        rawData: p,
      });
    }

    // Internet outages — skip 0/0 sentinel coordinates
    const outages = cache.outages ?? [];
    for (const o of outages) {
      const age = now - (o.pubDate?.getTime?.() ?? now);
      if (age > windowMs) continue;
      if (o.lat != null && o.lon != null && o.lat === 0 && o.lon === 0) continue;

      const normalizedCountry = normalizeToCountryCode(o.country, o.lat, o.lon);
      if (!normalizedCountry) continue;

      const severityMap: Record<string, number> = { total: 90, major: 70, partial: 40 };
      const severity = severityMap[o.severity] ?? 30;

      signals.push({
        type: 'escalation_outage',
        source: 'signal-aggregator',
        severity,
        lat: o.lat,
        lon: o.lon,
        country: normalizedCountry,
        timestamp: o.pubDate?.getTime?.() ?? now,
        label: `${o.severity} outage: ${o.title}`,
        rawData: o,
      });
    }

    // High-severity news clusters — extract countries from title (up to 3 per headline)
    const clusters = ctx.latestClusters ?? [];
    for (const c of clusters) {
      if (!c.threat || c.threat.level === 'info' || c.threat.level === 'low') continue;
      const age = now - (c.lastUpdated.getTime());
      if (age > windowMs) continue;
      if (!ESCALATION_KEYWORDS.test(c.primaryTitle)) continue;

      const severity = c.threat.level === 'critical' ? 85
        : c.threat.level === 'high' ? 65
        : 45;

      const matchedCountries = matchCountryNamesInText(c.primaryTitle);
      const seen = new Set<string>();
      const resolvedCodes: string[] = [];
      const coordCountry = c.lat != null && c.lon != null
        ? normalizeToCountryCode(undefined, c.lat, c.lon)
        : undefined;

      for (const candidate of matchedCountries) {
        const normalizedCountry = normalizeToCountryCode(candidate);
        if (!normalizedCountry) continue;
        if (seen.has(normalizedCountry)) continue;
        seen.add(normalizedCountry);
        resolvedCodes.push(normalizedCountry);
        if (resolvedCodes.length >= 3) break;
      }
      if (resolvedCodes.length === 0 && coordCountry) {
        resolvedCodes.push(coordCountry);
      }

      for (const normalizedCountry of resolvedCodes) {
        const includeCoords = coordCountry != null
          ? coordCountry === normalizedCountry
          : resolvedCodes.length === 1;
        signals.push({
          type: 'news_severity',
          source: 'analysis-core',
          severity,
          lat: includeCoords ? c.lat : undefined,
          lon: includeCoords ? c.lon : undefined,
          country: normalizedCountry,
          timestamp: c.lastUpdated.getTime(),
          label: c.primaryTitle,
          rawData: c,
        });
      }
    }

    // Only keep outage signals for countries that also have conflict events
    const conflictCountries = new Set(
      signals.filter(s => s.type === 'conflict_event').map(s => s.country).filter(Boolean),
    );
    return signals.filter(s => s.type !== 'escalation_outage' || conflictCountries.has(s.country));
  },

  generateTitle(cluster: SignalEvidence[]): string {
    const types = new Set(cluster.map(s => s.type));
    const countries = [...new Set(cluster.map(s => s.country).filter(Boolean))];
    const code = countries[0];
    const countryLabel = code ? getCountryNameByCode(code) ?? code : 'Unknown';

    const parts: string[] = [];
    if (types.has('conflict_event')) parts.push('conflict');
    if (types.has('escalation_outage')) parts.push('comms disruption');
    if (types.has('news_severity')) parts.push('news escalation');

    return parts.length > 0
      ? `${parts.join(' + ')} \u2014 ${countryLabel}`
      : `Escalation signals \u2014 ${countryLabel}`;
  },
};
