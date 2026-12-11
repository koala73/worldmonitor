import '../styles/main.css';
import { AI_DATA_CENTERS } from '../config/ai-datacenters';
import { MapPopup } from '../components/MapPopup';
import type { CyberThreat, Hotspot } from '../types';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { initI18n } from '../services/i18n';
import { calculateDynamicScore } from '../services/hotspot-escalation';


type MobileMapHarness = {
  ready: boolean;
  getPopupRect: () => {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    viewportWidth: number;
    viewportHeight: number;
  } | null;
  getFirstHotspotRect: () => {
    width: number;
    height: number;
  } | null;
};

declare global {
  interface Window {
    __mobileMapHarness?: MobileMapHarness;
  }
}

const app = document.getElementById('app');
if (!app) {
  throw new Error('Missing #app container for mobile popup harness');
}

document.body.style.margin = '0';
document.body.style.overflow = 'hidden';

app.className = 'map-container';
app.style.width = '100vw';
app.style.height = '100vh';
app.style.position = 'relative';
app.style.overflow = 'hidden';

const overlays = document.createElement('div');
overlays.id = 'mapOverlays';
app.appendChild(overlays);

const cyber = new URLSearchParams(window.location.search).has('cyber');
const breakdown = new URLSearchParams(window.location.search).has('breakdown');
await initI18n({ waitForFullTranslation: true });
if (breakdown) {
  calculateDynamicScore('tehran', {
    newsMatches: 12, hasBreaking: true, newsVelocity: 3, ciiScore: 60,
    geoAlertScore: 40, geoAlertTypes: 2, flightsNearby: 3, vesselsNearby: 1,
  });
}

const sampleHotspot: Hotspot = {
  id: breakdown ? 'tehran' : 'e2e-hotspot',
  name: 'E2E Hotspot',
  lat: 33.0,
  lon: 36.0,
  keywords: ['e2e', 'hotspot'],
  level: 'high',
  location: 'E2E Zone',
  description: new URLSearchParams(window.location.search).has('long')
    ? 'Deterministic hotspot used for popup scroll QA. '.repeat(60)
    : 'Deterministic hotspot used for mobile popup QA.',
  agencies: ['E2E Agency'],
  activity: 'monitoring',
};

const sampleCyber: CyberThreat = {
  id: 'cyber-network-fixture', indicator: '2.249.90.120', indicatorType: 'ip',
  type: 'malware_host', source: 'urlhaus', severity: 'high', country: 'SE',
  lat: 59.3, lon: 18, tags: ['malware_download', 'MOZI'], malwareFamily: 'MOZI',
  firstSeen: '2026-11-01T12:00:00Z', lastSeen: '2026-11-05T12:00:00Z',
};

const popup = new MapPopup(app);

const hotspot = document.createElement('div');
hotspot.className = 'hotspot';
hotspot.style.left = '50%';
hotspot.style.top = '50%';
setTrustedHtml(hotspot, trustedHtml('<div class="hotspot-marker high"></div>', "legacy direct innerHTML migration"));
hotspot.addEventListener('click', (e) => {
  e.stopPropagation();
  const rect = app.getBoundingClientRect();
  const datacenterParam = new URLSearchParams(window.location.search).get('datacenter');
  const clusterParam = new URLSearchParams(window.location.search).get('datacenterCluster');
  if (clusterParam) {
    // `?datacenterCluster=<id>,<id>` shows those rows as one cluster popup.
    const items = clusterParam.split(',').map(id => AI_DATA_CENTERS.find(dc => dc.id === id)!).filter(Boolean);
    popup.show({ type: 'datacenterCluster', data: { items, region: items[0]?.country ?? '', country: items[0]?.country ?? '' },
      x: e.clientX - rect.left, y: e.clientY - rect.top });
    return;
  }
  if (datacenterParam !== null) {
    // `?datacenter` shows dc-55; `?datacenter=<id>` shows that row (e.g. a sai- index site).
    popup.show({ type: 'datacenter', data: AI_DATA_CENTERS.find(dc => dc.id === (datacenterParam || 'dc-55'))!,
      x: e.clientX - rect.left, y: e.clientY - rect.top });
    return;
  }
  popup.show({
    type: cyber ? 'cyberThreat' : 'hotspot',
    data: cyber ? sampleCyber : sampleHotspot,
    relatedNews: [],
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
  });
});
overlays.appendChild(hotspot);

window.__mobileMapHarness = {
  ready: true,
  getPopupRect: () => {
    const element = document.querySelector('.map-popup') as HTMLElement | null;
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    };
  },
  getFirstHotspotRect: () => {
    const firstHotspot = document.querySelector('.hotspot') as HTMLElement | null;
    if (!firstHotspot) return null;
    const rect = firstHotspot.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  },
};
