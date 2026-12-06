export interface StartupHub {
  id: string;
  name: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
  tier: 'mega' | 'major' | 'emerging';
  unicorns?: number;
  description?: string;
}

export interface Accelerator {
  id: string;
  name: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
  type: 'accelerator' | 'incubator' | 'studio';
  founded?: number;
  notable?: string[];
}

export type { TechHQ } from '@/types';
import type { TechHQ } from '@/types';

export interface CloudRegion {
  id: string;
  provider: 'aws' | 'gcp' | 'azure' | 'cloudflare';
  name: string;
  city: string;
  country: string;
  lat: number;
  lon: number;
  zones?: number;
}

export const STARTUP_HUBS: StartupHub[] = [
  // Mega hubs
  { id: 'sf-bay', name: 'Silicon Valley', city: 'San Francisco', country: 'USA', lat: 37.3861, lon: -122.0839, tier: 'mega', unicorns: 200 },
  { id: 'nyc', name: 'New York Tech', city: 'New York', country: 'USA', lat: 40.7128, lon: -74.0060, tier: 'mega', unicorns: 100 },
  { id: 'london', name: 'London Tech City', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, tier: 'mega', unicorns: 45 },
  { id: 'beijing', name: 'Zhongguancun', city: 'Beijing', country: 'China', lat: 39.9042, lon: 116.4074, tier: 'mega', unicorns: 80 },
  { id: 'shanghai', name: 'Shanghai Tech', city: 'Shanghai', country: 'China', lat: 31.2304, lon: 121.4737, tier: 'mega', unicorns: 50 },

  // Major hubs
  { id: 'boston', name: 'Boston/Cambridge', city: 'Boston', country: 'USA', lat: 42.3601, lon: -71.0589, tier: 'mega', unicorns: 30 },
  { id: 'seattle', name: 'Seattle Tech', city: 'Seattle', country: 'USA', lat: 47.6062, lon: -122.3321, tier: 'major', unicorns: 25 },
  { id: 'austin', name: 'Austin Tech', city: 'Austin', country: 'USA', lat: 30.2672, lon: -97.7431, tier: 'major', unicorns: 15 },
  { id: 'la', name: 'Silicon Beach', city: 'Los Angeles', country: 'USA', lat: 34.0522, lon: -118.2437, tier: 'mega', unicorns: 20 },
  { id: 'berlin', name: 'Berlin Startup', city: 'Berlin', country: 'Germany', lat: 52.5200, lon: 13.4050, tier: 'major', unicorns: 15 },
  { id: 'paris', name: 'Station F', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, tier: 'mega', unicorns: 25 },
  { id: 'telaviv', name: 'Startup Nation', city: 'Tel Aviv', country: 'Israel', lat: 32.0853, lon: 34.7818, tier: 'mega', unicorns: 40 },
  { id: 'singapore', name: 'Singapore Tech', city: 'Singapore', country: 'Singapore', lat: 1.3521, lon: 103.8198, tier: 'mega', unicorns: 15 },
  { id: 'bangalore', name: 'Bangalore Tech', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, tier: 'major', unicorns: 35 },
  { id: 'tokyo', name: 'Tokyo Tech', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, tier: 'major', unicorns: 10 },
  { id: 'toronto', name: 'Toronto-Waterloo', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, tier: 'major', unicorns: 15 },
  { id: 'shenzhen', name: 'Shenzhen Tech', city: 'Shenzhen', country: 'China', lat: 22.5431, lon: 114.0579, tier: 'major', unicorns: 25 },

  // Emerging hubs
  { id: 'miami', name: 'Miami Tech', city: 'Miami', country: 'USA', lat: 25.7617, lon: -80.1918, tier: 'major' },
  { id: 'denver', name: 'Denver Tech', city: 'Denver', country: 'USA', lat: 39.7392, lon: -104.9903, tier: 'major' },
  { id: 'amsterdam', name: 'Amsterdam Startup', city: 'Amsterdam', country: 'Netherlands', lat: 52.3676, lon: 4.9041, tier: 'major' },
  { id: 'stockholm', name: 'Stockholm Tech', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, tier: 'major' },
  { id: 'dogpatch-dublin', name: 'Dogpatch Labs Dublin', city: 'Dublin', country: 'Ireland', lat: 53.3498, lon: -6.2603, tier: 'emerging' },
  { id: 'seoul', name: 'Seoul Startup', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.9780, tier: 'major' },
  { id: 'sydney', name: 'Sydney Tech', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, tier: 'major' },
  { id: 'saopaulo', name: 'São Paulo Tech', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, tier: 'major' },
  { id: 'nairobi', name: 'Silicon Savannah', city: 'Nairobi', country: 'Kenya', lat: -1.2921, lon: 36.8219, tier: 'emerging', description: 'StartupBlink 2026 global rank #116' },
  { id: 'lagos', name: 'Lagos Tech', city: 'Lagos', country: 'Nigeria', lat: 6.5244, lon: 3.3792, tier: 'emerging', description: 'StartupBlink 2026 global rank #70' },
  { id: 'capetown', name: 'Cape Town Tech', city: 'Cape Town', country: 'South Africa', lat: -33.9249, lon: 18.4241, tier: 'emerging', description: 'StartupBlink 2026 global rank #114' },
  { id: 'johannesburg', name: 'Johannesburg Tech', city: 'Johannesburg', country: 'South Africa', lat: -26.2041, lon: 28.0473, tier: 'emerging', description: 'StartupBlink 2026 global rank #122' },
  { id: 'kigali', name: 'Kigali Innovation City', city: 'Kigali', country: 'Rwanda', lat: -1.9441, lon: 30.0619, tier: 'emerging', description: 'StartupBlink 2026 global rank #487' },
  { id: 'accra', name: 'Accra Tech', city: 'Accra', country: 'Ghana', lat: 5.6037, lon: -0.1870, tier: 'emerging', description: 'StartupBlink 2026 global rank #246' },

  // MENA Tech Hubs
  { id: 'dubai', name: 'Dubai Internet City', city: 'Dubai', country: 'UAE', lat: 25.0994, lon: 55.1641, tier: 'major', unicorns: 5, description: 'MENA\'s largest tech hub, home to regional HQs of global tech companies' },
  { id: 'abudhabi', name: 'Hub71', city: 'Abu Dhabi', country: 'UAE', lat: 24.4539, lon: 54.3773, tier: 'emerging', description: 'Abu Dhabi\'s global tech ecosystem backed by Mubadala' },
  { id: 'riyadh', name: 'Riyadh Tech', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7136, lon: 46.6753, tier: 'major', unicorns: 2, description: 'Saudi Vision 2030 tech hub, rapidly growing fintech and AI ecosystem' },
  { id: 'cairo', name: 'Cairo Tech', city: 'Cairo', country: 'Egypt', lat: 30.0444, lon: 31.2357, tier: 'emerging', description: 'StartupBlink 2026 global rank #99' },
  { id: 'amman', name: 'Amman Tech', city: 'Amman', country: 'Jordan', lat: 31.9454, lon: 35.9284, tier: 'emerging', description: 'Jordan\'s tech hub, strong in gaming and edtech' },
  // ============ NORTH AMERICA (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'montreal', name: 'Montreal Tech', city: 'Montreal', country: 'Canada', lat: 45.5017, lon: -73.5673, tier: 'major', description: 'StartupBlink 2026 global rank #49' },
  { id: 'ottawa', name: 'Ottawa Tech', city: 'Ottawa', country: 'Canada', lat: 45.4215, lon: -75.6972, tier: 'emerging', description: 'StartupBlink 2026 global rank #96' },
  { id: 'vancouver', name: 'Vancouver Tech', city: 'Vancouver', country: 'Canada', lat: 49.2827, lon: -123.1207, tier: 'major', description: 'StartupBlink 2026 global rank #43' },
  { id: 'mexicocity', name: 'Mexico City Tech', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, tier: 'emerging', description: 'StartupBlink 2026 global rank #63' },
  { id: 'atlanta', name: 'Atlanta Tech', city: 'Atlanta', country: 'USA', lat: 33.749, lon: -84.388, tier: 'major', description: 'StartupBlink 2026 global rank #29' },
  { id: 'baltimore', name: 'Baltimore Tech', city: 'Baltimore', country: 'USA', lat: 39.2904, lon: -76.6122, tier: 'emerging', description: 'StartupBlink 2026 global rank #80' },
  { id: 'boise', name: 'Boise Tech', city: 'Boise', country: 'USA', lat: 43.615, lon: -116.2023, tier: 'emerging', description: 'StartupBlink 2026 global rank #81' },
  { id: 'boulder', name: 'Boulder Tech', city: 'Boulder', country: 'USA', lat: 40.015, lon: -105.2705, tier: 'emerging', description: 'StartupBlink 2026 global rank #69' },
  { id: 'charlotte', name: 'Charlotte Tech', city: 'Charlotte', country: 'USA', lat: 35.2271, lon: -80.8431, tier: 'emerging', description: 'StartupBlink 2026 global rank #87' },
  { id: 'chicago', name: 'Chicago Tech', city: 'Chicago', country: 'USA', lat: 41.8781, lon: -87.6298, tier: 'major', description: 'StartupBlink 2026 global rank #17' },
  { id: 'dallas', name: 'Dallas Tech', city: 'Dallas', country: 'USA', lat: 32.7767, lon: -96.797, tier: 'major', description: 'StartupBlink 2026 global rank #28' },
  { id: 'detroit', name: 'Detroit Tech', city: 'Detroit', country: 'USA', lat: 42.3314, lon: -83.0458, tier: 'emerging', description: 'StartupBlink 2026 global rank #60' },
  { id: 'houston', name: 'Houston Tech', city: 'Houston', country: 'USA', lat: 29.7604, lon: -95.3698, tier: 'major', description: 'StartupBlink 2026 global rank #46' },
  { id: 'indianapolis', name: 'Indianapolis Tech', city: 'Indianapolis', country: 'USA', lat: 39.7684, lon: -86.1581, tier: 'emerging', description: 'StartupBlink 2026 global rank #100' },
  { id: 'lasvegas', name: 'Las Vegas Tech', city: 'Las Vegas', country: 'USA', lat: 36.1699, lon: -115.1398, tier: 'emerging', description: 'StartupBlink 2026 global rank #67' },
  { id: 'minneapolis', name: 'Minneapolis Tech', city: 'Minneapolis', country: 'USA', lat: 44.9778, lon: -93.265, tier: 'emerging', description: 'StartupBlink 2026 global rank #61' },
  { id: 'nashville', name: 'Nashville Tech', city: 'Nashville', country: 'USA', lat: 36.1627, lon: -86.7816, tier: 'emerging', description: 'StartupBlink 2026 global rank #84' },
  { id: 'newhaven', name: 'New Haven Tech', city: 'New Haven', country: 'USA', lat: 41.3083, lon: -72.9279, tier: 'emerging', description: 'StartupBlink 2026 global rank #97' },
  { id: 'orlando', name: 'Orlando Tech', city: 'Orlando', country: 'USA', lat: 28.5383, lon: -81.3792, tier: 'emerging', description: 'StartupBlink 2026 global rank #91' },
  { id: 'philadelphia', name: 'Philadelphia Tech', city: 'Philadelphia', country: 'USA', lat: 39.9526, lon: -75.1652, tier: 'major', description: 'StartupBlink 2026 global rank #38' },
  { id: 'phoenix', name: 'Phoenix Tech', city: 'Phoenix', country: 'USA', lat: 33.4484, lon: -112.074, tier: 'major', description: 'StartupBlink 2026 global rank #50' },
  { id: 'pittsburgh', name: 'Pittsburgh Tech', city: 'Pittsburgh', country: 'USA', lat: 40.4406, lon: -79.9959, tier: 'emerging', description: 'StartupBlink 2026 global rank #68' },
  { id: 'portland', name: 'Portland Tech', city: 'Portland', country: 'USA', lat: 45.5152, lon: -122.6784, tier: 'emerging', description: 'StartupBlink 2026 global rank #56' },
  { id: 'raleigh', name: 'Raleigh Tech', city: 'Raleigh', country: 'USA', lat: 35.7796, lon: -78.6382, tier: 'major', description: 'StartupBlink 2026 global rank #44' },
  { id: 'saltlakecity', name: 'Salt Lake City Tech', city: 'Salt Lake City', country: 'USA', lat: 40.7608, lon: -111.891, tier: 'major', description: 'StartupBlink 2026 global rank #36' },
  { id: 'sandiego', name: 'San Diego Tech', city: 'San Diego', country: 'USA', lat: 32.7157, lon: -117.1611, tier: 'major', description: 'StartupBlink 2026 global rank #23' },
  { id: 'tampa', name: 'Tampa Tech', city: 'Tampa', country: 'USA', lat: 27.9506, lon: -82.4572, tier: 'emerging', description: 'StartupBlink 2026 global rank #82' },
  { id: 'washingtondc', name: 'Washington Tech', city: 'Washington', country: 'USA', lat: 38.9072, lon: -77.0369, tier: 'major', description: 'StartupBlink 2026 global rank #21' },
  // ============ LATIN AMERICA & CARIBBEAN (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'buenosaires', name: 'Buenos Aires Tech', city: 'Buenos Aires', country: 'Argentina', lat: -34.6037, lon: -58.3816, tier: 'emerging', description: 'StartupBlink 2026 global rank #86' },
  { id: 'santiago', name: 'Santiago Tech', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, tier: 'emerging', description: 'StartupBlink 2026 global rank #72' },
  { id: 'bogota', name: 'Bogotá Tech', city: 'Bogotá', country: 'Colombia', lat: 4.711, lon: -74.0721, tier: 'emerging', description: 'StartupBlink 2026 global rank #64' },
  { id: 'sanjose-cr', name: 'San José Tech', city: 'San José', country: 'Costa Rica', lat: 9.9281, lon: -84.0907, tier: 'emerging', description: 'StartupBlink 2026 global rank #388' },
  { id: 'quito', name: 'Quito Tech', city: 'Quito', country: 'Ecuador', lat: -0.1807, lon: -78.4678, tier: 'emerging', description: 'StartupBlink 2026 global rank #359' },
  { id: 'sansalvador', name: 'San Salvador Tech', city: 'San Salvador', country: 'El Salvador', lat: 13.6929, lon: -89.2182, tier: 'emerging', description: 'StartupBlink 2026 global rank #297' },
  { id: 'kingston-jm', name: 'Kingston Tech', city: 'Kingston', country: 'Jamaica', lat: 17.9714, lon: -76.7936, tier: 'emerging', description: 'StartupBlink 2026 global rank #524' },
  { id: 'panamacity', name: 'Panama City Tech', city: 'Panama City', country: 'Panama', lat: 8.9824, lon: -79.5199, tier: 'emerging', description: 'StartupBlink 2026 global rank #381' },
  { id: 'lima', name: 'Lima Tech', city: 'Lima', country: 'Peru', lat: -12.0464, lon: -77.0428, tier: 'emerging', description: 'StartupBlink 2026 global rank #197' },
  { id: 'sanfernando-tt', name: 'San Fernando Tech', city: 'San Fernando', country: 'Trinidad and Tobago', lat: 10.2797, lon: -61.4589, tier: 'emerging', description: 'StartupBlink 2026 global rank #798' },
  { id: 'montevideo', name: 'Montevideo Tech', city: 'Montevideo', country: 'Uruguay', lat: -34.9011, lon: -56.1645, tier: 'emerging', description: 'StartupBlink 2026 global rank #226' },
  // ============ EUROPE (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'tirana', name: 'Tirana Tech', city: 'Tirana', country: 'Albania', lat: 41.3275, lon: 19.8187, tier: 'emerging', description: 'StartupBlink 2026 global rank #450' },
  { id: 'yerevan', name: 'Yerevan Tech', city: 'Yerevan', country: 'Armenia', lat: 40.1872, lon: 44.5152, tier: 'emerging', description: 'StartupBlink 2026 global rank #199' },
  { id: 'vienna', name: 'Vienna Tech', city: 'Vienna', country: 'Austria', lat: 48.2082, lon: 16.3738, tier: 'emerging', description: 'StartupBlink 2026 global rank #79' },
  { id: 'baku', name: 'Baku Tech', city: 'Baku', country: 'Azerbaijan', lat: 40.4093, lon: 49.8671, tier: 'emerging', description: 'StartupBlink 2026 global rank #308' },
  { id: 'minsk', name: 'Minsk Tech', city: 'Minsk', country: 'Belarus', lat: 53.9006, lon: 27.559, tier: 'emerging', description: 'StartupBlink 2026 global rank #385' },
  { id: 'brussels', name: 'Brussels Tech', city: 'Brussels', country: 'Belgium', lat: 50.8503, lon: 4.3517, tier: 'emerging', description: 'StartupBlink 2026 global rank #75' },
  { id: 'sarajevo', name: 'Sarajevo Tech', city: 'Sarajevo', country: 'Bosnia and Herzegovina', lat: 43.8563, lon: 18.4131, tier: 'emerging', description: 'StartupBlink 2026 global rank #643' },
  { id: 'sofia', name: 'Sofia Tech', city: 'Sofia', country: 'Bulgaria', lat: 42.6977, lon: 23.3219, tier: 'emerging', description: 'StartupBlink 2026 global rank #117' },
  { id: 'zagreb', name: 'Zagreb Tech', city: 'Zagreb', country: 'Croatia', lat: 45.815, lon: 15.9819, tier: 'emerging', description: 'StartupBlink 2026 global rank #242' },
  { id: 'limassol', name: 'Limassol Tech', city: 'Limassol', country: 'Cyprus', lat: 34.7071, lon: 33.0226, tier: 'emerging', description: 'StartupBlink 2026 global rank #191' },
  { id: 'prague', name: 'Prague Tech', city: 'Prague', country: 'Czech Republic', lat: 50.0755, lon: 14.4378, tier: 'emerging', description: 'StartupBlink 2026 global rank #83' },
  { id: 'copenhagen', name: 'Copenhagen Tech', city: 'Copenhagen', country: 'Denmark', lat: 55.6761, lon: 12.5683, tier: 'emerging', description: 'StartupBlink 2026 global rank #55' },
  { id: 'tallinn', name: 'Tallinn Tech', city: 'Tallinn', country: 'Estonia', lat: 59.437, lon: 24.7536, tier: 'emerging', description: 'StartupBlink 2026 global rank #53' },
  { id: 'helsinki', name: 'Helsinki Tech', city: 'Helsinki', country: 'Finland', lat: 60.1699, lon: 24.9384, tier: 'major', description: 'StartupBlink 2026 global rank #47' },
  { id: 'tbilisi', name: 'Tbilisi Tech', city: 'Tbilisi', country: 'Georgia', lat: 41.7151, lon: 44.8271, tier: 'emerging', description: 'StartupBlink 2026 global rank #298' },
  { id: 'hamburg', name: 'Hamburg Tech', city: 'Hamburg', country: 'Germany', lat: 53.5511, lon: 9.9937, tier: 'emerging', description: 'StartupBlink 2026 global rank #90' },
  { id: 'munich', name: 'Munich Tech', city: 'Munich', country: 'Germany', lat: 48.1351, lon: 11.582, tier: 'major', description: 'StartupBlink 2026 global rank #40' },
  { id: 'athens', name: 'Athens Tech', city: 'Athens', country: 'Greece', lat: 37.9838, lon: 23.7275, tier: 'emerging', description: 'StartupBlink 2026 global rank #134' },
  { id: 'budapest', name: 'Budapest Tech', city: 'Budapest', country: 'Hungary', lat: 47.4979, lon: 19.0402, tier: 'emerging', description: 'StartupBlink 2026 global rank #144' },
  { id: 'reykjavik', name: 'Reykjavik Tech', city: 'Reykjavik', country: 'Iceland', lat: 64.1466, lon: -21.9426, tier: 'emerging', description: 'StartupBlink 2026 global rank #180' },
  { id: 'milan', name: 'Milan Tech', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, tier: 'emerging', description: 'StartupBlink 2026 global rank #54' },
  { id: 'pristina', name: 'Pristina Tech', city: 'Pristina', country: 'Kosovo', lat: 42.6629, lon: 21.1655, tier: 'emerging', description: 'StartupBlink 2026 global rank #824' },
  { id: 'riga', name: 'Riga Tech', city: 'Riga', country: 'Latvia', lat: 56.9496, lon: 24.1052, tier: 'emerging', description: 'StartupBlink 2026 global rank #195' },
  { id: 'vilnius', name: 'Vilnius Tech', city: 'Vilnius', country: 'Lithuania', lat: 54.6872, lon: 25.2797, tier: 'emerging', description: 'StartupBlink 2026 global rank #66' },
  { id: 'luxembourg', name: 'Luxembourg City Tech', city: 'Luxembourg City', country: 'Luxembourg', lat: 49.6116, lon: 6.1319, tier: 'emerging', description: 'StartupBlink 2026 global rank #167' },
  { id: 'valletta', name: 'Valletta Tech', city: 'Valletta', country: 'Malta', lat: 35.8989, lon: 14.5146, tier: 'emerging', description: 'StartupBlink 2026 global rank #279' },
  { id: 'chisinau', name: 'Chisinau Tech', city: 'Chisinau', country: 'Moldova', lat: 47.0105, lon: 28.8638, tier: 'emerging', description: 'StartupBlink 2026 global rank #464' },
  { id: 'skopje', name: 'Skopje Tech', city: 'Skopje', country: 'North Macedonia', lat: 41.9981, lon: 21.4254, tier: 'emerging', description: 'StartupBlink 2026 global rank #457' },
  { id: 'oslo', name: 'Oslo Tech', city: 'Oslo', country: 'Norway', lat: 59.9139, lon: 10.7522, tier: 'emerging', description: 'StartupBlink 2026 global rank #77' },
  { id: 'warsaw', name: 'Warsaw Tech', city: 'Warsaw', country: 'Poland', lat: 52.2297, lon: 21.0122, tier: 'emerging', description: 'StartupBlink 2026 global rank #88' },
  { id: 'lisbon', name: 'Lisbon Tech', city: 'Lisbon', country: 'Portugal', lat: 38.7223, lon: -9.1393, tier: 'emerging', description: 'StartupBlink 2026 global rank #92' },
  { id: 'bucharest', name: 'Bucharest Tech', city: 'Bucharest', country: 'Romania', lat: 44.4268, lon: 26.1025, tier: 'emerging', description: 'StartupBlink 2026 global rank #112' },
  { id: 'moscow', name: 'Moscow Tech', city: 'Moscow', country: 'Russia', lat: 55.7558, lon: 37.6173, tier: 'major', description: 'StartupBlink 2026 global rank #41' },
  { id: 'belgrade', name: 'Belgrade Tech', city: 'Belgrade', country: 'Serbia', lat: 44.7866, lon: 20.4489, tier: 'emerging', description: 'StartupBlink 2026 global rank #211' },
  { id: 'bratislava', name: 'Bratislava Tech', city: 'Bratislava', country: 'Slovakia', lat: 48.1486, lon: 17.1077, tier: 'emerging', description: 'StartupBlink 2026 global rank #225' },
  { id: 'ljubljana', name: 'Ljubljana Tech', city: 'Ljubljana', country: 'Slovenia', lat: 46.0569, lon: 14.5058, tier: 'emerging', description: 'StartupBlink 2026 global rank #282' },
  { id: 'barcelona', name: 'Barcelona Tech', city: 'Barcelona', country: 'Spain', lat: 41.3874, lon: 2.1686, tier: 'major', description: 'StartupBlink 2026 global rank #32' },
  { id: 'madrid', name: 'Madrid Tech', city: 'Madrid', country: 'Spain', lat: 40.4168, lon: -3.7038, tier: 'emerging', description: 'StartupBlink 2026 global rank #51' },
  { id: 'zurich', name: 'Zurich Tech', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, tier: 'emerging', description: 'StartupBlink 2026 global rank #57' },
  { id: 'istanbul', name: 'Istanbul Tech', city: 'Istanbul', country: 'Turkey', lat: 41.0082, lon: 28.9784, tier: 'major', description: 'StartupBlink 2026 global rank #45' },
  { id: 'cambridge-uk', name: 'Cambridge Tech', city: 'Cambridge', country: 'UK', lat: 52.2053, lon: 0.1218, tier: 'emerging', description: 'StartupBlink 2026 global rank #85' },
  { id: 'manchester', name: 'Manchester Tech', city: 'Manchester', country: 'UK', lat: 53.4808, lon: -2.2426, tier: 'emerging', description: 'StartupBlink 2026 global rank #78' },
  { id: 'oxford', name: 'Oxford Tech', city: 'Oxford', country: 'UK', lat: 51.752, lon: -1.2577, tier: 'emerging', description: 'StartupBlink 2026 global rank #94' },
  { id: 'kyiv', name: 'Kyiv Tech', city: 'Kyiv', country: 'Ukraine', lat: 50.4501, lon: 30.5234, tier: 'emerging', description: 'StartupBlink 2026 global rank #74' },
  // ============ MIDDLE EAST (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'manama', name: 'Manama Tech', city: 'Manama', country: 'Bahrain', lat: 26.2285, lon: 50.586, tier: 'emerging', description: 'StartupBlink 2026 global rank #370' },
  { id: 'jerusalem', name: 'Jerusalem Tech', city: 'Jerusalem', country: 'Israel', lat: 31.7767, lon: 35.1983, tier: 'emerging', description: 'StartupBlink 2026 global rank #93' },
  { id: 'kuwaitcity', name: 'Kuwait City Tech', city: 'Kuwait City', country: 'Kuwait', lat: 29.3759, lon: 47.9774, tier: 'emerging', description: 'StartupBlink 2026 global rank #420' },
  { id: 'beirut', name: 'Beirut Tech', city: 'Beirut', country: 'Lebanon', lat: 33.8938, lon: 35.5018, tier: 'emerging', description: 'StartupBlink 2026 global rank #341' },
  { id: 'muscat', name: 'Muscat Tech', city: 'Muscat', country: 'Oman', lat: 23.588, lon: 58.3829, tier: 'emerging', description: 'StartupBlink 2026 global rank #564' },
  { id: 'doha', name: 'Doha Tech', city: 'Doha', country: 'Qatar', lat: 25.2854, lon: 51.531, tier: 'emerging', description: 'StartupBlink 2026 global rank #358' },
  // ============ AFRICA (StartupBlink Global Startup Ecosystem Index 2026: every African city in its 1,000-city ranking) ============
  { id: 'praia', name: 'Praia Tech', city: 'Praia', country: 'Cape Verde', lat: 14.933, lon: -23.5133, tier: 'emerging', description: 'StartupBlink 2026 global rank #495' },
  { id: 'portlouis', name: 'Port Louis Tech', city: 'Port Louis', country: 'Mauritius', lat: -20.1609, lon: 57.5012, tier: 'emerging', description: 'StartupBlink 2026 global rank #697' },
  { id: 'casablanca', name: 'Casablanca Tech', city: 'Casablanca', country: 'Morocco', lat: 33.5731, lon: -7.5898, tier: 'emerging', description: 'StartupBlink 2026 global rank #318' },
  { id: 'windhoek', name: 'Windhoek Tech', city: 'Windhoek', country: 'Namibia', lat: -22.5609, lon: 17.0658, tier: 'emerging', description: 'StartupBlink 2026 global rank #525' },
  { id: 'dakar', name: 'Dakar Tech', city: 'Dakar', country: 'Senegal', lat: 14.7167, lon: -17.4677, tier: 'emerging', description: 'StartupBlink 2026 global rank #386' },
  { id: 'tunis', name: 'Tunis Tech', city: 'Tunis', country: 'Tunisia', lat: 36.8065, lon: 10.1815, tier: 'emerging', description: 'StartupBlink 2026 global rank #330' },
  { id: 'kampala', name: 'Kampala Tech', city: 'Kampala', country: 'Uganda', lat: 0.3476, lon: 32.5825, tier: 'emerging', description: 'StartupBlink 2026 global rank #285' },
  { id: 'victoria', name: 'Victoria Tech', city: 'Victoria', country: 'Seychelles', lat: -4.6191, lon: 55.4513, tier: 'emerging', description: 'StartupBlink 2026 global rank #288' },
  { id: 'abuja', name: 'Abuja Tech', city: 'Abuja', country: 'Nigeria', lat: 9.0765, lon: 7.3986, tier: 'emerging', description: 'StartupBlink 2026 global rank #347' },
  { id: 'pretoria', name: 'Pretoria Tech', city: 'Pretoria', country: 'South Africa', lat: -25.7479, lon: 28.2293, tier: 'emerging', description: 'StartupBlink 2026 global rank #377' },
  { id: 'addisababa', name: 'Addis Ababa Tech', city: 'Addis Ababa', country: 'Ethiopia', lat: 9.0054, lon: 38.7636, tier: 'emerging', description: 'StartupBlink 2026 global rank #422' },
  { id: 'luanda', name: 'Luanda Tech', city: 'Luanda', country: 'Angola', lat: -8.839, lon: 13.2894, tier: 'emerging', description: 'StartupBlink 2026 global rank #473' },
  { id: 'ibadan', name: 'Ibadan Tech', city: 'Ibadan', country: 'Nigeria', lat: 7.3775, lon: 3.947, tier: 'emerging', description: 'StartupBlink 2026 global rank #522' },
  { id: 'algiers', name: 'Algiers Tech', city: 'Algiers', country: 'Algeria', lat: 36.7538, lon: 3.0588, tier: 'emerging', description: 'StartupBlink 2026 global rank #557' },
  { id: 'daressalaam', name: 'Dar es Salaam Tech', city: 'Dar es Salaam', country: 'Tanzania', lat: -6.7924, lon: 39.2083, tier: 'emerging', description: 'StartupBlink 2026 global rank #563' },
  { id: 'abidjan', name: 'Abidjan Tech', city: 'Abidjan', country: 'Côte d\'Ivoire', lat: 5.36, lon: -4.0083, tier: 'emerging', description: 'StartupBlink 2026 global rank #575' },
  { id: 'durban', name: 'Durban Tech', city: 'Durban', country: 'South Africa', lat: -29.8587, lon: 31.0218, tier: 'emerging', description: 'StartupBlink 2026 global rank #601' },
  { id: 'lusaka', name: 'Lusaka Tech', city: 'Lusaka', country: 'Zambia', lat: -15.3875, lon: 28.3228, tier: 'emerging', description: 'StartupBlink 2026 global rank #621' },
  { id: 'portharcourt', name: 'Port Harcourt Tech', city: 'Port Harcourt', country: 'Nigeria', lat: 4.8156, lon: 7.0498, tier: 'emerging', description: 'StartupBlink 2026 global rank #679' },
  { id: 'alexandria', name: 'Alexandria Tech', city: 'Alexandria', country: 'Egypt', lat: 31.2001, lon: 29.9187, tier: 'emerging', description: 'StartupBlink 2026 global rank #684' },
  { id: 'enugu', name: 'Enugu Tech', city: 'Enugu', country: 'Nigeria', lat: 6.4584, lon: 7.5464, tier: 'emerging', description: 'StartupBlink 2026 global rank #714' },
  { id: 'rabat', name: 'Rabat Tech', city: 'Rabat', country: 'Morocco', lat: 34.0209, lon: -6.8416, tier: 'emerging', description: 'StartupBlink 2026 global rank #772' },
  { id: 'harare', name: 'Harare Tech', city: 'Harare', country: 'Zimbabwe', lat: -17.8252, lon: 31.0335, tier: 'emerging', description: 'StartupBlink 2026 global rank #799' },
  { id: 'hargeisa', name: 'Hargeisa Tech', city: 'Hargeisa', country: 'Somalia', lat: 9.56, lon: 44.065, tier: 'emerging', description: 'StartupBlink 2026 global rank #806' },
  { id: 'douala', name: 'Douala Tech', city: 'Douala', country: 'Cameroon', lat: 4.0511, lon: 9.7679, tier: 'emerging', description: 'StartupBlink 2026 global rank #828' },
  { id: 'cotonou', name: 'Cotonou Tech', city: 'Cotonou', country: 'Benin', lat: 6.3703, lon: 2.3912, tier: 'emerging', description: 'StartupBlink 2026 global rank #868' },
  { id: 'marrakesh', name: 'Marrakesh Tech', city: 'Marrakesh', country: 'Morocco', lat: 31.6295, lon: -7.9811, tier: 'emerging', description: 'StartupBlink 2026 global rank #871' },
  { id: 'mombasa', name: 'Mombasa Tech', city: 'Mombasa', country: 'Kenya', lat: -4.0435, lon: 39.6682, tier: 'emerging', description: 'StartupBlink 2026 global rank #894' },
  { id: 'mogadishu', name: 'Mogadishu Tech', city: 'Mogadishu', country: 'Somalia', lat: 2.0469, lon: 45.3182, tier: 'emerging', description: 'StartupBlink 2026 global rank #903' },
  { id: 'yaounde', name: 'Yaounde Tech', city: 'Yaounde', country: 'Cameroon', lat: 3.848, lon: 11.5021, tier: 'emerging', description: 'StartupBlink 2026 global rank #937' },
  { id: 'bamako', name: 'Bamako Tech', city: 'Bamako', country: 'Mali', lat: 12.6392, lon: -8.0029, tier: 'emerging', description: 'StartupBlink 2026 global rank #990' },
  // ============ ASIA (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'dhaka', name: 'Dhaka Tech', city: 'Dhaka', country: 'Bangladesh', lat: 23.8103, lon: 90.4125, tier: 'emerging', description: 'StartupBlink 2026 global rank #131' },
  { id: 'guangzhou', name: 'Guangzhou Tech', city: 'Guangzhou', country: 'China', lat: 23.1291, lon: 113.2644, tier: 'emerging', description: 'StartupBlink 2026 global rank #52' },
  { id: 'hangzhou', name: 'Hangzhou Tech', city: 'Hangzhou', country: 'China', lat: 30.2741, lon: 120.1551, tier: 'major', description: 'StartupBlink 2026 global rank #37' },
  { id: 'hongkong', name: 'Hong Kong Tech', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, tier: 'major', description: 'StartupBlink 2026 global rank #35' },
  { id: 'nanjing', name: 'Nanjing Tech', city: 'Nanjing', country: 'China', lat: 32.0603, lon: 118.7969, tier: 'emerging', description: 'StartupBlink 2026 global rank #95' },
  { id: 'ahmedabad', name: 'Ahmedabad Tech', city: 'Ahmedabad', country: 'India', lat: 23.0225, lon: 72.5714, tier: 'emerging', description: 'StartupBlink 2026 global rank #89' },
  { id: 'chennai', name: 'Chennai Tech', city: 'Chennai', country: 'India', lat: 13.0827, lon: 80.2707, tier: 'emerging', description: 'StartupBlink 2026 global rank #73' },
  { id: 'hyderabad', name: 'Hyderabad Tech', city: 'Hyderabad', country: 'India', lat: 17.385, lon: 78.4867, tier: 'emerging', description: 'StartupBlink 2026 global rank #59' },
  { id: 'mumbai', name: 'Mumbai Tech', city: 'Mumbai', country: 'India', lat: 19.076, lon: 72.8777, tier: 'major', description: 'StartupBlink 2026 global rank #19' },
  { id: 'newdelhi', name: 'New Delhi Tech', city: 'New Delhi', country: 'India', lat: 28.6139, lon: 77.209, tier: 'major', description: 'StartupBlink 2026 global rank #11' },
  { id: 'pune', name: 'Pune Tech', city: 'Pune', country: 'India', lat: 18.5204, lon: 73.8567, tier: 'emerging', description: 'StartupBlink 2026 global rank #62' },
  { id: 'jakarta', name: 'Jakarta Tech', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, tier: 'major', description: 'StartupBlink 2026 global rank #33' },
  { id: 'almaty', name: 'Almaty Tech', city: 'Almaty', country: 'Kazakhstan', lat: 43.222, lon: 76.8512, tier: 'emerging', description: 'StartupBlink 2026 global rank #291' },
  { id: 'kualalumpur', name: 'Kuala Lumpur Tech', city: 'Kuala Lumpur', country: 'Malaysia', lat: 3.139, lon: 101.6869, tier: 'emerging', description: 'StartupBlink 2026 global rank #71' },
  { id: 'ulaanbaatar', name: 'Ulaanbaatar Tech', city: 'Ulaanbaatar', country: 'Mongolia', lat: 47.8864, lon: 106.9057, tier: 'emerging', description: 'StartupBlink 2026 global rank #427' },
  { id: 'lahore', name: 'Lahore Tech', city: 'Lahore', country: 'Pakistan', lat: 31.5204, lon: 74.3587, tier: 'emerging', description: 'StartupBlink 2026 global rank #169' },
  { id: 'manila', name: 'Manila Tech', city: 'Manila', country: 'Philippines', lat: 14.5995, lon: 120.9842, tier: 'emerging', description: 'StartupBlink 2026 global rank #121' },
  { id: 'colombo', name: 'Colombo Tech', city: 'Colombo', country: 'Sri Lanka', lat: 6.9271, lon: 79.8612, tier: 'emerging', description: 'StartupBlink 2026 global rank #230' },
  { id: 'taipei', name: 'Taipei Tech', city: 'Taipei', country: 'Taiwan', lat: 25.033, lon: 121.5654, tier: 'major', description: 'StartupBlink 2026 global rank #39' },
  { id: 'bangkok', name: 'Bangkok Tech', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, tier: 'emerging', description: 'StartupBlink 2026 global rank #76' },
  { id: 'tashkent', name: 'Tashkent Tech', city: 'Tashkent', country: 'Uzbekistan', lat: 41.2995, lon: 69.2401, tier: 'emerging', description: 'StartupBlink 2026 global rank #229' },
  { id: 'hochiminh', name: 'Ho Chi Minh City Tech', city: 'Ho Chi Minh City', country: 'Vietnam', lat: 10.8231, lon: 106.6297, tier: 'emerging', description: 'StartupBlink 2026 global rank #98' },
  // ============ OCEANIA (StartupBlink Global Startup Ecosystem Index 2026: global top 100 cities and each top-100 country's top city) ============
  { id: 'melbourne', name: 'Melbourne Tech', city: 'Melbourne', country: 'Australia', lat: -37.8136, lon: 144.9631, tier: 'major', description: 'StartupBlink 2026 global rank #34' },
  { id: 'auckland', name: 'Auckland Tech', city: 'Auckland', country: 'New Zealand', lat: -36.8485, lon: 174.7633, tier: 'emerging', description: 'StartupBlink 2026 global rank #110' },
];

export const ACCELERATORS: Accelerator[] = [
  // ============ USA - Bay Area ============
  { id: 'yc', name: 'Y Combinator', city: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4194, type: 'accelerator', founded: 2005, notable: ['Airbnb', 'Stripe', 'Dropbox'] },
  { id: '500', name: '500 Global', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.4094, type: 'accelerator', founded: 2010 },
  { id: 'nfx', name: 'NFX Guild', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.4294, type: 'accelerator', notable: ['Lyft', 'Trulia'] },
  { id: 'a16z-css', name: 'a16z crypto startup school', city: 'Menlo Park', country: 'USA', lat: 37.4530, lon: -122.1817, type: 'accelerator' },
  { id: 'plug-play', name: 'Plug and Play', city: 'Sunnyvale', country: 'USA', lat: 37.3688, lon: -122.0363, type: 'accelerator', founded: 2006, notable: ['Dropbox', 'PayPal'] },
  { id: 'alchemist', name: 'Alchemist Accelerator', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.4144, type: 'accelerator', notable: ['LaunchDarkly', 'Rigetti'] },
  { id: 'indiebio', name: 'IndieBio', city: 'San Francisco', country: 'USA', lat: 37.7809, lon: -122.4044, type: 'accelerator', notable: ['Memphis Meats', 'Clara Foods'] },
  { id: 'hax', name: 'HAX', city: 'San Francisco', country: 'USA', lat: 37.7789, lon: -122.3944, type: 'accelerator', notable: ['Makeblock', 'Mellow'] },
  { id: 'boost-vc', name: 'Boost VC', city: 'San Mateo', country: 'USA', lat: 37.5585, lon: -122.2711, type: 'accelerator', notable: ['Coinbase', 'Etherscan'] },
  { id: 'angelpad', name: 'AngelPad', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.4044, type: 'accelerator', founded: 2010, notable: ['Postmates', 'Mopub'] },
  { id: 'launch', name: 'LAUNCH Accelerator', city: 'San Francisco', country: 'USA', lat: 37.7799, lon: -122.4094, type: 'accelerator' },
  { id: 'sequoia-arc', name: 'Sequoia Arc', city: 'Menlo Park', country: 'USA', lat: 37.4520, lon: -122.1787, type: 'accelerator' },

  // USA - Boulder/Denver
  { id: 'techstars-boulder', name: 'Techstars Boulder', city: 'Boulder', country: 'USA', lat: 40.0150, lon: -105.2705, type: 'accelerator', founded: 2006 },
  { id: 'boomtown', name: 'Boomtown', city: 'Boulder', country: 'USA', lat: 40.0193, lon: -105.2765, type: 'accelerator' },

  // USA - NYC
  { id: 'techstars-nyc', name: 'Techstars NYC', city: 'New York', country: 'USA', lat: 40.7128, lon: -74.0060, type: 'accelerator' },
  { id: 'dreamit', name: 'DreamIt Ventures', city: 'New York', country: 'USA', lat: 40.7484, lon: -73.9857, type: 'accelerator', founded: 2008 },
  { id: 'era-nyc', name: 'ERA NYC', city: 'New York', country: 'USA', lat: 40.7426, lon: -73.9878, type: 'accelerator' },
  { id: 'newlab', name: 'Newlab', city: 'Brooklyn', country: 'USA', lat: 40.6914, lon: -73.9785, type: 'incubator' },
  { id: 'betaworks', name: 'Betaworks', city: 'New York', country: 'USA', lat: 40.7395, lon: -74.0018, type: 'studio', notable: ['Giphy', 'Bitly'] },
  { id: 'fintech-innovation', name: 'Fintech Innovation Lab', city: 'New York', country: 'USA', lat: 40.7580, lon: -73.9855, type: 'accelerator' },

  // USA - Boston
  { id: 'techstars-boston', name: 'Techstars Boston', city: 'Boston', country: 'USA', lat: 42.3601, lon: -71.0589, type: 'accelerator' },
  { id: 'masschallenge', name: 'MassChallenge', city: 'Boston', country: 'USA', lat: 42.3480, lon: -71.0466, type: 'accelerator', founded: 2009 },
  { id: 'harvard-ilab', name: 'Harvard i-lab', city: 'Boston', country: 'USA', lat: 42.3639, lon: -71.1244, type: 'incubator' },
  { id: 'greentown', name: 'Greentown Labs', city: 'Somerville', country: 'USA', lat: 42.3876, lon: -71.0995, type: 'incubator' },

  // USA - LA
  { id: 'techstars-la', name: 'Techstars LA', city: 'Los Angeles', country: 'USA', lat: 34.0195, lon: -118.4912, type: 'accelerator' },
  { id: 'amplify', name: 'Amplify LA', city: 'Los Angeles', country: 'USA', lat: 34.0407, lon: -118.2468, type: 'accelerator' },
  { id: 'launchpad-la', name: 'Launchpad LA', city: 'Los Angeles', country: 'USA', lat: 34.0159, lon: -118.4961, type: 'accelerator' },
  { id: 'science-inc', name: 'Science Inc', city: 'Santa Monica', country: 'USA', lat: 34.0195, lon: -118.4912, type: 'studio', notable: ['Dollar Shave Club'] },

  // USA - Austin/Texas
  { id: 'techstars-austin', name: 'Techstars Austin', city: 'Austin', country: 'USA', lat: 30.2672, lon: -97.7431, type: 'accelerator' },
  { id: 'capital-factory', name: 'Capital Factory', city: 'Austin', country: 'USA', lat: 30.2686, lon: -97.7435, type: 'accelerator', founded: 2009 },
  { id: 'techstars-san-antonio', name: 'Techstars San Antonio', city: 'San Antonio', country: 'USA', lat: 29.4241, lon: -98.4936, type: 'accelerator' },

  // USA - Seattle/Pacific NW
  { id: 'techstars-seattle', name: 'Techstars Seattle', city: 'Seattle', country: 'USA', lat: 47.6062, lon: -122.3321, type: 'accelerator' },

  // USA - Other
  { id: 'techstars-chicago', name: 'Techstars Chicago', city: 'Chicago', country: 'USA', lat: 41.8781, lon: -87.6298, type: 'accelerator' },
  { id: 'techstars-detroit', name: 'Techstars Detroit', city: 'Detroit', country: 'USA', lat: 42.3314, lon: -83.0458, type: 'accelerator' },
  { id: 'gener8tor', name: 'gener8tor', city: 'Milwaukee', country: 'USA', lat: 43.0389, lon: -87.9065, type: 'accelerator' },

  // USA - Corporate Accelerators
  { id: 'google-startups', name: 'Google for Startups', city: 'Mountain View', country: 'USA', lat: 37.4220, lon: -122.0841, type: 'accelerator' },
  { id: 'microsoft-accelerator', name: 'Microsoft Accelerator', city: 'Redmond', country: 'USA', lat: 47.6740, lon: -122.1215, type: 'accelerator' },
  { id: 'nvidia-inception', name: 'NVIDIA Inception', city: 'Santa Clara', country: 'USA', lat: 37.3708, lon: -121.9675, type: 'accelerator' },
  { id: 'aws-activate', name: 'AWS Activate', city: 'Seattle', country: 'USA', lat: 47.6205, lon: -122.3493, type: 'accelerator' },
  { id: 'cisco-launchpad', name: 'Cisco Launchpad', city: 'San Jose', country: 'USA', lat: 37.4089, lon: -121.9533, type: 'accelerator' },

  // ============ EUROPE - UK ============
  { id: 'seedcamp', name: 'Seedcamp', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, type: 'accelerator', founded: 2007, notable: ['TransferWise', 'Revolut'] },
  { id: 'ef-london', name: 'Entrepreneur First', city: 'London', country: 'UK', lat: 51.5174, lon: -0.0878, type: 'accelerator', founded: 2011 },
  { id: 'techstars-london', name: 'Techstars London', city: 'London', country: 'UK', lat: 51.5214, lon: -0.0724, type: 'accelerator' },
  { id: 'founders-factory', name: 'Founders Factory', city: 'London', country: 'UK', lat: 51.5154, lon: -0.1410, type: 'studio', founded: 2015 },
  { id: 'wayra-uk', name: 'Wayra UK', city: 'London', country: 'UK', lat: 51.5034, lon: -0.0196, type: 'accelerator' },
  { id: 'bethnal-green', name: 'Bethnal Green Ventures', city: 'London', country: 'UK', lat: 51.5268, lon: -0.0556, type: 'accelerator' },
  { id: 'codebase', name: 'CodeBase', city: 'Edinburgh', country: 'UK', lat: 55.9533, lon: -3.1883, type: 'incubator' },

  // Europe - France
  { id: 'stationf', name: 'Station F', city: 'Paris', country: 'France', lat: 48.8341, lon: 2.3699, type: 'incubator', founded: 2017 },
  { id: 'thefamily', name: 'The Family', city: 'Paris', country: 'France', lat: 48.8644, lon: 2.3749, type: 'accelerator' },
  { id: 'techstars-paris', name: 'Techstars Paris', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, type: 'accelerator' },
  { id: 'numa', name: 'NUMA', city: 'Paris', country: 'France', lat: 48.8651, lon: 2.3490, type: 'accelerator' },

  // Europe - Germany
  { id: 'techstars-berlin', name: 'Techstars Berlin', city: 'Berlin', country: 'Germany', lat: 52.5200, lon: 13.4050, type: 'accelerator' },
  { id: 'rocket-internet', name: 'Rocket Internet', city: 'Berlin', country: 'Germany', lat: 52.5067, lon: 13.3244, type: 'studio', notable: ['Zalando', 'Delivery Hero'] },
  { id: 'axel-springer', name: 'Axel Springer Plug & Play', city: 'Berlin', country: 'Germany', lat: 52.5097, lon: 13.3879, type: 'accelerator' },
  { id: 'hub-berlin', name: 'hub:raum', city: 'Berlin', country: 'Germany', lat: 52.5255, lon: 13.3695, type: 'accelerator' },
  { id: 'startupbootcamp-berlin', name: 'Startupbootcamp Berlin', city: 'Berlin', country: 'Germany', lat: 52.5200, lon: 13.4050, type: 'accelerator' },

  // Europe - Netherlands
  { id: 'vc4a', name: 'VC4A', city: 'Amsterdam', country: 'Netherlands', lat: 52.3731, lon: 4.8922, type: 'accelerator', founded: 2007 },
  { id: 'startupbootcamp', name: 'Startupbootcamp', city: 'Amsterdam', country: 'Netherlands', lat: 52.3702, lon: 4.8952, type: 'accelerator', founded: 2010 },
  { id: 'rockstart', name: 'Rockstart', city: 'Amsterdam', country: 'Netherlands', lat: 52.3676, lon: 4.9041, type: 'accelerator' },

  // Europe - Nordics
  { id: 'ef-stockholm', name: 'Entrepreneur First Stockholm', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, type: 'accelerator' },
  { id: 'startup-wiseguys', name: 'Startup Wise Guys', city: 'Tallinn', country: 'Estonia', lat: 59.4370, lon: 24.7536, type: 'accelerator', founded: 2012 },
  { id: 'antler-stockholm', name: 'Antler Stockholm', city: 'Stockholm', country: 'Sweden', lat: 59.3346, lon: 18.0717, type: 'accelerator' },
  { id: 'nordic-makers', name: 'Nordic Makers', city: 'Copenhagen', country: 'Denmark', lat: 55.6761, lon: 12.5683, type: 'accelerator' },

  // Europe - Spain & Portugal
  { id: 'wayra-spain', name: 'Wayra Spain', city: 'Madrid', country: 'Spain', lat: 40.4168, lon: -3.7038, type: 'accelerator' },
  { id: 'lanzadera', name: 'Lanzadera', city: 'Valencia', country: 'Spain', lat: 39.4699, lon: -0.3763, type: 'accelerator', notable: ['Flywire'] },

  // Europe - Switzerland
  { id: 'venture-kick', name: 'Venture Kick', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, type: 'accelerator' },
  { id: 'f10', name: 'F10 Fintech', city: 'Zurich', country: 'Switzerland', lat: 47.3686, lon: 8.5391, type: 'accelerator' },

  // ============ ASIA - Singapore ============
  { id: 'antler-sg', name: 'Antler', city: 'Singapore', country: 'Singapore', lat: 1.2833, lon: 103.8333, type: 'accelerator', founded: 2017 },
  { id: 'ef-singapore', name: 'Entrepreneur First Singapore', city: 'Singapore', country: 'Singapore', lat: 1.2966, lon: 103.8536, type: 'accelerator' },
  { id: 'jungle-ventures', name: 'Jungle Ventures', city: 'Singapore', country: 'Singapore', lat: 1.2789, lon: 103.8496, type: 'accelerator' },
  { id: 'iterative', name: 'Iterative', city: 'Singapore', country: 'Singapore', lat: 1.3048, lon: 103.8318, type: 'accelerator' },
  { id: 'sparklabs-sg', name: 'SparkLabs Singapore', city: 'Singapore', country: 'Singapore', lat: 1.2966, lon: 103.8500, type: 'accelerator' },

  // Asia - India
  { id: 'techstars-bangalore', name: 'Techstars Bangalore', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'accelerator' },
  { id: 't-hub', name: 'T-Hub', city: 'Hyderabad', country: 'India', lat: 17.4486, lon: 78.3908, type: 'incubator', founded: 2015 },
  { id: 'nasscom', name: 'NASSCOM 10000 Startups', city: 'Bangalore', country: 'India', lat: 12.9352, lon: 77.6245, type: 'accelerator' },
  { id: 'zone-startups', name: 'Zone Startups', city: 'Mumbai', country: 'India', lat: 19.0748, lon: 72.8856, type: 'accelerator' },
  { id: 'axilor', name: 'Axilor Ventures', city: 'Bangalore', country: 'India', lat: 12.9279, lon: 77.6271, type: 'accelerator' },

  // Asia - China
  { id: 'chinaccelerator', name: 'Chinaccelerator', city: 'Shanghai', country: 'China', lat: 31.2304, lon: 121.4737, type: 'accelerator' },
  { id: 'hax-shenzhen', name: 'HAX Shenzhen', city: 'Shenzhen', country: 'China', lat: 22.5431, lon: 114.0579, type: 'accelerator' },
  { id: 'sinovation', name: 'Sinovation Ventures', city: 'Beijing', country: 'China', lat: 39.9042, lon: 116.4074, type: 'accelerator' },
  { id: 'sosv-china', name: 'SOSV Chinaccelerator', city: 'Shanghai', country: 'China', lat: 31.2243, lon: 121.4690, type: 'accelerator' },

  // Asia - Japan & Korea
  { id: 'techstars-tokyo', name: 'Techstars Tokyo', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, type: 'accelerator' },
  { id: 'open-network-lab', name: 'Open Network Lab', city: 'Tokyo', country: 'Japan', lat: 35.6591, lon: 139.7007, type: 'accelerator' },
  { id: 'sparklabs-korea', name: 'SparkLabs Korea', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.9780, type: 'accelerator' },
  { id: 'primer', name: 'Primer', city: 'Seoul', country: 'South Korea', lat: 37.4980, lon: 127.0276, type: 'accelerator' },

  // ============ MENA ============
  { id: 'flat6labs', name: 'Flat6Labs', city: 'Cairo', country: 'Egypt', lat: 30.0444, lon: 31.2357, type: 'accelerator', founded: 2011 },
  { id: 'flat6labs-uae', name: 'Flat6Labs Abu Dhabi', city: 'Abu Dhabi', country: 'UAE', lat: 24.4539, lon: 54.3773, type: 'accelerator' },
  { id: 'hub71', name: 'Hub71', city: 'Abu Dhabi', country: 'UAE', lat: 24.4669, lon: 54.3659, type: 'accelerator' },
  { id: 'dtec', name: 'DTEC', city: 'Dubai', country: 'UAE', lat: 25.0755, lon: 55.1713, type: 'incubator' },
  { id: 'in5', name: 'in5', city: 'Dubai', country: 'UAE', lat: 25.1003, lon: 55.1720, type: 'incubator' },
  { id: 'misk', name: 'Misk Accelerator', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7136, lon: 46.6753, type: 'accelerator' },
  { id: 'impact46', name: 'Impact46', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.6877, lon: 46.6850, type: 'accelerator' },
  { id: 'oasis500', name: 'Oasis500', city: 'Amman', country: 'Jordan', lat: 31.9454, lon: 35.9284, type: 'accelerator' },
  { id: 'wamda', name: 'Wamda', city: 'Dubai', country: 'UAE', lat: 25.0994, lon: 55.1641, type: 'accelerator' },

  // ============ AUSTRALIA & NZ ============
  { id: 'startmate', name: 'Startmate', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, type: 'accelerator', founded: 2010 },
  { id: 'blackbird', name: 'Blackbird Ventures', city: 'Sydney', country: 'Australia', lat: -33.8651, lon: 151.2099, type: 'accelerator' },
  { id: 'airtree', name: 'AirTree Ventures', city: 'Sydney', country: 'Australia', lat: -33.8670, lon: 151.2051, type: 'accelerator' },
  { id: 'antler-sydney', name: 'Antler Sydney', city: 'Sydney', country: 'Australia', lat: -33.8623, lon: 151.2108, type: 'accelerator' },
  { id: 'lightning-lab', name: 'Lightning Lab', city: 'Auckland', country: 'New Zealand', lat: -36.8509, lon: 174.7645, type: 'accelerator' },
  { id: 'icehouse', name: 'The Icehouse', city: 'Auckland', country: 'New Zealand', lat: -36.8485, lon: 174.7633, type: 'accelerator' },

  // ============ LATAM ============
  { id: 'startup-chile', name: 'Startup Chile', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, type: 'accelerator', founded: 2010 },
  { id: 'wayra-latam', name: 'Wayra Hispam', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'accelerator' },
  { id: '500-latam', name: '500 Startups LATAM', city: 'Mexico City', country: 'Mexico', lat: 19.4285, lon: -99.1332, type: 'accelerator' },
  { id: 'cubo', name: 'Cubo Itaú', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'incubator' },
  { id: 'ace-startups', name: 'ACE Startups', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'accelerator' },

  // ============ AFRICA ============
  { id: 'ihub', name: 'iHub', city: 'Nairobi', country: 'Kenya', lat: -1.2921, lon: 36.8219, type: 'incubator', founded: 2010 },
  { id: 'ccHub', name: 'CcHUB', city: 'Lagos', country: 'Nigeria', lat: 6.5060, lon: 3.3770, type: 'incubator' },
  { id: 'meltwater', name: 'MEST Africa', city: 'Accra', country: 'Ghana', lat: 5.6037, lon: -0.1870, type: 'accelerator' },
  { id: 'auc-vlab', name: 'AUC Venture Lab', city: 'New Cairo', country: 'Egypt', lat: 30.0203, lon: 31.5003, type: 'accelerator' },
  { id: 'orange-fab-tunisia', name: 'Orange Fab Tunisie', city: 'Tunis', country: 'Tunisia', lat: 36.8361, lon: 10.2317, type: 'accelerator', founded: 2019 },
  { id: 'flat6labs-tunis', name: 'Flat6Labs Tunis', city: 'Tunis', country: 'Tunisia', lat: 36.8065, lon: 10.1815, type: 'accelerator', founded: 2016 },
  { id: 'technopark-morocco', name: 'Technopark Morocco', city: 'Casablanca', country: 'Morocco', lat: 33.5731, lon: -7.5898, type: 'incubator' },
  { id: 'villgro-africa', name: 'Villgro Africa', city: 'Nairobi', country: 'Kenya', lat: -1.2996, lon: 36.792, type: 'incubator' },
  { id: 'antler-nairobi', name: 'Antler Nairobi', city: 'Nairobi', country: 'Kenya', lat: -1.2559, lon: 36.7772, type: 'accelerator' },
  { id: 'antler-lagos', name: 'Antler Lagos', city: 'Lagos', country: 'Nigeria', lat: 6.5244, lon: 3.3792, type: 'accelerator' },
  { id: 'cmu-africa-innovation-hub', name: 'CMU-Africa Innovation Hub', city: 'Kigali', country: 'Rwanda', lat: -1.9441, lon: 30.0619, type: 'incubator' },
  { id: 'bongohive', name: 'BongoHive', city: 'Lusaka', country: 'Zambia', lat: -15.3875, lon: 28.3228, type: 'accelerator' },
  { id: 'iceaddis', name: 'iceaddis', city: 'Addis Ababa', country: 'Ethiopia', lat: 9.0054, lon: 38.7636, type: 'incubator', founded: 2011 },
  { id: 'vodacom-digital-accelerator', name: 'Vodacom Digital Accelerator', city: 'Dar es Salaam', country: 'Tanzania', lat: -6.7924, lon: 39.2083, type: 'accelerator' },
  { id: 'orange-fab-cote-divoire', name: 'Orange Fab Côte d\'Ivoire', city: 'Abidjan', country: 'Côte d\'Ivoire', lat: 5.325, lon: -4.02, type: 'accelerator' },
  { id: 'orange-fab-cameroon', name: 'OrangeFab Cameroun', city: 'Douala', country: 'Cameroon', lat: 4.0511, lon: 9.7679, type: 'accelerator' },
  { id: 'grindstone', name: 'Grindstone', city: 'Cape Town', country: 'South Africa', lat: -33.9372, lon: 18.4713, type: 'accelerator', founded: 2013 },
  { id: 'launchlab-stellenbosch', name: 'Stellenbosch University LaunchLab', city: 'Stellenbosch', country: 'South Africa', lat: -33.9321, lon: 18.8602, type: 'incubator' },
  // ============ NORTH AMERICA (Programs active in 2025/2026, one or two per hub city) ============
  { id: 'centech', name: 'Centech', city: 'Montreal', country: 'Canada', lat: 45.501, lon: -73.5615, type: 'incubator', founded: 1996 },
  { id: 'cdl-toronto', name: 'Creative Destruction Lab', city: 'Toronto', country: 'Canada', lat: 43.6629, lon: -79.3957, type: 'accelerator', founded: 2012 },
  { id: 'dmz', name: 'DMZ', city: 'Toronto', country: 'Canada', lat: 43.6577, lon: -79.3788, type: 'incubator', founded: 2010 },
  { id: 'ubc-venture-founder', name: 'UBC Venture Founder', city: 'Vancouver', country: 'Canada', lat: 49.2606, lon: -123.246, type: 'accelerator' },
  // ============ LATIN AMERICA & CARIBBEAN (Programs active in 2025/2026, one or two per hub city) ============
  { id: 'incubate-palermo', name: 'IncuBAte (Universidad de Palermo)', city: 'Buenos Aires', country: 'Argentina', lat: -34.5885, lon: -58.4108, type: 'incubator' },
  { id: 'distritolab', name: 'DistritoLab', city: 'Bogotá', country: 'Colombia', lat: 4.711, lon: -74.0721, type: 'accelerator' },
  // ============ EUROPE (Programs active in 2025/2026, one or two per hub city) ============
  { id: 'unternehmertum', name: 'UnternehmerTUM', city: 'Munich', country: 'Germany', lat: 48.1351, lon: 11.582, type: 'incubator', founded: 2002 },
  { id: 'envolvexl', name: 'EnvolveXL Accelerator', city: 'Athens', country: 'Greece', lat: 37.9838, lon: 23.7275, type: 'accelerator' },
  { id: 'novaucd-ai', name: 'NovaUCD AI Ecosystem Accelerator', city: 'Dublin', country: 'Ireland', lat: 53.3065, lon: -6.2187, type: 'accelerator' },
  { id: 'new-frontiers-dublin', name: 'New Frontiers (TU Dublin)', city: 'Dublin', country: 'Ireland', lat: 53.3498, lon: -6.2603, type: 'incubator' },
  { id: 'b4i', name: 'B4i - Bocconi for Innovation', city: 'Milan', country: 'Italy', lat: 45.4497, lon: 9.189, type: 'accelerator' },
  { id: 'vu-tech-hub', name: 'VU Tech Hub', city: 'Vilnius', country: 'Lithuania', lat: 54.6872, lon: 25.2797, type: 'accelerator' },
  { id: 'startuplab-oslo', name: 'StartupLab', city: 'Oslo', country: 'Norway', lat: 59.9433, lon: 10.7148, type: 'accelerator', founded: 2012 },
  { id: 'unicorn-factory-lisboa', name: 'Unicorn Factory Lisboa', city: 'Lisbon', country: 'Portugal', lat: 38.7223, lon: -9.1393, type: 'accelerator', founded: 2022 },
  { id: 'accelerate-cambridge', name: 'Accelerate Cambridge', city: 'Cambridge', country: 'UK', lat: 52.201, lon: 0.121, type: 'accelerator' },
  { id: 'unit-m-deeptech', name: 'Unit M Deep Tech Accelerator', city: 'Manchester', country: 'UK', lat: 53.4668, lon: -2.2339, type: 'accelerator', founded: 2026 },
  { id: 'oui-incubator', name: 'Oxford University Innovation Incubator', city: 'Oxford', country: 'UK', lat: 51.752, lon: -1.2577, type: 'incubator' },
  // ============ MIDDLE EAST (Programs active in 2025/2026, one or two per hub city) ============
  { id: 'berytech', name: 'Berytech', city: 'Beirut', country: 'Lebanon', lat: 33.8938, lon: 35.5018, type: 'accelerator', founded: 2002 },
  // ============ ASIA (Programs active in 2025/2026, one or two per hub city) ============
  { id: 'icreate', name: 'iCreate', city: 'Ahmedabad', country: 'India', lat: 23.0225, lon: 72.5714, type: 'incubator', founded: 2011 },
  { id: 'iitm-incubation', name: 'IIT Madras Incubation Cell', city: 'Chennai', country: 'India', lat: 12.9916, lon: 80.2336, type: 'incubator', founded: 2013 },
  { id: 'appworks', name: 'AppWorks Accelerator', city: 'Taipei', country: 'Taiwan', lat: 25.033, lon: 121.5654, type: 'accelerator', founded: 2010 },
  { id: 'ai-incubator-tashkent', name: 'AI Incubator Program (IT Park)', city: 'Tashkent', country: 'Uzbekistan', lat: 41.2995, lon: 69.2401, type: 'incubator', founded: 2026 },
];

export const TECH_HQS: TechHQ[] = [
  // ============ USA - FAANG & Big Tech ============
  { id: 'apple', company: 'Apple', city: 'Cupertino', country: 'USA', lat: 37.3349, lon: -122.0090, type: 'faang', marketCap: '$3T' },
  { id: 'google', company: 'Google', city: 'Mountain View', country: 'USA', lat: 37.4220, lon: -122.0841, type: 'faang', marketCap: '$2T' },
  { id: 'amazon', company: 'Amazon', city: 'Seattle', country: 'USA', lat: 47.6205, lon: -122.3493, type: 'faang', marketCap: '$1.8T' },
  { id: 'meta', company: 'Meta', city: 'Menlo Park', country: 'USA', lat: 37.4530, lon: -122.1817, type: 'faang', marketCap: '$1.2T' },
  { id: 'microsoft', company: 'Microsoft', city: 'Redmond', country: 'USA', lat: 47.6740, lon: -122.1215, type: 'faang', marketCap: '$3T' },
  { id: 'nvidia', company: 'NVIDIA', city: 'Santa Clara', country: 'USA', lat: 37.3708, lon: -121.9675, type: 'faang', marketCap: '$1.5T' },
  { id: 'netflix', company: 'Netflix', city: 'Los Gatos', country: 'USA', lat: 37.2358, lon: -121.9624, type: 'faang' },

  // USA - AI Leaders
  { id: 'openai', company: 'OpenAI', city: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4194, type: 'unicorn' },
  { id: 'anthropic', company: 'Anthropic', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.4094, type: 'unicorn' },
  { id: 'databricks', company: 'Databricks', city: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4294, type: 'unicorn' },
  { id: 'scale-ai', company: 'Scale AI', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.3994, type: 'unicorn' },
  { id: 'cohere', company: 'Cohere', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, type: 'unicorn' },

  // USA - Enterprise & Cloud
  { id: 'salesforce', company: 'Salesforce', city: 'San Francisco', country: 'USA', lat: 37.7897, lon: -122.3972, type: 'public' },
  { id: 'oracle', company: 'Oracle', city: 'Austin', country: 'USA', lat: 30.2672, lon: -97.7431, type: 'public' },
  { id: 'ibm', company: 'IBM', city: 'Armonk', country: 'USA', lat: 41.1118, lon: -73.7204, type: 'public' },
  { id: 'servicenow', company: 'ServiceNow', city: 'Santa Clara', country: 'USA', lat: 37.3861, lon: -121.9543, type: 'public' },
  { id: 'workday', company: 'Workday', city: 'Pleasanton', country: 'USA', lat: 37.6624, lon: -121.8747, type: 'public' },
  { id: 'snowflake', company: 'Snowflake', city: 'Bozeman', country: 'USA', lat: 45.6770, lon: -111.0429, type: 'public' },
  { id: 'cloudflare', company: 'Cloudflare', city: 'San Francisco', country: 'USA', lat: 37.7849, lon: -122.3894, type: 'public' },

  // USA - Semiconductors
  { id: 'intel', company: 'Intel', city: 'Santa Clara', country: 'USA', lat: 37.3875, lon: -121.9636, type: 'public' },
  { id: 'amd', company: 'AMD', city: 'Santa Clara', country: 'USA', lat: 37.3803, lon: -121.9610, type: 'public' },
  { id: 'qualcomm', company: 'Qualcomm', city: 'San Diego', country: 'USA', lat: 32.8998, lon: -117.2016, type: 'public' },
  { id: 'broadcom', company: 'Broadcom', city: 'San Jose', country: 'USA', lat: 37.3874, lon: -121.9637, type: 'public' },
  { id: 'micron', company: 'Micron', city: 'Boise', country: 'USA', lat: 43.6150, lon: -116.2023, type: 'public' },

  // USA - Software & SaaS
  { id: 'adobe', company: 'Adobe', city: 'San Jose', country: 'USA', lat: 37.3309, lon: -121.8930, type: 'public' },
  { id: 'cisco', company: 'Cisco', city: 'San Jose', country: 'USA', lat: 37.4089, lon: -121.9533, type: 'public' },
  { id: 'zoom', company: 'Zoom', city: 'San Jose', country: 'USA', lat: 37.3748, lon: -121.9648, type: 'public' },
  { id: 'palantir', company: 'Palantir', city: 'Denver', country: 'USA', lat: 39.7392, lon: -104.9903, type: 'public' },
  { id: 'crowdstrike', company: 'CrowdStrike', city: 'Austin', country: 'USA', lat: 30.2672, lon: -97.7431, type: 'public' },
  { id: 'palo-alto', company: 'Palo Alto Networks', city: 'Santa Clara', country: 'USA', lat: 37.3930, lon: -121.9856, type: 'public' },
  { id: 'fortinet', company: 'Fortinet', city: 'Sunnyvale', country: 'USA', lat: 37.3921, lon: -122.0371, type: 'public' },
  { id: 'okta', company: 'Okta', city: 'San Francisco', country: 'USA', lat: 37.7897, lon: -122.3952, type: 'public' },
  { id: 'mongodb', company: 'MongoDB', city: 'New York', country: 'USA', lat: 40.7520, lon: -73.9932, type: 'public' },
  { id: 'elastic', company: 'Elastic', city: 'Mountain View', country: 'USA', lat: 37.4030, lon: -122.1152, type: 'public' },
  { id: 'datadog', company: 'Datadog', city: 'New York', country: 'USA', lat: 40.7363, lon: -73.9919, type: 'public' },

  // USA - Fintech & Consumer
  { id: 'paypal', company: 'PayPal', city: 'San Jose', country: 'USA', lat: 37.3760, lon: -121.9217, type: 'public' },
  { id: 'square', company: 'Block (Square)', city: 'San Francisco', country: 'USA', lat: 37.7697, lon: -122.4294, type: 'public' },
  { id: 'stripe', company: 'Stripe', city: 'San Francisco', country: 'USA', lat: 37.7902, lon: -122.4069, type: 'unicorn' },
  { id: 'plaid', company: 'Plaid', city: 'San Francisco', country: 'USA', lat: 37.7851, lon: -122.4014, type: 'unicorn' },
  { id: 'coinbase', company: 'Coinbase', city: 'San Francisco', country: 'USA', lat: 37.7792, lon: -122.4191, type: 'public' },
  { id: 'robinhood', company: 'Robinhood', city: 'Menlo Park', country: 'USA', lat: 37.4516, lon: -122.1797, type: 'public' },
  { id: 'airbnb', company: 'Airbnb', city: 'San Francisco', country: 'USA', lat: 37.7717, lon: -122.4063, type: 'public' },
  { id: 'uber', company: 'Uber', city: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4148, type: 'public' },
  { id: 'lyft', company: 'Lyft', city: 'San Francisco', country: 'USA', lat: 37.7699, lon: -122.4116, type: 'public' },
  { id: 'doordash', company: 'DoorDash', city: 'San Francisco', country: 'USA', lat: 37.7847, lon: -122.4041, type: 'public' },
  { id: 'instacart', company: 'Instacart', city: 'San Francisco', country: 'USA', lat: 37.7834, lon: -122.4004, type: 'public' },

  // USA - Social & Media
  { id: 'pinterest', company: 'Pinterest', city: 'San Francisco', country: 'USA', lat: 37.7689, lon: -122.4126, type: 'public' },
  { id: 'snap', company: 'Snap', city: 'Santa Monica', country: 'USA', lat: 34.0195, lon: -118.4912, type: 'public' },
  { id: 'discord', company: 'Discord', city: 'San Francisco', country: 'USA', lat: 37.7809, lon: -122.3914, type: 'unicorn' },
  { id: 'reddit', company: 'Reddit', city: 'San Francisco', country: 'USA', lat: 37.7801, lon: -122.4037, type: 'public' },
  { id: 'ebay', company: 'eBay', city: 'San Jose', country: 'USA', lat: 37.3653, lon: -121.9289, type: 'public' },

  // USA - Hardware & Devices
  { id: 'hp', company: 'HP Inc', city: 'Palo Alto', country: 'USA', lat: 37.4129, lon: -122.1476, type: 'public' },
  { id: 'dell', company: 'Dell', city: 'Round Rock', country: 'USA', lat: 30.5083, lon: -97.6789, type: 'public' },
  { id: 'tesla', company: 'Tesla', city: 'Austin', country: 'USA', lat: 30.2231, lon: -97.6228, type: 'public', marketCap: '$800B' },
  { id: 'spacex', company: 'SpaceX', city: 'Hawthorne', country: 'USA', lat: 33.9207, lon: -118.3280, type: 'public' },
  { id: 'rivian', company: 'Rivian', city: 'Irvine', country: 'USA', lat: 33.6846, lon: -117.8265, type: 'public' },
  { id: 'lucid', company: 'Lucid Motors', city: 'Newark', country: 'USA', lat: 37.5174, lon: -122.0479, type: 'public' },

  // ============ EUROPE ============
  // UK
  { id: 'arm', company: 'ARM', city: 'Cambridge', country: 'UK', lat: 52.2053, lon: 0.1218, type: 'public', marketCap: '$120B' },
  { id: 'revolut', company: 'Revolut', city: 'London', country: 'UK', lat: 51.5154, lon: -0.1410, type: 'unicorn' },
  { id: 'wise', company: 'Wise', city: 'London', country: 'UK', lat: 51.5174, lon: -0.0870, type: 'public' },
  { id: 'monzo', company: 'Monzo', city: 'London', country: 'UK', lat: 51.5186, lon: -0.0844, type: 'unicorn' },
  { id: 'checkout', company: 'Checkout.com', city: 'London', country: 'UK', lat: 51.5118, lon: -0.0825, type: 'unicorn' },

  // Germany
  { id: 'sap', company: 'SAP', city: 'Walldorf', country: 'Germany', lat: 49.3064, lon: 8.6498, type: 'public', marketCap: '$200B' },
  { id: 'n26', company: 'N26', city: 'Berlin', country: 'Germany', lat: 52.5200, lon: 13.4050, type: 'unicorn' },
  { id: 'zalando', company: 'Zalando', city: 'Berlin', country: 'Germany', lat: 52.5067, lon: 13.3244, type: 'public' },
  { id: 'delivery-hero', company: 'Delivery Hero', city: 'Berlin', country: 'Germany', lat: 52.5038, lon: 13.4432, type: 'public' },
  { id: 'jumia', company: 'Jumia', city: 'Berlin', country: 'Germany', lat: 52.5200, lon: 13.4050, type: 'public' },
  { id: 'celonis', company: 'Celonis', city: 'Munich', country: 'Germany', lat: 48.1351, lon: 11.5820, type: 'unicorn' },
  { id: 'personio', company: 'Personio', city: 'Munich', country: 'Germany', lat: 48.1372, lon: 11.5754, type: 'unicorn' },

  // Netherlands
  { id: 'asml', company: 'ASML', city: 'Veldhoven', country: 'Netherlands', lat: 51.4200, lon: 5.4000, type: 'public', marketCap: '$300B' },
  { id: 'adyen', company: 'Adyen', city: 'Amsterdam', country: 'Netherlands', lat: 52.3547, lon: 4.8945, type: 'public' },
  { id: 'booking', company: 'Booking.com', city: 'Amsterdam', country: 'Netherlands', lat: 52.3592, lon: 4.9038, type: 'public' },
  { id: 'messagebird', company: 'MessageBird', city: 'Amsterdam', country: 'Netherlands', lat: 52.3653, lon: 4.8929, type: 'unicorn' },
  { id: 'mollie', company: 'Mollie', city: 'Amsterdam', country: 'Netherlands', lat: 52.3508, lon: 4.9039, type: 'unicorn' },

  // Sweden
  { id: 'spotify', company: 'Spotify', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, type: 'public' },
  { id: 'klarna', company: 'Klarna', city: 'Stockholm', country: 'Sweden', lat: 59.3366, lon: 18.0717, type: 'public' },
  { id: 'king', company: 'King', city: 'Stockholm', country: 'Sweden', lat: 59.3342, lon: 18.0544, type: 'public' },

  // France
  { id: 'dassault', company: 'Dassault Systèmes', city: 'Vélizy', country: 'France', lat: 48.7845, lon: 2.1896, type: 'public' },
  { id: 'criteo', company: 'Criteo', city: 'Paris', country: 'France', lat: 48.8688, lon: 2.3490, type: 'public' },
  { id: 'ubisoft', company: 'Ubisoft', city: 'Montreuil', country: 'France', lat: 48.8622, lon: 2.4432, type: 'public' },
  { id: 'blablacar', company: 'BlaBlaCar', city: 'Paris', country: 'France', lat: 48.8703, lon: 2.3540, type: 'unicorn' },
  { id: 'doctolib', company: 'Doctolib', city: 'Paris', country: 'France', lat: 48.8764, lon: 2.3576, type: 'unicorn' },
  { id: 'mistral', company: 'Mistral AI', city: 'Paris', country: 'France', lat: 48.8716, lon: 2.3427, type: 'unicorn' },

  // Ireland
  { id: 'stripe-eu', company: 'Stripe EU', city: 'Dublin', country: 'Ireland', lat: 53.3382, lon: -6.2591, type: 'unicorn' },
  { id: 'intercom', company: 'Intercom', city: 'Dublin', country: 'Ireland', lat: 53.3433, lon: -6.2605, type: 'unicorn' },
  { id: 'apple-emea', company: 'Apple EMEA HQ', city: 'Cork', country: 'Ireland', lat: 51.9077, lon: -8.4753, type: 'faang' },
  { id: 'google-emea', company: 'Google EMEA HQ', city: 'Dublin', country: 'Ireland', lat: 53.3438, lon: -6.2302, type: 'faang' },
  { id: 'meta-emea', company: 'Meta EMEA HQ', city: 'Dublin', country: 'Ireland', lat: 53.3450, lon: -6.2290, type: 'faang' },
  { id: 'microsoft-emea', company: 'Microsoft EMEA HQ', city: 'Dublin', country: 'Ireland', lat: 53.3410, lon: -6.2360, type: 'public' },
  { id: 'salesforce-emea', company: 'Salesforce EMEA HQ', city: 'Dublin', country: 'Ireland', lat: 53.3430, lon: -6.2330, type: 'public' },
  
  // Finland
  { id: 'nokia', company: 'Nokia', city: 'Espoo', country: 'Finland', lat: 60.1756, lon: 24.8272, type: 'public' },

  // Estonia
  { id: 'bolt', company: 'Bolt', city: 'Tallinn', country: 'Estonia', lat: 59.4370, lon: 24.7536, type: 'unicorn' },
  { id: 'wise-ee', company: 'Wise HQ', city: 'Tallinn', country: 'Estonia', lat: 59.4388, lon: 24.7545, type: 'public' },

  // Switzerland
  { id: 'google-zurich', company: 'Google Zurich', city: 'Zurich', country: 'Switzerland', lat: 47.3667, lon: 8.5247, type: 'faang' },

  // ============ MENA - UAE ============
  { id: 'noon', company: 'Noon', city: 'Dubai', country: 'UAE', lat: 25.1120, lon: 55.1380, type: 'unicorn' },
  { id: 'talabat', company: 'Talabat', city: 'Dubai', country: 'UAE', lat: 25.0972, lon: 55.1611, type: 'public' },
  { id: 'g42', company: 'G42', city: 'Abu Dhabi', country: 'UAE', lat: 24.4669, lon: 54.3659, type: 'unicorn' },
  { id: 'presight', company: 'Presight.ai', city: 'Abu Dhabi', country: 'UAE', lat: 24.4539, lon: 54.3773, type: 'unicorn', marketCap: '$4.8B' },
  { id: 'dubizzle', company: 'Dubizzle Group', city: 'Dubai', country: 'UAE', lat: 25.1152, lon: 55.1375, type: 'unicorn', marketCap: '$1B' },
  { id: 'kitopi', company: 'Kitopi', city: 'Dubai', country: 'UAE', lat: 25.0773, lon: 55.1409, type: 'unicorn', marketCap: '$1.6B' },
  { id: 'property-finder', company: 'Property Finder', city: 'Dubai', country: 'UAE', lat: 25.0850, lon: 55.1500, type: 'unicorn', marketCap: '$2B' },
  { id: 'xpanceo', company: 'XPANCEO', city: 'Dubai', country: 'UAE', lat: 25.0900, lon: 55.1550, type: 'unicorn', marketCap: '$1.4B' },
  { id: 'alef-edu', company: 'Alef Education', city: 'Abu Dhabi', country: 'UAE', lat: 24.4700, lon: 54.3600, type: 'unicorn', marketCap: '$1.9B' },
  { id: 'swvl', company: 'Swvl', city: 'Dubai', country: 'UAE', lat: 25.0657, lon: 55.1713, type: 'public' },
  { id: 'aramex', company: 'Aramex', city: 'Dubai', country: 'UAE', lat: 25.0717, lon: 55.1335, type: 'public' },
  { id: 'etisalat', company: 'e&', city: 'Abu Dhabi', country: 'UAE', lat: 24.4872, lon: 54.3563, type: 'public' },
  { id: 'anghami', company: 'Anghami', city: 'Abu Dhabi', country: 'UAE', lat: 24.4600, lon: 54.3700, type: 'public' },
  { id: 'mashreq', company: 'Mashreq Neo', city: 'Dubai', country: 'UAE', lat: 25.2614, lon: 55.2977, type: 'public' },

  // MENA - Saudi Arabia
  { id: 'tabby', company: 'Tabby', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7200, lon: 46.6900, type: 'unicorn', marketCap: '$3.3B' },
  { id: 'tamara', company: 'Tamara', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7136, lon: 46.6753, type: 'unicorn', marketCap: '$1B' },
  { id: 'ninja', company: 'Ninja', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7250, lon: 46.7000, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'stc', company: 'STC', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.6877, lon: 46.6850, type: 'public' },
  { id: 'stc-pay', company: 'stc pay', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7001, lon: 46.6753, type: 'unicorn', marketCap: '$1.3B' },
  { id: 'jahez', company: 'Jahez', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7070, lon: 46.6890, type: 'public' },
  { id: 'leejam', company: 'Leejam Sports', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7003, lon: 46.6859, type: 'public' },

  // MENA - Egypt
  { id: 'halan', company: 'MNT-Halan', city: 'Cairo', country: 'Egypt', lat: 30.0444, lon: 31.2357, type: 'unicorn', marketCap: '$1B' },
  { id: 'fawry', company: 'Fawry', city: 'Cairo', country: 'Egypt', lat: 30.0500, lon: 31.2333, type: 'public' },

  // MENA - Other
  { id: 'zain', company: 'Zain', city: 'Kuwait City', country: 'Kuwait', lat: 29.3759, lon: 47.9774, type: 'public' },

  // ============ CHINA ============
  { id: 'tencent', company: 'Tencent', city: 'Shenzhen', country: 'China', lat: 22.5333, lon: 114.1333, type: 'public', marketCap: '$400B' },
  { id: 'alibaba', company: 'Alibaba', city: 'Hangzhou', country: 'China', lat: 30.2741, lon: 120.1551, type: 'public', marketCap: '$200B' },
  { id: 'bytedance', company: 'ByteDance', city: 'Beijing', country: 'China', lat: 39.9876, lon: 116.4841, type: 'unicorn' },
  { id: 'baidu', company: 'Baidu', city: 'Beijing', country: 'China', lat: 40.0564, lon: 116.3053, type: 'public' },
  { id: 'jd', company: 'JD.com', city: 'Beijing', country: 'China', lat: 39.9792, lon: 116.4929, type: 'public' },
  { id: 'xiaomi', company: 'Xiaomi', city: 'Beijing', country: 'China', lat: 40.0010, lon: 116.3062, type: 'public' },
  { id: 'huawei', company: 'Huawei', city: 'Shenzhen', country: 'China', lat: 22.7240, lon: 114.1181, type: 'public' },
  { id: 'dji', company: 'DJI', city: 'Shenzhen', country: 'China', lat: 22.5388, lon: 113.9461, type: 'unicorn' },
  { id: 'meituan', company: 'Meituan', city: 'Beijing', country: 'China', lat: 39.9564, lon: 116.4274, type: 'public' },
  { id: 'pinduoduo', company: 'PDD Holdings', city: 'Shanghai', country: 'China', lat: 31.2304, lon: 121.4737, type: 'public', marketCap: '$180B' },
  { id: 'netease', company: 'NetEase', city: 'Hangzhou', country: 'China', lat: 30.2900, lon: 120.1616, type: 'public' },
  { id: 'bilibili', company: 'Bilibili', city: 'Shanghai', country: 'China', lat: 31.2400, lon: 121.4850, type: 'public' },
  { id: 'nio', company: 'NIO', city: 'Shanghai', country: 'China', lat: 31.2231, lon: 121.4697, type: 'public' },
  { id: 'xpeng', company: 'XPeng', city: 'Guangzhou', country: 'China', lat: 23.1291, lon: 113.2644, type: 'public' },
  { id: 'byd', company: 'BYD', city: 'Shenzhen', country: 'China', lat: 22.6506, lon: 114.0572, type: 'public' },
  { id: 'didi', company: 'DiDi', city: 'Beijing', country: 'China', lat: 39.9847, lon: 116.3074, type: 'public' },
  { id: 'sensetime', company: 'SenseTime', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, type: 'public' },
  { id: 'kuaishou', company: 'Kuaishou', city: 'Beijing', country: 'China', lat: 40.0000, lon: 116.4167, type: 'public' },
  { id: 'ant-group', company: 'Ant Group', city: 'Hangzhou', country: 'China', lat: 30.2593, lon: 120.2193, type: 'unicorn' },
  { id: 'midea', company: 'Midea', city: 'Foshan', country: 'China', lat: 23.0218, lon: 113.1214, type: 'public' },

  // ============ INDIA ============
  // Bangalore Unicorns
  { id: 'swiggy', company: 'Swiggy', city: 'Bangalore', country: 'India', lat: 12.9279, lon: 77.6271, type: 'public' },
  { id: 'razorpay', company: 'Razorpay', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn', marketCap: '$7.5B' },
  { id: 'phonepe', company: 'PhonePe', city: 'Bangalore', country: 'India', lat: 12.9641, lon: 77.5967, type: 'unicorn', marketCap: '$12B' },
  { id: 'meesho', company: 'Meesho', city: 'Bangalore', country: 'India', lat: 12.9616, lon: 77.6387, type: 'public' },
  { id: 'cred', company: 'CRED', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.6412, type: 'unicorn' },
  { id: 'ather', company: 'Ather Energy', city: 'Bangalore', country: 'India', lat: 12.9352, lon: 77.6100, type: 'public' },
  { id: 'zerodha', company: 'Zerodha', city: 'Bangalore', country: 'India', lat: 12.9784, lon: 77.6408, type: 'unicorn', marketCap: '$2B' },
  { id: 'infosys', company: 'Infosys', city: 'Bangalore', country: 'India', lat: 12.8399, lon: 77.6770, type: 'public' },
  { id: 'wipro', company: 'Wipro', city: 'Bangalore', country: 'India', lat: 12.9259, lon: 77.6229, type: 'public' },
  { id: 'urban-company', company: 'Urban Company', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'public' },
  { id: 'quikr', company: 'Quikr', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'netradyne', company: 'Netradyne', city: 'Bangalore', country: 'India', lat: 12.9783, lon: 77.6408, type: 'unicorn' },
  { id: 'porter-in', company: 'Porter', city: 'Bangalore', country: 'India', lat: 12.9547, lon: 77.6205, type: 'unicorn' },
  { id: 'perfios', company: 'Perfios', city: 'Bangalore', country: 'India', lat: 12.9294, lon: 77.6869, type: 'unicorn', marketCap: '$2.57B' },
  { id: 'juspay', company: 'Juspay', city: 'Bangalore', country: 'India', lat: 12.9778, lon: 77.5908, type: 'unicorn' },
  { id: 'krutrim', company: 'Krutrim', city: 'Bangalore', country: 'India', lat: 12.9698, lon: 77.7500, type: 'unicorn' },

  // Mumbai & Gurgaon Unicorns
  { id: 'zomato', company: 'Eternal (Zomato)', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'public' },
  { id: 'ola', company: 'Ola', city: 'Bangalore', country: 'India', lat: 12.9352, lon: 77.6245, type: 'unicorn' },
  { id: 'paytm', company: 'Paytm', city: 'Noida', country: 'India', lat: 28.5355, lon: 77.3910, type: 'public' },
  { id: 'policybazaar', company: 'PolicyBazaar', city: 'Gurgaon', country: 'India', lat: 28.4231, lon: 77.0453, type: 'public' },
  { id: 'nykaa', company: 'Nykaa', city: 'Mumbai', country: 'India', lat: 19.0760, lon: 72.8777, type: 'public' },
  { id: 'coindcx', company: 'CoinDCX', city: 'Mumbai', country: 'India', lat: 19.0748, lon: 72.8856, type: 'unicorn' },
  { id: 'lenskart', company: 'Lenskart', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'public' },
  { id: 'dream11', company: 'Dream11', city: 'Mumbai', country: 'India', lat: 19.0760, lon: 72.8777, type: 'unicorn' },
  { id: 'oyo', company: 'OYO', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'unicorn' },
  { id: 'freshworks', company: 'Freshworks', city: 'Chennai', country: 'India', lat: 13.0827, lon: 80.2707, type: 'public' },
  { id: 'moneyview', company: 'Money View', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'delhivery', company: 'Delhivery', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'public' },
  { id: 'groww', company: 'Groww', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'cars24', company: 'Cars24', city: 'Gurgaon', country: 'India', lat: 28.4595, lon: 77.0266, type: 'unicorn' },
  { id: 'vedantu', company: 'Vedantu', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'unacademy', company: 'Unacademy', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'slice', company: 'Slice', city: 'Bangalore', country: 'India', lat: 12.9352, lon: 77.6245, type: 'unicorn' },
  { id: 'sharechat', company: 'ShareChat', city: 'Bangalore', country: 'India', lat: 12.9716, lon: 77.5946, type: 'unicorn' },
  { id: 'drools', company: 'Drools', city: 'Bangalore', country: 'India', lat: 12.9553, lon: 77.6344, type: 'unicorn' },

  // ============ SOUTH EAST ASIA - Singapore ============
  { id: 'grab', company: 'Grab', city: 'Singapore', country: 'Singapore', lat: 1.3080, lon: 103.8545, type: 'public' },
  { id: 'sea', company: 'Sea Limited', city: 'Singapore', country: 'Singapore', lat: 1.2966, lon: 103.8560, type: 'public' },
  { id: 'razer', company: 'Razer', city: 'Singapore', country: 'Singapore', lat: 1.2936, lon: 103.8547, type: 'public' },
  { id: 'propertyguru', company: 'PropertyGuru', city: 'Singapore', country: 'Singapore', lat: 1.2823, lon: 103.8500, type: 'public' },
  { id: 'ninja-van', company: 'Ninja Van', city: 'Singapore', country: 'Singapore', lat: 1.2870, lon: 103.8490, type: 'unicorn', marketCap: '$2B' },
  { id: 'silicon-box', company: 'Silicon Box', city: 'Singapore', country: 'Singapore', lat: 1.2973, lon: 103.8515, type: 'unicorn' },
  { id: 'xendit', company: 'Xendit', city: 'Singapore', country: 'Singapore', lat: 1.2966, lon: 103.8560, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'moglix', company: 'Moglix', city: 'Singapore', country: 'Singapore', lat: 1.3080, lon: 103.8545, type: 'unicorn', marketCap: '$3B' },
  { id: 'trax', company: 'Trax', city: 'Singapore', country: 'Singapore', lat: 1.2789, lon: 103.8536, type: 'unicorn' },
  { id: 'patsnap', company: 'PatSnap', city: 'Singapore', country: 'Singapore', lat: 1.2936, lon: 103.8547, type: 'unicorn' },
  { id: 'carro', company: 'Carro', city: 'Singapore', country: 'Singapore', lat: 1.2823, lon: 103.8500, type: 'unicorn' },

  // South East Asia - Indonesia
  { id: 'goto', company: 'GoTo', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, type: 'public' },
  { id: 'bukalapak', company: 'Bukalapak', city: 'Jakarta', country: 'Indonesia', lat: -6.2146, lon: 106.8451, type: 'public' },
  { id: 'traveloka', company: 'Traveloka', city: 'Jakarta', country: 'Indonesia', lat: -6.2250, lon: 106.8100, type: 'unicorn' },
  { id: 'jt-express', company: 'J&T Express', city: 'Jakarta', country: 'Indonesia', lat: -6.2297, lon: 106.8295, type: 'public', marketCap: '$20B' },
  { id: 'kopi-kenangan', company: 'Kopi Kenangan', city: 'Jakarta', country: 'Indonesia', lat: -6.2146, lon: 106.8451, type: 'unicorn' },
  { id: 'blibli', company: 'Blibli', city: 'Jakarta', country: 'Indonesia', lat: -6.2250, lon: 106.8100, type: 'public' },
  { id: 'akulaku', company: 'Akulaku', city: 'Jakarta', country: 'Indonesia', lat: -6.1944, lon: 106.8229, type: 'unicorn' },
  { id: 'kredivo', company: 'Kredivo', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, type: 'unicorn' },

  // South East Asia - Vietnam, Thailand, Philippines
  { id: 'vng', company: 'VNG Corporation', city: 'Ho Chi Minh City', country: 'Vietnam', lat: 10.7769, lon: 106.7009, type: 'unicorn' },
  { id: 'momo-vn', company: 'MoMo', city: 'Ho Chi Minh City', country: 'Vietnam', lat: 10.7800, lon: 106.6958, type: 'unicorn' },
  { id: 'vnpay', company: 'VNPay', city: 'Hanoi', country: 'Vietnam', lat: 21.0285, lon: 105.8542, type: 'unicorn' },
  { id: 'sky-mavis', company: 'Sky Mavis', city: 'Ho Chi Minh City', country: 'Vietnam', lat: 10.7620, lon: 106.6602, type: 'unicorn' },
  { id: 'flash-express', company: 'Flash Express', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, type: 'unicorn' },
  { id: 'ascend-money', company: 'Ascend Money', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, type: 'unicorn' },
  { id: 'mynt', company: 'Mynt (GCash)', city: 'Taguig', country: 'Philippines', lat: 14.5176, lon: 121.0509, type: 'unicorn' },
  { id: 'voyager', company: 'Voyager Innovations', city: 'Taguig', country: 'Philippines', lat: 14.5547, lon: 121.0244, type: 'unicorn' },

  // ============ NORTH ASIA ============
  // Japan
  { id: 'sony', company: 'Sony', city: 'Tokyo', country: 'Japan', lat: 35.6192, lon: 139.7500, type: 'public' },
  { id: 'softbank', company: 'SoftBank', city: 'Tokyo', country: 'Japan', lat: 35.6558, lon: 139.7513, type: 'public' },
  { id: 'rakuten', company: 'Rakuten', city: 'Tokyo', country: 'Japan', lat: 35.6269, lon: 139.7255, type: 'public' },
  { id: 'nintendo', company: 'Nintendo', city: 'Kyoto', country: 'Japan', lat: 34.9696, lon: 135.7557, type: 'public' },
  { id: 'mercari', company: 'Mercari', city: 'Tokyo', country: 'Japan', lat: 35.6591, lon: 139.7007, type: 'public' },

  // South Korea
  { id: 'samsung', company: 'Samsung', city: 'Seoul', country: 'South Korea', lat: 37.5284, lon: 127.0366, type: 'public', marketCap: '$350B' },
  { id: 'sk-hynix', company: 'SK Hynix', city: 'Icheon', country: 'South Korea', lat: 37.2792, lon: 127.4349, type: 'public' },
  { id: 'lg-electronics', company: 'LG Electronics', city: 'Seoul', country: 'South Korea', lat: 37.5014, lon: 126.9392, type: 'public' },
  { id: 'naver', company: 'Naver', city: 'Seongnam', country: 'South Korea', lat: 37.3595, lon: 127.1054, type: 'public' },
  { id: 'kakao', company: 'Kakao', city: 'Jeju', country: 'South Korea', lat: 33.4507, lon: 126.5703, type: 'public' },
  { id: 'coupang', company: 'Coupang', city: 'Seoul', country: 'South Korea', lat: 37.5015, lon: 127.0413, type: 'public' },

  // Taiwan
  { id: 'tsmc', company: 'TSMC', city: 'Hsinchu', country: 'Taiwan', lat: 24.7736, lon: 120.9974, type: 'public', marketCap: '$600B' },
  { id: 'foxconn', company: 'Foxconn', city: 'New Taipei', country: 'Taiwan', lat: 25.0459, lon: 121.4652, type: 'public' },
  { id: 'mediatek', company: 'MediaTek', city: 'Hsinchu', country: 'Taiwan', lat: 24.7831, lon: 120.9897, type: 'public' },

  // ============ AUSTRALIA ============
  { id: 'atlassian', company: 'Atlassian', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, type: 'public' },
  { id: 'canva', company: 'Canva', city: 'Sydney', country: 'Australia', lat: -33.8651, lon: 151.2099, type: 'unicorn' },
  { id: 'safetyculture', company: 'SafetyCulture', city: 'Sydney', country: 'Australia', lat: -33.8523, lon: 151.2108, type: 'unicorn' },
  { id: 'culture-amp', company: 'Culture Amp', city: 'Melbourne', country: 'Australia', lat: -37.8166, lon: 144.9640, type: 'unicorn' },
  { id: 'airwallex', company: 'Airwallex', city: 'Melbourne', country: 'Australia', lat: -37.8175, lon: 144.9679, type: 'unicorn' },

  // ============ CANADA ============
  { id: 'shopify', company: 'Shopify', city: 'Ottawa', country: 'Canada', lat: 45.4215, lon: -75.6972, type: 'public' },
  { id: 'opentext', company: 'OpenText', city: 'Waterloo', country: 'Canada', lat: 43.4643, lon: -80.5204, type: 'public' },
  { id: 'lightspeed', company: 'Lightspeed', city: 'Montreal', country: 'Canada', lat: 45.5017, lon: -73.5673, type: 'public' },
  { id: 'clio', company: 'Clio', city: 'Burnaby', country: 'Canada', lat: 49.2488, lon: -122.9805, type: 'unicorn' },
  { id: 'hootsuite', company: 'Hootsuite', city: 'Vancouver', country: 'Canada', lat: 49.2827, lon: -123.1207, type: 'unicorn' },

  // ============ LATIN AMERICA - Brazil ============
  { id: 'nubank', company: 'Nubank', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'public', marketCap: '$45B' },
  { id: 'quintoandar', company: 'QuintoAndar', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'unicorn', marketCap: '$5.1B' },
  { id: 'creditas', company: 'Creditas', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn', marketCap: '$4.8B' },
  { id: 'c6bank', company: 'C6 Bank', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },
  { id: 'pagseguro', company: 'PagSeguro', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'public' },
  { id: 'stone', company: 'Stone', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'public' },
  { id: 'ebanx', company: 'EBANX', city: 'Curitiba', country: 'Brazil', lat: -25.4284, lon: -49.2733, type: 'unicorn' },
  { id: 'vtex', company: 'VTEX', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'public' },
  { id: 'loft', company: 'Loft', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },
  { id: 'gympass', company: 'Gympass', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'unicorn' },
  { id: 'loggi', company: 'Loggi', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },
  { id: 'neon', company: 'Neon', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'unicorn' },
  { id: 'hotmart', company: 'Hotmart', city: 'Belo Horizonte', country: 'Brazil', lat: -19.9167, lon: -43.9345, type: 'unicorn' },
  { id: 'madeiramadeira', company: 'MadeiraMadeira', city: 'Curitiba', country: 'Brazil', lat: -25.4284, lon: -49.2733, type: 'unicorn' },
  { id: 'cloudwalk', company: 'CloudWalk', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },
  { id: 'qitech', company: 'QI Tech', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'unicorn' },
  { id: 'tractian', company: 'Tractian', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },
  { id: 'mottu', company: 'Mottu', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, type: 'unicorn' },
  { id: 'starkbank', company: 'Stark Bank', city: 'São Paulo', country: 'Brazil', lat: -23.5629, lon: -46.6544, type: 'unicorn' },

  // Latin America - Mexico
  { id: 'kavak', company: 'Kavak', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn' },
  { id: 'clip', company: 'Clip', city: 'Mexico City', country: 'Mexico', lat: 19.4285, lon: -99.1277, type: 'unicorn', marketCap: '$2B' },
  { id: 'bitso', company: 'Bitso', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn', marketCap: '$2.2B' },
  { id: 'konfio', company: 'Konfío', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn' },
  { id: 'kueski', company: 'Kueski', city: 'Guadalajara', country: 'Mexico', lat: 20.6597, lon: -103.3496, type: 'unicorn' },
  { id: 'clara', company: 'Clara', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn' },
  { id: 'stori', company: 'Stori', city: 'Mexico City', country: 'Mexico', lat: 19.4285, lon: -99.1277, type: 'unicorn' },
  { id: 'incode', company: 'Incode', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn' },

  // Latin America - Argentina & Colombia
  { id: 'mercadolibre', company: 'MercadoLibre', city: 'Montevideo', country: 'Uruguay', lat: -34.9011, lon: -56.1645, type: 'public', marketCap: '$80B' },
  { id: 'uala', company: 'Ualá', city: 'Buenos Aires', country: 'Argentina', lat: -34.6037, lon: -58.3816, type: 'unicorn', marketCap: '$2.8B' },
  { id: 'pomelo', company: 'Pomelo', city: 'Buenos Aires', country: 'Argentina', lat: -34.6037, lon: -58.3816, type: 'unicorn' },
  { id: 'tiendanube', company: 'Tiendanube', city: 'Buenos Aires', country: 'Argentina', lat: -34.5867, lon: -58.4264, type: 'unicorn' },
  { id: 'rappi', company: 'Rappi', city: 'Bogotá', country: 'Colombia', lat: 4.6097, lon: -74.0817, type: 'unicorn' },
  { id: 'addi', company: 'Addi', city: 'Bogotá', country: 'Colombia', lat: 4.6097, lon: -74.0817, type: 'unicorn' },
  { id: 'frubana', company: 'Frubana', city: 'Bogotá', country: 'Colombia', lat: 4.6097, lon: -74.0817, type: 'unicorn' },

  // ============ AFRICA ============
  { id: 'flutterwave', company: 'Flutterwave', city: 'Lagos', country: 'Nigeria', lat: 6.4541, lon: 3.3947, type: 'unicorn' },
  { id: 'interswitch', company: 'Interswitch', city: 'Lagos', country: 'Nigeria', lat: 6.4281, lon: 3.4219, type: 'unicorn' },
  { id: 'opay', company: 'OPay', city: 'Lagos', country: 'Nigeria', lat: 6.4474, lon: 3.4700, type: 'unicorn' },
  { id: 'moniepoint', company: 'Moniepoint', city: 'Lagos', country: 'Nigeria', lat: 6.4400, lon: 3.4100, type: 'unicorn' },
  { id: 'wave', company: 'Wave', city: 'Dakar', country: 'Senegal', lat: 14.7167, lon: -17.4677, type: 'unicorn' },
  { id: 'mtn', company: 'MTN', city: 'Johannesburg', country: 'South Africa', lat: -26.1076, lon: 28.0567, type: 'public' },
  { id: 'safaricom', company: 'Safaricom', city: 'Nairobi', country: 'Kenya', lat: -1.2864, lon: 36.8172, type: 'public' },
  { id: 'naspers', company: 'Naspers', city: 'Cape Town', country: 'South Africa', lat: -33.918, lon: 18.425, type: 'public', marketCap: '$27B' },
  { id: 'vodacom', company: 'Vodacom', city: 'Midrand', country: 'South Africa', lat: -25.996, lon: 28.128, type: 'public', marketCap: '$20B' },
  { id: 'telkom-sa', company: 'Telkom', city: 'Centurion', country: 'South Africa', lat: -25.8603, lon: 28.1894, type: 'public', marketCap: '$2B' },
  { id: 'datatec', company: 'Datatec', city: 'Johannesburg', country: 'South Africa', lat: -26.1036, lon: 28.0583, type: 'public' },
  { id: 'mtn-nigeria', company: 'MTN Nigeria', city: 'Lagos', country: 'Nigeria', lat: 6.444, lon: 3.429, type: 'public' },
  { id: 'mtn-ghana', company: 'MTN Ghana (Scancom)', city: 'Accra', country: 'Ghana', lat: 5.6037, lon: -0.187, type: 'public' },
  { id: 'mtn-uganda', company: 'MTN Uganda', city: 'Kampala', country: 'Uganda', lat: 0.3136, lon: 32.5811, type: 'public' },
  { id: 'telecom-egypt', company: 'Telecom Egypt', city: 'Giza', country: 'Egypt', lat: 30.0716, lon: 31.0193, type: 'public' },
  { id: 'e-finance', company: 'e-finance', city: 'Giza', country: 'Egypt', lat: 30.0716, lon: 31.0193, type: 'public' },
  { id: 'maroc-telecom', company: 'Maroc Telecom', city: 'Rabat', country: 'Morocco', lat: 33.9591, lon: -6.8686, type: 'public' },
  { id: 'sonatel', company: 'Sonatel', city: 'Dakar', country: 'Senegal', lat: 14.6928, lon: -17.4467, type: 'public' },
  { id: 'orange-ci', company: 'Orange Côte d\'Ivoire', city: 'Abidjan', country: 'Côte d\'Ivoire', lat: 5.3364, lon: -4.0267, type: 'public' },
  // ============ NORTH AMERICA (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: '1password', company: '1Password', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, type: 'unicorn', marketCap: '$6.8B' },
  { id: 'tenstorrent', company: 'Tenstorrent', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, type: 'unicorn', marketCap: '$6.2B' },
  { id: 'dapper-labs', company: 'Dapper Labs', city: 'Vancouver', country: 'Canada', lat: 49.2827, lon: -123.1207, type: 'unicorn', marketCap: '$7.6B' },
  { id: 'plata', company: 'Plata', city: 'Mexico City', country: 'Mexico', lat: 19.4326, lon: -99.1332, type: 'unicorn', marketCap: '$5B' },
  // ============ LATIN AMERICA & CARIBBEAN (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'notco', company: 'NotCo', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'betterfly', company: 'Betterfly', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, type: 'unicorn', marketCap: '$1B' },
  { id: 'habi', company: 'Habi', city: 'Bogotá', country: 'Colombia', lat: 4.711, lon: -74.0721, type: 'unicorn', marketCap: '$1B' },
  { id: 'kushki', company: 'Kushki', city: 'Quito', country: 'Ecuador', lat: -0.1807, lon: -78.4678, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'dlocal', company: 'dLocal', city: 'Montevideo', country: 'Uruguay', lat: -34.9011, lon: -56.1645, type: 'public', marketCap: '$3.49B' },
  // ============ EUROPE (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'bitpanda', company: 'Bitpanda', city: 'Vienna', country: 'Austria', lat: 48.2082, lon: 16.3738, type: 'unicorn', marketCap: '$4.11B' },
  { id: 'gostudent', company: 'GoStudent', city: 'Vienna', country: 'Austria', lat: 48.2082, lon: 16.3738, type: 'unicorn', marketCap: '$3.5B' },
  { id: 'collibra', company: 'Collibra', city: 'Brussels', country: 'Belgium', lat: 50.8503, lon: 4.3517, type: 'unicorn', marketCap: '$5.25B' },
  { id: 'kpler', company: 'Kpler', city: 'Brussels', country: 'Belgium', lat: 50.8503, lon: 4.3517, type: 'unicorn', marketCap: '$4B' },
  { id: 'odoo', company: 'Odoo', city: 'Louvain-la-Neuve', country: 'Belgium', lat: 50.6681, lon: 4.6118, type: 'unicorn', marketCap: '$8.13B' },
  { id: 'gdev', company: 'GDEV', city: 'Limassol', country: 'Cyprus', lat: 34.7071, lon: 33.0226, type: 'public', marketCap: '$0.12B' },
  { id: 'rohlik', company: 'Rohlik Group', city: 'Prague', country: 'Czech Republic', lat: 50.0755, lon: 14.4378, type: 'unicorn', marketCap: '$1.2B' },
  { id: 'lunar', company: 'Lunar', city: 'Aarhus', country: 'Denmark', lat: 56.1629, lon: 10.2039, type: 'unicorn', marketCap: '$2B' },
  { id: 'pleo', company: 'Pleo', city: 'Copenhagen', country: 'Denmark', lat: 55.6761, lon: 12.5683, type: 'unicorn', marketCap: '$4.7B' },
  { id: 'flatpay', company: 'Flatpay', city: 'Herlev', country: 'Denmark', lat: 55.7237, lon: 12.4393, type: 'unicorn', marketCap: '$1.74B' },
  { id: 'blackwall', company: 'Blackwall', city: 'Tallinn', country: 'Estonia', lat: 59.437, lon: 24.7536, type: 'unicorn', marketCap: '$2.2B' },
  { id: 'veriff', company: 'Veriff', city: 'Tallinn', country: 'Estonia', lat: 59.437, lon: 24.7536, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'relex', company: 'RELEX Solutions', city: 'Helsinki', country: 'Finland', lat: 60.1699, lon: 24.9384, type: 'unicorn', marketCap: '$5.7B' },
  { id: 'aiven', company: 'Aiven', city: 'Helsinki', country: 'Finland', lat: 60.1699, lon: 24.9384, type: 'unicorn', marketCap: '$3.21B' },
  { id: 'oura', company: 'Oura', city: 'Oulu', country: 'Finland', lat: 65.0121, lon: 25.4651, type: 'unicorn', marketCap: '$11B' },
  { id: 'alan', company: 'Alan', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, type: 'unicorn', marketCap: '$6.26B' },
  { id: 'trade-republic', company: 'Trade Republic', city: 'Berlin', country: 'Germany', lat: 52.52, lon: 13.405, type: 'unicorn', marketCap: '$14.65B' },
  { id: 'helsing', company: 'Helsing', city: 'Munich', country: 'Germany', lat: 48.1351, lon: 11.582, type: 'unicorn', marketCap: '$18B' },
  { id: 'viva-wallet', company: 'Viva Wallet', city: 'Athens', country: 'Greece', lat: 37.9838, lon: 23.7275, type: 'unicorn', marketCap: '$2.05B' },
  { id: 'ominimo', company: 'Ominimo', city: 'Budapest', country: 'Hungary', lat: 47.4979, lon: 19.0402, type: 'unicorn', marketCap: '$1.6B' },
  { id: 'siminn', company: 'Síminn', city: 'Reykjavik', country: 'Iceland', lat: 64.1466, lon: -21.9426, type: 'public', marketCap: '$0.22B' },
  { id: 'browserstack', company: 'BrowserStack', city: 'Dublin', country: 'Ireland', lat: 53.3498, lon: -6.2603, type: 'unicorn', marketCap: '$4B' },
  { id: 'wayflyer', company: 'Wayflyer', city: 'Dublin', country: 'Ireland', lat: 53.3498, lon: -6.2603, type: 'unicorn', marketCap: '$1.6B' },
  { id: 'pump', company: 'Pump', city: 'Limerick', country: 'Ireland', lat: 52.6638, lon: -8.6267, type: 'unicorn', marketCap: '$1.5B' },
  { id: 'scalapay', company: 'Scalapay', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, type: 'unicorn', marketCap: '$1B' },
  { id: 'satispay', company: 'Satispay', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, type: 'unicorn', marketCap: '$1B' },
  { id: 'vinted', company: 'Vinted', city: 'Vilnius', country: 'Lithuania', lat: 54.6872, lon: 25.2797, type: 'unicorn', marketCap: '$9.39B' },
  { id: 'oxylabs', company: 'Oxylabs', city: 'Vilnius', country: 'Lithuania', lat: 54.6872, lon: 25.2797, type: 'unicorn', marketCap: '$3.6B' },
  { id: 'ocsial', company: 'OCSiAl', city: 'Leudelange', country: 'Luxembourg', lat: 49.5906, lon: 6.0753, type: 'unicorn', marketCap: '$2B' },
  { id: 'mambu', company: 'Mambu', city: 'Amsterdam', country: 'Netherlands', lat: 52.3676, lon: 4.9041, type: 'unicorn', marketCap: '$5.5B' },
  { id: 'remarkable', company: 'reMarkable', city: 'Oslo', country: 'Norway', lat: 59.9139, lon: 10.7522, type: 'unicorn', marketCap: '$1B' },
  { id: 'gelato', company: 'Gelato', city: 'Oslo', country: 'Norway', lat: 59.9139, lon: 10.7522, type: 'unicorn', marketCap: '$1B' },
  { id: 'dune-analytics', company: 'Dune Analytics', city: 'Oslo', country: 'Norway', lat: 59.9139, lon: 10.7522, type: 'unicorn', marketCap: '$1B' },
  { id: 'allegro', company: 'Allegro', city: 'Poznań', country: 'Poland', lat: 52.4064, lon: 16.9252, type: 'public', marketCap: '$16.87B' },
  { id: 'feedzai', company: 'Feedzai', city: 'Coimbra', country: 'Portugal', lat: 40.2033, lon: -8.4103, type: 'unicorn', marketCap: '$2B' },
  { id: 'outsystems', company: 'OutSystems', city: 'Linda-a-Velha', country: 'Portugal', lat: 38.7155, lon: -9.242, type: 'unicorn', marketCap: '$4.3B' },
  { id: 'tekever', company: 'Tekever', city: 'Lisbon', country: 'Portugal', lat: 38.7223, lon: -9.1393, type: 'unicorn', marketCap: '$6.4B' },
  { id: 'mts', company: 'MTS (Mobile TeleSystems)', city: 'Moscow', country: 'Russia', lat: 55.7558, lon: 37.6173, type: 'public', marketCap: '$4.26B' },
  { id: 'space-labs', company: 'Space Labs', city: 'Ljubljana', country: 'Slovenia', lat: 46.0569, lon: 14.5058, type: 'unicorn', marketCap: '$1B' },
  { id: 'travelperk', company: 'TravelPerk', city: 'Barcelona', country: 'Spain', lat: 41.3874, lon: 2.1686, type: 'unicorn', marketCap: '$2.7B' },
  { id: 'factorial', company: 'Factorial', city: 'Barcelona', country: 'Spain', lat: 41.3874, lon: 2.1686, type: 'unicorn', marketCap: '$2.5B' },
  { id: 'multiverse-computing', company: 'Multiverse Computing', city: 'San Sebastián', country: 'Spain', lat: 43.3183, lon: -1.9812, type: 'unicorn', marketCap: '$2.27B' },
  { id: 'lovable', company: 'Lovable', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, type: 'unicorn', marketCap: '$13.3B' },
  { id: 'legora', company: 'Legora', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, type: 'unicorn', marketCap: '$8.8B' },
  { id: 'neko-health', company: 'Neko Health', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, type: 'unicorn', marketCap: '$7B' },
  { id: 'sonarsource', company: 'SonarSource', city: 'Geneva', country: 'Switzerland', lat: 46.2044, lon: 6.1432, type: 'unicorn', marketCap: '$4.7B' },
  { id: 'scandit', company: 'Scandit', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, type: 'unicorn', marketCap: '$1B' },
  { id: 'insider', company: 'Insider', city: 'Istanbul', country: 'Turkey', lat: 41.0082, lon: 28.9784, type: 'unicorn', marketCap: '$2B' },
  { id: 'hubx', company: 'HubX', city: 'Izmir', country: 'Turkey', lat: 38.4237, lon: 27.1428, type: 'unicorn', marketCap: '$1.3B' },
  { id: 'fluidstack', company: 'Fluidstack', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, type: 'unicorn', marketCap: '$18B' },
  // ============ MIDDLE EAST (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'batelco', company: 'Batelco (Beyon)', city: 'Manama', country: 'Bahrain', lat: 26.2285, lon: 50.586, type: 'public', marketCap: '$1.98B' },
  { id: 'starkware', company: 'StarkWare', city: 'Netanya', country: 'Israel', lat: 32.3215, lon: 34.8532, type: 'unicorn', marketCap: '$8B' },
  { id: 'drivenets', company: 'DriveNets', city: 'Ra\'anana', country: 'Israel', lat: 32.1848, lon: 34.8713, type: 'unicorn', marketCap: '$8.5B' },
  { id: 'wonderful', company: 'Wonderful', city: 'Tel Aviv', country: 'Israel', lat: 32.0853, lon: 34.7818, type: 'unicorn', marketCap: '$5B' },
  { id: 'omantel', company: 'Omantel', city: 'Muscat', country: 'Oman', lat: 23.588, lon: 58.3829, type: 'public', marketCap: '$2.57B' },
  { id: 'ooredoo-qatar', company: 'Ooredoo Qatar', city: 'Doha', country: 'Qatar', lat: 25.2854, lon: 51.531, type: 'public', marketCap: '$11.87B' },
  { id: 'barq', company: 'Barq', city: 'Riyadh', country: 'Saudi Arabia', lat: 24.7136, lon: 46.6753, type: 'unicorn', marketCap: '$1.9B' },
  // ============ AFRICA (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'moove', company: 'Moove', city: 'Dubai', country: 'UAE', lat: 25.2048, lon: 55.2708, type: 'unicorn', marketCap: '$2.1B' },
  // ============ ASIA (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'yuanfudao', company: 'Yuanfudao', city: 'Beijing', country: 'China', lat: 39.9042, lon: 116.4074, type: 'unicorn', marketCap: '$15.5B' },
  { id: 'welab', company: 'WeLab', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, type: 'unicorn', marketCap: '$1B' },
  { id: 'xiaohongshu', company: 'Xiaohongshu (RedNote)', city: 'Shanghai', country: 'China', lat: 31.2304, lon: 121.4737, type: 'unicorn', marketCap: '$17B' },
  { id: 'ajaib', company: 'Ajaib', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, type: 'unicorn', marketCap: '$1.3B' },
  { id: 'sakana-ai', company: 'Sakana AI', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, type: 'unicorn', marketCap: '$2.64B' },
  { id: 'smartnews', company: 'SmartNews', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, type: 'unicorn', marketCap: '$2B' },
  { id: 'preferred-networks', company: 'Preferred Networks', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, type: 'unicorn', marketCap: '$2B' },
  { id: 'kaspi', company: 'Kaspi.kz', city: 'Almaty', country: 'Kazakhstan', lat: 43.2389, lon: 76.8897, type: 'public', marketCap: '$17.47B' },
  { id: 'carsome', company: 'Carsome', city: 'Petaling Jaya', country: 'Malaysia', lat: 3.1073, lon: 101.6067, type: 'unicorn', marketCap: '$1.7B' },
  { id: 'hyalroute', company: 'HyalRoute', city: 'Singapore', country: 'Singapore', lat: 1.3521, lon: 103.8198, type: 'unicorn', marketCap: '$3.5B' },
  { id: 'sharpa', company: 'Sharpa', city: 'Singapore', country: 'Singapore', lat: 1.3521, lon: 103.8198, type: 'unicorn', marketCap: '$3.3B' },
  { id: 'toss', company: 'Toss (Viva Republica)', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, type: 'unicorn', marketCap: '$7B' },
  { id: 'kurly', company: 'Kurly', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, type: 'unicorn', marketCap: '$3.3B' },
  { id: 'tridge', company: 'Tridge', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, type: 'unicorn', marketCap: '$2.7B' },
  { id: 'opn', company: 'Opn', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, type: 'unicorn', marketCap: '$1B' },
  { id: 'uzum', company: 'Uzum', city: 'Tashkent', country: 'Uzbekistan', lat: 41.2995, lon: 69.2401, type: 'unicorn', marketCap: '$2.43B' },
  // ============ OCEANIA (CB Insights unicorn list (Dec 2026), top three per country; largest listed tech company where a hub country had none) ============
  { id: 'firmus', company: 'Firmus', city: 'St Leonards', country: 'Australia', lat: -33.8233, lon: 151.1946, type: 'unicorn', marketCap: '$10.5B' },
  { id: 'immutable', company: 'Immutable', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, type: 'unicorn', marketCap: '$2.5B' },
  { id: 'halter', company: 'Halter', city: 'Auckland', country: 'New Zealand', lat: -36.8485, lon: 174.7633, type: 'unicorn', marketCap: '$1B' },
];

export const CLOUD_REGIONS: CloudRegion[] = [
  // AWS Major Regions
  { id: 'aws-us-east-1', provider: 'aws', name: 'US East (N. Virginia)', city: 'Ashburn', country: 'USA', lat: 39.0438, lon: -77.4874, zones: 6 },
  { id: 'aws-us-west-2', provider: 'aws', name: 'US West (Oregon)', city: 'Boardman', country: 'USA', lat: 45.8399, lon: -119.7006, zones: 4 },
  { id: 'aws-eu-west-1', provider: 'aws', name: 'Europe (Ireland)', city: 'Dublin', country: 'Ireland', lat: 53.3498, lon: -6.2603, zones: 3 },
  { id: 'aws-eu-central-1', provider: 'aws', name: 'Europe (Frankfurt)', city: 'Frankfurt', country: 'Germany', lat: 50.1109, lon: 8.6821, zones: 3 },
  { id: 'aws-ap-northeast-1', provider: 'aws', name: 'Asia Pacific (Tokyo)', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, zones: 4 },
  { id: 'aws-ap-southeast-1', provider: 'aws', name: 'Asia Pacific (Singapore)', city: 'Singapore', country: 'Singapore', lat: 1.3521, lon: 103.8198, zones: 3 },
  { id: 'aws-ap-south-1', provider: 'aws', name: 'Asia Pacific (Mumbai)', city: 'Mumbai', country: 'India', lat: 19.0760, lon: 72.8777, zones: 3 },
  { id: 'aws-sa-east-1', provider: 'aws', name: 'South America (São Paulo)', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, zones: 3 },

  // GCP Major Regions
  { id: 'gcp-us-central1', provider: 'gcp', name: 'Iowa', city: 'Council Bluffs', country: 'USA', lat: 41.2619, lon: -95.8608, zones: 4 },
  { id: 'gcp-us-east1', provider: 'gcp', name: 'South Carolina', city: 'Moncks Corner', country: 'USA', lat: 33.1960, lon: -80.0131, zones: 3 },
  { id: 'gcp-europe-west1', provider: 'gcp', name: 'Belgium', city: 'St. Ghislain', country: 'Belgium', lat: 50.4489, lon: 3.8187, zones: 3 },
  { id: 'gcp-asia-east1', provider: 'gcp', name: 'Taiwan', city: 'Changhua', country: 'Taiwan', lat: 24.0518, lon: 120.5161, zones: 3 },
  { id: 'gcp-asia-northeast1', provider: 'gcp', name: 'Tokyo', city: 'Tokyo', country: 'Japan', lat: 35.6895, lon: 139.6917, zones: 3 },

  // Azure Major Regions
  { id: 'azure-eastus', provider: 'azure', name: 'East US', city: 'Virginia', country: 'USA', lat: 37.3719, lon: -79.8164, zones: 3 },
  { id: 'azure-westeurope', provider: 'azure', name: 'West Europe', city: 'Amsterdam', country: 'Netherlands', lat: 52.3676, lon: 4.9041, zones: 3 },
  { id: 'azure-northeurope', provider: 'azure', name: 'North Europe', city: 'Dublin', country: 'Ireland', lat: 53.3331, lon: -6.2489, zones: 3 },
  { id: 'azure-southeastasia', provider: 'azure', name: 'Southeast Asia', city: 'Singapore', country: 'Singapore', lat: 1.2833, lon: 103.8333, zones: 3 },

  // Cloudflare Edge
  { id: 'cf-sfo', provider: 'cloudflare', name: 'San Francisco', city: 'San Francisco', country: 'USA', lat: 37.6213, lon: -122.3790 },
  { id: 'cf-lhr', provider: 'cloudflare', name: 'London', city: 'London', country: 'UK', lat: 51.4700, lon: -0.4543 },
  { id: 'cf-nrt', provider: 'cloudflare', name: 'Tokyo', city: 'Tokyo', country: 'Japan', lat: 35.7653, lon: 140.3864 },

  // MENA Cloud Regions
  { id: 'aws-me-south-1', provider: 'aws', name: 'Middle East (Bahrain)', city: 'Manama', country: 'Bahrain', lat: 26.2285, lon: 50.5860, zones: 3 },
  { id: 'aws-me-central-1', provider: 'aws', name: 'Middle East (UAE)', city: 'Dubai', country: 'UAE', lat: 25.2048, lon: 55.2708, zones: 3 },
  { id: 'azure-uaenorth', provider: 'azure', name: 'UAE North', city: 'Dubai', country: 'UAE', lat: 25.2669, lon: 55.3172, zones: 3 },
  { id: 'gcp-me-central1', provider: 'gcp', name: 'Doha', city: 'Doha', country: 'Qatar', lat: 25.2854, lon: 51.5310, zones: 3 },
  { id: 'gcp-me-west1', provider: 'gcp', name: 'Tel Aviv', city: 'Tel Aviv', country: 'Israel', lat: 32.0853, lon: 34.7818, zones: 3 },

  // Africa Cloud Regions
  { id: 'aws-af-south-1', provider: 'aws', name: 'Africa (Cape Town)', city: 'Cape Town', country: 'South Africa', lat: -33.9249, lon: 18.4241, zones: 3 },
  { id: 'azure-southafricanorth', provider: 'azure', name: 'South Africa North', city: 'Johannesburg', country: 'South Africa', lat: -26.2041, lon: 28.0473, zones: 3 },
  { id: 'gcp-africa-south1', provider: 'gcp', name: 'Johannesburg', city: 'Johannesburg', country: 'South Africa', lat: -26.1715, lon: 28.0400, zones: 3 },
  // AWS: remaining generally available public regions (provider region list, Dec 2026)
  { id: 'aws-us-east-2', provider: 'aws', name: 'US East (Ohio)', city: 'Columbus', country: 'USA', lat: 39.9612, lon: -82.9988, zones: 3 },
  { id: 'aws-us-west-1', provider: 'aws', name: 'US West (N. California)', city: 'San Jose', country: 'USA', lat: 37.3382, lon: -121.8863, zones: 3 },
  { id: 'aws-ap-east-1', provider: 'aws', name: 'Asia Pacific (Hong Kong)', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, zones: 3 },
  { id: 'aws-ap-south-2', provider: 'aws', name: 'Asia Pacific (Hyderabad)', city: 'Hyderabad', country: 'India', lat: 17.385, lon: 78.4867, zones: 3 },
  { id: 'aws-ap-southeast-3', provider: 'aws', name: 'Asia Pacific (Jakarta)', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, zones: 3 },
  { id: 'aws-ap-southeast-5', provider: 'aws', name: 'Asia Pacific (Malaysia)', city: 'Kuala Lumpur', country: 'Malaysia', lat: 3.139, lon: 101.6869, zones: 3 },
  { id: 'aws-ap-southeast-4', provider: 'aws', name: 'Asia Pacific (Melbourne)', city: 'Melbourne', country: 'Australia', lat: -37.8136, lon: 144.9631, zones: 3 },
  { id: 'aws-ap-southeast-6', provider: 'aws', name: 'Asia Pacific (New Zealand)', city: 'Auckland', country: 'New Zealand', lat: -36.8485, lon: 174.7633, zones: 3 },
  { id: 'aws-ap-northeast-3', provider: 'aws', name: 'Asia Pacific (Osaka)', city: 'Osaka', country: 'Japan', lat: 34.6937, lon: 135.5023, zones: 3 },
  { id: 'aws-ap-northeast-2', provider: 'aws', name: 'Asia Pacific (Seoul)', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, zones: 4 },
  { id: 'aws-ap-southeast-2', provider: 'aws', name: 'Asia Pacific (Sydney)', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, zones: 3 },
  { id: 'aws-ap-east-2', provider: 'aws', name: 'Asia Pacific (Taipei)', city: 'Taipei', country: 'Taiwan', lat: 25.033, lon: 121.5654, zones: 3 },
  { id: 'aws-ap-southeast-7', provider: 'aws', name: 'Asia Pacific (Thailand)', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, zones: 3 },
  { id: 'aws-ca-central-1', provider: 'aws', name: 'Canada (Central)', city: 'Montreal', country: 'Canada', lat: 45.5017, lon: -73.5673, zones: 3 },
  { id: 'aws-ca-west-1', provider: 'aws', name: 'Canada West (Calgary)', city: 'Calgary', country: 'Canada', lat: 51.0447, lon: -114.0719, zones: 3 },
  { id: 'aws-eu-west-2', provider: 'aws', name: 'Europe (London)', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278 },
  { id: 'aws-eu-south-1', provider: 'aws', name: 'Europe (Milan)', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, zones: 3 },
  { id: 'aws-eu-west-3', provider: 'aws', name: 'Europe (Paris)', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, zones: 3 },
  { id: 'aws-eu-south-2', provider: 'aws', name: 'Europe (Spain)', city: 'Zaragoza', country: 'Spain', lat: 41.6488, lon: -0.8891, zones: 3 },
  { id: 'aws-eu-north-1', provider: 'aws', name: 'Europe (Stockholm)', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, zones: 3 },
  { id: 'aws-eu-central-2', provider: 'aws', name: 'Europe (Zurich)', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, zones: 3 },
  { id: 'aws-il-central-1', provider: 'aws', name: 'Israel (Tel Aviv)', city: 'Tel Aviv', country: 'Israel', lat: 32.0853, lon: 34.7818, zones: 3 },
  { id: 'aws-mx-central-1', provider: 'aws', name: 'Mexico (Central)', city: 'Querétaro', country: 'Mexico', lat: 20.5888, lon: -100.3899, zones: 3 },
  // Google Cloud: remaining generally available public regions (provider region list, Dec 2026)
  { id: 'gcp-asia-east2', provider: 'gcp', name: 'Hong Kong', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, zones: 3 },
  { id: 'gcp-asia-northeast2', provider: 'gcp', name: 'Osaka', city: 'Osaka', country: 'Japan', lat: 34.6937, lon: 135.5023, zones: 3 },
  { id: 'gcp-asia-northeast3', provider: 'gcp', name: 'Seoul', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, zones: 3 },
  { id: 'gcp-asia-south1', provider: 'gcp', name: 'Mumbai', city: 'Mumbai', country: 'India', lat: 19.076, lon: 72.8777, zones: 3 },
  { id: 'gcp-asia-south2', provider: 'gcp', name: 'Delhi', city: 'Delhi', country: 'India', lat: 28.6139, lon: 77.209, zones: 3 },
  { id: 'gcp-asia-southeast1', provider: 'gcp', name: 'Singapore', city: 'Jurong West', country: 'Singapore', lat: 1.3404, lon: 103.709, zones: 3 },
  { id: 'gcp-asia-southeast2', provider: 'gcp', name: 'Jakarta', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, zones: 3 },
  { id: 'gcp-asia-southeast3', provider: 'gcp', name: 'Bangkok', city: 'Bangkok', country: 'Thailand', lat: 13.7563, lon: 100.5018, zones: 3 },
  { id: 'gcp-australia-southeast1', provider: 'gcp', name: 'Sydney', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, zones: 3 },
  { id: 'gcp-australia-southeast2', provider: 'gcp', name: 'Melbourne', city: 'Melbourne', country: 'Australia', lat: -37.8136, lon: 144.9631, zones: 3 },
  { id: 'gcp-europe-central2', provider: 'gcp', name: 'Warsaw', city: 'Warsaw', country: 'Poland', lat: 52.2297, lon: 21.0122, zones: 3 },
  { id: 'gcp-europe-north1', provider: 'gcp', name: 'Finland', city: 'Hamina', country: 'Finland', lat: 60.5693, lon: 27.1878, zones: 3 },
  { id: 'gcp-europe-north2', provider: 'gcp', name: 'Stockholm', city: 'Stockholm', country: 'Sweden', lat: 59.3293, lon: 18.0686, zones: 3 },
  { id: 'gcp-europe-southwest1', provider: 'gcp', name: 'Madrid', city: 'Madrid', country: 'Spain', lat: 40.4168, lon: -3.7038, zones: 3 },
  { id: 'gcp-europe-west10', provider: 'gcp', name: 'Berlin', city: 'Berlin', country: 'Germany', lat: 52.52, lon: 13.405, zones: 3 },
  { id: 'gcp-europe-west12', provider: 'gcp', name: 'Turin', city: 'Turin', country: 'Italy', lat: 45.0703, lon: 7.6869, zones: 3 },
  { id: 'gcp-europe-west2', provider: 'gcp', name: 'London', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, zones: 3 },
  { id: 'gcp-europe-west3', provider: 'gcp', name: 'Frankfurt', city: 'Frankfurt', country: 'Germany', lat: 50.1109, lon: 8.6821, zones: 3 },
  { id: 'gcp-europe-west4', provider: 'gcp', name: 'Netherlands', city: 'Eemshaven', country: 'Netherlands', lat: 53.4386, lon: 6.8347, zones: 3 },
  { id: 'gcp-europe-west6', provider: 'gcp', name: 'Zurich', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, zones: 3 },
  { id: 'gcp-europe-west8', provider: 'gcp', name: 'Milan', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, zones: 3 },
  { id: 'gcp-europe-west9', provider: 'gcp', name: 'Paris', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, zones: 3 },
  { id: 'gcp-me-central2', provider: 'gcp', name: 'Dammam', city: 'Dammam', country: 'Saudi Arabia', lat: 26.4207, lon: 50.0888, zones: 3 },
  { id: 'gcp-northamerica-northeast1', provider: 'gcp', name: 'Montréal', city: 'Montréal', country: 'Canada', lat: 45.5017, lon: -73.5673, zones: 3 },
  { id: 'gcp-northamerica-northeast2', provider: 'gcp', name: 'Toronto', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, zones: 3 },
  { id: 'gcp-northamerica-south1', provider: 'gcp', name: 'Querétaro', city: 'Querétaro', country: 'Mexico', lat: 20.5888, lon: -100.3899, zones: 3 },
  { id: 'gcp-southamerica-east1', provider: 'gcp', name: 'São Paulo', city: 'Osasco', country: 'Brazil', lat: -23.5329, lon: -46.7917, zones: 3 },
  { id: 'gcp-southamerica-west1', provider: 'gcp', name: 'Santiago', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, zones: 3 },
  { id: 'gcp-us-east4', provider: 'gcp', name: 'N. Virginia', city: 'Ashburn', country: 'USA', lat: 39.0438, lon: -77.4874, zones: 3 },
  { id: 'gcp-us-east5', provider: 'gcp', name: 'Columbus', city: 'Columbus', country: 'USA', lat: 39.9612, lon: -82.9988, zones: 3 },
  { id: 'gcp-us-south1', provider: 'gcp', name: 'Dallas', city: 'Dallas', country: 'USA', lat: 32.7767, lon: -96.797, zones: 3 },
  { id: 'gcp-us-west1', provider: 'gcp', name: 'Oregon', city: 'The Dalles', country: 'USA', lat: 45.5946, lon: -121.1787, zones: 3 },
  { id: 'gcp-us-west2', provider: 'gcp', name: 'Los Angeles', city: 'Los Angeles', country: 'USA', lat: 34.0522, lon: -118.2437, zones: 3 },
  { id: 'gcp-us-west3', provider: 'gcp', name: 'Salt Lake City', city: 'Salt Lake City', country: 'USA', lat: 40.7608, lon: -111.891, zones: 3 },
  { id: 'gcp-us-west4', provider: 'gcp', name: 'Las Vegas', city: 'Las Vegas', country: 'USA', lat: 36.1699, lon: -115.1398, zones: 3 },
  // Azure: remaining generally available public regions (provider region list, Dec 2026)
  { id: 'azure-australiacentral', provider: 'azure', name: 'Australia Central', city: 'Canberra', country: 'Australia', lat: -35.2809, lon: 149.13 },
  { id: 'azure-australiaeast', provider: 'azure', name: 'Australia East', city: 'Sydney', country: 'Australia', lat: -33.8688, lon: 151.2093, zones: 3 },
  { id: 'azure-australiasoutheast', provider: 'azure', name: 'Australia Southeast', city: 'Melbourne', country: 'Australia', lat: -37.8136, lon: 144.9631 },
  { id: 'azure-austriaeast', provider: 'azure', name: 'Austria East', city: 'Vienna', country: 'Austria', lat: 48.2082, lon: 16.3738, zones: 3 },
  { id: 'azure-belgiumcentral', provider: 'azure', name: 'Belgium Central', city: 'Brussels', country: 'Belgium', lat: 50.8503, lon: 4.3517, zones: 3 },
  { id: 'azure-brazilsouth', provider: 'azure', name: 'Brazil South', city: 'São Paulo', country: 'Brazil', lat: -23.5505, lon: -46.6333, zones: 3 },
  { id: 'azure-canadacentral', provider: 'azure', name: 'Canada Central', city: 'Toronto', country: 'Canada', lat: 43.6532, lon: -79.3832, zones: 3 },
  { id: 'azure-canadaeast', provider: 'azure', name: 'Canada East', city: 'Quebec City', country: 'Canada', lat: 46.8139, lon: -71.208 },
  { id: 'azure-centralindia', provider: 'azure', name: 'Central India', city: 'Pune', country: 'India', lat: 18.5204, lon: 73.8567, zones: 3 },
  { id: 'azure-centralus', provider: 'azure', name: 'Central US', city: 'Des Moines', country: 'USA', lat: 41.5868, lon: -93.625, zones: 3 },
  { id: 'azure-chilecentral', provider: 'azure', name: 'Chile Central', city: 'Santiago', country: 'Chile', lat: -33.4489, lon: -70.6693, zones: 3 },
  { id: 'azure-denmarkeast', provider: 'azure', name: 'Denmark East', city: 'Copenhagen', country: 'Denmark', lat: 55.6761, lon: 12.5683, zones: 3 },
  { id: 'azure-eastasia', provider: 'azure', name: 'East Asia', city: 'Hong Kong', country: 'China', lat: 22.3193, lon: 114.1694, zones: 3 },
  { id: 'azure-eastus2', provider: 'azure', name: 'East US 2', city: 'Boydton', country: 'USA', lat: 36.6676, lon: -78.3875, zones: 4 },
  { id: 'azure-francecentral', provider: 'azure', name: 'France Central', city: 'Paris', country: 'France', lat: 48.8566, lon: 2.3522, zones: 3 },
  { id: 'azure-germanywestcentral', provider: 'azure', name: 'Germany West Central', city: 'Frankfurt', country: 'Germany', lat: 50.1109, lon: 8.6821, zones: 3 },
  { id: 'azure-indiasouthcentral', provider: 'azure', name: 'India South Central', city: 'Hyderabad', country: 'India', lat: 17.385, lon: 78.4867, zones: 3 },
  { id: 'azure-indonesiacentral', provider: 'azure', name: 'Indonesia Central', city: 'Jakarta', country: 'Indonesia', lat: -6.2088, lon: 106.8456, zones: 3 },
  { id: 'azure-israelcentral', provider: 'azure', name: 'Israel Central', city: 'Tel Aviv', country: 'Israel', lat: 32.0853, lon: 34.7818, zones: 3 },
  { id: 'azure-italynorth', provider: 'azure', name: 'Italy North', city: 'Milan', country: 'Italy', lat: 45.4642, lon: 9.19, zones: 3 },
  { id: 'azure-japaneast', provider: 'azure', name: 'Japan East', city: 'Tokyo', country: 'Japan', lat: 35.6762, lon: 139.6503, zones: 3 },
  { id: 'azure-japanwest', provider: 'azure', name: 'Japan West', city: 'Osaka', country: 'Japan', lat: 34.6937, lon: 135.5023, zones: 3 },
  { id: 'azure-koreacentral', provider: 'azure', name: 'Korea Central', city: 'Seoul', country: 'South Korea', lat: 37.5665, lon: 126.978, zones: 3 },
  { id: 'azure-koreasouth', provider: 'azure', name: 'Korea South', city: 'Busan', country: 'South Korea', lat: 35.1796, lon: 129.0756 },
  { id: 'azure-malaysiawest', provider: 'azure', name: 'Malaysia West', city: 'Kuala Lumpur', country: 'Malaysia', lat: 3.139, lon: 101.6869, zones: 3 },
  { id: 'azure-mexicocentral', provider: 'azure', name: 'Mexico Central', city: 'Querétaro', country: 'Mexico', lat: 20.5888, lon: -100.3899, zones: 3 },
  { id: 'azure-newzealandnorth', provider: 'azure', name: 'New Zealand North', city: 'Auckland', country: 'New Zealand', lat: -36.8485, lon: 174.7633, zones: 3 },
  { id: 'azure-northcentralus', provider: 'azure', name: 'North Central US', city: 'Chicago', country: 'USA', lat: 41.8781, lon: -87.6298 },
  { id: 'azure-norwayeast', provider: 'azure', name: 'Norway East', city: 'Oslo', country: 'Norway', lat: 59.9139, lon: 10.7522, zones: 3 },
  { id: 'azure-polandcentral', provider: 'azure', name: 'Poland Central', city: 'Warsaw', country: 'Poland', lat: 52.2297, lon: 21.0122, zones: 3 },
  { id: 'azure-qatarcentral', provider: 'azure', name: 'Qatar Central', city: 'Doha', country: 'Qatar', lat: 25.2854, lon: 51.531, zones: 3 },
  { id: 'azure-southcentralus', provider: 'azure', name: 'South Central US', city: 'San Antonio', country: 'USA', lat: 29.4241, lon: -98.4936, zones: 3 },
  { id: 'azure-southindia', provider: 'azure', name: 'South India', city: 'Chennai', country: 'India', lat: 13.0827, lon: 80.2707 },
  { id: 'azure-spaincentral', provider: 'azure', name: 'Spain Central', city: 'Madrid', country: 'Spain', lat: 40.4168, lon: -3.7038, zones: 3 },
  { id: 'azure-swedencentral', provider: 'azure', name: 'Sweden Central', city: 'Gävle', country: 'Sweden', lat: 60.6749, lon: 17.1413, zones: 3 },
  { id: 'azure-switzerlandnorth', provider: 'azure', name: 'Switzerland North', city: 'Zurich', country: 'Switzerland', lat: 47.3769, lon: 8.5417, zones: 3 },
  { id: 'azure-uksouth', provider: 'azure', name: 'UK South', city: 'London', country: 'UK', lat: 51.5074, lon: -0.1278, zones: 3 },
  { id: 'azure-ukwest', provider: 'azure', name: 'UK West', city: 'Cardiff', country: 'UK', lat: 51.4816, lon: -3.1791 },
  { id: 'azure-westcentralus', provider: 'azure', name: 'West Central US', city: 'Cheyenne', country: 'USA', lat: 41.14, lon: -104.8202 },
  { id: 'azure-westindia', provider: 'azure', name: 'West India', city: 'Mumbai', country: 'India', lat: 19.076, lon: 72.8777 },
  { id: 'azure-westus', provider: 'azure', name: 'West US', city: 'San Francisco', country: 'USA', lat: 37.7749, lon: -122.4194 },
  { id: 'azure-westus2', provider: 'azure', name: 'West US 2', city: 'Quincy', country: 'USA', lat: 47.2343, lon: -119.8526, zones: 3 },
  { id: 'azure-westus3', provider: 'azure', name: 'West US 3', city: 'Phoenix', country: 'USA', lat: 33.4484, lon: -112.074, zones: 3 },
];
