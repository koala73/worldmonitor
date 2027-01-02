import type { ArchetypeId } from './types';

export interface ArchetypeDef {
  id: ArchetypeId;
  title: string;
  tagline: string;
  accent: string;
  glow: string;
  label: string;
}

export const ARCHETYPES: Record<ArchetypeId, ArchetypeDef> = {
  chokepoint: {
    id: 'chokepoint',
    title: 'The Chokepoint Watcher',
    tagline: 'You saw how fast one narrow strait rewrites every energy bill.',
    accent: '#ff8800',
    glow: 'rgba(255, 136, 0, 0.22)',
    label: 'Energy & Trade',
  },
  seismic: {
    id: 'seismic',
    title: 'The Seismic Witness',
    tagline: 'While feeds argued politics, the ground itself made the news.',
    accent: '#ef4444',
    glow: 'rgba(239, 68, 68, 0.22)',
    label: 'Earth & Hazards',
  },
  faultline: {
    id: 'faultline',
    title: 'The Frontline Survivor',
    tagline: 'Regional conflicts weren’t distant headlines—they shaped your year.',
    accent: '#f43f5e',
    glow: 'rgba(244, 63, 94, 0.22)',
    label: 'Frontline Year',
  },
  safehaven: {
    id: 'safehaven',
    title: 'The Safe-Haven Hedger',
    tagline: 'Quiet streets, loud markets: you felt 2026 through gold, oil, and rates.',
    accent: '#eab308',
    glow: 'rgba(234, 179, 8, 0.22)',
    label: 'Markets & Rates',
  },
  thermal: {
    id: 'thermal',
    title: 'The Heatwave Witness',
    tagline: 'Record heat, floods, and fires broke the baseline before the sirens did.',
    accent: '#f97316',
    glow: 'rgba(249, 115, 22, 0.22)',
    label: 'Climate Extremes',
  },
  signal: {
    id: 'signal',
    title: 'The Signal Seeker',
    tagline: 'You looked past the media noise to see what actually moved the world.',
    accent: '#44ff88',
    glow: 'rgba(68, 255, 136, 0.22)',
    label: 'Global View',
  },
  horizon: {
    id: 'horizon',
    title: 'The Horizon Scanner',
    tagline: 'Half your year priced record AI deals; the other half reached for the Moon.',
    accent: '#3b82f6',
    glow: 'rgba(59, 130, 246, 0.22)',
    label: 'Tech & Orbit',
  },
};

const TZ_TO_ISO2: Record<string, string> = {
  'America/New_York': 'US',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
  'America/Anchorage': 'US',
  'Pacific/Honolulu': 'US',
  'America/Toronto': 'CA',
  'America/Vancouver': 'CA',
  'America/Montreal': 'CA',
  'America/Mexico_City': 'MX',
  'America/Sao_Paulo': 'BR',
  'America/Argentina/Buenos_Aires': 'AR',
  'America/Buenos_Aires': 'AR',
  'America/Bogota': 'CO',
  'America/Caracas': 'VE',
  'America/Lima': 'PE',
  'America/Santiago': 'CL',
  'Europe/London': 'GB',
  'Europe/Dublin': 'IE',
  'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE',
  'Europe/Madrid': 'ES',
  'Europe/Rome': 'IT',
  'Europe/Amsterdam': 'NL',
  'Europe/Brussels': 'BE',
  'Europe/Zurich': 'CH',
  'Europe/Vienna': 'AT',
  'Europe/Warsaw': 'PL',
  'Europe/Stockholm': 'SE',
  'Europe/Oslo': 'NO',
  'Europe/Helsinki': 'FI',
  'Europe/Athens': 'GR',
  'Europe/Istanbul': 'TR',
  'Europe/Kyiv': 'UA',
  'Europe/Kiev': 'UA',
  'Europe/Moscow': 'RU',
  'Asia/Dubai': 'AE',
  'Asia/Riyadh': 'SA',
  'Asia/Qatar': 'QA',
  'Asia/Bahrain': 'BH',
  'Asia/Kuwait': 'KW',
  'Asia/Muscat': 'OM',
  'Asia/Tehran': 'IR',
  'Asia/Jerusalem': 'IL',
  'Asia/Beirut': 'LB',
  'Asia/Amman': 'JO',
  'Asia/Baghdad': 'IQ',
  'Africa/Cairo': 'EG',
  'Africa/Lagos': 'NG',
  'Africa/Nairobi': 'KE',
  'Africa/Johannesburg': 'ZA',
  'Africa/Addis_Ababa': 'ET',
  'Africa/Mogadishu': 'SO',
  'Africa/Khartoum': 'SD',
  'Africa/Casablanca': 'MA',
  'Asia/Karachi': 'PK',
  'Asia/Kolkata': 'IN',
  'Asia/Calcutta': 'IN',
  'Asia/Kathmandu': 'NP',
  'Asia/Katmandu': 'NP',
  'Asia/Dhaka': 'BD',
  'Asia/Bangkok': 'TH',
  'Asia/Singapore': 'SG',
  'Asia/Jakarta': 'ID',
  'Asia/Manila': 'PH',
  'Asia/Ho_Chi_Minh': 'VN',
  'Asia/Saigon': 'VN',
  'Asia/Shanghai': 'CN',
  'Asia/Hong_Kong': 'HK',
  'Asia/Taipei': 'TW',
  'Asia/Seoul': 'KR',
  'Asia/Tokyo': 'JP',
  'Australia/Sydney': 'AU',
  'Australia/Melbourne': 'AU',
  'Australia/Perth': 'AU',
  'Pacific/Auckland': 'NZ',
};

export function guessWindowCodeFromTimezone(availableCodes: ReadonlySet<string>): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const iso = tz ? TZ_TO_ISO2[tz] : undefined;
    if (iso && availableCodes.has(iso)) return iso;
  } catch {
    // Ignore restricted Intl environments
  }
  return 'GLOBAL';
}
