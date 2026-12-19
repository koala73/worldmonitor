import { Panel } from './Panel';
import { mlWorker } from '@/services/ml-worker';
import { generateSummary, type SummarizeOptions } from '@/services/summarization';
import { parallelAnalysis, type AnalyzedHeadline } from '@/services/parallel-analysis';
import { signalAggregator, type RegionalConvergence } from '@/services/signal-aggregator';
import { focalPointDetector } from '@/services/focal-point-detector';
import { stripOrefLabels } from '@/services/oref-alerts';
import { getCachedCountryScoreValue } from '@/services/cached-risk-scores';
import { getCachedPosture } from '@/services/cached-theater-posture';
import { isMobileDevice } from '@/utils';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import { assessCorroboration, badgePublisherCount, corroborationFlagHtml, evidenceFromCluster, evidenceFromStory, publisherRoster } from '@/utils/corroboration-flag';
import { describePublisherRoster, renderPublisherRosterHtml } from './news/publisher-roster';
import { collectBriefCitationSources, collectBriefSources, normalizeCachedBriefSources, renderBriefSourcesFooter, type BriefSource } from '@/utils/brief-sources';
import { formatIntelBrief } from '@/utils/format-intel-brief';
import { SITE_VARIANT } from '@/config';
import { deletePersistentCache, getPersistentCache, setPersistentCache } from '@/services/persistent-cache';
import { t } from '@/services/i18n';
import { getPanelDisplayName } from '@/services/panel-display-name';
import { isDesktopRuntime } from '@/services/runtime';
import { getAiFlowSettings, isAnyAiProviderEnabled, subscribeAiFlowChange } from '@/services/ai-flow-settings';
import { getActiveFrameworkForPanel, subscribeFrameworkChange } from '@/services/analysis-framework-store';
import { hasPremiumAccess } from '@/services/panel-gating';
import { FrameworkSelector } from './FrameworkSelector';
import { fetchServerInsights, getServerInsights, type ServerInsights, type ServerInsightStory } from '@/services/insights-loader';
import { computeISQ, type SignalQuality, type SignalQualityInput } from '@/utils/signal-quality';
import { TimeoutError, withTimeout } from '@/utils/with-timeout';
import { extractEntitiesFromTitle } from '@/services/entity-extraction';
import { getEntityIndex } from '@/services/entity-index';

import type { ClusteredEvent, FocalPoint } from '@/types';

const getAuthoritativeCountryScore = getCachedCountryScoreValue;

// The server snapshot is seeded from the full-variant digest only, so it is
// always the world brief. Only the client pipeline runs a variant prompt.
type BriefScope = 'world' | 'tech' | 'commodity' | 'energy';

function parseBriefScope(value: unknown): BriefScope {
  return value === 'tech' || value === 'commodity' || value === 'energy' ? value : 'world';
}

export class InsightsPanel extends Panel {
  private lastBriefUpdate = 0;
  private cachedBrief: string | null = null;
  private cachedBriefSources: BriefSource[] = [];
  private cachedBriefScope: BriefScope = 'world';
  private lastMissedStories: AnalyzedHeadline[] = [];
  private lastConvergenceZones: RegionalConvergence[] = [];
  private lastFocalPoints: FocalPoint[] = [];
  private lastClusters: ClusteredEvent[] = [];
  private paintedBriefLeadHtml: string | null = null;
  private paintedBriefMetaHtml: string | null = null;
  private aiFlowUnsubscribe: (() => void) | null = null;
  private frameworkUnsubscribe: (() => void) | null = null;
  private fwSelector: FrameworkSelector | null = null;
  private updateGeneration = 0;
  private static readonly BRIEF_COOLDOWN_MS = 120000; // 2 min cooldown (API has limits)
  private static readonly BRIEF_CACHE_KEY = 'summary:world-brief';
  // #4928: the server synthesis cites up to 12 sources — capping the cached
  // list at the legacy 6 orphans [7]/[8] citations on the early paint (#4890)
  // and client cooldown renders. Keep read + write on this shared bound.
  private static readonly BRIEF_CACHE_MAX_SOURCES = 12;
  // #7464: local paint wait only — do not pass this to fetchServerInsights.
  // The loader's shared AbortController follows the longest caller budget; a
  // 2500ms abort here would cut off the later 5s updateInsights recovery
  // (insights-loader.ts:166-168). Longer than the 1.2s FAST-tier abort so a
  // cold `?keys=insights` recovery can still win LCP, shorter than the 5s
  // fetch default so a hung request cannot replace the 0.6–1.0s skeleton
  // with a 5s blank. Same wait as the Pro-activation brief preview.
  private static readonly EARLY_PAINT_INSIGHTS_TIMEOUT_MS = 2500;

  constructor() {
    super({
      id: 'insights',
      title: getPanelDisplayName('insights'),
      showCount: false,
      infoTooltip: t('components.insights.infoTooltip'),
    });

    // Web-only: subscribe to AI flow changes so toggling providers re-runs analysis
    // Skip on mobile — only server-side insights are used there (no client-side AI)
    if (!isDesktopRuntime() && !isMobileDevice()) {
      this.aiFlowUnsubscribe = subscribeAiFlowChange((changedKey) => {
        if (changedKey === 'mapNewsFlash') return;
        void this.onAiFlowChanged();
      });
    }

    this.frameworkUnsubscribe = subscribeFrameworkChange('insights', () => {
      void this.updateInsights(this.lastClusters);
    });

    this.fwSelector = new FrameworkSelector({ panelId: 'insights', isPremium: hasPremiumAccess(), panel: this, note: t('components.insights.frameworkNote') });
    this.header.appendChild(this.fwSelector.el);

    // #4890: the World Brief text is the field LCP element in ~1/3 of desktop
    // views but normally paints only after clusters + hydration + sentiment
    // complete (p75 ~4.3s). Repeat visitors already have the previous brief in
    // the persistent cache — paint it with the shell so the LCP text lands in
    // the first paint window; the first real update pass overwrites it.
    void this.paintCachedBriefEarly();
  }

  private getTheaterPostureContext(): string {
    // The published levels only: a browser-side rating from raw flights would
    // disagree with the Strategic Posture panel (scripts/shared/theater-posture.js).
    const postures = getCachedPosture()?.postures ?? [];

    const significant = postures.filter(
      (p) => p.postureLevel === 'critical' || p.postureLevel === 'elevated' || p.strikeCapable
    );

    if (significant.length === 0) {
      return '';
    }

    const lines = significant.map((p) => {
      const parts: string[] = [];
      parts.push(`${p.theaterName}: ${p.totalAircraft} aircraft`);
      parts.push(`(${p.postureLevel.toUpperCase()})`);
      if (p.strikeCapable) parts.push('STRIKE CAPABLE');
      parts.push(`- ${p.summary}`);
      if (p.targetNation) parts.push(`Focus: ${p.targetNation}`);
      return parts.join(' ');
    });

    return `\n\nCRITICAL MILITARY POSTURE:\n${lines.join('\n')}`;
  }


  private async loadBriefFromCache(): Promise<boolean> {
    if (this.cachedBrief) return false;
    const entry = await getPersistentCache<{ summary: string; sources?: BriefSource[]; scope?: BriefScope }>(InsightsPanel.BRIEF_CACHE_KEY);
    if (!entry?.data?.summary) return false;
    const { sources, legacySourceShape } = normalizeCachedBriefSources(entry.data, InsightsPanel.BRIEF_CACHE_MAX_SOURCES);
    if (legacySourceShape) {
      void deletePersistentCache(InsightsPanel.BRIEF_CACHE_KEY);
      return false;
    }
    this.cachedBrief = entry.data.summary;
    this.cachedBriefSources = sources;
    this.cachedBriefScope = parseBriefScope(entry.data.scope);
    this.lastBriefUpdate = entry.updatedAt;
    return true;
  }

  /**
   * #4928 external review: the synthesis cites up to 8 stories — a 6-source
   * cap orphaned [7]/[8]. Cap to the payload's own citation index space
   * (bounded at BRIEF_CACHE_MAX_SOURCES defensively). Shared by every path
   * that renders a server brief so the citation bound cannot drift between
   * the early paint (#7118) and the full render.
   */
  private static serverBriefSources(insights: ServerInsights): BriefSource[] {
    return collectBriefCitationSources(
      insights.worldBriefSources ?? [],
      Math.min(
        InsightsPanel.BRIEF_CACHE_MAX_SOURCES,
        Math.max(6, insights.worldBriefSources?.length ?? 6),
      ),
    );
  }

  /**
   * #4890: early-paint the World Brief at construction time so the LCP text
   * block exists at shell paint instead of after the full insights pipeline.
   * Generation guards on BOTH sides of the async cache read keep this from
   * clobbering a real updateInsights() pass that races the IndexedDB read
   * (updateInsights bumps updateGeneration synchronously on entry, so a stale
   * early paint can never land on top of real content).
   *
   * #7118: the persistent cache only exists for REPEAT visitors, so before
   * this the early paint did nothing on a cold visit — the brief waited for
   * the whole pipeline and became the field LCP element at p75 ~3.5s (#7113,
   * docs/perf/field-lcp-dashboard-2026-08-24.md). `insights` rides the FAST
   * bootstrap tier (api/_bootstrap-tier-keys.js), so on a cold visit the
   * brief is usually already hydrated — fall back to it. The cache is still
   * preferred: it is the cheaper read and needs no bootstrap round trip.
   *
   * #7464: that fallback was a single synchronous sample. Panel construction
   * can lose the race with `populateCache` (or the 1.2s FAST-tier abort can
   * leave `insights` empty), so a cold visitor fell through to the slow
   * pipeline and the brief became LCP at p75 2.5–8s. Await the coalesced
   * on-demand fetch when the sync read misses; fetchServerInsights memoises
   * on success, so updateInsights() still sees the payload. Race a local
   * 2500ms wait via withTimeout — do not pass that budget into
   * fetchServerInsights, or the shared abort would kill the request before
   * updateInsights can join with the 5s recovery.
   */
  private async paintCachedBriefEarly(): Promise<void> {
    if (this.signal.aborted || this.updateGeneration > 0) return;
    await this.loadBriefFromCache();
    if (this.signal.aborted || this.updateGeneration > 0) return;

    let brief = this.cachedBrief;
    let sources = this.cachedBriefSources;
    let scope = this.cachedBriefScope;
    let extrasHtml = '';
    if (!brief) {
      let server = getServerInsights();
      if (!server) {
        try {
          server = await withTimeout(
            fetchServerInsights(),
            InsightsPanel.EARLY_PAINT_INSIGHTS_TIMEOUT_MS,
            'insights-early-paint',
          );
        } catch (err) {
          if (!(err instanceof TimeoutError)) throw err;
        }
        if (this.signal.aborted || this.updateGeneration > 0) return;
        // Bootstrap populateCache may have landed while the fetch raced.
        server ??= getServerInsights();
      }
      if (server?.worldBrief) {
        brief = server.worldBrief;
        sources = InsightsPanel.serverBriefSources(server);
        scope = 'world';
        extrasHtml = this.renderBriefExtras(server);
      }
    }
    if (!brief) return;
    if (this.signal.aborted || this.updateGeneration > 0) return;

    const briefLeadHtml = this.renderWorldBriefLead(brief, sources, scope);
    const briefMetaHtml = this.renderWorldBriefMeta(sources, extrasHtml);
    const briefHtml = this.composeWorldBrief(briefLeadHtml, briefMetaHtml);
    this.setDataBadge('cached');
    this.setSafeContentFirstPaint(unsafeRawHtml(
      briefHtml,
      'renderWorldBrief formats and links the cached summary (#4890 early brief paint)',
    ), () => {
      this.paintedBriefLeadHtml = briefLeadHtml;
      this.paintedBriefMetaHtml = briefMetaHtml;
      this.reportDataPainted();
    });
  }

  private extractISQInput(cluster: ClusteredEvent): SignalQualityInput {
    const entities = extractEntitiesFromTitle(cluster.primaryTitle);
    const idx = getEntityIndex();
    // Keyword matches (confidence 0.7) are ambiguous for shared-actor terms like
    // "hezbollah" (→ IR + IL) or "hamas" (→ IL + QA). Only trust alias matches
    // (direct country name mention, confidence ≥ 0.85) for ISQ country attribution.
    const countryEntity = entities.find(
      e => e.matchType === 'alias' && idx.byId.get(e.entityId)?.type === 'country'
    );
    return {
      sourceCount: cluster.sourceCount,
      isAlert: cluster.isAlert,
      sourceTier: cluster.topSources?.[0]?.tier ?? undefined,
      threatLevel: cluster.threat?.level ?? undefined,
      velocity: cluster.velocity ?? undefined,
      countryCode: countryEntity?.entityId ?? null,
    };
  }

  private selectTopStories(
    clusters: ClusteredEvent[],
    maxCount: number,
    focalFn: (code: string) => { focalScore: number; urgency: string } | null,
    ciiFn: (code: string) => number | null,
    isFocalReadyFn: () => boolean,
  ): Array<{ cluster: ClusteredEvent; isq: SignalQuality }> {
    const allScored = clusters.map(c => ({
      cluster: c,
      isq: computeISQ(this.extractISQInput(c), focalFn, ciiFn, isFocalReadyFn),
    }));

    const candidates = allScored.filter(({ cluster: c, isq }) =>
      c.sourceCount >= 2 ||
      c.isAlert ||
      (c.velocity && c.velocity.level !== 'normal') ||
      isq.composite > 0.55 ||
      isq.tier === 'strong'
    );

    const sorted = candidates.sort((a, b) => b.isq.composite - a.isq.composite);

    const selected: Array<{ cluster: ClusteredEvent; isq: SignalQuality }> = [];
    const sourceCount = new Map<string, number>();
    const MAX_PER_SOURCE = 3;

    for (const item of sorted) {
      const source = item.cluster.primarySource;
      const count = sourceCount.get(source) ?? 0;
      if (count < MAX_PER_SOURCE) {
        selected.push(item);
        sourceCount.set(source, count + 1);
      }
      if (selected.length >= maxCount) break;
    }

    return selected;
  }

  private clearPaintedBriefState(): void {
    this.paintedBriefLeadHtml = null;
    this.paintedBriefMetaHtml = null;
  }

  private setProgress(step: number, total: number, message: string): void {
    this.clearPaintedBriefState();
    const percent = Math.round((step / total) * 100);
    this.setSafeContent(unsafeRawHtml(`
      <div class="insights-progress">
        <div class="insights-progress-bar">
          <div class="insights-progress-fill" style="width: ${percent}%"></div>
        </div>
        <div class="insights-progress-info">
          <span class="insights-progress-step">${t('components.insights.step', { step: String(step), total: String(total) })}</span>
          <span class="insights-progress-message">${message}</span>
        </div>
      </div>
    `, 'legacy Panel.setContent() migration'));
  }

  public async updateInsights(clusters: ClusteredEvent[]): Promise<void> {
    this.lastClusters = clusters;
    this.updateGeneration++;
    const thisGeneration = this.updateGeneration;

    // Try server-side pre-computed insights first (instant, works even without clusters)
    let serverInsights = getServerInsights();
    if (!serverInsights) {
      // Bootstrap hydration miss (mobile fast-tier abort on 4G, stale cache,
      // or single-shot getHydratedData already consumed). On-demand refetch
      // via the bootstrap key-filter endpoint covers all three cases —
      // critical for mobile where the client-side LLM fallback is gated off,
      // and a free win for desktop (no client LLM cost when server data is
      // recoverable). Mirrors the AAIISentimentPanel pattern.
      if (this.updateGeneration !== thisGeneration) return;
      serverInsights = await fetchServerInsights();
      if (this.updateGeneration !== thisGeneration) return;
    }
    if (serverInsights) {
      await this.updateFromServer(serverInsights, clusters, thisGeneration);
      return;
    }

    if (clusters.length === 0) {
      this.clearPaintedBriefState();
      this.setDataBadge('unavailable');
      this.setSafeContent(unsafeRawHtml(`<div class="insights-empty">${t('components.insights.waitingForData')}</div>`, 'legacy Panel.setContent() migration'));
      return;
    }

    // Fallback: full client-side pipeline (skip on mobile — too heavy)
    if (isMobileDevice()) {
      this.clearPaintedBriefState();
      this.setDataBadge('unavailable');
      this.setSafeContent(unsafeRawHtml(`<div class="insights-empty">${t('components.insights.waitingForData')}</div>`, 'legacy Panel.setContent() migration'));
      return;
    }
    await this.updateFromClient(clusters, thisGeneration);
  }

  private async updateFromServer(
    serverInsights: ServerInsights,
    clusters: ClusteredEvent[],
    thisGeneration: number,
  ): Promise<void> {
    const totalSteps = 2;

    try {
      // Clear stale ML-detected stories when clusters are empty (e.g. clustering
      // failed) so unrelated missed stories don't render next to server insights
      if (clusters.length === 0) {
        this.lastMissedStories = [];
      }

      // Step 1: Signal aggregation (client-side, depends on real-time map data)
      // Do not overwrite an already-painted World Brief with a progress bar —
      // wiping and re-creating `.brief-para` resets Chrome's LCP clock.
      if (!this.paintedBriefLeadHtml) {
        this.setProgress(1, totalSteps, t('components.insights.loadingServerInsights'));
      }

      let signalSummary: ReturnType<typeof signalAggregator.getSummary>;
      if (SITE_VARIANT === 'full') {
        // An empty list clears earlier theater signals; the posture cache returns
        // null once it expires.
        signalAggregator.ingestTheaterPostures(getCachedPosture()?.postures ?? []);
        signalSummary = signalAggregator.getSummary();
        this.lastConvergenceZones = signalSummary.convergenceZones;
        this.lastFocalPoints = focalPointDetector.analyze(clusters, signalSummary).focalPoints;
      } else {
        this.lastConvergenceZones = [];
        this.lastFocalPoints = [];
      }

      if (this.updateGeneration !== thisGeneration) return;

      // Step 2: Re-sort server stories by ISQ (shallow copy to avoid mutating cache)
      if (!this.paintedBriefLeadHtml) {
        this.setProgress(2, totalSteps, t('components.insights.analyzingSentiment'));
      }
      const focalFnServer = (code: string) => {
        const fp = focalPointDetector.getFocalPointForCountry(code);
        return (fp && (fp.signalCount > 0 || fp.signalTypes.includes('active_strike'))) ? fp : null;
      };
      const isFocalReadyServer = () => (focalPointDetector.getLastSummary()?.topCountries.some(
        fp => fp.signalCount > 0 || fp.signalTypes.includes('active_strike')
      ) ?? false);
      const sortedStories = [...serverInsights.topStories].sort((a, b) => {
        const isqA = computeISQ(
          { sourceCount: a.sourceCount, isAlert: a.isAlert, threatLevel: a.threatLevel ?? undefined, countryCode: a.countryCode, velocity: a.velocity },
          focalFnServer, getAuthoritativeCountryScore, isFocalReadyServer,
        );
        const isqB = computeISQ(
          { sourceCount: b.sourceCount, isAlert: b.isAlert, threatLevel: b.threatLevel ?? undefined, countryCode: b.countryCode, velocity: b.velocity },
          focalFnServer, getAuthoritativeCountryScore, isFocalReadyServer,
        );
        return isqB.composite - isqA.composite;
      });

      // Sentiment classification uses positional indexing — must happen AFTER re-sort
      const titles = sortedStories.slice(0, 5).map(s => s.primaryTitle);

      // #7118: the brief is already in hand, so paint it BEFORE the sentiment
      // worker round trip rather than after. Preserve the existing summary node
      // when its text and citations already match (updating only details /
      // freshness metadata separately) so Chrome keeps the earlier LCP paint.
      if (serverInsights.worldBrief) {
        const worldBriefSources = InsightsPanel.serverBriefSources(serverInsights);
        const preSentimentLeadHtml = this.renderWorldBriefLead(
          serverInsights.worldBrief,
          worldBriefSources,
          'world',
        );
        const preSentimentMetaHtml = this.renderWorldBriefMeta(
          worldBriefSources,
          this.renderBriefExtras(serverInsights),
        );
        const preserved = this.paintedBriefLeadHtml === preSentimentLeadHtml
          && (
            this.paintedBriefMetaHtml === preSentimentMetaHtml
            || this.setSafeContentPreservingLead(
              '.insights-brief',
              null,
              () => {
                this.paintedBriefMetaHtml = preSentimentMetaHtml;
                this.reportDataPainted();
              },
              {
                afterSelector: '.insights-brief-text',
                html: unsafeRawHtml(
                  preSentimentMetaHtml,
                  'renderWorldBrief updates details/freshness metadata without replacing summary node',
                ),
              },
            )
          );
        if (!preserved) {
          this.setSafeContentFirstPaint(unsafeRawHtml(
            this.composeWorldBrief(preSentimentLeadHtml, preSentimentMetaHtml),
            'renderWorldBrief formats and links the server summary (#7118 pre-sentiment paint)',
          ), () => {
            this.paintedBriefLeadHtml = preSentimentLeadHtml;
            this.paintedBriefMetaHtml = preSentimentMetaHtml;
            this.reportDataPainted();
          });
        }
      }

      let sentiments: Array<{ label: string; score: number }> | null = null;
      if (mlWorker.isAvailable) {
        sentiments = await mlWorker.classifySentiment(titles).catch(() => null);
      }

      if (this.updateGeneration !== thisGeneration) return;

      this.setDataBadge('live');
      this.renderServerInsights({ ...serverInsights, topStories: sortedStories }, sentiments);
    } catch (error) {
      console.error('[InsightsPanel] Server path error, falling back:', error);
      await this.updateFromClient(clusters, thisGeneration);
    }
  }

  private async updateFromClient(clusters: ClusteredEvent[], thisGeneration: number): Promise<void> {
    if (this.updateGeneration !== thisGeneration) return;
    this.lastMissedStories = [];

    // Web-only: if no AI providers enabled, show disabled state
    if (!isDesktopRuntime() && !isAnyAiProviderEnabled()) {
      this.setDataBadge('unavailable');
      this.renderDisabledState();
      return;
    }

    // Build summarize options from AI flow settings (web) or defaults (desktop)
    const aiFlow = isDesktopRuntime() ? { cloudLlm: true, browserModel: true } : getAiFlowSettings();
    const summarizeOpts: SummarizeOptions = {
      skipCloudProviders: !aiFlow.cloudLlm,
      skipBrowserFallback: !aiFlow.browserModel,
    };

    const totalSteps = 3;

    try {
      // Step 1: Signal aggregation + focal point detection (must run BEFORE ranking)
      this.setProgress(1, totalSteps, t('components.insights.rankingStories'));

      // Run parallel multi-perspective analysis in background
      const parallelPromise = parallelAnalysis.analyzeHeadlines(clusters).then(report => {
        return report.missedByKeywords;
      }).catch(err => {
        console.warn('[ParallelAnalysis] Error:', err);
        return [];
      });

      let signalSummary: ReturnType<typeof signalAggregator.getSummary>;
      let focalSummary: ReturnType<typeof focalPointDetector.analyze>;

      if (SITE_VARIANT === 'full') {
        // An empty list clears earlier theater signals; the posture cache returns
        // null once it expires.
        signalAggregator.ingestTheaterPostures(getCachedPosture()?.postures ?? []);
        signalSummary = signalAggregator.getSummary();
        this.lastConvergenceZones = signalSummary.convergenceZones;
        focalSummary = focalPointDetector.analyze(clusters, signalSummary);
        this.lastFocalPoints = focalSummary.focalPoints;
      } else {
        signalSummary = {
          timestamp: new Date(),
          totalSignals: 0,
          byType: {} as Record<string, number>,
          convergenceZones: [],
          topCountries: [],
          aiContext: '',
        };
        focalSummary = {
          focalPoints: [],
          aiContext: '',
          timestamp: new Date(),
          topCountries: [],
          topCompanies: [],
        };
        this.lastConvergenceZones = [];
        this.lastFocalPoints = [];
      }

      // Rank stories with fresh focal + CII context
      const focalFn = (code: string) => {
        const fp = focalPointDetector.getFocalPointForCountry(code);
        return (fp && (fp.signalCount > 0 || fp.signalTypes.includes('active_strike'))) ? fp : null;
      };
      const isFocalReady = () => (focalPointDetector.getLastSummary()?.topCountries.some(
        fp => fp.signalCount > 0 || fp.signalTypes.includes('active_strike')
      ) ?? false);
      const importantItems = this.selectTopStories(clusters, 8, focalFn, getAuthoritativeCountryScore, isFocalReady);
      const importantClusters = importantItems.map(({ cluster }) => cluster);

      if (importantClusters.length === 0) {
        this.clearPaintedBriefState();
        this.setSafeContent(unsafeRawHtml(`<div class="insights-empty">${t('components.insights.noStories')}</div>`, 'legacy Panel.setContent() migration'));
        return;
      }

      // Cap titles sent to AI at 5 to reduce entity conflation in small models
      // Strip OREF translation labels (ALERT[id]:, AREAS[id]:) that may leak into cluster titles
      const titles = importantClusters.slice(0, 5).map(c => stripOrefLabels(c.primaryTitle));
      const currentBriefSources = collectBriefSources(
        importantClusters.slice(0, 5).map((cluster) => ({
          primaryTitle: stripOrefLabels(cluster.primaryTitle),
          primarySource: cluster.primarySource,
          primaryLink: cluster.primaryLink,
          pubDate: cluster.lastUpdated,
        })),
        6,
      );

      // Step 2: Analyze sentiment (browser-based, fast)
      this.setProgress(2, totalSteps, t('components.insights.analyzingSentiment'));
      let sentiments: Array<{ label: string; score: number }> | null = null;

      if (mlWorker.isAvailable) {
        sentiments = await mlWorker.classifySentiment(titles).catch(() => null);
      }
      if (this.updateGeneration !== thisGeneration) return;

      // Step 3: Generate World Brief (with cooldown)
      await this.loadBriefFromCache();
      if (this.updateGeneration !== thisGeneration) return;

      let worldBrief = this.cachedBrief;
      const now = Date.now();

      if (!worldBrief || now - this.lastBriefUpdate > InsightsPanel.BRIEF_COOLDOWN_MS) {
        this.setProgress(3, totalSteps, t('components.insights.generatingBrief'));

        // Pass focal point context + theater posture to AI for correlation-aware summarization
        // Tech variant: no geopolitical context, just tech news summarization
        // Commodity variant: commodities-specific framing for gold/metals/energy markets
        // Energy variant: energy-specific framing — pipelines, chokepoints, shortages, disruptions
        const theaterContext = SITE_VARIANT === 'full' ? this.getTheaterPostureContext() : '';
        let geoContext = SITE_VARIANT === 'full'
          ? (focalSummary.aiContext || signalSummary.aiContext) + theaterContext
          : SITE_VARIANT === 'commodity'
            ? 'You are generating a commodities market brief. Focus on gold and precious metals price movements, mining supply risks, energy market dynamics, and macro factors driving commodity prices. Highlight supply disruptions, geopolitical risks to mining regions, central bank gold activity, and USD/inflation trends.'
            : SITE_VARIANT === 'energy'
              ? 'You are generating a global energy-intelligence brief. Focus on physical supply: oil & gas pipeline status and disruptions (Druzhba, Nord Stream, TurkStream, Power of Siberia, CPC), chokepoint flow (Hormuz, Malacca, Suez, Bab el-Mandeb, Turkish Straits, Danish Straits, Panama), storage levels (EU gas, US SPR, IEA stocks, days-of-cover), fuel shortages (jet / petrol / diesel / heating oil), refinery outages, LNG flows, OPEC+ production signals, and sanctions impacts. Prefer physical constraints and evidence-grounded status changes over price commentary. Attribute every flow figure to its source (AIS calibration, operator disclosure, regulator data) — never ship a bare conclusion.'
              : '';
        const insightsFw = getActiveFrameworkForPanel('insights');
        if (insightsFw) {
          geoContext = `${geoContext}\n\n---\nAnalytical Framework:\n${insightsFw.systemPromptAppend}`;
        }
        const result = await generateSummary(titles, (_step, _total, msg) => {
          // Show sub-progress for summarization
          this.setProgress(3, totalSteps, t('components.insights.generatingBriefSub', { msg }));
        }, geoContext, undefined, summarizeOpts);

        if (this.updateGeneration !== thisGeneration) return;

        if (result) {
          worldBrief = result.summary;
          this.cachedBrief = worldBrief;
          this.cachedBriefSources = currentBriefSources;
          this.cachedBriefScope = parseBriefScope(SITE_VARIANT);
          this.lastBriefUpdate = now;
          void setPersistentCache(InsightsPanel.BRIEF_CACHE_KEY, {
            summary: worldBrief,
            sources: currentBriefSources,
            scope: this.cachedBriefScope,
          });
        }
      } else {
        this.setProgress(3, totalSteps, t('components.insights.usingCachedBrief'));
      }

      this.setDataBadge(worldBrief ? 'live' : 'unavailable');

      const briefSources = this.cachedBriefSources.length > 0 ? this.cachedBriefSources : currentBriefSources;
      // #7464: the brief is already in hand. #7118 named holding it behind
      // the parallel-analysis await and did not ship the change — that wait
      // held `#insightsContent .brief-para` until ONNX NER/embeddings
      // finished, which is the 8.7s-of-pure-render-delay cohort. Missed-story
      // chrome is debug-gated; re-render when the analysis lands. Do not
      // setProgress(4) here: that would replace the brief with a bar and put
      // the wait back on LCP.
      this.renderInsights(importantItems, sentiments, worldBrief, briefSources, this.cachedBriefScope);

      const missedStories = await parallelPromise;

      if (this.updateGeneration !== thisGeneration) return;

      this.lastMissedStories = missedStories;
      this.renderInsights(importantItems, sentiments, worldBrief, briefSources, this.cachedBriefScope);
    } catch (error) {
      console.error('[InsightsPanel] Error:', error);
      this.clearPaintedBriefState();
      this.showError();
    }
  }

  private renderInsights(
    items: Array<{ cluster: ClusteredEvent; isq: SignalQuality }>,
    sentiments: Array<{ label: string; score: number }> | null,
    worldBrief: string | null,
    worldBriefSources: BriefSource[],
    briefScope: BriefScope,
  ): void {
    const clusters = items.map(({ cluster }) => cluster);
    const briefLeadHtml = worldBrief ? this.renderWorldBriefLead(worldBrief, worldBriefSources, briefScope) : null;
    const briefMetaHtml = worldBrief ? this.renderWorldBriefMeta(worldBriefSources) : null;
    const briefHtml = briefLeadHtml && briefMetaHtml !== null
      ? this.composeWorldBrief(briefLeadHtml, briefMetaHtml)
      : '';
    const focalPointsHtml = this.renderFocalPoints();
    const convergenceHtml = this.renderConvergenceZones();
    const sentimentOverview = this.renderSentimentOverview(sentiments);
    const breakingHtml = this.renderBreakingStories(items, sentiments);
    const statsHtml = this.renderStats(clusters);
    const missedHtml = this.renderMissedStories();

    this.setSafeContent(unsafeRawHtml(`
      ${briefHtml}
      ${focalPointsHtml}
      ${convergenceHtml}
      ${sentimentOverview}
      ${statsHtml}
      <div class="insights-section">
        <div class="insights-section-title">${t('components.insights.breakingConfirmed')}</div>
        ${breakingHtml}
      </div>
      ${missedHtml}
    `, 'legacy Panel.setContent() migration'), () => {
      this.paintedBriefLeadHtml = briefLeadHtml;
      this.paintedBriefMetaHtml = briefMetaHtml;
      this.reportDataPainted();
    });
  }

  private renderServerInsights(
    insights: ServerInsights,
    sentiments: Array<{ label: string; score: number }> | null,
  ): void {
    const worldBriefSources = InsightsPanel.serverBriefSources(insights);
    const briefLeadHtml = insights.worldBrief
      ? this.renderWorldBriefLead(insights.worldBrief, worldBriefSources, 'world')
      : null;
    const briefMetaHtml = insights.worldBrief
      ? this.renderWorldBriefMeta(worldBriefSources, this.renderBriefExtras(insights))
      : null;
    const briefHtml = briefLeadHtml && briefMetaHtml !== null
      ? this.composeWorldBrief(briefLeadHtml, briefMetaHtml)
      : '';
    if (insights.worldBrief) {
      // #4890: keep the persistent brief cache warm from the dominant server
      // path (previously only the client-LLM fallback wrote it, so repeat
      // visitors had an empty cache and nothing to early-paint at boot).
      this.cachedBrief = insights.worldBrief;
      this.cachedBriefSources = worldBriefSources;
      this.cachedBriefScope = 'world';
      this.lastBriefUpdate = Date.now();
      void setPersistentCache(InsightsPanel.BRIEF_CACHE_KEY, {
        summary: insights.worldBrief,
        sources: this.cachedBriefSources,
        scope: this.cachedBriefScope,
      });
    }
    const focalPointsHtml = this.renderFocalPoints();
    const convergenceHtml = this.renderConvergenceZones();
    const sentimentOverview = this.renderSentimentOverview(sentiments);
    const storiesHtml = this.renderServerStories(insights.topStories, sentiments);
    const statsHtml = this.renderServerStats(insights);
    const provenanceHtml = this.renderProvenance(insights);
    const missedHtml = this.renderMissedStories();

    const tailHtml = `
      ${focalPointsHtml}
      ${convergenceHtml}
      ${sentimentOverview}
      ${statsHtml}
      ${provenanceHtml}
      <div class="insights-section">
        <div class="insights-section-title">${t('components.insights.breakingConfirmed')}</div>
        ${storiesHtml}
      </div>
      ${missedHtml}
    `;

    if (
      briefLeadHtml
      && briefMetaHtml !== null
      && this.paintedBriefLeadHtml === briefLeadHtml
      && this.setSafeContentPreservingLead(
        '.insights-brief',
        unsafeRawHtml(tailHtml, 'legacy Panel.setContent() migration'),
        () => {
          this.paintedBriefMetaHtml = briefMetaHtml;
          this.reportDataPainted();
        },
        this.paintedBriefMetaHtml === briefMetaHtml
          ? undefined
          : {
            afterSelector: '.insights-brief-text',
            html: unsafeRawHtml(
              briefMetaHtml,
              'renderWorldBrief updates details/freshness metadata without replacing summary node',
            ),
          },
      )
    ) {
      return;
    }

    this.setSafeContentFirstPaint(unsafeRawHtml(`
      ${briefHtml}
      ${tailHtml}
    `, 'legacy Panel.setContent() migration'), () => {
      this.paintedBriefLeadHtml = briefLeadHtml;
      this.paintedBriefMetaHtml = briefMetaHtml;
      this.reportDataPainted();
    });
  }

  private renderServerStories(
    stories: ServerInsightStory[],
    sentiments: Array<{ label: string; score: number }> | null,
  ): string {
    return stories.map((story, i) => {
      const sentiment = sentiments?.[i];
      const sentimentClass = sentiment?.label === 'negative' ? 'negative' :
        sentiment?.label === 'positive' ? 'positive' : 'neutral';

      const badges: string[] = [];

      // #6428: the "✓ N sources" badge is a corroboration claim, so it counts
      // PUBLISHERS. story.sourceCount is the article count — nine reprints of
      // one wire across one newsroom's feeds rendered "✓ 9 sources". The
      // number is the corroboration verdict's, so it matches the roster
      // summary; a pre-#6428 payload never falls back to the article count.
      const storyEvidence = evidenceFromStory(story);
      const storyCorroboration = assessCorroboration(storyEvidence);
      const storyPublishers = badgePublisherCount(storyCorroboration, story.uniqueSourceCount ?? 0);
      if (storyPublishers >= 3) {
        badges.push(`<span class="insight-badge confirmed">✓ ${t('components.insights.sources', { count: storyPublishers })}</span>`);
      } else if (storyPublishers >= 2) {
        badges.push(`<span class="insight-badge multi">${t('components.insights.sources', { count: storyPublishers })}</span>`);
      }
      const storyFlag = corroborationFlagHtml(storyCorroboration);
      if (storyFlag) badges.push(storyFlag);
      const rosterView = describePublisherRoster(storyCorroboration, publisherRoster(storyEvidence));

      if (story.isAlert) {
        badges.push(`<span class="insight-badge alert">⚠ ${t('components.insights.alert')}</span>`);
      }

      if (Number.isFinite(story.credibilityScore)) {
        const cred = Math.round(story.credibilityScore as number);
        const band = cred < 40 ? 'low' : cred < 70 ? 'medium' : 'high';
        badges.push(`<span class="insight-badge credibility ${band}" title="Credibility ${cred}/100 — source reliability, not newsworthiness">CRED ${cred}</span>`);
      }

      const VALID_THREAT_LEVELS = ['critical', 'high', 'elevated', 'moderate', 'medium', 'low', 'info'];
      if (story.threatLevel === 'critical' || story.threatLevel === 'high') {
        const safeThreat = VALID_THREAT_LEVELS.includes(story.threatLevel) ? story.threatLevel : 'moderate';
        badges.push(`<span class="insight-badge velocity ${safeThreat}">${escapeHtml(story.category)}</span>`);
      }

      return `
        <div class="insight-story">
          <div class="insight-story-header">
            <span class="insight-sentiment-dot ${sentimentClass}"></span>
            <span class="insight-story-title">${escapeHtml(story.primaryTitle.slice(0, 100))}${story.primaryTitle.length > 100 ? '...' : ''}</span>
          </div>
          ${badges.length > 0 ? `<div class="insight-badges">${badges.join('')}</div>` : ''}
          ${rosterView ? renderPublisherRosterHtml(rosterView) : ''}
        </div>
      `;
    }).join('');
  }

  private renderProvenance(insights: ServerInsights): string {
    // #4920: the completeness stamp. Absent on pre-rollout payloads.
    const prov = insights.provenance;
    if (!prov || !prov.storiesConsidered) return '';
    return `
      <div class="insights-provenance" title="${t('components.insights.provenanceTitle')}">
        ${t('components.insights.compiledFrom', {
          stories: String(prov.storiesConsidered),
          sources: String(prov.sourcesConsidered),
        })}
      </div>
    `;
  }

  private renderServerStats(insights: ServerInsights): string {
    return `
      <div class="insights-stats">
        <div class="insight-stat panel-stat">
          <span class="insight-stat-value panel-stat-value">${insights.multiSourceCount}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.multiSource')}</span>
        </div>
        <div class="insight-stat panel-stat">
          <span class="insight-stat-value panel-stat-value">${insights.fastMovingCount}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.fastMoving')}</span>
        </div>
        <div class="insight-stat panel-stat">
          <span class="insight-stat-value panel-stat-value">${insights.clusterCount}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.clusters')}</span>
        </div>
      </div>
    `;
  }

  /** #4921: cited per-story lines behind a disclosure + staleness footer. */
  private renderBriefExtras(insights: ServerInsights): string {
    const lines = Array.isArray(insights.briefStoryLines) ? insights.briefStoryLines : [];
    const sources = insights.worldBriefSources ?? [];
    const linesHtml = lines.length > 0
      ? `<details class="insights-brief-details">
          <summary>${escapeHtml(t('components.insights.briefStoryDetails', { count: String(lines.length) }))}</summary>
          <ol class="insights-brief-lines">${lines
            .map((line) => `<li>${formatIntelBrief(line.text, { sources })
              .replace(/^<div class="brief-para">/, '')
              .replace(/<\/div>$/, '')
              .replace(/^<p>/, '')
              .replace(/<\/p>$/, '')}</li>`)
            .join('')}</ol>
        </details>`
      : '';
    let footer = '';
    const generatedMs = new Date(insights.generatedAt).getTime();
    const newestMs = insights.sourceAgeRange?.newestMs;
    // Pre-rollout payloads lack sourceAgeRange — omit the footer rather
    // than rendering a literal "?h old" (#4928 external review P3).
    if (Number.isFinite(generatedMs) && Number.isFinite(newestMs)) {
      const agoMin = Math.max(0, Math.round((Date.now() - generatedMs) / 60000));
      const newestAgeH = Math.max(0, Math.round((Date.now() - (newestMs as number)) / 3600000 * 10) / 10);
      footer = `<div class="insights-brief-freshness">${t('components.insights.briefFreshness', {
        minutes: String(agoMin),
        hours: String(newestAgeH),
      })}</div>`;
    }
    return linesHtml + footer;
  }

  private renderWorldBriefLead(brief: string, sources: BriefSource[], scope: BriefScope): string {
    const heading =
      scope === 'tech'      ? `🚀 ${t('components.insights.briefTech')}`
    : scope === 'commodity' ? `⛏️ ${t('components.insights.briefCommodity')}`
    : scope === 'energy'    ? `⚡ ${t('components.insights.briefEnergy')}`
    :                         `🌍 ${t('components.insights.briefWorld')}`;
    return `
        <div class="insights-section-title">${heading}</div>
        <div class="insights-brief-text">${formatIntelBrief(brief, { sources })}</div>
    `;
  }

  private renderWorldBriefMeta(sources: BriefSource[], extrasHtml = ''): string {
    return `
        ${extrasHtml}
        ${renderBriefSourcesFooter(sources, { className: 'insights-brief-sources', maxSources: Math.max(6, sources.length) })}
    `;
  }

  private composeWorldBrief(leadHtml: string, metaHtml: string): string {
    return `
      <div class="insights-brief">
        ${leadHtml}
        ${metaHtml}
      </div>
    `;
  }

  private renderBreakingStories(
    items: Array<{ cluster: ClusteredEvent; isq: SignalQuality }>,
    sentiments: Array<{ label: string; score: number }> | null
  ): string {
    const ISQ_BADGE_CLASS: Record<string, string> = {
      strong: 'isq-strong', notable: 'isq-notable', weak: 'isq-weak', noise: 'isq-noise',
    };

    return items.map(({ cluster, isq }, i) => {
      const sentiment = sentiments?.[i];
      const sentimentClass = sentiment?.label === 'negative' ? 'negative' :
        sentiment?.label === 'positive' ? 'positive' : 'neutral';

      const badges: string[] = [];

      if (isq.tier === 'strong' || isq.tier === 'notable') {
        const cls = ISQ_BADGE_CLASS[isq.tier];
        badges.push(`<span class="insight-badge ${cls}">${isq.tier.toUpperCase()}</span>`);
      }

      // #6428: publishers, not articles — see renderServerStories above.
      const clusterEvidence = evidenceFromCluster(cluster);
      const clusterCorroboration = assessCorroboration(clusterEvidence);
      const clusterPublishers = badgePublisherCount(clusterCorroboration, cluster.uniquePublisherCount ?? 0);
      if (clusterPublishers >= 3) {
        badges.push(`<span class="insight-badge confirmed">✓ ${t('components.insights.sources', { count: clusterPublishers })}</span>`);
      } else if (clusterPublishers >= 2) {
        badges.push(`<span class="insight-badge multi">${t('components.insights.sources', { count: clusterPublishers })}</span>`);
      }
      const clusterFlag = corroborationFlagHtml(clusterCorroboration);
      if (clusterFlag) badges.push(clusterFlag);
      const rosterView = describePublisherRoster(clusterCorroboration, publisherRoster(clusterEvidence));

      if (cluster.velocity && cluster.velocity.level !== 'normal') {
        const velIcon = cluster.velocity.trend === 'rising' ? '↑' : '';
        badges.push(`<span class="insight-badge velocity ${cluster.velocity.level}">${velIcon}+${cluster.velocity.sourcesPerHour}/hr</span>`);
      }

      if (cluster.isAlert) {
        badges.push(`<span class="insight-badge alert">⚠ ${t('components.insights.alert')}</span>`);
      }

      return `
        <div class="insight-story">
          <div class="insight-story-header">
            <span class="insight-sentiment-dot ${sentimentClass}"></span>
            <span class="insight-story-title">${escapeHtml(cluster.primaryTitle.slice(0, 100))}${cluster.primaryTitle.length > 100 ? '...' : ''}</span>
          </div>
          ${badges.length > 0 ? `<div class="insight-badges">${badges.join('')}</div>` : ''}
          ${rosterView ? renderPublisherRosterHtml(rosterView) : ''}
        </div>
      `;
    }).join('');
  }

  private renderSentimentOverview(sentiments: Array<{ label: string; score: number }> | null): string {
    if (!sentiments || sentiments.length === 0) {
      return '';
    }

    const negative = sentiments.filter(s => s.label === 'negative').length;
    const positive = sentiments.filter(s => s.label === 'positive').length;
    const neutral = sentiments.length - negative - positive;

    const total = sentiments.length;
    const negPct = Math.round((negative / total) * 100);
    const neuPct = Math.round((neutral / total) * 100);
    const posPct = 100 - negPct - neuPct;

    let toneLabel = t('components.insights.toneMixed');
    let toneClass = 'neutral';
    if (negative > positive + neutral) {
      toneLabel = t('components.insights.toneNegative');
      toneClass = 'negative';
    } else if (positive > negative + neutral) {
      toneLabel = t('components.insights.tonePositive');
      toneClass = 'positive';
    }

    return `
      <div class="insights-sentiment-bar">
        <div class="sentiment-bar-track" aria-hidden="true">
          <div class="sentiment-bar-negative" style="width: ${negPct}%"></div>
          <div class="sentiment-bar-neutral" style="width: ${neuPct}%"></div>
          <div class="sentiment-bar-positive" style="width: ${posPct}%"></div>
        </div>
        <div class="sentiment-bar-labels" role="img" aria-label="${negative} negative, ${neutral} neutral, ${positive} positive">
          <span class="sentiment-label negative" aria-hidden="true">${negative}</span>
          <span class="sentiment-label neutral" aria-hidden="true">${neutral}</span>
          <span class="sentiment-label positive" aria-hidden="true">${positive}</span>
        </div>
        <div class="sentiment-tone ${toneClass}">${t('components.insights.overall', { tone: toneLabel })}</div>
      </div>
    `;
  }

  private renderStats(clusters: ClusteredEvent[]): string {
    // #6428: "MULTI-SOURCE" counts clusters carried by 2+ PUBLISHERS. Keyed
    // on sourceCount it counted 2+ ARTICLES, so one outlet publishing a story
    // twice — or two of its own feeds carrying it — read as multi-source.
    const multiSource = clusters.filter(c => (c.uniquePublisherCount ?? 0) >= 2).length;
    const fastMoving = clusters.filter(c => c.velocity && c.velocity.level !== 'normal').length;
    const alerts = clusters.filter(c => c.isAlert).length;

    return `
      <div class="insights-stats">
        <div class="insight-stat panel-stat">
          <span class="insight-stat-value panel-stat-value">${multiSource}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.multiSource')}</span>
        </div>
        <div class="insight-stat panel-stat">
          <span class="insight-stat-value panel-stat-value">${fastMoving}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.fastMoving')}</span>
        </div>
        ${alerts > 0 ? `
        <div class="insight-stat panel-stat alert">
          <span class="insight-stat-value panel-stat-value">${alerts}</span>
          <span class="insight-stat-label panel-stat-label">${t('components.insights.alertsLabel')}</span>
        </div>
        ` : ''}
      </div>
    `;
  }

  private get showMlDetected(): boolean {
    try { return localStorage.getItem('wm:debug-ml') === '1'; } catch { return false; }
  }

  private renderMissedStories(): string {
    if (this.lastMissedStories.length === 0 || !this.showMlDetected) {
      return '';
    }

    const storiesHtml = this.lastMissedStories.slice(0, 3).map(story => {
      const topPerspective = story.perspectives
        .filter(p => p.name !== 'keywords')
        .sort((a, b) => b.score - a.score)[0];

      const perspectiveName = topPerspective?.name ?? 'ml';
      const perspectiveScore = topPerspective?.score ?? 0;

      return `
        <div class="insight-story missed">
          <div class="insight-story-header">
            <span class="insight-sentiment-dot ml-flagged"></span>
            <span class="insight-story-title">${escapeHtml(story.title.slice(0, 80))}${story.title.length > 80 ? '...' : ''}</span>
          </div>
          <div class="insight-badges">
            <span class="insight-badge ml-detected">🔬 ${perspectiveName}: ${(perspectiveScore * 100).toFixed(0)}%</span>
          </div>
        </div>
      `;
    }).join('');

    return `
      <div class="insights-section insights-missed">
        <div class="insights-section-title">🎯 ${t('components.insights.mlDetected')}</div>
        ${storiesHtml}
      </div>
    `;
  }

  private renderConvergenceZones(): string {
    if (this.lastConvergenceZones.length === 0) {
      return '';
    }

    const zonesHtml = this.lastConvergenceZones.slice(0, 3).map(zone => {
      const signalIcons: Record<string, string> = {
        internet_outage: '🌐',
        military_flight: '✈️',
        military_vessel: '🚢',
        protest: '🪧',
        ais_disruption: '⚓',
      };

      const icons = zone.signalTypes.map(t => signalIcons[t] || '📍').join('');

      return `
        <div class="convergence-zone">
          <div class="convergence-region">${icons} ${escapeHtml(zone.region)}</div>
          <div class="convergence-description">${escapeHtml(zone.description)}</div>
          <div class="convergence-stats">${t('components.insights.signalTypesEvents', { types: zone.signalTypes.length, events: zone.totalSignals })}</div>
        </div>
      `;
    }).join('');

    return `
      <div class="insights-section insights-convergence">
        <div class="insights-section-title">📍 ${t('components.insights.geographicConvergence')}</div>
        ${zonesHtml}
      </div>
    `;
  }

  private renderFocalPoints(): string {
    // Show focal points with news+signals correlations, or those with active strikes
    const correlatedFPs = this.lastFocalPoints.filter(
      fp => (fp.newsMentions > 0 && fp.signalCount > 0) ||
            fp.signalTypes.includes('active_strike')
    ).slice(0, 5);

    if (correlatedFPs.length === 0) {
      return '';
    }

    const signalIcons: Record<string, string> = {
      internet_outage: '🌐',
      military_flight: '✈️',
      military_vessel: '⚓',
      protest: '📢',
      ais_disruption: '🚢',
      active_strike: '💥',
    };

    const focalPointsHtml = correlatedFPs.map(fp => {
      const urgencyClass = fp.urgency;
      const icons = fp.signalTypes.map(t => signalIcons[t] || '').join(' ');
      const topHeadline = fp.topHeadlines[0];
      const headlineText = topHeadline?.title?.slice(0, 60) || '';
      const headlineUrl = sanitizeUrl(topHeadline?.url || '');

      return `
        <div class="focal-point ${urgencyClass}">
          <div class="focal-point-header">
            <span class="focal-point-name">${escapeHtml(fp.displayName)}</span>
            <span class="focal-point-urgency ${urgencyClass}">${fp.urgency.toUpperCase()}</span>
          </div>
          <div class="focal-point-signals">${icons}</div>
          <div class="focal-point-stats">
            ${t('components.insights.newsSignals', { news: fp.newsMentions, signals: fp.signalCount })}
          </div>
          ${headlineText && headlineUrl ? `<a href="${headlineUrl}" target="_blank" rel="noopener" class="focal-point-headline">"${escapeHtml(headlineText)}..."</a>` : ''}
        </div>
      `;
    }).join('');

    return `
      <div class="insights-section insights-focal">
        <div class="insights-section-title">🎯 ${t('components.insights.focalPoints')}</div>
        ${focalPointsHtml}
      </div>
    `;
  }

  private renderDisabledState(): void {
    this.clearPaintedBriefState();
    this.setSafeContent(unsafeRawHtml(`
      <div class="insights-disabled">
        <div class="insights-disabled-icon">⚡</div>
        <div class="insights-disabled-title">${t('components.insights.insightsDisabledTitle')}</div>
        <div class="insights-disabled-hint">${t('components.insights.insightsDisabledHint')}</div>
      </div>
    `, 'legacy Panel.setContent() migration'));
  }

  private async onAiFlowChanged(): Promise<void> {
    this.updateGeneration++;
    // Reset brief cache so new provider settings take effect immediately
    this.cachedBrief = null;
    this.clearPaintedBriefState();
    this.lastBriefUpdate = 0;
    try {
      await deletePersistentCache(InsightsPanel.BRIEF_CACHE_KEY);
    } catch {
      // Best effort; fallback regeneration still works from memory reset.
    }
    if (!this.element?.isConnected) return;

    if (!isAnyAiProviderEnabled()) {
      this.setDataBadge('unavailable');
      this.renderDisabledState();
      return;
    }

    // Re-run full updateInsights which checks server insights first,
    // then falls back to client-side clustering
    void this.updateInsights(this.lastClusters);
  }

  public override destroy(): void {
    this.aiFlowUnsubscribe?.();
    this.frameworkUnsubscribe?.();
    this.fwSelector?.destroy();
    super.destroy();
  }
}
