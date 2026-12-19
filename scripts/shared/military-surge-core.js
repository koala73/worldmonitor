/**
 * Military surge and foreign presence detection: the tables, thresholds and
 * engine behind the dashboard's military findings. Plain JavaScript with no
 * dependencies beyond its two sibling data files, so the browser bundle, Edge
 * handlers and the Railway findings producer (which ships only `scripts/`,
 * hence the byte-identical mirror in scripts/shared/) all run the same rule.
 *
 * `shared/analysis-military-surge.ts` re-exports this module and adds the
 * theater posture summaries.
 */

import { MILITARY_BASES_EXPANDED } from './military-bases-data.js';
import { haversineKm as distanceKm } from './geo-distance.js';

export { distanceKm };

// Sensitive regions where foreign military concentration is notable
export const SENSITIVE_REGIONS = [
  // Middle East / Iran area
  { id: 'persian-gulf', name: 'Persian Gulf', lat: 26.5, lon: 52.0, radiusKm: 600 },
  { id: 'strait-hormuz', name: 'Strait of Hormuz', lat: 26.5, lon: 56.5, radiusKm: 300 },
  { id: 'iran-border', name: 'Iran Border Region', lat: 33.0, lon: 47.0, radiusKm: 400 },
  // Eastern Europe / Russia borders
  { id: 'baltics', name: 'Baltic Region', lat: 56.0, lon: 24.0, radiusKm: 400 },
  { id: 'poland-border', name: 'Poland-Belarus Border', lat: 52.5, lon: 23.5, radiusKm: 300 },
  { id: 'black-sea', name: 'Black Sea', lat: 43.5, lon: 34.0, radiusKm: 500 },
  { id: 'kaliningrad', name: 'Kaliningrad Region', lat: 54.7, lon: 20.5, radiusKm: 250 },
  // Asia-Pacific
  { id: 'taiwan-strait', name: 'Taiwan Strait', lat: 24.5, lon: 119.5, radiusKm: 400 },
  { id: 'south-china-sea', name: 'South China Sea', lat: 14.0, lon: 114.0, radiusKm: 800 },
  { id: 'korean-dmz', name: 'Korean DMZ', lat: 38.0, lon: 127.0, radiusKm: 300 },
  { id: 'japan-sea', name: 'Sea of Japan', lat: 40.0, lon: 135.0, radiusKm: 500 },
  // Arctic / Alaska
  { id: 'alaska-adiz', name: 'Alaska ADIZ', lat: 62.0, lon: -165.0, radiusKm: 600 },
  { id: 'arctic-russia', name: 'Arctic (Russian Side)', lat: 72.0, lon: 70.0, radiusKm: 800 },
  // Mediterranean / Libya
  { id: 'east-med', name: 'Eastern Mediterranean', lat: 34.5, lon: 33.0, radiusKm: 500 },
  { id: 'libya-coast', name: 'Libya Coast', lat: 32.5, lon: 15.0, radiusKm: 400 },
  // Africa
  { id: 'horn-africa', name: 'Horn of Africa', lat: 10.0, lon: 45.0, radiusKm: 600 },
  { id: 'sahel', name: 'Sahel Region', lat: 15.0, lon: 5.0, radiusKm: 800 },
  // South America
  { id: 'venezuela', name: 'Venezuela', lat: 8.0, lon: -66.0, radiusKm: 500 },
];

// Define home regions for major military operators
export const OPERATOR_HOMES = [
  { operator: 'usaf', country: 'USA', homeRegions: ['alaska-adiz'], alertThreshold: 2 },
  { operator: 'usn', country: 'USA', homeRegions: ['alaska-adiz'], alertThreshold: 2 },
  { operator: 'usmc', country: 'USA', homeRegions: ['alaska-adiz'], alertThreshold: 2 },
  { operator: 'usa', country: 'USA', homeRegions: ['alaska-adiz'], alertThreshold: 2 },
  { operator: 'vks', country: 'Russia', homeRegions: ['kaliningrad', 'arctic-russia', 'black-sea'], alertThreshold: 2 },
  { operator: 'plaaf', country: 'China', homeRegions: ['taiwan-strait', 'south-china-sea'], alertThreshold: 2 },
  { operator: 'plan', country: 'China', homeRegions: ['taiwan-strait', 'south-china-sea'], alertThreshold: 2 },
  { operator: 'iaf', country: 'Israel', homeRegions: ['east-med', 'iran-border'], alertThreshold: 2 },
  { operator: 'raf', country: 'UK', homeRegions: ['baltics', 'black-sea'], alertThreshold: 3 },
  { operator: 'faf', country: 'France', homeRegions: ['sahel', 'east-med', 'libya-coast'], alertThreshold: 3 },
  { operator: 'gaf', country: 'Germany', homeRegions: ['baltics'], alertThreshold: 3 },
];

export const THEATERS = [
  {
    id: 'middle-east',
    name: 'Middle East / Persian Gulf',
    baseIds: ['al_udeid', 'ali_al_salem_air_base', 'camp_arifjan', 'camp_buehring', 'kuwait_naval_base',
              'naval_support_activity_bahrain', 'isa_air_base', 'masirah_aira_base', 'rafo_thumrait',
              'al_dhafra_air_base', 'port_of_jebel_ali', 'fujairah_naval_base', 'prince_sultan_air_base',
              'ain_assad_air_base', 'camp_victory', 'naval_support_facility_diego_garcia'],
    centerLat: 27.0,
    centerLon: 50.0,
  },
  {
    id: 'europe-east',
    name: 'Eastern Europe',
    baseIds: ['camp_bondsteel', 'aitos_logistics_center', 'bezmer', 'graf_ignatievo'],
    centerLat: 45.0,
    centerLon: 25.0,
  },
  {
    id: 'europe-west',
    name: 'Western Europe',
    baseIds: ['ramstein', 'spangdahlem', 'usag_stuttgart', 'raf_lakenheath', 'raf_mildenhall', 'aviano'],
    centerLat: 50.0,
    centerLon: 8.0,
  },
  {
    id: 'pacific-west',
    name: 'Western Pacific',
    baseIds: ['kadena_air_base', 'camp_fuji', 'fleet_activities_okinawa', 'yokota', 'misawsa',
              'osan_air_base', 'kunsan_ab', 'us_army_garrison_humphreys', 'andersen_air_force_base'],
    centerLat: 30.0,
    centerLon: 130.0,
  },
  {
    id: 'africa-horn',
    name: 'Horn of Africa',
    baseIds: ['camp_lemonnier', 'contingency_location_garoua', 'niger_air_base_201'],
    centerLat: 10.0,
    centerLon: 40.0,
  },
];

export const SURGE_THRESHOLD = 2.0;
export const BASELINE_WINDOW_HOURS = 48;
export const BASELINE_MIN_SAMPLES = 6;
const TRANSPORT_CALLSIGN_PATTERNS = [
  /^RCH/i, /^REACH/i, /^MOOSE/i, /^HERKY/i, /^EVAC/i, /^DUSTOFF/i,
];
export const PROXIMITY_RADIUS_KM = 150;

const CLEANUP_INTERVAL = 60 * 60 * 1000;
const MAX_HISTORY_HOURS = 72;

export function getTheaterForBase(baseId) {
  for (const theater of THEATERS) {
    if (theater.baseIds.includes(baseId)) {
      return theater;
    }
  }
  return null;
}

export function findNearbyBases(lat, lon) {
  const nearby = [];
  for (const base of MILITARY_BASES_EXPANDED) {
    const dist = distanceKm(lat, lon, base.lat, base.lon);
    if (dist <= PROXIMITY_RADIUS_KM) {
      nearby.push({ baseId: base.id, baseName: base.name, distance: dist });
    }
  }
  return nearby.sort((a, b) => a.distance - b.distance);
}

export function isTransportFlight(flight) {
  if (flight.aircraftType === 'transport' || flight.aircraftType === 'tanker') {
    return true;
  }
  const callsign = flight.callsign.toUpperCase();
  return TRANSPORT_CALLSIGN_PATTERNS.some(p => p.test(callsign));
}

export function classifyFlight(flight) {
  if (isTransportFlight(flight)) return 'transport';
  if (flight.aircraftType === 'fighter') return 'fighter';
  if (flight.aircraftType === 'reconnaissance' || flight.aircraftType === 'awacs') return 'recon';
  return 'other';
}

export function getTheaterForFlight(flight) {
  const nearbyBases = findNearbyBases(flight.lat, flight.lon);
  for (const { baseId } of nearbyBases) {
    const theater = getTheaterForBase(baseId);
    if (theater) return theater;
  }
  for (const theater of THEATERS) {
    const dist = distanceKm(flight.lat, flight.lon, theater.centerLat, theater.centerLon);
    if (dist < 1500) return theater;
  }
  return null;
}

// ============ FOREIGN MILITARY CONCENTRATION DETECTION ============

export function getRegionForPosition(lat, lon) {
  for (const region of SENSITIVE_REGIONS) {
    const dist = distanceKm(lat, lon, region.lat, region.lon);
    if (dist <= region.radiusKm) {
      return region;
    }
  }
  return null;
}

function isHomeRegion(operator, regionId) {
  const config = OPERATOR_HOMES.find(o => o.operator === operator);
  if (!config) return true; // Unknown operator - don't alert
  return config.homeRegions.includes(regionId);
}

function getOperatorThreshold(operator) {
  const config = OPERATOR_HOMES.find(o => o.operator === operator);
  return config?.alertThreshold ?? 3;
}

function getOperatorCountry(operator) {
  const config = OPERATOR_HOMES.find(o => o.operator === operator);
  return config?.country ?? 'Unknown';
}

// Map operator country names to ISO codes for focal point lookup
const COUNTRY_TO_ISO = {
  'USA': 'US',
  'Russia': 'RU',
  'China': 'CN',
  'Israel': 'IL',
  'Iran': 'IR',
  'UK': 'GB',
  'France': 'FR',
  'Germany': 'DE',
  'Taiwan': 'TW',
  'Ukraine': 'UA',
  'Saudi Arabia': 'SA',
};

/** ISO2 code of the country an operator flies for, or null when unmapped. */
export function operatorCountryCode(operator) {
  return COUNTRY_TO_ISO[getOperatorCountry(operator)] ?? null;
}

// Map regions to affected countries (for news correlation)
const REGION_AFFECTED_COUNTRIES = {
  'persian-gulf': ['IR', 'SA'],
  'strait-hormuz': ['IR'],
  'iran-border': ['IR', 'IL'],
  'baltics': ['RU', 'UA'],
  'poland-border': ['RU', 'UA'],
  'black-sea': ['RU', 'UA'],
  'taiwan-strait': ['TW', 'CN'],
  'south-china-sea': ['CN', 'TW'],
  'east-med': ['IL', 'IR'],
  'alaska-adiz': ['RU'],
};

export function foreignPresenceToSignal(
  alert,
  newsContext,
) {
  const aircraftTypes = new Map();
  const callsigns = [];

  for (const flight of alert.flights) {
    const typeKey = flight.aircraftModel || flight.aircraftType || 'unknown';
    aircraftTypes.set(typeKey, (aircraftTypes.get(typeKey) || 0) + 1);
    callsigns.push(flight.callsign);
  }

  const aircraftList = Array.from(aircraftTypes.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([type, count]) => `${count}x ${type}`)
    .join(', ');

  // Severity based on operator and region sensitivity
  const criticalCombos = [
    ['vks', 'baltics'], ['vks', 'poland-border'], ['vks', 'alaska-adiz'],
    ['plaaf', 'taiwan-strait'], ['plan', 'taiwan-strait'],
    ['usaf', 'iran-border'], ['usn', 'persian-gulf'], ['iaf', 'iran-border'],
  ];

  const isCritical = criticalCombos.some(
    ([op, reg]) => alert.operator === op && alert.region.id === reg
  );

  const severity = isCritical ? 'critical' :
    alert.aircraftCount >= 5 ? 'high' : 'medium';

  const confidence = Math.min(0.95, 0.7 + alert.aircraftCount * 0.05);

  // Gather relevant countries for focal point lookup
  const relevantCountries = [];
  const operatorISO = COUNTRY_TO_ISO[alert.operatorCountry];
  if (operatorISO) relevantCountries.push(operatorISO);

  const affectedCountries = REGION_AFFECTED_COUNTRIES[alert.region.id] || [];
  for (const iso of affectedCountries) {
    if (!relevantCountries.includes(iso)) {
      relevantCountries.push(iso);
    }
  }

  // Get news correlation from the injected focal point source
  const newsCorrelation = newsContext?.getCorrelation(relevantCountries) ?? null;

  // Build enhanced description with news correlation
  const description = `${alert.aircraftCount} ${alert.operatorCountry} aircraft detected in ${alert.region.name}. ` +
    `${aircraftList}. Callsigns: ${callsigns.slice(0, 4).join(', ')}${callsigns.length > 4 ? '...' : ''}`;

  // Check for critical focal points in affected region
  const focalPointContexts = [];
  for (const iso of relevantCountries) {
    const fp = newsContext?.getFocalPoint(iso);
    if (fp && fp.newsMentions > 0) {
      focalPointContexts.push(`${fp.displayName}: ${fp.newsMentions} news mentions (${fp.urgency})`);
    }
  }

  const metadata = {
    operator: alert.operator,
    operatorCountry: alert.operatorCountry,
    regionId: alert.region.id,
    regionName: alert.region.name,
    lat: alert.region.lat,
    lon: alert.region.lon,
    aircraftCount: alert.aircraftCount,
    aircraftTypes: Object.fromEntries(aircraftTypes),
    callsigns,
    relevantCountries,
    newsCorrelation,
    focalPointContext: focalPointContexts.length > 0 ? focalPointContexts : null,
  };

  return {
    id: `foreign-${alert.id}-${alert.firstDetected.getTime()}`,
    type: 'military_surge',
    source: 'Military Flight Tracking',
    title: `🚨 ${alert.operatorCountry} Military in ${alert.region.name}`,
    description,
    severity,
    confidence,
    category: 'military',
    timestamp: alert.firstDetected,
    location: {
      lat: alert.region.lat,
      lon: alert.region.lon,
      name: alert.region.name,
    },
    data: metadata,
    metadata,
  };
}

// ============ SURGE DETECTION (baseline-based) ============

export function surgeAlertToSignal(surge) {
  const typeLabels = {
    airlift: '🛫 Military Airlift Surge',
    fighter: '✈️ Fighter Deployment Surge',
    reconnaissance: '🔭 Reconnaissance Surge',
  };

  const aircraftList = Array.from(surge.aircraftTypes.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([type, count]) => `${count}x ${type}`)
    .join(', ');

  const severity = surge.surgeMultiple >= 4 ? 'critical' :
    surge.surgeMultiple >= 3 ? 'high' : 'medium';

  const confidence = Math.min(0.95, 0.6 + (surge.surgeMultiple - 2) * 0.1);

  const metadata = {
    theaterId: surge.theater.id,
    surgeType: surge.type,
    currentCount: surge.currentCount,
    baselineCount: surge.baselineCount,
    surgeMultiple: surge.surgeMultiple,
    aircraftTypes: Object.fromEntries(surge.aircraftTypes),
    nearbyBases: surge.nearbyBases,
    lat: surge.theater.centerLat,
    lon: surge.theater.centerLon,
    regionName: surge.theater.name,
  };

  return {
    id: `surge-${surge.id}-${surge.firstDetected.getTime()}`,
    type: 'military_surge',
    source: 'Military Flight Tracking',
    title: `${typeLabels[surge.type]} - ${surge.theater.name}`,
    description: `${surge.currentCount} ${surge.type} aircraft detected (${surge.surgeMultiple.toFixed(1)}x baseline). ` +
      `${aircraftList}. Near: ${surge.nearbyBases.slice(0, 3).join(', ')}`,
    severity,
    confidence,
    category: 'military',
    timestamp: surge.firstDetected,
    location: {
      lat: surge.theater.centerLat,
      lon: surge.theater.centerLon,
      name: surge.theater.name,
    },
    data: metadata,
    metadata,
  };
}

/**
 * Owns the four rolling stores the surge algorithms need across ticks: theater
 * activity history, active surges, active foreign presence, and the two-hour
 * foreign-alert dedup set.
 */
export class MilitarySurgeEngine {
  activeSurges = new Map();
  activeForeignPresence = new Map();
  seenForeignAlerts = new Set();

  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.newsContext = options.newsContext ?? null;
    this.lastCleanup = this.now();
    this.activityHistory = new Map(options.activityHistory);
    // Samples kept per theater. A dashboard tab holds 200 (about 17 h of
    // 5-minute fetches); a caller that prunes to the baseline window itself
    // passes Infinity so the whole window counts.
    this.maxSamples = options.maxSamples ?? 200;
  }

  calculateBaseline(theaterId) {
    const history = this.activityHistory.get(theaterId) || [];
    const cutoff = this.now() - BASELINE_WINDOW_HOURS * 60 * 60 * 1000;
    const relevant = history.filter(h => h.timestamp >= cutoff);

    if (relevant.length < BASELINE_MIN_SAMPLES) {
      return { transport: 3, fighter: 2, recon: 1 };
    }

    const avgTransport = relevant.reduce((sum, h) => sum + h.transportCount, 0) / relevant.length;
    const avgFighter = relevant.reduce((sum, h) => sum + h.fighterCount, 0) / relevant.length;
    const avgRecon = relevant.reduce((sum, h) => sum + h.reconCount, 0) / relevant.length;

    return {
      transport: Math.max(2, avgTransport),
      fighter: Math.max(1, avgFighter),
      recon: Math.max(1, avgRecon),
    };
  }

  cleanupOldHistory() {
    const now = this.now();
    if (now - this.lastCleanup < CLEANUP_INTERVAL) return;
    this.lastCleanup = now;

    const cutoff = now - MAX_HISTORY_HOURS * 60 * 60 * 1000;
    for (const [theaterId, history] of this.activityHistory) {
      const filtered = history.filter(h => h.timestamp >= cutoff);
      if (filtered.length === 0) {
        this.activityHistory.delete(theaterId);
      } else {
        this.activityHistory.set(theaterId, filtered);
      }
    }

    for (const [surgeId, surge] of this.activeSurges) {
      const age = now - surge.lastUpdated.getTime();
      if (age > 2 * 60 * 60 * 1000) {
        this.activeSurges.delete(surgeId);
      }
    }
  }

  analyzeFlightsForSurge(flights) {
    this.cleanupOldHistory();

    const theaterFlights = new Map();
    for (const flight of flights) {
      const theater = getTheaterForFlight(flight);
      if (!theater) continue;
      const existing = theaterFlights.get(theater.id) || [];
      existing.push(flight);
      theaterFlights.set(theater.id, existing);
    }

    const now = this.now();
    const newAlerts = [];

    for (const [theaterId, theaterFlightList] of theaterFlights) {
      const theater = THEATERS.find(t => t.id === theaterId);
      if (!theater) continue;

      let transportCount = 0;
      let fighterCount = 0;
      let reconCount = 0;
      const aircraftTypes = new Map();
      const nearbyBasesSet = new Set();

      for (const flight of theaterFlightList) {
        const classification = classifyFlight(flight);
        if (classification === 'transport') transportCount++;
        else if (classification === 'fighter') fighterCount++;
        else if (classification === 'recon') reconCount++;

        const typeKey = flight.aircraftModel || flight.aircraftType || 'unknown';
        aircraftTypes.set(typeKey, (aircraftTypes.get(typeKey) || 0) + 1);

        const nearby = findNearbyBases(flight.lat, flight.lon);
        for (const { baseName } of nearby.slice(0, 3)) {
          nearbyBasesSet.add(baseName);
        }
      }

      const activity = {
        theaterId,
        timestamp: now,
        transportCount,
        fighterCount,
        reconCount,
        totalMilitary: theaterFlightList.length,
        flightIds: theaterFlightList.map(f => f.id),
      };

      const history = this.activityHistory.get(theaterId) || [];
      history.push(activity);
      if (history.length > this.maxSamples) history.shift();
      this.activityHistory.set(theaterId, history);

      const baseline = this.calculateBaseline(theaterId);

      if (transportCount >= baseline.transport * SURGE_THRESHOLD && transportCount >= 5) {
        const surgeId = `airlift-${theaterId}`;
        const surgeMultiple = transportCount / baseline.transport;

        const existing = this.activeSurges.get(surgeId);
        if (existing) {
          existing.currentCount = transportCount;
          existing.surgeMultiple = surgeMultiple;
          existing.aircraftTypes = aircraftTypes;
          existing.nearbyBases = Array.from(nearbyBasesSet);
          existing.lastUpdated = new Date(now);
        } else {
          const alert = {
            id: surgeId,
            theater,
            type: 'airlift',
            currentCount: transportCount,
            baselineCount: Math.round(baseline.transport),
            surgeMultiple,
            aircraftTypes,
            nearbyBases: Array.from(nearbyBasesSet),
            firstDetected: new Date(now),
            lastUpdated: new Date(now),
          };
          this.activeSurges.set(surgeId, alert);
          newAlerts.push(alert);
        }
      }

      if (fighterCount >= baseline.fighter * SURGE_THRESHOLD && fighterCount >= 4) {
        const surgeId = `fighter-${theaterId}`;
        const surgeMultiple = fighterCount / baseline.fighter;

        const existing = this.activeSurges.get(surgeId);
        if (existing) {
          existing.currentCount = fighterCount;
          existing.baselineCount = Math.round(baseline.fighter);
          existing.surgeMultiple = surgeMultiple;
          existing.aircraftTypes = aircraftTypes;
          existing.nearbyBases = Array.from(nearbyBasesSet);
          existing.lastUpdated = new Date(now);
        } else {
          const alert = {
            id: surgeId,
            theater,
            type: 'fighter',
            currentCount: fighterCount,
            baselineCount: Math.round(baseline.fighter),
            surgeMultiple,
            aircraftTypes,
            nearbyBases: Array.from(nearbyBasesSet),
            firstDetected: new Date(now),
            lastUpdated: new Date(now),
          };
          this.activeSurges.set(surgeId, alert);
          newAlerts.push(alert);
        }
      }
    }

    return newAlerts;
  }

  getActiveSurges() {
    return Array.from(this.activeSurges.values());
  }

  getTheaterActivity(theaterId) {
    return this.activityHistory.get(theaterId) || [];
  }

  detectForeignMilitaryPresence(flights) {
    const newAlerts = [];

    // Group flights by operator and region
    const presenceMap = new Map();

    for (const flight of flights) {
      const region = getRegionForPosition(flight.lat, flight.lon);
      if (!region) continue;

      // Skip if this is a home region for this operator
      if (isHomeRegion(flight.operator, region.id)) continue;

      const key = `${flight.operator}-${region.id}`;
      const existing = presenceMap.get(key);
      if (existing) {
        existing.flights.push(flight);
      } else {
        presenceMap.set(key, { operator: flight.operator, region, flights: [flight] });
      }
    }

    // Check for concentrations above threshold
    for (const [key, presence] of presenceMap) {
      const threshold = getOperatorThreshold(presence.operator);
      if (presence.flights.length < threshold) continue;

      // Check if we've already alerted on this (within last 2 hours)
      const now = this.now();
      const alertKey = `${key}-${Math.floor(now / (2 * 60 * 60 * 1000))}`;
      if (this.seenForeignAlerts.has(alertKey)) continue;
      this.seenForeignAlerts.add(alertKey);

      const alert = {
        id: key,
        operator: presence.operator,
        operatorCountry: getOperatorCountry(presence.operator),
        region: presence.region,
        aircraftCount: presence.flights.length,
        flights: presence.flights,
        firstDetected: new Date(now),
      };

      this.activeForeignPresence.set(key, alert);
      newAlerts.push(alert);
    }

    return newAlerts;
  }

  getActiveForeignPresence() {
    return Array.from(this.activeForeignPresence.values());
  }

  foreignPresenceToSignal(alert) {
    return foreignPresenceToSignal(alert, this.newsContext);
  }
}
