import './bootstrap/zod-csp';
import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import mapLibreWorkerAsset from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import './styles/base-layer.css';
import { pluginNewsViewSchema, PLUGIN_NEWS_VIEW_INPUT_SCHEMA, PLUGIN_MAP_LAYERS, type PluginNewsView } from '../shared/plugin-news-view';
import { countryMentionTerms, mentionsCountry } from '../shared/country-mention.js';
import { clusterNews } from '@/services/clustering';
import { inferGeoHubsFromTitle } from '@/services/geo-hub-index';
import { matchKeyword, tokenizeForMatch } from '@/utils/keyword-match';
import './styles/plugin.css';
import './styles/plugin-refusal.css';
import { parseMcpToolRefusal, renderMcpRefusalCard } from '../shared/mcp-refusal-ui';
import { SearchModal } from '@/components/SearchModal';
import type { NewsItem } from '@/types';
import { NewsPanel } from '@/components/NewsPanel';
import { MapContainer, ViewportTransitionError, type MapRendererSwitchResult } from '@/components/MapContainer';
import { DEFAULT_MAP_LAYERS, DEFAULT_PANELS } from '@/config';
import type { MapLayers } from '@/types';
import type { ListFeedDigestResponse } from '@/generated/client/worldmonitor/news/v1/service_client';
import { protoItemToNewsItem } from '@/services/news-digest-items';
import { getCountryMapFocus } from '@/app/country-map-focus';
import { preloadCountryGeometry } from '@/services/country-geometry';
import { initI18n } from '@/services/i18n';
import { LAYER_REGISTRY } from '@/config/map-layer-definitions';
import { loadPluginHazardSnapshot, type PluginHazardSnapshot } from '@/services/plugin-map-snapshot';
import { newsPanelAdmissionSchema, type NewsPanelAdmission } from '../shared/panel-admission';
import { hostContextFromInitialize, layoutFlags, mergeHostContext, type PluginHostContext } from './plugin-host-context';
import { newsViewFromDeepLink } from './plugin-deep-link';
import { applyHostLayout, createExpandButton, EXPAND_REFUSED } from './plugin-display-mode';
import { loaderHostChannel } from './plugin-host-channel';
import { timeRangeCutoff } from '@/utils/time-range';

const DIGEST_RELOAD_FAILED = 'The news feed could not be loaded. Ask for the dashboard again.';

type DashboardDigest = ListFeedDigestResponse & { requestedView?: unknown; panelRequest?: unknown; headlineAnalysis?: boolean };
type HostBilling = { refresh: false } | { refresh: true; request_id?: string };

function resolveNewsCategory(requested: string, keys: string[]): { category: string } | { reason: 'unknown_category' | 'ambiguous_category' } {
  if (keys.includes(requested)) return { category: requested };
  const normalized = requested.trim().toLowerCase();
  const matches = keys.filter(key => key.trim().toLowerCase() === normalized || (DEFAULT_PANELS[key]?.name ?? key).trim().toLowerCase() === normalized);
  return matches.length === 1 ? { category: matches[0]! } : { reason: matches.length ? 'ambiguous_category' : 'unknown_category' };
}

function mountPlugin(): void {
  const panels = new Map<string, NewsPanel>();
  const status = document.getElementById('pluginStatus')!;
  const categoryNotice = document.createElement('div');
  categoryNotice.id = 'pluginCategoryNotice';
  categoryNotice.setAttribute('role', 'status');
  categoryNotice.style.padding = '8px';
  categoryNotice.hidden = true;
  status.after(categoryNotice);
  const usageNotice = document.getElementById('pluginUsage')!;
  let admission: NewsPanelAdmission | undefined;
  let headlineAnalysis = true;
  let hostView: unknown;
  // How the host's own call was billed: a refresh is reused only through its request_id.
  let hostBilling: HostBilling = { refresh: false };
  let refreshing: Promise<void> | undefined;
  let refreshAttempt: { id: string; startedAt: number } | undefined;
  const hazardCache = new Map<string, Promise<PluginHazardSnapshot>>();
  const grid = document.getElementById('panelsGrid')!;
  let nextId = 1;
  let map: MapContainer;
  let search: SearchModal;
  let news: NewsItem[] = [];
  const visibleNews: NewsItem[] = [];
  let visibleMarkers: Parameters<MapContainer['setNewsLocations']>[0] = [];
  // Latest loaded article interaction, independent of popup visibility.
  let latestInteraction: { kind: 'news-article'; link: string; title: string; source: string; displayLabel: string } | null = null;
  let digest: ListFeedDigestResponse | undefined;
  let view: PluginNewsView = { time_range: 'all' };
  let viewQueue: Promise<unknown> = Promise.resolve();
  let viewportObservation = 0;
  let observedViewportAuthority = 0;
  let mapClosed = false;
  let renderGeneration = 0;
  let applyingTimeRange = false;
  let modelContext = false;
  let sourceSelect: HTMLSelectElement;
  let categorySelect: HTMLSelectElement;
  let countryBriefButton: HTMLButtonElement;
  let serverTools = false;
  let openLinks = false;
  let lastRefusalMessage = '';
  let hazardSnapshot: PluginHazardSnapshot | undefined;
  let mapStatus: HTMLElement;
  let host: PluginHostContext = hostContextFromInitialize(undefined);
  let expandButton: HTMLButtonElement | undefined;
  let mounted = false;
  let queuedResult: { params: unknown } | undefined;
  let digestReloadAttempted = false;
  let openingResultSeen = false;
  let appliedDeepLink: string | undefined;
  let applyingDeepLink: string | undefined;
  let resolveMounted!: () => void;
  let rejectMounted!: (error: unknown) => void;
  const whenMounted = new Promise<void>((resolve, reject) => { resolveMounted = resolve; rejectMounted = reject; });
  whenMounted.catch(() => {});
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const send = (message: object) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');

  function request(method: string, params: object): Promise<unknown> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Host request timed out')); }, 30_000);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  }

  async function analyze(args: object): Promise<{ summary: string; model: string }> {
    if (!serverTools) throw new Error('News analysis is unavailable in this host.');
    const result = await request('tools/call', { name: 'analyze_news_headlines', arguments: args }) as { isError?: boolean; structuredContent?: { summary?: string; model?: string; error?: string } };
    const data = result.structuredContent;
    if (result.isError || typeof data?.summary !== 'string' || !data.summary || data.error) throw new Error('News analysis was denied or unavailable.');
    return { summary: data.summary, model: data.model ?? '' };
  }

  async function renderResult(result: unknown, keepCurrentView = false, openingResult = false): Promise<boolean> {
    const inputView = keepCurrentView ? undefined : hostView;
    const inputBilling = hostBilling;
    if (!keepCurrentView) { hostView = undefined; hostBilling = { refresh: false }; }
    if (!result || typeof result !== 'object') return false;
    const response = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }>; structuredContent?: DashboardDigest };
    if (response.isError) {
      const refusal = parseMcpToolRefusal(response, {
        fallbackMessage: digest ? 'News refresh failed. Previously loaded news remains visible.' : 'WorldMonitor could not open this news dashboard.',
      })!;
      lastRefusalMessage = refusal.message;
      const hasLoaded = Boolean(digest);
      document.body.classList.toggle('wm-refusal-only', !hasLoaded && refusal.terminal);
      const card = renderMcpRefusalCard(refusal, {
        openLinks,
        asBanner: hasLoaded,
        requestOpenLink: async (url) => {
          const reply = await request('ui/open-link', { url }) as { isError?: boolean } | undefined;
          if (reply && typeof reply === 'object' && reply.isError === true) throw new Error('Host refused link');
        },
        onLayoutChange: reportSize,
      });
      status.replaceChildren(card);
      if (hasLoaded) {
        for (const panel of panels.values()) panel.setRefreshDegraded(true);
      }
      reportSize();
      return false;
    }
    const data = hasCategories(response.structuredContent) ? response.structuredContent : digestFromText(response.content);
    if (!data) {
      // Hosts may hand the view a file pointer in place of a large result; the view's own call returns it in full.
      // Only the opening result is the dashboard's: later host results can echo the view's own tool calls.
      // renderHostResult drops later results without a digest, so this point is reached only by a refresh.
      if (openingResult) return reloadDigest(inputView, inputBilling);
      status.textContent = 'News data is unavailable. Previously loaded news remains visible.';
      return false;
    }
    lastRefusalMessage = '';
    document.body.classList.remove('wm-refusal-only');
    const nextAdmission = data.panelRequest === undefined ? undefined : newsPanelAdmissionSchema.parse(data.panelRequest);
    const generation = ++renderGeneration;
    const requestedView = data.requestedView ?? inputView;
    const admissionChanged = !nextAdmission || nextAdmission.token !== admission?.token;
    if (admissionChanged) hazardCache.clear();
    admission = nextAdmission;
    // A host that cannot summarize or translate headlines (ChatGPT) gets
    // headlineAnalysis: false; the summarize and translate controls go.
    headlineAnalysis = data.headlineAnalysis !== false;
    document.documentElement.classList.toggle('no-headline-analysis', !headlineAnalysis);
    showUsage();
    digest = data;
    latestInteraction = null;
    renderDigest();
    publishContext({ view, categoryLabel: visibleCategoryLabel(), latestInteraction, center: map.getCenter(), map: map.getState() });
    if (keepCurrentView || admissionChanged || requestedView) {
      await applyView(requestedView ?? {}, { keepCurrentView, reloadLayers: admissionChanged, generation }).catch(error => {
        if (generation !== renderGeneration) return;
        status.textContent = 'The requested view could not be applied. Showing news with the previous filters.';
        mapStatus.textContent = error instanceof Error ? error.message : 'The requested map view is unavailable.';
      });
    }
    return true;
  }

  function carriesDigest(result: unknown): boolean {
    const response = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown } | undefined;
    return Boolean(response) && typeof response === 'object' && !response!.isError && (hasCategories(response!.structuredContent) || Boolean(digestFromText(response!.content)));
  }

  function hasCategories(data: unknown): data is DashboardDigest {
    const categories = (data as { categories?: unknown } | undefined)?.categories;
    return Boolean(categories) && typeof categories === 'object' && !Array.isArray(categories);
  }

  function digestFromText(content: Array<{ type?: string; text?: string }> | undefined): DashboardDigest | undefined {
    const text = content?.find(item => item.type === 'text' && typeof item.text === 'string')?.text;
    if (!text) return undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      return hasCategories(parsed) ? parsed : undefined;
    } catch { return undefined; }
  }

  async function reloadDigest(inputView: unknown, billing: HostBilling): Promise<boolean> {
    // A refresh without a request_id got a one-off admission; reloading it would charge a second request.
    if (digestReloadAttempted || !serverTools || (billing.refresh && !billing.request_id)) {
      status.textContent = DIGEST_RELOAD_FAILED;
      return false;
    }
    digestReloadAttempted = true;
    const generation = renderGeneration;
    let result: unknown;
    // Repeat the host's billing arguments so the server reuses the original admission: a plain open
    // reuses the current window, and a refresh reuses its request_id.
    const args = billing.refresh ? { ...(inputView as object | undefined), refresh: true, request_id: billing.request_id } : inputView ?? {};
    try { result = await request('tools/call', { name: 'open_news_dashboard', arguments: args }); }
    catch {
      status.textContent = DIGEST_RELOAD_FAILED;
      return false;
    }
    if (generation !== renderGeneration) return false;
    hostView = inputView;
    hostBilling = billing;
    return renderResult(result, false, true);
  }

  function showUsage(): void {
    usageNotice.hidden = !admission;
    if (!admission) return;
    const { remaining, limit, resetsAt } = admission.usage;
    usageNotice.textContent = `${remaining === null ? 'Unlimited allowance' : `${remaining} of ${limit} requests remaining`}, at the last dashboard request. Resets ${new Date(resetsAt).toLocaleString('en-US')}. Opening this dashboard uses 1 request; its news panels and map loads are included. Refresh uses 1 new request.${headlineAnalysis ? ' AI summaries and translations are separate requests.' : ''}`;
  }

  function refreshDashboard(): Promise<void> {
    if (!serverTools) return Promise.reject(new Error('News refresh is unavailable in this host.'));
    if (refreshing) return refreshing;
    if (!refreshAttempt || Date.now() - refreshAttempt.startedAt >= 300_000) refreshAttempt = { id: crypto.randomUUID(), startedAt: Date.now() };
    refreshing = (async () => {
      lastRefusalMessage = '';
      const result = await request('tools/call', { name: 'open_news_dashboard', arguments: { ...view, refresh: true, request_id: refreshAttempt!.id } });
      if (!await renderResult(result, true)) throw new Error(lastRefusalMessage || status.textContent || 'News refresh failed. Previously loaded news remains visible.');
      refreshAttempt = undefined;
      applyDeepLink();
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function loadedCategoryKeys(): string[] {
    return Object.entries(digest?.categories ?? {}).filter(([, bucket]) => bucket && Array.isArray(bucket.items)).map(([key]) => key);
  }

  function renderDigest(): void {
    if (!digest) return;
    const categories = loadedCategoryKeys();
    if (view.category && !categories.includes(view.category)) {
      categoryNotice.textContent = `The selected news category "${visibleCategoryLabel()}" is no longer loaded. Showing All news panels.`;
      categoryNotice.hidden = false;
      view = { ...view, category: undefined };
    }
    for (const [category, panel] of panels) {
      if (!categories.includes(category)) { panel.destroy(); panel.getElement().remove(); panels.delete(category); }
    }
    const locations: Parameters<MapContainer['setNewsLocations']>[0] = [];
    news = [];
    visibleNews.length = 0;
    for (const [category, bucket] of Object.entries(digest.categories)) {
      if (!bucket || !Array.isArray(bucket.items)) continue;
      let panel = panels.get(category);
      if (!panel) {
        panel = new NewsPanel(category, DEFAULT_PANELS[category]?.name ?? category, undefined, {
          clusterNews: async items => clusterNews(items),
          generateSummary: async (headlines, _progress, geoContext, lang, options) => {
            const result = await analyze({ headlines, bodies: options?.bodies, geoContext, lang, mode: 'brief' });
            return { summary: result.summary, provider: 'openrouter', model: result.model, cached: false };
          },
          translateText: async (text, lang) => (await analyze({ headlines: [text], lang, mode: 'translate' })).summary,
          // The host's paid plan admits the call; headlineAnalysis hides the control otherwise.
          canTranslate: () => true,
        });
        panels.set(category, panel);
        grid.appendChild(panel.getElement());
      }
      const allItems = bucket.items.map(protoItemToNewsItem);
      news.push(...allItems);
      const cutoff = timeRangeCutoff(view.time_range ?? 'all');
      const terms = view.country ? countryMentionTerms(view.country) : null;
      const items = allItems.filter(item =>
        (!view.source || item.source === view.source) &&
        (!terms || mentionsCountry(`${item.title}\n\n${item.locationName ?? ''}`, terms)) &&
        (cutoff == null || (!item.pubDateMissing && item.pubDate.getTime() >= cutoff)));
      panel.getElement().hidden = Boolean(view.category && view.category !== category);
      panel.setRefreshDegraded(digest.coverage?.servedStale === true);
      if (items.length || !allItems.length) panel.renderNews(items);
      else panel.renderFilteredEmpty('No news matches these filters.');
      for (const item of view.category && view.category !== category ? [] : items) {
        visibleNews.push(item);
        const matches = Number.isFinite(item.lat) && Number.isFinite(item.lon)
          ? [] : inferGeoHubsFromTitle(item.title).filter(match => match.hub.type !== 'organization');
        const tokens = tokenizeForMatch(item.title);
        const places = matches.filter(match => matchKeyword(tokens, match.hub.name));
        const candidates = places.length ? places : matches;
        const hub = candidates.length === 1 ? candidates[0]?.hub : undefined;
        const lat = hub?.lat ?? item.lat;
        const lon = hub?.lon ?? item.lon;
        if (Number.isFinite(lat) && Number.isFinite(lon)) {
          const title = hub ? `${item.title} (approximate location: ${hub.name})` : item.title;
          locations.push({ lat: lat!, lon: lon!, title, article: { link: item.link, title: item.title, source: item.source }, threatLevel: item.threat?.level ?? 'info', timestamp: item.pubDate });
        }
      }
    }
    const interaction = latestInteraction;
    if (interaction && !visibleNews.some(item => item.link === interaction.link && item.title === interaction.title && item.source === interaction.source)) latestInteraction = null;
    visibleMarkers = locations;
    map.setNewsLocations(locations);
    updateSelect(sourceSelect, [...new Set(news.map(item => item.source))].sort(), view.source ?? '', 'All sources');
    updateSelect(categorySelect, categories, view.category ?? '', 'All news panels');
    search.registerSource('news', news.map(item => ({ id: item.link, title: item.title, subtitle: item.source, data: item })));
    status.textContent = !Object.keys(digest.categories).length ? 'No news is available.' : digest.coverage?.servedStale ? 'Showing cached news.' : digest.coverage?.state === 'partial' ? 'Some news sources are unavailable.' : '';
  }

  function updateSelect(select: HTMLSelectElement, values: string[], value: string, label: string): void {
    select.replaceChildren(new Option(label, ''), ...values.map(value => new Option(DEFAULT_PANELS[value]?.name ?? value, value)));
    select.value = value;
  }

  function refuseNewsCategory(requestedCategory: string, reason: 'unknown_category' | 'ambiguous_category'): object {
    categoryNotice.textContent = reason === 'ambiguous_category'
      ? `The news category "${requestedCategory}" matches more than one loaded panel. Select a news category from the list. The current view has been kept.`
      : `The news category "${requestedCategory}" is not loaded. Select a news category from the list. The current view has been kept.`;
    categoryNotice.hidden = false;
    const receipt = { applied: false, reason, requestedCategory, view, categoryLabel: visibleCategoryLabel(), latestInteraction, center: map.getCenter(), map: map.getState() };
    publishContext(receipt);
    return receipt;
  }

  async function applyView(input: unknown, options: { reset?: boolean; keepCurrentView?: boolean; reloadLayers?: boolean; generation?: number; dropUnloadedCategory?: boolean } = {}): Promise<object> {
    const next = pluginNewsViewSchema.parse(input);
    const operation = viewQueue.then(() => {
      const desired = options.keepCurrentView ? { ...view } : { ...next };
      if (options.reloadLayers && desired.map_layers === undefined) desired.map_layers = view.map_layers ?? [];
      return updateView(desired, options.reset ?? false, options.generation, Boolean(options.reset || (!options.keepCurrentView && next.category !== undefined)), options.dropUnloadedCategory);
    });
    viewQueue = operation.catch(() => {});
    return operation;
  }

  // dropUnloadedCategory (deep links): a category the current digest lacks is dropped and the rest applies;
  // a tool call keeps its category refusal. Checked when the queued update runs, against the digest then.
  async function updateView(next: PluginNewsView, reset: boolean, generation?: number, clearCategoryNotice = false, dropUnloadedCategory = false): Promise<object> {
    const superseded = () => generation !== undefined && generation !== renderGeneration;
    if (superseded()) return { applied: false, superseded: true };
    let requestedCategory = next.category;
    if (requestedCategory) {
      const resolution = resolveNewsCategory(requestedCategory, loadedCategoryKeys());
      if ('reason' in resolution && !dropUnloadedCategory) return refuseNewsCategory(requestedCategory, resolution.reason);
      if ('reason' in resolution) {
        next = { ...next };
        delete next.category;
        requestedCategory = undefined;
      } else next = { ...next, category: resolution.category };
    }
    const intended = { ...(reset ? { map_layers: view.map_layers } : view), ...next };
    const selectedLayers = intended.map_layers ?? [];
    let snapshot: PluginHazardSnapshot | undefined;
    if (next.map_layers?.some(layer => layer === 'natural' || layer === 'fires')) {
      if (!digest) throw new Error('Wait for the dashboard response before loading map data.');
      if (!serverTools) throw new Error('Hazard snapshots are unavailable in this host.');
      const key = selectedLayers.filter(layer => layer === 'natural' || layer === 'fires').sort().join(',');
      let loaded = hazardCache.get(key);
      if (!loaded) {
        loaded = loadPluginHazardSnapshot(selectedLayers, args => request('tools/call', { name: 'get_natural_disasters', arguments: { ...args, ...(admission ? { panel_request: admission.token } : {}) } }));
        hazardCache.set(key, loaded);
        void loaded.catch(() => { if (hazardCache.get(key) === loaded) hazardCache.delete(key); });
      }
      snapshot = await loaded;
      if (superseded()) return { applied: false, superseded: true };
      if (requestedCategory) {
        const resolution = resolveNewsCategory(requestedCategory, loadedCategoryKeys());
        if ('reason' in resolution && !dropUnloadedCategory) return refuseNewsCategory(requestedCategory, resolution.reason);
        if ('reason' in resolution) delete intended.category;
        else intended.category = resolution.category;
      }
    }
    let renderer: object | undefined;
    if (next.renderer) {
      const authority = map.getViewportAuthorityToken();
      let result: MapRendererSwitchResult;
      try {
        result = next.renderer === 'globe' ? await map.switchToGlobe() : await map.switchToFlat();
        await map.whenViewportSettled();
      }
      catch (error) {
        if (error instanceof ViewportTransitionError && error.reason === 'viewport_interrupted') {
          // OrbitControls can settle before the wheel event reaches the authority listener.
          await new Promise<void>(resolve => setTimeout(resolve, 0));
        }
        if (superseded()) return { applied: false, superseded: true };
        try { await map.whenRendererReady(); }
        catch { throw error; }
        if (superseded()) return { applied: false, superseded: true };
        result = reconcileReadyRenderer(next.renderer);
        const interruptedByHuman = error instanceof ViewportTransitionError && error.reason === 'viewport_interrupted' && authority !== map.getViewportAuthorityToken();
        if (!interruptedByHuman) status.textContent = 'The map is available, but the requested view did not finish.';
        const receipt = { applied: false, reason: error instanceof ViewportTransitionError ? error.reason : 'renderer_transition_failed', view, categoryLabel: visibleCategoryLabel(), latestInteraction, renderer: result, center: map.getCenter(), map: map.getState(), viewport: { settled: false, ...(interruptedByHuman ? { interruptedBy: 'human' } : {}) } };
        publishContext(receipt);
        return receipt;
      }
      if (superseded()) return { applied: false, superseded: true };
      renderer = result;
      intended.renderer = result.mode;
      reconcileReadyRenderer(next.renderer);
    }
    if (next.time_range) {
      applyingTimeRange = true;
      try { map.setTimeRange(next.time_range); }
      finally { applyingTimeRange = false; }
    }
    if (next.country) {
      await preloadCountryGeometry();
      if (superseded()) return { applied: false, superseded: true };
      const country = getCountryMapFocus(next.country);
      if (!country) throw new Error('Country geography is unavailable.');
      const token = map.setCenter(country.lat, country.lon, country.zoom);
      await map.whenViewportSettled(token);
      if (superseded()) return { applied: false, superseded: true };
      map.highlightCountry(next.country);
    }
    if (next.map_zoom !== undefined && next.map_latitude === undefined && !next.country) {
      await map.whenRendererReady();
      if (superseded()) return { applied: false, superseded: true };
      const center = map.getCenter();
      if (!center) throw new Error('Map center is unavailable.');
      const token = map.setCenter(center.lat, center.lon, next.map_zoom);
      await map.whenViewportSettled(token);
      if (superseded()) return { applied: false, superseded: true };
    }
    if (next.map_latitude !== undefined && next.map_longitude !== undefined) {
      const token = map.setCenter(next.map_latitude, next.map_longitude, next.map_zoom);
      await map.whenViewportSettled(token);
      if (superseded()) return { applied: false, superseded: true };
    }
    if (snapshot) {
      if (snapshot.earthquakes) map.setEarthquakes(snapshot.earthquakes, { replaceEmpty: true });
      if (snapshot.events) map.setNaturalEvents(snapshot.events);
      if (snapshot.fires) map.setFires(snapshot.fires);
      hazardSnapshot = snapshot;
    }
    const layers = { ...map.getState().layers };
    for (const layer of PLUGIN_MAP_LAYERS) layers[layer] = selectedLayers.includes(layer);
    map.setLayers(layers);
    const effectiveLayers = PLUGIN_MAP_LAYERS.filter(layer => map.getState().layers[layer]);
    intended.map_layers = effectiveLayers;
    view = intended;
    for (const input of document.querySelectorAll<HTMLInputElement>('#pluginMapLayers input')) input.checked = effectiveLayers.includes(input.value as typeof PLUGIN_MAP_LAYERS[number]);
    const activeSources = [...(effectiveLayers.includes('natural') ? ['earthquakes', 'events'] : []), ...(effectiveLayers.includes('fires') ? ['fires'] : [])];
    const coverage = Object.fromEntries(Object.entries(hazardSnapshot?.coverage ?? {}).filter(([key]) => activeSources.includes(key)));
    mapStatus.textContent = effectiveLayers.some(layer => layer === 'natural' || layer === 'fires')
      ? `Global hazard snapshot (up to ${hazardSnapshot?.limitPerSource ?? 100}/source): ${Object.entries(coverage).map(([key, value]) => `${key}: ${value.accepted} valid, ${value.skipped} skipped`).join('; ')}. Country filters apply to news; time controls apply to the map.`
      : effectiveLayers.length ? 'Landmarks from WorldMonitor reference data; these do not show live activity.' : '';
    if (reset && !next.country) map.clearCountryHighlight();
    if (clearCategoryNotice) { categoryNotice.hidden = true; categoryNotice.textContent = ''; }
    renderDigest();
    if (next.query !== undefined) { search.open(); search.applyQuery(next.query); }
    countryBriefButton.disabled = !view.country;
    countryBriefButton.textContent = view.country ? `${view.country} country brief` : 'Select a country for its brief';
    const receipt = { applied: true, view, categoryLabel: visibleCategoryLabel(), latestInteraction, center: map.getCenter(), map: map.getState(), ...(hazardSnapshot && activeSources.length ? { hazardSnapshot: { coverage, loadedAt: hazardSnapshot.loadedAt, scope: 'global', limitPerSource: hazardSnapshot.limitPerSource } } : {}), ...(renderer ? { renderer } : {}) };
    publishContext(receipt);
    return receipt;
  }

  function visibleCategoryLabel(): string {
    return view.category ? DEFAULT_PANELS[view.category]?.name ?? view.category : 'All news panels';
  }

  function publishContext(receipt: object, { preserveViewportObservation = false } = {}): void {
    if (!preserveViewportObservation) {
      viewportObservation++;
      observedViewportAuthority = map.getViewportAuthorityToken();
    }
    if (modelContext) void request('ui/update-model-context', { content: [{ type: 'text', text: JSON.stringify(receipt) }] }).catch(() => {});
  }

  function reconcileReadyRenderer(requested?: 'globe' | 'flat'): MapRendererSwitchResult {
    const mode = map.isGlobeMode() ? 'globe' : 'flat';
    const renderer = map.isGlobeMode() ? 'globe' : map.isDeckGLActive() ? 'deck' : 'svg';
    view = { ...view, renderer: mode };
    for (const control of document.querySelectorAll<HTMLButtonElement>('#mapDimensionToggle button')) {
      control.classList.toggle('active', control.dataset.mode === mode);
    }
    return { renderer, mode, fallback: requested !== undefined && requested !== mode };
  }

  function recordNewsInteraction(article: Pick<NewsItem, 'link' | 'title' | 'source'>, displayLabel: string): boolean {
    const item = visibleNews.find(item => item.link === article.link && item.title === article.title && item.source === article.source);
    if (!item) return false;
    latestInteraction = { kind: 'news-article', link: item.link, title: item.title, source: item.source, displayLabel };
    return true;
  }

  async function focusNews(link: string, selectedItem?: NewsItem): Promise<object> {
    if (!link && !selectedItem) throw new Error('Select an article from the loaded news search results.');
    const generation = renderGeneration;
    const item = news.find(item => item.link === link && (!selectedItem || item === selectedItem));
    if (!item || !digest) throw new Error('This article is not in the current news snapshot.');
    const category = Object.entries(digest.categories).find(([, bucket]) => bucket.items.some(candidate => candidate.link === link && candidate.title === item.title && candidate.source === item.source))?.[0];
    const mapFocused = Number.isFinite(item.lat) && Number.isFinite(item.lon);
    const operation = applyView({ category, time_range: 'all', ...(mapFocused ? { map_latitude: item.lat, map_longitude: item.lon, map_zoom: 4 } : {}) }, { reset: true });
    const selectionQueue = viewQueue;
    await operation;
    if (generation !== renderGeneration) throw new Error('The news snapshot changed. Select the article again.');
    if (selectionQueue !== viewQueue) return { applied: false, superseded: true };
    if (!recordNewsInteraction(item, item.title)) throw new Error('This article is no longer in the current news view.');
    const panel = category ? panels.get(category) : undefined;
    if (panel && !panel.getElement().hidden && panel.hasNewsItem(item.link, item)) panel.scrollToNewsItem(item.link, item);
    const receipt = { applied: true, link, title: item.title, source: item.source, mapFocused, center: map.getCenter(), view, categoryLabel: visibleCategoryLabel(), latestInteraction };
    publishContext(receipt);
    return receipt;
  }

  function onHostMessage(event: MessageEvent): void {
    if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
    const message = event.data;
    if (!message.method && typeof message.id === 'number' && pending.has(message.id)) {
      const call = pending.get(message.id)!;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(String(message.error.message ?? 'Host request failed')));
      else call.resolve(message.result);
    }
    if (message.method === 'tools/list') send({ id: message.id, result: { tools: [
      { name: 'apply_news_view', title: 'Apply news and map view', description: 'Apply news filters, selected hazard/reference map layers and map view; returns the effective state and bounded global snapshot coverage after the map settles.', inputSchema: PLUGIN_NEWS_VIEW_INPUT_SCHEMA },
      { name: 'focus_news_article', title: 'Focus a news article', description: 'Focus an article already present in the current news snapshot and its supplied geographic location. Reports when no location is available.', inputSchema: { type: 'object', properties: { link: { type: 'string' } }, required: ['link'] } },
    ] } });
    if (message.method === 'tools/call') {
      void whenMounted.then(() => message.params?.name === 'apply_news_view' ? applyView(message.params.arguments ?? {})
        : message.params?.name === 'focus_news_article' && typeof message.params.arguments?.link === 'string' ? focusNews(message.params.arguments.link)
        : Promise.reject(new Error('Unknown news action or invalid arguments.')))
        .then(receipt => send({ id: message.id, result: { structuredContent: receipt, content: [{ type: 'text', text: JSON.stringify(receipt) }] } }))
        .catch(error => send({ id: message.id, result: { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : 'View action failed' }] } }));
    }
    if (message.method === 'ui/notifications/tool-input') {
      const args = message.params?.arguments ?? {};
      hostView = Object.fromEntries(Object.entries(args).filter(([key]) => !['jmespath', 'refresh', 'request_id'].includes(key)));
      hostBilling = args.refresh === true ? { refresh: true, request_id: typeof args.request_id === 'string' ? args.request_id : undefined } : { refresh: false };
    }
    if (message.method === 'ui/notifications/tool-result') {
      // The handshake finishes before the map exists; hold the latest result until it does.
      if (!mounted) queuedResult = { params: message.params };
      else renderHostResult(message.params);
    }
    if (message.method === 'ui/notifications/host-context-changed') {
      host = mergeHostContext(host, message.params);
      relayout();
      applyDeepLink();
    }
  }

  function renderHostResult(params: unknown): void {
    const openingResult = !openingResultSeen;
    openingResultSeen = true;
    // Later host results can echo the view's own tool calls, whose responses the view already handled.
    // Only a later digest renders; an echoed error or analysis result must not touch the status or panels.
    if (!openingResult && !carriesDigest(params)) return;
    void renderResult(params, false, openingResult).then(rendered => {
      if (rendered) applyDeepLink();
    }).catch(() => { status.textContent = 'The dashboard response is invalid. Previously loaded news remains visible.'; });
  }

  // A ChatGPT deep link opens this entrypoint with empty arguments and passes the view in the host context.
  // Each new link applies once, after the first dashboard result that renders (the opening one, or a refresh
  // after a failed opening), so that result's empty view cannot overwrite it.
  // A link that fails (map data or the renderer) stays retryable: the next successful render, such as
  // Refresh news, applies it again. A link the user interrupted by moving the map counts as applied.
  function applyDeepLink(): void {
    const url = host.deepLink;
    if (!url || url === appliedDeepLink || url === applyingDeepLink || !digest) return;
    const link = newsViewFromDeepLink(url);
    if (!link) { appliedDeepLink = url; return; }
    applyingDeepLink = url;
    // The view is leaving the last applied link, so a return to it (A, B, then A again) must apply again.
    appliedDeepLink = undefined;
    // A finished link counts as applied only while it is still the host's link. When the host moved on and
    // came back during the wait, the return was queued as a new application, so nothing is skipped.
    const settle = () => { if (host.deepLink === url) appliedDeepLink = url; };
    // A link replaces the whole view, so an omitted time range means all time for the news and the map alike.
    const linked: PluginNewsView = { time_range: 'all', ...link.view };
    // A category this dashboard did not load is dropped like any other invalid field; the rest still applies.
    void applyView(linked, { reset: true, dropUnloadedCategory: true }).then(receipt => {
      const outcome = receipt as { applied?: boolean; viewport?: { interruptedBy?: string } };
      if (outcome.applied !== false || outcome.viewport?.interruptedBy === 'human') settle();
    }, error => {
      // An interrupted map move (the country focus) means the map moved on; repeating it later would undo that.
      if (error instanceof ViewportTransitionError && error.reason === 'viewport_interrupted') { settle(); return; }
      status.textContent = 'The linked view could not be applied. Showing news with the previous filters.';
      mapStatus.textContent = error instanceof Error ? error.message : 'The linked map view is unavailable.';
    }).then(() => { if (applyingDeepLink === url) applyingDeepLink = undefined; });
  }

  function reportSize(): void {
    if (!layoutFlags(host).fillContainer) {
      const height = document.body.classList.contains('wm-refusal-only')
        ? Math.ceil(document.body.getBoundingClientRect().height)
        : document.documentElement.scrollHeight;
      send({ method: 'ui/notifications/size-changed', params: { height } });
    }
  }

  function relayout(): void {
    if (applyHostLayout(host, expandButton)) reportSize();
  }

  async function start(): Promise<void> {
    const channel = loaderHostChannel();
    if (!channel) window.addEventListener('message', onHostMessage);
    // Handshake before the map: Claude drops views that report initialized late.
    const initialized = await (channel?.initialized ?? request('ui/initialize', { appInfo: { name: 'WorldMonitor', version: '1.0.0' }, appCapabilities: { tools: {}, availableDisplayModes: ['inline', 'fullscreen'] }, protocolVersion: '2026-01-26' })) as { hostCapabilities?: { serverTools?: object; openLinks?: object; updateModelContext?: object } } | null | undefined;
    serverTools = Boolean(initialized?.hostCapabilities?.serverTools);
    modelContext = Boolean(initialized?.hostCapabilities?.updateModelContext);
    openLinks = Boolean(initialized?.hostCapabilities?.openLinks);
    host = hostContextFromInitialize(initialized);
    relayout();
    if (channel) channel.adopt(onHostMessage);
    else send({ method: 'ui/notifications/initialized' });
    await initI18n({ waitForFullTranslation: true });
    const layers: MapLayers = { ...DEFAULT_MAP_LAYERS };
    for (const key of Object.keys(layers) as Array<keyof MapLayers>) layers[key] = false;
    const workerModuleUrl = new URL(mapLibreWorkerAsset, import.meta.url).href;
    const workerResponse = await fetch(workerModuleUrl, { credentials: 'omit', signal: AbortSignal.timeout(15_000) });
    if (!workerResponse.ok) throw new Error(`Map worker could not load (${workerResponse.status})`);
    const workerBlobUrl = URL.createObjectURL(new Blob([await workerResponse.text()], { type: 'text/javascript' }));
    window.addEventListener('pagehide', () => URL.revokeObjectURL(workerBlobUrl), { once: true });
    // MapLibre's .cjs suffix selects classic mode; ChatGPT permits blob workers only.
    const workerUrl = `${workerBlobUrl}#maplibre.cjs`;
    map = new MapContainer(document.getElementById('mapContainer')!, { zoom: 1, pan: { x: 0, y: 0 }, view: 'global', layers, timeRange: 'all' }, false, {
      mapLibreWorkerUrl: workerUrl,
      preferDesktopRenderer: window.matchMedia('(hover: hover) and (pointer: fine)').matches,
    });
    const layerControls = document.createElement('fieldset');
    layerControls.id = 'pluginMapLayers';
    const legend = document.createElement('legend');
    legend.textContent = 'Map layers';
    layerControls.appendChild(legend);
    for (const layer of PLUGIN_MAP_LAYERS) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = layer;
      input.addEventListener('change', () => {
        const selected = PLUGIN_MAP_LAYERS.filter(key => layerControls.querySelector<HTMLInputElement>(`input[value="${key}"]`)!.checked);
        void applyView({ map_layers: selected }).catch(error => {
          for (const control of layerControls.querySelectorAll<HTMLInputElement>('input')) control.checked = view.map_layers?.includes(control.value as typeof PLUGIN_MAP_LAYERS[number]) ?? false;
          mapStatus.textContent = error instanceof Error ? error.message : 'Map layers could not be loaded. Previous map data remains visible.';
        });
      });
      label.append(input, LAYER_REGISTRY[layer].fallbackLabel);
      layerControls.appendChild(label);
    }
    const refreshMap = document.createElement('button');
    refreshMap.type = 'button';
    refreshMap.className = 'search-btn';
    refreshMap.textContent = 'Refresh map data';
    refreshMap.disabled = true;
    refreshMap.addEventListener('click', async () => {
      refreshMap.disabled = true;
      try { await refreshDashboard(); }
      catch (error) { mapStatus.textContent = error instanceof Error ? error.message : 'Map refresh failed. Previous map data remains visible.'; }
      finally { refreshMap.disabled = !serverTools; }
    });
    layerControls.appendChild(refreshMap);
    mapStatus = document.createElement('div');
    mapStatus.id = 'pluginMapStatus';
    mapStatus.setAttribute('role', 'status');
    document.getElementById('mapContainer')!.before(layerControls, mapStatus);
    document.getElementById('mapDimensionToggle')!.addEventListener('click', async event => {
      const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[data-mode]') : null;
      if (!button) return;
      try {
        await applyView({ renderer: button.dataset.mode });
      } catch { status.textContent = 'The requested map renderer is unavailable.'; }
    });
    map.onCountryClicked(country => { if (country.code) void applyView({ country: country.code }).catch(() => { status.textContent = 'Country view could not be applied.'; }); });
    map.onStateChanged(() => {
      const observation = ++viewportObservation;
      setTimeout(() => {
        if (mapClosed || observation !== viewportObservation) return;
        const authority = map.getViewportAuthorityToken();
        if (authority === observedViewportAuthority) return;
        void (async () => {
          await map.whenViewportSettled();
          await viewQueue;
          if (mapClosed || observation !== viewportObservation) return;
          await map.whenRendererReady();
          if (mapClosed || observation !== viewportObservation) return;
          observedViewportAuthority = authority;
          const renderer = reconcileReadyRenderer();
          publishContext({ view, categoryLabel: visibleCategoryLabel(), latestInteraction, renderer, center: map.getCenter(), map: map.getState(), viewport: { settled: true } });
        })().catch(() => {});
      }, 0);
    });
    map.onNewsClicked(item => {
      const article = item.article;
      if (!article || !visibleMarkers.some(marker => marker.title === item.title && marker.article?.link === article.link && marker.article.title === article.title && marker.article.source === article.source) || !recordNewsInteraction(article, item.title)) return;
      publishContext({ view, categoryLabel: visibleCategoryLabel(), latestInteraction, center: map.getCenter(), map: map.getState() }, { preserveViewportObservation: true });
    });
    map.onTimeRangeChanged(time_range => {
      if (applyingTimeRange) return;
      void applyView({ time_range }).catch(() => { status.textContent = 'Time range could not be applied.'; });
    });
    search = new SearchModal(document.body, { placeholder: 'Search news', scopes: ['all', 'signals'] });
    search.setCommandVisibleFn(() => false);
    search.setResultVisibleFn(result => result.type === 'news');
    search.setOnSelect(result => { void focusNews(result.id, result.data as NewsItem).catch(() => { status.textContent = 'The article location could not be applied.'; }); });

    for (const key of ['source', 'category'] as const) {
      const select = document.createElement('select');
      select.className = 'view-select';
      select.setAttribute('aria-label', key === 'source' ? 'News source' : 'News category');
      select.addEventListener('change', () => { void applyView({ [key]: select.value }).catch(() => { status.textContent = 'News filter could not be applied.'; }); });
      document.getElementById('pluginActions')!.appendChild(select);
      if (key === 'source') sourceSelect = select;
      else categorySelect = select;
    }
    countryBriefButton = document.createElement('button');
    countryBriefButton.type = 'button';
    countryBriefButton.className = 'search-btn';
    countryBriefButton.disabled = true;
    countryBriefButton.textContent = 'Select a country for its brief';
    countryBriefButton.addEventListener('click', () => {
      if (!view.country) return;
      void request('ui/message', { content: [{ type: 'text', text: `Open the WorldMonitor country brief for ${view.country}.` }] }).catch(() => { status.textContent = 'This host cannot open the country brief. Ask for this country’s brief in the conversation.'; });
    });
    document.getElementById('pluginActions')!.appendChild(countryBriefButton);
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'search-btn';
    clear.textContent = 'Clear filters';
    clear.addEventListener('click', () => { void applyView({ time_range: 'all' }, { reset: true }).catch(() => { status.textContent = 'Filters could not be cleared.'; }); });
    document.getElementById('pluginActions')!.appendChild(clear);
    const searchButton = document.createElement('button');
    searchButton.type = 'button';
    searchButton.className = 'search-btn';
    searchButton.textContent = 'Search news';
    searchButton.addEventListener('click', () => search.open());
    document.getElementById('pluginActions')!.appendChild(searchButton);
    document.addEventListener('click', event => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
      if (!link) return;
      if (!link.getAttribute('href')) {
        event.preventDefault();
        status.textContent = 'This article source link is unavailable.';
        return;
      }
      if (!/^https?:$/.test(link.protocol)) return;
      event.preventDefault();
      if (openLinks) void request('ui/open-link', { url: link.href }).catch(() => { status.textContent = 'The host could not open this link.'; });
      else status.textContent = 'Opening links is unavailable in this host.';
    });
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'search-btn';
    refresh.textContent = 'Refresh news';
    refresh.disabled = true;
    refresh.addEventListener('click', async () => {
      if (!serverTools) return;
      refresh.disabled = true;
      try { await refreshDashboard(); }
      catch (error) {
        if (!lastRefusalMessage) {
          status.textContent = error instanceof Error ? error.message : 'News refresh failed. Previously loaded news remains visible.';
        }
      }
      finally { refresh.disabled = false; }
    });
    document.getElementById('pluginActions')!.appendChild(refresh);
    refresh.disabled = !serverTools;
    refreshMap.disabled = !serverTools;
    expandButton = createExpandButton({
      className: 'search-btn plugin-expand-btn',
      request,
      getHost: () => host,
      setHost: next => { host = next; relayout(); },
      onRefused: () => { status.textContent = EXPAND_REFUSED; },
    });
    document.getElementById('pluginActions')!.appendChild(expandButton);
    relayout();
    const observer = new ResizeObserver(reportSize);
    observer.observe(document.body);
    window.addEventListener('pagehide', () => {
      mapClosed = true;
      viewportObservation++;
      observer.disconnect();
      for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('WorldMonitor view closed.')); }
      pending.clear();
      search.close();
      for (const panel of panels.values()) panel.destroy();
      map.destroy();
    }, { once: true });
    mounted = true;
    resolveMounted();
    if (queuedResult) {
      const { params } = queuedResult;
      queuedResult = undefined;
      renderHostResult(params);
    }
  }

  void start().catch(error => {
    rejectMounted(error);
    status.textContent = `WorldMonitor could not start: ${error instanceof Error ? error.message : 'unknown error'}`;
  });
}

if (document.documentElement.dataset.wmPluginManagedBoot === 'true') {
  const attempt = new URL(import.meta.url).pathname.match(/\/plugin\/assets\/boot-(\d+)\//)?.[1];
  const mountEvent = attempt ? 'wm-plugin-boot-' + attempt : 'wm-plugin-mount';
  document.addEventListener(mountEvent, mountPlugin, { once: true });
} else {
  mountPlugin();
}
