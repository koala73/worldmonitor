export interface BelgiumNewsSource {
  id: string;
  name: string;
  region: 'national' | 'brussels' | 'flanders' | 'wallonia';
  languages: readonly ('fr' | 'nl' | 'de' | 'en')[];
  websiteUrl: string;
  rssUrl?: string;
  youtubeUrl?: string;
  coverage: 'national' | 'regional' | 'local';
}

export const BELGIUM_NEWS_SOURCES: readonly BelgiumNewsSource[] = [
  { id: 'bx1', name: 'BX1', region: 'brussels', languages: ['fr'], websiteUrl: 'https://bx1.be/', rssUrl: 'https://bx1.be/feed/', youtubeUrl: 'https://www.youtube.com/c/BX1Officiel/videos', coverage: 'local' },
  { id: 'brussels-today', name: 'BrusselsToday', region: 'brussels', languages: ['en'], websiteUrl: 'https://brusselstoday.eu/', rssUrl: 'https://brusselstoday.eu/feed/', coverage: 'local' },
  { id: 'bruzz', name: 'BRUZZ', region: 'brussels', languages: ['nl'], websiteUrl: 'https://www.bruzz.be/', rssUrl: 'https://www.bruzz.be/rss.xml', youtubeUrl: 'https://www.youtube.com/user/TVBrussel', coverage: 'local' },
  { id: 'rtbf', name: 'RTBF Info', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.rtbf.be/info/', rssUrl: 'https://rss.rtbf.be/article/rss/highlight_rtbf_info.xml?source=internal', youtubeUrl: 'https://www.youtube.com/rtbf', coverage: 'national' },
  { id: 'rtbf-brussels', name: 'RTBF Bruxelles', region: 'brussels', languages: ['fr'], websiteUrl: 'https://www.rtbf.be/info/regions/bruxelles', rssUrl: 'https://rss.rtbf.be/article/rss/highlight_rtbf_regions-bruxelles.xml?source=internal', coverage: 'regional' },
  { id: 'rtbf-wallonia', name: 'RTBF Wallonie', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.rtbf.be/info/regions', rssUrl: 'https://rss.rtbf.be/article/rss/highlight_rtbf_regions-wallonie.xml?source=internal', coverage: 'regional' },
  { id: 'vivre-ici', name: 'Vivre Ici', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.vivreici.be/', rssUrl: 'https://vivreici.be/rss.xml', coverage: 'regional' },
  { id: 'notele', name: 'Notélé', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.notele.be/', rssUrl: 'https://www.notele.be/rss/toutes-les-infos.rss', youtubeUrl: 'https://www.youtube.com/user/notelebe', coverage: 'regional' },
  { id: 'matele', name: 'Matélé', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.matele.be/', rssUrl: 'https://www.matele.be/feed/', youtubeUrl: 'https://www.youtube.com/user/matelebe', coverage: 'regional' },
  { id: 'tvlux', name: 'TV Lux', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.tvlux.be/', rssUrl: 'https://www.tvlux.be/rss', youtubeUrl: 'https://www.youtube.com/user/TVLux', coverage: 'regional' },
  { id: 'telemb', name: 'Télé MB', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.telemb.be/', youtubeUrl: 'https://www.youtube.com/user/telemblive', coverage: 'regional' },
  { id: 'telesambre', name: 'Télésambre', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.telesambre.be/', youtubeUrl: 'https://www.youtube.com/user/telesambre', coverage: 'regional' },
  { id: 'vedia', name: 'Vedia', region: 'wallonia', languages: ['fr'], websiteUrl: 'https://www.vedia.be/', youtubeUrl: 'https://www.youtube.com/user/vediabe', coverage: 'regional' },
  { id: 'vrt-nws', name: 'VRT NWS', region: 'flanders', languages: ['nl'], websiteUrl: 'https://www.vrt.be/vrtnws/nl/', rssUrl: 'https://www.vrt.be/vrtnws/nl.rss.feed.xml', youtubeUrl: 'https://www.youtube.com/channel/UCbyI7bYGMLZE6ULBjyY34WQ', coverage: 'national' },
  { id: 'atv', name: 'ATV', region: 'flanders', languages: ['nl'], websiteUrl: 'https://atv.be/', youtubeUrl: 'https://www.youtube.com/user/ATVonline', coverage: 'regional' },
  { id: 'tv-oost', name: 'TV Oost', region: 'flanders', languages: ['nl'], websiteUrl: 'https://www.tvoost.be/', youtubeUrl: 'https://www.youtube.com/user/tvoostvideo', coverage: 'regional' },
  { id: 'robtv', name: 'ROBtv', region: 'flanders', languages: ['nl'], websiteUrl: 'https://www.robtv.be/', youtubeUrl: 'https://www.youtube.com/user/robtelevisie', coverage: 'regional' },
  { id: 'tvl', name: 'TVL', region: 'flanders', languages: ['nl'], websiteUrl: 'https://www.tvl.be/', youtubeUrl: 'https://www.youtube.com/user/TVLimburg', coverage: 'regional' },
  { id: 'focus-wtv', name: 'Focus-WTV', region: 'flanders', languages: ['nl'], websiteUrl: 'https://www.focus-wtv.be/', youtubeUrl: 'https://www.youtube.com/user/focuswtv', coverage: 'regional' }
] as const;

export const BELGIUM_CITIES = [
  { id: 'brussels', name: 'Bruxelles / Brussel', region: 'brussels', latitude: 50.8503, longitude: 4.3517 },
  { id: 'antwerp', name: 'Anvers / Antwerpen', region: 'flanders', latitude: 51.2194, longitude: 4.4025 },
  { id: 'ghent', name: 'Gand / Gent', region: 'flanders', latitude: 51.0543, longitude: 3.7174 },
  { id: 'bruges', name: 'Bruges / Brugge', region: 'flanders', latitude: 51.2093, longitude: 3.2247 },
  { id: 'leuven', name: 'Louvain / Leuven', region: 'flanders', latitude: 50.8798, longitude: 4.7005 },
  { id: 'liege', name: 'Liège', region: 'wallonia', latitude: 50.6326, longitude: 5.5797 },
  { id: 'charleroi', name: 'Charleroi', region: 'wallonia', latitude: 50.4108, longitude: 4.4446 },
  { id: 'namur', name: 'Namur', region: 'wallonia', latitude: 50.4674, longitude: 4.8718 },
  { id: 'mons', name: 'Mons', region: 'wallonia', latitude: 50.4542, longitude: 3.9567 },
  { id: 'hasselt', name: 'Hasselt', region: 'flanders', latitude: 50.9307, longitude: 5.3325 }
] as const;
