import type { MilitaryAircraftType, MilitaryOperator, MilitaryVesselType } from '@/types';

/**
 * Military callsign prefixes and patterns for aircraft identification
 * These are used to filter ADS-B data for military aircraft
 */
export interface CallsignPattern {
  pattern: string;           // Regex pattern or prefix
  operator: MilitaryOperator;
  aircraftType?: MilitaryAircraftType;
  description?: string;
}

// US Military callsign patterns
export const US_MILITARY_CALLSIGNS: CallsignPattern[] = [
  // USAF
  { pattern: '^RCH', operator: 'usaf', aircraftType: 'transport', description: 'REACH - AMC transport' },
  { pattern: '^REACH', operator: 'usaf', aircraftType: 'transport', description: 'REACH - AMC transport' },
  { pattern: '^DUKE', operator: 'usaf', aircraftType: 'transport', description: 'DUKE - VIP transport' },
  { pattern: '^SAM', operator: 'usaf', aircraftType: 'vip', description: 'Special Air Mission' },
  { pattern: '^AF[12]', operator: 'usaf', aircraftType: 'vip', description: 'Air Force One/Two' },
  { pattern: '^EXEC', operator: 'usaf', aircraftType: 'vip', description: 'Executive transport' },
  { pattern: '^GOLD', operator: 'usaf', aircraftType: 'special_ops', description: 'Special operations' },
  { pattern: '^KING', operator: 'usaf', aircraftType: 'tanker', description: 'KC-135/KC-46 tanker' },
  { pattern: '^SHELL', operator: 'usaf', aircraftType: 'tanker', description: 'Tanker operations' },
  { pattern: '^TEAL', operator: 'usaf', aircraftType: 'tanker', description: 'Tanker operations' },
  { pattern: '^BOLT', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter ops' },
  { pattern: '^VIPER', operator: 'usaf', aircraftType: 'fighter', description: 'F-16 operations' },
  { pattern: '^RAPTOR', operator: 'usaf', aircraftType: 'fighter', description: 'F-22 operations' },
  { pattern: '^BONE', operator: 'usaf', aircraftType: 'bomber', description: 'B-1B operations' },
  { pattern: '^DEATH', operator: 'usaf', aircraftType: 'bomber', description: 'B-2 operations' },
  { pattern: '^DOOM', operator: 'usaf', aircraftType: 'bomber', description: 'B-52 operations' },
  { pattern: '^SNTRY', operator: 'usaf', aircraftType: 'awacs', description: 'E-3 AWACS' },
  { pattern: '^DRAGN', operator: 'usaf', aircraftType: 'reconnaissance', description: 'U-2 operations' },
  { pattern: '^COBRA', operator: 'usaf', aircraftType: 'reconnaissance', description: 'RC-135 SIGINT' },
  { pattern: '^RIVET', operator: 'usaf', aircraftType: 'reconnaissance', description: 'RC-135 variants' },
  { pattern: '^OLIVE', operator: 'usaf', aircraftType: 'reconnaissance', description: 'RC-135 operations' },
  { pattern: '^JAKE', operator: 'usaf', aircraftType: 'reconnaissance', description: 'E-8 JSTARS' },
  { pattern: '^NCHO', operator: 'usaf', aircraftType: 'special_ops', description: 'MC-130 Specops' },
  { pattern: '^SHADOW', operator: 'usaf', aircraftType: 'special_ops', description: 'Special operations' },
  { pattern: '^EVAC', operator: 'usaf', aircraftType: 'transport', description: 'Aeromedical evacuation' },
  { pattern: '^MOOSE', operator: 'usaf', aircraftType: 'transport', description: 'C-17 operations' },
  { pattern: '^HERKY', operator: 'usaf', aircraftType: 'transport', description: 'C-130 operations' },
  { pattern: '^ATLAS', operator: 'usaf', aircraftType: 'transport', description: 'C-17 strategic airlift' },
  { pattern: '^HERC(?!KY)', operator: 'usaf', aircraftType: 'transport', description: 'C-130 Hercules' },
  { pattern: '^STEEL', operator: 'usaf', aircraftType: 'transport', description: 'USAF transport/tanker' },
  { pattern: '^CASA', operator: 'usaf', aircraftType: 'transport', description: 'C-295/CN-235 tactical transport' },
  { pattern: '^COMET', operator: 'usaf', aircraftType: 'transport', description: 'USAF transport' },
  { pattern: '^TITAN', operator: 'usaf', aircraftType: 'transport', description: 'Heavy airlift' },
  { pattern: '^SPAR', operator: 'usaf', aircraftType: 'vip', description: 'Special Priority Air Resource (VIP)' },
  { pattern: '^IRON', operator: 'usaf', description: 'USAF operations' },
  { pattern: '^HOMER', operator: 'usaf', description: 'USAF operations' },
  { pattern: '^SCORE', operator: 'usaf', description: 'USAF operations' },
  { pattern: '^TOPCT', operator: 'usaf', aircraftType: 'tanker', description: 'KC-135/KC-46 tanker' },
  { pattern: '^KNIFE', operator: 'usaf', aircraftType: 'special_ops', description: 'AC-130/MC-130 special ops' },
  { pattern: '^CSAR', operator: 'usaf', aircraftType: 'helicopter', description: 'Combat search and rescue' },
  { pattern: '^NITE', operator: 'usaf', aircraftType: 'special_ops', description: 'Night operations' },
  { pattern: '^PACK', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter/tactical ops' },
  { pattern: '^DAGGER', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter/special ops' },
  { pattern: '^DEMON', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter operations' },
  { pattern: '^GHOST', operator: 'usaf', aircraftType: 'bomber', description: 'B-2 Spirit / stealth ops' },
  { pattern: '^LANCE', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter operations' },
  { pattern: '^REBEL', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter operations' },
  { pattern: '^SKULL', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter/bomber ops' },
  { pattern: '^STORM', operator: 'usaf', aircraftType: 'fighter', description: 'Tactical operations' },
  { pattern: '^SWORD', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter operations' },
  { pattern: '^WOLF', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter/special ops' },
  { pattern: '^RAGE', operator: 'usaf', aircraftType: 'fighter', description: 'Fighter/bomber ops' },
  { pattern: '^THUD', operator: 'usaf', aircraftType: 'fighter', description: 'Tactical fighter' },
  { pattern: '^ODIN', operator: 'usaf', description: 'USAF operations' },
  { pattern: '^WRATH', operator: 'usaf', aircraftType: 'bomber', description: 'Bomber operations' },

  // US Navy
  { pattern: '^NAVY', operator: 'usn', description: 'US Navy aircraft' },
  { pattern: '^CNV', operator: 'usn', aircraftType: 'transport', description: 'Navy transport' },
  { pattern: '^VRC', operator: 'usn', aircraftType: 'transport', description: 'Carrier onboard delivery' },
  { pattern: '^TRIDENT', operator: 'usn', aircraftType: 'patrol', description: 'P-8 maritime patrol' },
  { pattern: '^RED', operator: 'usn', aircraftType: 'patrol', description: 'P-8/P-3 operations' },
  { pattern: '^BRONCO', operator: 'usn', aircraftType: 'fighter', description: 'F/A-18 operations' },
  { pattern: '^RHINO', operator: 'usn', aircraftType: 'fighter', description: 'F/A-18E/F Super Hornet' },
  { pattern: '^BOXER', operator: 'usn', description: 'USN operations' },
  { pattern: '^ORCA', operator: 'usn', description: 'USN operations' },

  // US Marine Corps
  { pattern: '^MARINE', operator: 'usmc', description: 'USMC aircraft' },
  { pattern: '^HMX', operator: 'usmc', aircraftType: 'vip', description: 'Marine One squadron' },
  { pattern: '^NIGHT', operator: 'usmc', aircraftType: 'vip', description: 'Nighthawk VIP transport' },

  // US Army
  { pattern: '^ARMY', operator: 'usa', description: 'US Army aircraft' },
  { pattern: '^PAT', operator: 'usa', aircraftType: 'transport', description: 'Priority air transport' },
  { pattern: '^DUSTOFF', operator: 'usa', aircraftType: 'helicopter', description: 'Medevac helicopters' },
  { pattern: '^PUMA', operator: 'usa', aircraftType: 'helicopter', description: 'Army helicopter ops' },

  // US Coast Guard
  { pattern: '^COAST GUARD', operator: 'other', aircraftType: 'patrol', description: 'USCG aircraft' },
  { pattern: '^CG[0-9]', operator: 'other', aircraftType: 'patrol', description: 'USCG aircraft' },

  // Global Hawk / Drones
  { pattern: '^FORTE', operator: 'usaf', aircraftType: 'drone', description: 'RQ-4 Global Hawk' },
  { pattern: '^HAWK', operator: 'usaf', aircraftType: 'drone', description: 'Global Hawk drone' },
  { pattern: '^REAPER', operator: 'usaf', aircraftType: 'drone', description: 'MQ-9 Reaper' },
];

// NATO/Allied callsign patterns
export const NATO_ALLIED_CALLSIGNS: CallsignPattern[] = [
  // Royal Air Force (UK)
  { pattern: '^RRR', operator: 'raf', description: 'RAF aircraft' },
  { pattern: '^ASCOT', operator: 'raf', aircraftType: 'transport', description: 'RAF transport' },
  { pattern: '^RAFAIR', operator: 'raf', aircraftType: 'transport', description: 'RAF transport' },
  { pattern: '^TARTAN', operator: 'raf', aircraftType: 'tanker', description: 'RAF tanker' },
  { pattern: '^NATO', operator: 'nato', aircraftType: 'awacs', description: 'NATO AWACS' },

  // Royal Navy (UK)
  { pattern: '^RN', operator: 'rn', description: 'Royal Navy aircraft' },
  { pattern: '^NAVY', operator: 'rn', description: 'RN aircraft' },

  // French Air Force
  { pattern: '^FAF', operator: 'faf', description: 'French Air Force' },
  { pattern: '^CTM', operator: 'faf', aircraftType: 'transport', description: 'French AF transport' },
  { pattern: '^FRENCH', operator: 'faf', description: 'French military' },

  // German Air Force
  { pattern: '^GAF', operator: 'gaf', description: 'German Air Force' },
  { pattern: '^GERMAN', operator: 'gaf', description: 'German military' },

  // Israeli Air Force
  { pattern: '^IAF', operator: 'iaf', description: 'Israeli Air Force' },
  { pattern: '^ELAL', operator: 'iaf', description: 'IAF transport (covers)' },

  // Turkey
  { pattern: '^THK', operator: 'other', description: 'Turkish Air Force' },
  { pattern: '^TUR', operator: 'other', description: 'Turkish military' },
  { pattern: '^TUAF', operator: 'other', description: 'Turkish Air Force' },

  // Saudi Arabia
  { pattern: '^SVA', operator: 'other', description: 'Saudi Air Force' },
  { pattern: '^RSAF', operator: 'other', description: 'Royal Saudi Air Force' },

  // UAE
  { pattern: '^UAF', operator: 'other', description: 'UAE Air Force' },

  // Qatar
  { pattern: '^QAF', operator: 'other', description: 'Qatar Air Force' },

  // India
  { pattern: '^AIR INDIA ONE', operator: 'other', aircraftType: 'vip', description: 'Indian Air Force One' },
  { pattern: '^IAM', operator: 'other', description: 'Indian Air Force' },
  { pattern: '^INDIA[0-9]', operator: 'other', description: 'Indian military (INDIA + flight number)' },

  // Japan ASDF
  { pattern: '^JPN', operator: 'other', description: 'Japan Self-Defense Force' },
  { pattern: '^JASDF', operator: 'other', description: 'Japan Air Self-Defense Force' },

  // South Korea
  { pattern: '^ROKAF', operator: 'other', description: 'Republic of Korea Air Force' },
  { pattern: '^KAF', operator: 'other', description: 'Korean Air Force' },

  // Australia
  { pattern: '^RAAF', operator: 'other', description: 'Royal Australian Air Force' },
  { pattern: '^AUSSIE', operator: 'other', description: 'Australian military' },

  // Canada
  { pattern: '^CANFORCE', operator: 'other', aircraftType: 'transport', description: 'Canadian Armed Forces' },
  { pattern: '^CFC', operator: 'other', description: 'Canadian Forces' },
  { pattern: '^CAAF', operator: 'other', description: 'Canadian Armed Forces air' },

  // Italy
  { pattern: '^IAM', operator: 'other', description: 'Italian Air Force' },
  { pattern: '^ITALY', operator: 'other', description: 'Italian military' },
  { pattern: '^MMF', operator: 'other', description: 'Italian Aeronautica Militare' },

  // France (alternate)
  { pattern: '^FRAF', operator: 'faf', description: 'French Air Force' },

  // Spain
  { pattern: '^AME', operator: 'other', description: 'Spanish Air Force' },

  // Belgium
  { pattern: '^BAF', operator: 'other', description: 'Belgian Air Force' },

  // Norway
  { pattern: '^NAF', operator: 'other', description: 'Norwegian Air Force' },
  { pattern: '^NOAF', operator: 'other', description: 'Norwegian Air Force' },

  // Denmark
  { pattern: '^DNAF', operator: 'other', description: 'Danish Air Force' },

  // Romania
  { pattern: '^ROF', operator: 'other', description: 'Romanian Air Force' },

  // Poland
  { pattern: '^PLF', operator: 'other', description: 'Polish Air Force' },

  // Greece
  { pattern: '^HAF', operator: 'other', description: 'Hellenic Air Force' },

  // Egypt
  { pattern: '^EGY', operator: 'other', description: 'Egyptian Air Force' },

  // Pakistan
  { pattern: '^PAF', operator: 'other', description: 'Pakistan Air Force' },
];

// Russian/Chinese callsign patterns (less common due to transponder usage)
export const ADVERSARY_CALLSIGNS: CallsignPattern[] = [
  // Russian Aerospace Forces
  { pattern: '^RF', operator: 'vks', description: 'Russian Federation aircraft' },
  { pattern: '^RFF', operator: 'vks', description: 'Russian AF' },
  { pattern: '^RUSSIAN', operator: 'vks', description: 'Russian military' },

  // Chinese PLA
  { pattern: '^PLAAF', operator: 'plaaf', description: 'Chinese air force' },
  { pattern: '^PLA[0-9]', operator: 'plaaf', description: 'Chinese military aircraft' },
  { pattern: '^CHINA\\s?(AIR\\s?FORCE|MIL|NAVY)', operator: 'plaaf', description: 'Chinese military' },
];

// All military callsign patterns combined
export const ALL_MILITARY_CALLSIGNS: CallsignPattern[] = [
  ...US_MILITARY_CALLSIGNS,
  ...NATO_ALLIED_CALLSIGNS,
  ...ADVERSARY_CALLSIGNS,
];

/**
 * Military aircraft type codes (ICAO aircraft type designators)
 * Used to identify military aircraft by their type code
 */
export const MILITARY_AIRCRAFT_TYPES: Record<string, { type: MilitaryAircraftType; name: string }> = {
  // Fighters
  'F15': { type: 'fighter', name: 'F-15 Eagle' },
  'F16': { type: 'fighter', name: 'F-16 Fighting Falcon' },
  'F18': { type: 'fighter', name: 'F/A-18 Hornet' },
  'FA18': { type: 'fighter', name: 'F/A-18 Hornet' },
  'F22': { type: 'fighter', name: 'F-22 Raptor' },
  'F35': { type: 'fighter', name: 'F-35 Lightning II' },
  'F117': { type: 'fighter', name: 'F-117 Nighthawk' },
  'SU27': { type: 'fighter', name: 'Su-27 Flanker' },
  'SU30': { type: 'fighter', name: 'Su-30 Flanker' },
  'SU35': { type: 'fighter', name: 'Su-35 Flanker-E' },
  'MIG29': { type: 'fighter', name: 'MiG-29 Fulcrum' },
  'MIG31': { type: 'fighter', name: 'MiG-31 Foxhound' },
  'EUFI': { type: 'fighter', name: 'Eurofighter Typhoon' },
  'EF2K': { type: 'fighter', name: 'Eurofighter Typhoon' },
  'RFAL': { type: 'fighter', name: 'Dassault Rafale' },
  'J10': { type: 'fighter', name: 'J-10 Vigorous Dragon' },
  'J11': { type: 'fighter', name: 'J-11 Flanker' },
  'J20': { type: 'fighter', name: 'J-20 Mighty Dragon' },

  // Bombers
  'B52': { type: 'bomber', name: 'B-52 Stratofortress' },
  'B1': { type: 'bomber', name: 'B-1B Lancer' },
  'B1B': { type: 'bomber', name: 'B-1B Lancer' },
  'B2': { type: 'bomber', name: 'B-2 Spirit' },
  'TU95': { type: 'bomber', name: 'Tu-95 Bear' },
  'TU160': { type: 'bomber', name: 'Tu-160 Blackjack' },
  'TU22': { type: 'bomber', name: 'Tu-22M Backfire' },
  'H6': { type: 'bomber', name: 'H-6 Badger' },

  // Transports
  'C130': { type: 'transport', name: 'C-130 Hercules' },
  'C17': { type: 'transport', name: 'C-17 Globemaster III' },
  'C5': { type: 'transport', name: 'C-5 Galaxy' },
  'C5M': { type: 'transport', name: 'C-5M Super Galaxy' },
  'C40': { type: 'transport', name: 'C-40 Clipper' },
  'C32': { type: 'transport', name: 'C-32 (757)' },
  'VC25': { type: 'vip', name: 'VC-25 Air Force One' },
  'A400': { type: 'transport', name: 'A400M Atlas' },
  'IL76': { type: 'transport', name: 'Il-76 Candid' },
  'AN124': { type: 'transport', name: 'An-124 Ruslan' },
  'AN225': { type: 'transport', name: 'An-225 Mriya' },
  'Y20': { type: 'transport', name: 'Y-20 Kunpeng' },

  // Tankers
  'KC135': { type: 'tanker', name: 'KC-135 Stratotanker' },
  'K35R': { type: 'tanker', name: 'KC-135R Stratotanker' },
  'KC10': { type: 'tanker', name: 'KC-10 Extender' },
  'KC46': { type: 'tanker', name: 'KC-46 Pegasus' },
  'A330': { type: 'tanker', name: 'A330 MRTT' },
  'A332': { type: 'tanker', name: 'A330 MRTT' },

  // AWACS/AEW
  'E3': { type: 'awacs', name: 'E-3 Sentry AWACS' },
  'E3TF': { type: 'awacs', name: 'E-3 Sentry AWACS' },
  'E7': { type: 'awacs', name: 'E-7 Wedgetail' },
  'E2': { type: 'awacs', name: 'E-2 Hawkeye' },
  'A50': { type: 'awacs', name: 'A-50 Mainstay' },
  'KJ2000': { type: 'awacs', name: 'KJ-2000' },

  // Reconnaissance
  'RC135': { type: 'reconnaissance', name: 'RC-135 Rivet Joint' },
  'R135': { type: 'reconnaissance', name: 'RC-135' },
  'U2': { type: 'reconnaissance', name: 'U-2 Dragon Lady' },
  'U2S': { type: 'reconnaissance', name: 'U-2S Dragon Lady' },
  'EP3': { type: 'reconnaissance', name: 'EP-3 Aries' },
  'E8': { type: 'reconnaissance', name: 'E-8 JSTARS' },
  'WC135': { type: 'reconnaissance', name: 'WC-135 Constant Phoenix' },
  'OC135': { type: 'reconnaissance', name: 'OC-135 Open Skies' },

  // Maritime Patrol
  'P8': { type: 'patrol', name: 'P-8 Poseidon' },
  'P3': { type: 'patrol', name: 'P-3 Orion' },
  'P1': { type: 'patrol', name: 'Kawasaki P-1' },

  // Drones/UAV
  'RQ4': { type: 'drone', name: 'RQ-4 Global Hawk' },
  'GLHK': { type: 'drone', name: 'RQ-4 Global Hawk' },
  'MQ9': { type: 'drone', name: 'MQ-9 Reaper' },
  'MQ1': { type: 'drone', name: 'MQ-1 Predator' },
  'RQ170': { type: 'drone', name: 'RQ-170 Sentinel' },
  'MQ4C': { type: 'drone', name: 'MQ-4C Triton' },

  // Special Operations
  'MC130': { type: 'special_ops', name: 'MC-130 Combat Talon' },
  'AC130': { type: 'special_ops', name: 'AC-130 Gunship' },
  'CV22': { type: 'special_ops', name: 'CV-22 Osprey' },
  'MV22': { type: 'special_ops', name: 'MV-22 Osprey' },

  // Helicopters
  'H60': { type: 'helicopter', name: 'UH-60 Black Hawk' },
  'S70': { type: 'helicopter', name: 'UH-60 Black Hawk' },
  'H47': { type: 'helicopter', name: 'CH-47 Chinook' },
  'CH47': { type: 'helicopter', name: 'CH-47 Chinook' },
  'AH64': { type: 'helicopter', name: 'AH-64 Apache' },
  'H64': { type: 'helicopter', name: 'AH-64 Apache' },
  'H1': { type: 'helicopter', name: 'AH-1 Cobra/Viper' },
  'MI8': { type: 'helicopter', name: 'Mi-8 Hip' },
  'MI24': { type: 'helicopter', name: 'Mi-24 Hind' },
  'MI28': { type: 'helicopter', name: 'Mi-28 Havoc' },
  'KA52': { type: 'helicopter', name: 'Ka-52 Alligator' },
};

/**
 * ICAO 24-bit hex code ranges for military aircraft
 * These help identify military aircraft even without callsigns
 * Reference: https://www.ads-b.nl/icao.php
 */
export const KNOWN_MILITARY_AIRCRAFT: Record<string, {
  operator: MilitaryOperator;
  country: string;
  aircraftType: MilitaryAircraftType;
}> = {
  // Exact observed PLA aircraft; never expand this into China's national range.
  '7A4262': { operator: 'plaaf', country: 'China', aircraftType: 'reconnaissance' },
  '7A444F': { operator: 'plaaf', country: 'China', aircraftType: 'tanker' },
  '7A446F': { operator: 'plaaf', country: 'China', aircraftType: 'transport' },
  '7A4403': { operator: 'plaaf', country: 'China', aircraftType: 'transport' },
};

export const MILITARY_HEX_RANGES: { start: string; end: string; operator: MilitaryOperator; country: string }[] = [
  // United States DoD — civil N-numbers end at ADF7C7; everything above is military
  { start: 'ADF7C8', end: 'AFFFFF', operator: 'usaf', country: 'USA' },

  // UK Military (small block at start + main RAF block)
  { start: '400000', end: '40003F', operator: 'raf', country: 'UK' },
  { start: '43C000', end: '43CFFF', operator: 'raf', country: 'UK' },

  // France Military (two sub-blocks within 380000-3BFFFF)
  { start: '3AA000', end: '3AFFFF', operator: 'faf', country: 'France' },
  { start: '3B7000', end: '3BFFFF', operator: 'faf', country: 'France' },

  // Germany Military (two sub-blocks within 3C0000-3FFFFF)
  { start: '3EA000', end: '3EBFFF', operator: 'gaf', country: 'Germany' },
  { start: '3F4000', end: '3FBFFF', operator: 'gaf', country: 'Germany' },

  // Israel Military (confirmed IAF sub-range within 738000-73FFFF)
  { start: '738A00', end: '738BFF', operator: 'iaf', country: 'Israel' },

  // NATO AWACS (Luxembourg registration but NATO operated)
  { start: '4D0000', end: '4D03FF', operator: 'nato', country: 'NATO' },

  // Italy Military (top of 300000-33FFFF block)
  { start: '33FF00', end: '33FFFF', operator: 'other', country: 'Italy' },

  // Spain Military (upper 3/4 of 340000-37FFFF; civilian in 340000-34FFFF)
  { start: '350000', end: '37FFFF', operator: 'other', country: 'Spain' },

  // Netherlands Military
  { start: '480000', end: '480FFF', operator: 'other', country: 'Netherlands' },

  // Turkey Military (confirmed sub-range within 4B8000-4BFFFF)
  { start: '4B8200', end: '4B82FF', operator: 'other', country: 'Turkey' },

  // Saudi Arabia Military (two small confirmed sub-blocks)
  { start: '710258', end: '71028F', operator: 'other', country: 'Saudi Arabia' },
  { start: '710380', end: '71039F', operator: 'other', country: 'Saudi Arabia' },

  // UAE Military
  { start: '896000', end: '896FFF', operator: 'other', country: 'UAE' },

  // Qatar Military
  { start: '06A000', end: '06AFFF', operator: 'other', country: 'Qatar' },

  // Kuwait Military
  { start: '706000', end: '706FFF', operator: 'other', country: 'Kuwait' },

  // Australia Military (confirmed RAAF sub-range)
  { start: '7CF800', end: '7CFAFF', operator: 'other', country: 'Australia' },

  // Canada Military (upper half of C00000-C3FFFF)
  { start: 'C20000', end: 'C3FFFF', operator: 'other', country: 'Canada' },

  // India Military (confirmed IAF sub-range within 800000-83FFFF)
  { start: '800200', end: '8002FF', operator: 'other', country: 'India' },

  // Egypt Military (confirmed sub-range)
  { start: '010070', end: '01008F', operator: 'other', country: 'Egypt' },

  // Poland Military (confirmed sub-range within 488000-48FFFF)
  { start: '48D800', end: '48D87F', operator: 'other', country: 'Poland' },

  // Greece Military (confirmed sub-range at start of 468000-46FFFF)
  { start: '468000', end: '4683FF', operator: 'other', country: 'Greece' },

  // Norway Military (confirmed sub-range within 478000-47FFFF)
  { start: '478100', end: '4781FF', operator: 'other', country: 'Norway' },

  // Austria Military
  { start: '444000', end: '446FFF', operator: 'other', country: 'Austria' },

  // Belgium Military
  { start: '44F000', end: '44FFFF', operator: 'other', country: 'Belgium' },

  // Switzerland Military
  { start: '4B7000', end: '4B7FFF', operator: 'other', country: 'Switzerland' },

  // Brazil Military
  { start: 'E40000', end: 'E41FFF', operator: 'other', country: 'Brazil' },
];

/**
 * Known military vessel MMSI patterns and ranges
 * MMSI format: MIDxxxxxx where MID is the Maritime Identification Digits
 */
export interface VesselPattern {
  mmsiPrefix?: string;        // MMSI prefix to match
  mmsiRange?: { start: number; end: number };
  operator: MilitaryOperator | 'other';
  country: string;
  vesselType?: MilitaryVesselType;
}

// Military vessel MMSI patterns
export const MILITARY_VESSEL_PATTERNS: VesselPattern[] = [
  // US Navy vessels (various MMSI ranges)
  { mmsiPrefix: '3699', operator: 'usn', country: 'USA', vesselType: 'destroyer' },
  { mmsiPrefix: '369970', operator: 'usn', country: 'USA' },

  // UK Royal Navy
  { mmsiPrefix: '232', operator: 'rn', country: 'UK' },
  { mmsiPrefix: '2320', operator: 'rn', country: 'UK' },

  // Note: Many military vessels don't broadcast AIS or use obscured identities
];

/**
 * Known naval vessel names and hull numbers for identification
 */
export interface KnownNavalVessel {
  name: string;
  hullNumber?: string;
  mmsi?: string;
  operator: MilitaryOperator | 'other';
  country: string;
  vesselType: MilitaryVesselType;
  homePort?: string;
}

export const KNOWN_NAVAL_VESSELS: KnownNavalVessel[] = [
  // US Aircraft Carriers
  { name: 'USS Gerald R. Ford', hullNumber: 'CVN-78', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS George H.W. Bush', hullNumber: 'CVN-77', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Ronald Reagan', hullNumber: 'CVN-76', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Harry S. Truman', hullNumber: 'CVN-75', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS John C. Stennis', hullNumber: 'CVN-74', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS George Washington', hullNumber: 'CVN-73', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Abraham Lincoln', hullNumber: 'CVN-72', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Theodore Roosevelt', hullNumber: 'CVN-71', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Carl Vinson', hullNumber: 'CVN-70', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Dwight D. Eisenhower', hullNumber: 'CVN-69', operator: 'usn', country: 'USA', vesselType: 'carrier' },
  { name: 'USS Nimitz', hullNumber: 'CVN-68', operator: 'usn', country: 'USA', vesselType: 'carrier' },

  // UK Carriers
  { name: 'HMS Queen Elizabeth', hullNumber: 'R08', operator: 'rn', country: 'UK', vesselType: 'carrier' },
  { name: 'HMS Prince of Wales', hullNumber: 'R09', operator: 'rn', country: 'UK', vesselType: 'carrier' },

  // Chinese Carriers
  { name: 'Liaoning', hullNumber: '16', operator: 'plan', country: 'China', vesselType: 'carrier' },
  { name: 'Shandong', hullNumber: '17', operator: 'plan', country: 'China', vesselType: 'carrier' },
  { name: 'Fujian', hullNumber: '18', operator: 'plan', country: 'China', vesselType: 'carrier' },

  // Russian Carrier
  { name: 'Admiral Kuznetsov', operator: 'vks', country: 'Russia', vesselType: 'carrier' },

  // Notable Destroyers/Cruisers
  { name: 'USS Zumwalt', hullNumber: 'DDG-1000', operator: 'usn', country: 'USA', vesselType: 'destroyer' },
  { name: 'HMS Defender', hullNumber: 'D36', operator: 'rn', country: 'UK', vesselType: 'destroyer' },
  { name: 'HMS Duncan', hullNumber: 'D37', operator: 'rn', country: 'UK', vesselType: 'destroyer' },

  // Research/Intel Vessels
  { name: 'USNS Victorious', hullNumber: 'T-AGOS-19', operator: 'usn', country: 'USA', vesselType: 'research' },
  { name: 'USNS Impeccable', hullNumber: 'T-AGOS-23', operator: 'usn', country: 'USA', vesselType: 'research' },
  { name: 'Yuan Wang', operator: 'plan', country: 'China', vesselType: 'research' },
];

/**
 * Regions of interest for military activity monitoring
 */
// Consolidated regions to reduce API calls (max 4 queries)
// Names kept short for map cluster labels
export const MILITARY_HOTSPOTS = [
  // East Asia: Taiwan + SCS + Korea + Japan Sea (combined)
  { name: 'INDO-PACIFIC', lat: 28.0, lon: 125.0, radius: 18, priority: 'high' },
  // Middle East: Persian Gulf + Aden + Mediterranean (combined)
  { name: 'CENTCOM', lat: 28.0, lon: 42.0, radius: 15, priority: 'high' },
  // Europe: Black Sea + Baltic (combined)
  { name: 'EUCOM', lat: 52.0, lon: 28.0, radius: 15, priority: 'medium' },
  // Keep Arctic separate (large but low activity)
  { name: 'ARCTIC', lat: 75.0, lon: 0.0, radius: 10, priority: 'low' },
] as const;

export interface QueryRegion {
  name: string;
  lamin: number;
  lamax: number;
  lomin: number;
  lomax: number;
}

export const MILITARY_QUERY_REGIONS: QueryRegion[] = [
  { name: 'GLOBAL', lamin: -90, lamax: 90, lomin: -180, lomax: 180 },
];

if (import.meta.env.DEV) {
  for (const h of MILITARY_HOTSPOTS) {
    const hbox = { lamin: h.lat - h.radius, lamax: h.lat + h.radius, lomin: h.lon - h.radius, lomax: h.lon + h.radius };
    const covered = MILITARY_QUERY_REGIONS.some(r =>
      r.lamin <= hbox.lamin && r.lamax >= hbox.lamax && r.lomin <= hbox.lomin && r.lomax >= hbox.lomax
    );
    if (!covered) console.error(`[Military] HOTSPOT ${h.name} bbox not covered by any QUERY_REGION`);
  }
}

/**
 * Theater and port centroids for every <h2> heading USNI has published in the
 * Fleet Tracker. Keep every key and coordinate identical to USNI_REGION_COORDS in
 * scripts/lib/usni-fleet-parser.cjs — tests/dom/usni-region-coords-parity.test.mts
 * fails if the two drift. An unmapped heading is not harmless: the lookup falls
 * through to getUSNIRegionApproxCoords' hash-derived position, which plots the
 * vessel at an arbitrary point on the globe (#7548).
 */
export const USNI_REGION_COORDINATES: Record<string, { lat: number; lon: number }> = {
  // Seas & oceans
  'Philippine Sea': { lat: 18.0, lon: 130.0 },
  'South China Sea': { lat: 14.0, lon: 115.0 },
  'East China Sea': { lat: 28.0, lon: 125.0 },
  'Sea of Japan': { lat: 40.0, lon: 135.0 },
  'Arabian Sea': { lat: 18.0, lon: 63.0 },
  'North Arabian Sea': { lat: 22.0, lon: 64.0 },
  'Red Sea': { lat: 20.0, lon: 38.0 },
  'Mediterranean Sea': { lat: 35.0, lon: 18.0 },
  'Mediterranean': { lat: 35.0, lon: 18.0 },
  'Eastern Mediterranean': { lat: 34.5, lon: 33.0 },
  'Western Mediterranean': { lat: 37.0, lon: 3.0 },
  'Persian Gulf': { lat: 26.5, lon: 52.0 },
  'Gulf of Oman': { lat: 24.5, lon: 58.5 },
  'Gulf of Aden': { lat: 12.0, lon: 47.0 },
  'Caribbean Sea': { lat: 15.0, lon: -73.0 },
  'Caribbean': { lat: 15.0, lon: -73.0 },
  'Atlantic Ocean': { lat: 30.0, lon: -40.0 },
  'Atlantic': { lat: 30.0, lon: -40.0 },
  'North Atlantic': { lat: 45.0, lon: -30.0 },
  'Western Atlantic': { lat: 30.0, lon: -60.0 },
  'Eastern Atlantic': { lat: 40.0, lon: -15.0 },
  'South Atlantic': { lat: -25.0, lon: -20.0 },
  'Southern Atlantic': { lat: -25.0, lon: -20.0 },
  'Pacific Ocean': { lat: 20.0, lon: -150.0 },
  'Pacific': { lat: 20.0, lon: -150.0 },
  'Eastern Pacific': { lat: 18.0, lon: -125.0 },
  'Western Pacific': { lat: 20.0, lon: 140.0 },
  'South Pacific': { lat: -20.0, lon: -160.0 },
  'Southern Pacific': { lat: -20.0, lon: -160.0 },
  'Indian Ocean': { lat: -5.0, lon: 75.0 },
  'Southern Indian Ocean': { lat: -35.0, lon: 80.0 },
  'Antarctic': { lat: -70.0, lon: 20.0 },
  'Baltic Sea': { lat: 58.0, lon: 20.0 },
  'Black Sea': { lat: 43.5, lon: 34.0 },
  'North Sea': { lat: 56.0, lon: 3.0 },
  'English Channel': { lat: 50.0, lon: -1.5 },
  'Bay of Bengal': { lat: 14.0, lon: 87.0 },
  'Andaman Sea': { lat: 10.0, lon: 96.0 },
  'Sulu Sea': { lat: 8.0, lon: 120.0 },
  'Tasman Sea': { lat: -40.0, lon: 160.0 },
  // Straits, chokepoints & features
  'Bab el-Mandeb Strait': { lat: 12.5, lon: 43.5 },
  'Strait of Hormuz': { lat: 26.5, lon: 56.5 },
  'Taiwan Strait': { lat: 24.5, lon: 119.5 },
  'Suez Canal': { lat: 30.0, lon: 32.5 },
  'Strait of Malacca': { lat: 3.5, lon: 100.5 },
  'Tsushima Strait': { lat: 34.3, lon: 129.3 },
  'Miyako Strait': { lat: 25.0, lon: 125.5 },
  'Osumi Strait': { lat: 30.9, lon: 131.0 },
  'La Perouse Strait': { lat: 45.7, lon: 142.0 },
  'Yonaguni Island': { lat: 24.45, lon: 123.0 },
  'Amami Oshima': { lat: 28.3, lon: 129.4 },
  'Scarborough Shoal': { lat: 15.15, lon: 117.75 },
  'Solomon Islands': { lat: -9.5, lon: 160.0 },
  'Gulf Coast': { lat: 28.0, lon: -90.0 },
  // Operating areas & exercises
  'Hawaiian Operating Areas': { lat: 21.0, lon: -158.5 },
  'Hawaii': { lat: 21.35, lon: -157.95 },
  'California Operating Area': { lat: 32.5, lon: -119.0 },
  'Exercise Valiant Shield': { lat: 15.0, lon: 145.0 },
  // Indo-Pacific ports & bases
  'Yokosuka': { lat: 35.29, lon: 139.67 },
  'Japan': { lat: 35.29, lon: 139.67 },
  'Sasebo': { lat: 33.16, lon: 129.72 },
  'Okinawa': { lat: 26.35, lon: 127.77 },
  'Kure': { lat: 34.24, lon: 132.56 },
  'Shimoda': { lat: 34.68, lon: 138.95 },
  'Honshu': { lat: 36.0, lon: 138.0 },
  'Southwest Japan': { lat: 32.5, lon: 131.0 },
  'Guam': { lat: 13.45, lon: 144.79 },
  'Pearl Harbor': { lat: 21.35, lon: -157.95 },
  'Singapore': { lat: 1.35, lon: 103.82 },
  'Hong Kong': { lat: 22.3, lon: 114.17 },
  'Manila': { lat: 14.6, lon: 120.97 },
  'Da Nang': { lat: 16.07, lon: 108.22 },
  'Phuket': { lat: 7.88, lon: 98.39 },
  'Laem Chabang': { lat: 13.08, lon: 100.88 },
  'Tanjung Priok': { lat: -6.1, lon: 106.88 },
  'Jakarta': { lat: -6.1, lon: 106.88 },
  'Vladivostok': { lat: 43.12, lon: 131.9 },
  'Diego Garcia': { lat: -7.32, lon: 72.42 },
  'New Zealand': { lat: -41.0, lon: 174.0 },
  'Wellington': { lat: -41.29, lon: 174.78 },
  // Middle East, Africa & Europe ports
  'Bahrain': { lat: 26.23, lon: 50.55 },
  'Djibouti': { lat: 11.55, lon: 43.15 },
  'Rota': { lat: 36.63, lon: -6.35 },
  'Rota Spain': { lat: 36.63, lon: -6.35 },
  'Souda Bay': { lat: 35.49, lon: 24.08 },
  'Naples': { lat: 40.84, lon: 14.25 },
  'Split': { lat: 43.51, lon: 16.44 },
  'Deveselu': { lat: 44.1, lon: 24.09 },           // NATO BMD site, Romania
  'Norway': { lat: 60.39, lon: 5.32 },             // Bergen / Haakonsvern naval base
  'Kiel': { lat: 54.32, lon: 10.14 },
  'Zeebrugge': { lat: 51.33, lon: 3.2 },
  'Portsmouth, England': { lat: 50.8, lon: -1.09 },
  // Americas ports & bases
  'San Diego': { lat: 32.68, lon: -117.15 },
  'Norfolk': { lat: 36.95, lon: -76.3 },
  'Mayport': { lat: 30.39, lon: -81.4 },
  'Jacksonville': { lat: 30.39, lon: -81.4 },      // NAS Jax / Mayport area
  'Kings Bay': { lat: 30.8, lon: -81.56 },
  'Pensacola': { lat: 30.35, lon: -87.3 },
  'Pascagoula': { lat: 30.37, lon: -88.55 },       // Ingalls shipbuilding
  'New Orleans': { lat: 29.95, lon: -90.07 },
  'Houston': { lat: 29.75, lon: -95.35 },
  'Corpus Christi': { lat: 27.8, lon: -97.4 },
  'Newport News': { lat: 37.0, lon: -76.43 },     // Huntington Ingalls / NNSY — carrier RCOH
  'New York City': { lat: 40.7, lon: -74.0 },
  'Portsmouth': { lat: 43.07, lon: -70.76 },       // Portsmouth Naval Shipyard (Kittery, ME — submarine)
  'Groton': { lat: 41.35, lon: -72.09 },           // Naval Submarine Base New London
  'New London': { lat: 41.35, lon: -72.09 },
  'Bremerton': { lat: 47.57, lon: -122.63 },
  'Puget Sound': { lat: 47.57, lon: -122.63 },     // alias for Bremerton / PSNS
  'Naval Station Kitsap': { lat: 47.57, lon: -122.63 },
  'Kitsap': { lat: 47.57, lon: -122.63 },
  'Everett': { lat: 47.97, lon: -122.22 },
  'Bangor': { lat: 47.73, lon: -122.71 },
  'Panama': { lat: 8.95, lon: -79.55 },
  'La Guaira': { lat: 10.6, lon: -66.93 },
  'Kingston': { lat: 17.97, lon: -76.79 },
  'St. Thomas': { lat: 18.34, lon: -64.93 },
};

/**
 * Fallback homeport lookup keyed by normalized hull number (e.g. "CVN-68").
 * Used when deploymentStatus === 'in-port' but the USNI article text doesn't
 * explicitly name the port.  Only covers ships whose homeports are stable and
 * well-documented; keep this list concise — Option A (parsed homePort text)
 * is preferred and this is the fallback.
 * Last verified: March 2026 (USNI Fleet Tracker)
 */
export const HULL_HOMEPORT: Record<string, string> = {
  // Aircraft Carriers
  'CVN-68': 'Bremerton',        // USS Nimitz — Naval Station Kitsap / PSNS RCOH
  'CVN-69': 'Norfolk',          // USS Dwight D. Eisenhower
  'CVN-70': 'San Diego',        // USS Carl Vinson
  'CVN-71': 'San Diego',        // USS Theodore Roosevelt
  'CVN-72': 'Everett',          // USS Abraham Lincoln — Naval Station Everett
  'CVN-73': 'Norfolk',          // USS George Washington — returned from Newport News RCOH
  'CVN-74': 'Bremerton',        // USS John C. Stennis — PSNS RCOH
  'CVN-75': 'Norfolk',          // USS Harry S. Truman
  'CVN-76': 'San Diego',        // USS Ronald Reagan — returning from Yokosuka
  'CVN-77': 'Norfolk',          // USS George H.W. Bush
  'CVN-78': 'Norfolk',          // USS Gerald R. Ford
  'CVN-79': 'Norfolk',          // USS John F. Kennedy — commissioning
  // Amphibious Assault
  'LHD-1': 'Norfolk',           // USS Wasp
  'LHD-2': 'Sasebo',            // USS Essex — forward deployed Japan
  'LHD-3': 'Norfolk',           // USS Kearsarge
  'LHD-4': 'San Diego',         // USS Boxer
  'LHD-5': 'Norfolk',           // USS Bataan
  'LHD-7': 'Norfolk',           // USS Iwo Jima
  'LHD-8': 'San Diego',         // USS Makin Island
  'LHA-6': 'San Diego',         // USS America
  'LHA-7': 'San Diego',         // USS Tripoli
};

export function normalizeUSNIRegion(regionText: string): string {
  return regionText
    .replace(/^(In the|In|The)\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function longestContainedUSNIRegion(
  lower: string,
): { key: string; coords: { lat: number; lon: number } } | undefined {
  let best: { key: string; coords: { lat: number; lon: number } } | undefined;
  for (const [key, coords] of Object.entries(USNI_REGION_COORDINATES)) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === lower) return { key, coords };
    if (lower.includes(normalizedKey) && (!best || key.length > best.key.length)) {
      best = { key, coords };
    }
  }
  return best;
}

/**
 * Mirrors usniGetRegionCoords in scripts/lib/usni-fleet-parser.cjs: exact key;
 * then a contained key that itself spans a comma ("Portsmouth, England"); then,
 * for a "City, Country" heading, the first segment naming a known place
 * ("Kure, Japan" resolves to Kure although "Japan" is the longer key); then the
 * longest key contained anywhere ("Eastern Mediterranean Sea" resolves to
 * Eastern Mediterranean).
 */
export function getUSNIRegionCoords(regionText: string): { lat: number; lon: number } | undefined {
  const normalized = normalizeUSNIRegion(regionText);
  if (USNI_REGION_COORDINATES[normalized]) return USNI_REGION_COORDINATES[normalized];
  const lower = normalized.toLowerCase();
  const whole = longestContainedUSNIRegion(lower);
  if (whole?.key.includes(',')) return whole.coords;
  const segments = lower.split(',').map((part) => part.trim()).filter(Boolean);
  if (segments.length > 1) {
    for (const segment of segments) {
      const match = longestContainedUSNIRegion(segment);
      if (match) return match.coords;
    }
  }
  return whole?.coords;
}

export function getUSNIRegionApproxCoords(regionText: string): { lat: number; lon: number } {
  const direct = getUSNIRegionCoords(regionText);
  if (direct) return direct;

  const normalized = normalizeUSNIRegion(regionText).toLowerCase();
  if (normalized.includes('eastern pacific')) return { lat: 18.0, lon: -125.0 };
  if (normalized.includes('western atlantic')) return { lat: 30.0, lon: -60.0 };
  if (normalized.includes('pacific')) return { lat: 15.0, lon: -150.0 };
  if (normalized.includes('atlantic')) return { lat: 30.0, lon: -40.0 };
  if (normalized.includes('indian')) return { lat: -5.0, lon: 75.0 };
  if (normalized.includes('mediterranean')) return { lat: 35.0, lon: 18.0 };
  if (normalized.includes('antarctic') || normalized.includes('southern')) return { lat: -70.0, lon: 20.0 };
  if (normalized.includes('arctic')) return { lat: 75.0, lon: 0.0 };

  // Deterministic fallback so previously unseen regions are still rendered.
  let hash = 0;
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) - hash) + normalized.charCodeAt(i);
    hash |= 0;
  }
  const lat = ((Math.abs(hash) % 120) - 60);
  const lon = ((Math.abs(hash * 31) % 300) - 150);
  return { lat, lon };
}

const COMPILED_MILITARY_CALLSIGNS: ReadonlyArray<{ pattern: CallsignPattern; regex: RegExp }> =
  ALL_MILITARY_CALLSIGNS.map(pattern => ({ pattern, regex: new RegExp(pattern.pattern, 'i') }));

const UK_PREFERRED_OPERATORS = new Set<MilitaryOperator>(['rn', 'raf']);
const US_PREFERRED_OPERATORS = new Set<MilitaryOperator>(['usn', 'usaf', 'usa', 'usmc']);

/**
 * Helper function to identify aircraft by callsign
 */
export function identifyByCallsign(callsign: string, originCountry?: string): CallsignPattern | undefined {
  const normalized = callsign.toUpperCase().trim();
  const origin = originCountry?.toLowerCase().trim();

  // Prefer country-specific operators to disambiguate (e.g. NAVY → USN vs RN)
  const preferred = origin === 'united kingdom' || origin === 'uk'
    ? UK_PREFERRED_OPERATORS
    : origin === 'united states' || origin === 'usa'
      ? US_PREFERRED_OPERATORS
      : null;

  if (preferred) {
    for (const entry of COMPILED_MILITARY_CALLSIGNS) {
      if (!preferred.has(entry.pattern.operator)) continue;
      if (entry.regex.test(normalized)) return entry.pattern;
    }
  }

  for (const entry of COMPILED_MILITARY_CALLSIGNS) {
    if (preferred?.has(entry.pattern.operator)) continue;
    if (entry.regex.test(normalized)) return entry.pattern;
  }

  return undefined;
}

/**
 * Helper function to identify aircraft by type code
 */
export function identifyByAircraftType(typeCode: string): { type: MilitaryAircraftType; name: string } | undefined {
  const normalized = typeCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return MILITARY_AIRCRAFT_TYPES[normalized];
}

/**
 * Helper to check if a hex code is in known military range
 */
export function isKnownMilitaryHex(hexCode: string): {
  operator: MilitaryOperator;
  country: string;
  aircraftType?: MilitaryAircraftType;
  confidence: 'high' | 'medium';
} | undefined {
  const hex = hexCode.toUpperCase();
  const exact = KNOWN_MILITARY_AIRCRAFT[hex];
  if (exact) return { ...exact, confidence: 'high' };
  for (const range of MILITARY_HEX_RANGES) {
    if (hex >= range.start && hex <= range.end) {
      return { operator: range.operator, country: range.country, confidence: 'medium' };
    }
  }
  return undefined;
}

/**
 * Check if vessel is near a military hotspot
 */
export function getNearbyHotspot(lat: number, lon: number): typeof MILITARY_HOTSPOTS[number] | undefined {
  for (const hotspot of MILITARY_HOTSPOTS) {
    const distance = Math.sqrt((lat - hotspot.lat) ** 2 + (lon - hotspot.lon) ** 2);
    if (distance <= hotspot.radius) {
      return hotspot;
    }
  }
  return undefined;
}
