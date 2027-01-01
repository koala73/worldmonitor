import { useRef, useState, type KeyboardEvent } from 'react';
import { ArrowRight, Bell, Lock, MessageSquare, Terminal } from 'lucide-react';
import { t } from '../i18n';

type HeroLens = 'all' | 'markets' | 'geo' | 'cyber';

type Tone = 'green' | 'blue' | 'amber' | 'purple';

interface KpiItem {
  labelKey: string;
  source: string;
  value: string;
  tone: Tone;
  kind: 'line' | 'bars';
  points?: string;
  bars?: number[];
}

interface PayloadItem {
  key: string;
  value: string;
  tone: Tone;
}

interface LensConfig {
  id: HeroLens;
  tabKey: string;
  dotClass: string;
  promptKey: string;
  badgeKey: string;
  verdictLabelKey: string;
  verdictCopyKey: string;
  verdictTone: Tone;
  toolCall: string;
  kpis: KpiItem[];
  payload: PayloadItem[];
  activeNodes: string[];
}

const TONE_TEXT: Record<Tone, string> = {
  green: 'text-wm-green',
  blue: 'text-wm-blue',
  amber: 'text-[#f59e0b]',
  purple: 'text-[#c084fc]',
};

const TONE_DOT: Record<Tone, string> = {
  green: 'bg-wm-green',
  blue: 'bg-wm-blue',
  amber: 'bg-[#f59e0b]',
  purple: 'bg-[#c084fc]',
};

const TONE_HEX: Record<Tone, string> = {
  green: '#4ade80',
  blue: '#60a5fa',
  amber: '#f59e0b',
  purple: '#c084fc',
};

const LENSES: LensConfig[] = [
  {
    id: 'all',
    tabKey: 'heroPreview.tabAll',
    dotClass: 'bg-wm-green',
    promptKey: 'heroPreview.allPrompt',
    badgeKey: 'heroPreview.allTag',
    verdictLabelKey: 'heroPreview.allVerdictLabel',
    verdictCopyKey: 'heroPreview.allVerdict',
    verdictTone: 'green',
    toolCall: 'get_world_brief()',
    activeNodes: ['nyse', 'ecb', 'gulf', 'apac'],
    kpis: [
      {
        labelKey: 'heroPreview.kpiSemis',
        source: 'NVDA · FINNHUB',
        value: '+4.2%',
        tone: 'green',
        kind: 'line',
        points: '1,14 9,12 16,13 23,9 30,7 37,5 43,3',
      },
      {
        labelKey: 'heroPreview.kpiYield',
        source: 'FRED · MACRO',
        value: '4.18%',
        tone: 'blue',
        kind: 'line',
        points: '1,6 9,7 16,8 23,7 30,10 37,11 43,12',
      },
      {
        labelKey: 'heroPreview.kpiCorridor',
        source: 'AIS · GDELT',
        value: '42/100',
        tone: 'amber',
        kind: 'bars',
        bars: [6, 7, 6, 9, 10, 11],
      },
    ],
    payload: [
      { key: 'headlines', value: '12', tone: 'green' },
      { key: 'topStories', value: '9', tone: 'blue' },
      { key: 'ageMinutes', value: '4m', tone: 'amber' },
    ],
  },
  {
    id: 'markets',
    tabKey: 'heroPreview.tabMarkets',
    dotClass: 'bg-wm-blue',
    promptKey: 'heroPreview.marketsPrompt',
    badgeKey: 'heroPreview.marketsTag',
    verdictLabelKey: 'heroPreview.marketsVerdictLabel',
    verdictCopyKey: 'heroPreview.marketsVerdict',
    verdictTone: 'green',
    toolCall: 'get_market_data()',
    activeNodes: ['nyse', 'ecb'],
    kpis: [
      {
        labelKey: 'heroPreview.kpiTechUpside',
        source: 'FINNHUB · TARGETS',
        value: '+16.4%',
        tone: 'green',
        kind: 'line',
        points: '1,15 9,13 16,11 23,10 30,6 37,5 43,2',
      },
      {
        labelKey: 'heroPreview.kpiUsCpi',
        source: 'FRED · BLS',
        value: '2.4%',
        tone: 'blue',
        kind: 'line',
        points: '1,4 9,6 16,7 23,9 30,11 37,12 43,13',
      },
      {
        labelKey: 'heroPreview.kpiMarketBreadth',
        source: 'GLOBAL · 24H',
        value: '74%',
        tone: 'green',
        kind: 'bars',
        bars: [7, 8, 9, 11, 13, 14],
      },
    ],
    payload: [
      { key: 'symbol', value: 'NVDA', tone: 'green' },
      { key: 'change', value: '+4.2%', tone: 'green' },
      { key: 'sentiment', value: '64', tone: 'blue' },
    ],
  },
  {
    id: 'geo',
    tabKey: 'heroPreview.tabGeo',
    dotClass: 'bg-[#f59e0b]',
    promptKey: 'heroPreview.geoPrompt',
    badgeKey: 'heroPreview.geoTag',
    verdictLabelKey: 'heroPreview.geoVerdictLabel',
    verdictCopyKey: 'heroPreview.geoVerdict',
    verdictTone: 'amber',
    toolCall: 'get_country_risk("TW")',
    activeNodes: ['gulf', 'apac'],
    kpis: [
      {
        labelKey: 'heroPreview.kpiRedSea',
        source: 'AISSTREAM · 7D',
        value: '-18%',
        tone: 'amber',
        kind: 'line',
        points: '1,4 9,5 16,6 23,9 30,11 37,13 43,15',
      },
      {
        labelKey: 'heroPreview.kpiIncidents',
        source: 'UCDP · GDELT',
        value: '+4',
        tone: 'amber',
        kind: 'bars',
        bars: [5, 7, 6, 10, 12, 14],
      },
      {
        labelKey: 'heroPreview.kpiTaiwanRisk',
        source: 'CII · INDEX',
        value: '42/100',
        tone: 'blue',
        kind: 'line',
        points: '1,10 9,10 16,9 23,9 30,8 37,9 43,8',
      },
    ],
    payload: [
      { key: 'countryCode', value: 'TW', tone: 'blue' },
      { key: 'combinedScore', value: '42', tone: 'amber' },
      { key: 'advisoryLevel', value: 'WATCH', tone: 'amber' },
    ],
  },
  {
    id: 'cyber',
    tabKey: 'heroPreview.tabCyber',
    dotClass: 'bg-[#c084fc]',
    promptKey: 'heroPreview.cyberPrompt',
    badgeKey: 'heroPreview.cyberTag',
    verdictLabelKey: 'heroPreview.cyberVerdictLabel',
    verdictCopyKey: 'heroPreview.cyberVerdict',
    verdictTone: 'purple',
    toolCall: 'get_cyber_threats()',
    activeNodes: ['ecb', 'apac'],
    kpis: [
      {
        labelKey: 'heroPreview.kpiCriticalCves',
        source: 'CISA · ICS',
        value: '2',
        tone: 'purple',
        kind: 'bars',
        bars: [4, 5, 4, 7, 9, 12],
      },
      {
        labelKey: 'heroPreview.kpiSubseaCables',
        source: 'BGP · TELEGEO',
        value: '99.4%',
        tone: 'green',
        kind: 'line',
        points: '1,6 9,6 16,5 23,6 30,5 37,5 43,5',
      },
      {
        labelKey: 'heroPreview.kpiCloudUptime',
        source: 'CLOUD · GRID',
        value: '99.9%',
        tone: 'blue',
        kind: 'line',
        points: '1,5 9,5 16,5 23,6 30,5 37,5 43,4',
      },
    ],
    payload: [
      { key: 'type', value: 'C2_SERVER', tone: 'purple' },
      { key: 'severity', value: 'HIGH', tone: 'amber' },
      { key: 'country', value: 'DE', tone: 'blue' },
    ],
  },
];

const MAP_NODES = [
  { id: 'nyse', cx: 88, cy: 72, label: 'NYSE', lx: 70, ly: 52, color: '#4ade80', gradId: 'wmHeroGreen' },
  { id: 'ecb', cx: 173, cy: 58, label: 'ECB', lx: 162, ly: 35, color: '#60a5fa', gradId: 'wmHeroBlue' },
  { id: 'gulf', cx: 219, cy: 93, label: '', lx: 0, ly: 0, color: '#f59e0b', gradId: 'wmHeroAmber' },
  { id: 'apac', cx: 291, cy: 85, label: 'APAC', lx: 274, ly: 64, color: '#c084fc', gradId: 'wmHeroPurple' },
] as const;

export const ProHeroPreview = () => {
  const [activeLens, setActiveLens] = useState<HeroLens>('all');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const lens = LENSES.find((item) => item.id === activeLens) ?? LENSES[0]!;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const isRtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = isRtl ? -1 : 1;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + step + LENSES.length) % LENSES.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - step + LENSES.length) % LENSES.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = LENSES.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const nextLens = LENSES[nextIndex];
    if (!nextLens) return;
    setActiveLens(nextLens.id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <div className="mt-10 sm:mt-12 max-w-5xl mx-auto rounded-xl border border-wm-border bg-wm-card overflow-hidden text-left">
      {/* Top chrome + interactive domain switcher */}
      <div className="px-4 py-2.5 border-b border-wm-border bg-wm-bg flex flex-wrap items-center justify-between gap-2.5">
        <span className="inline-flex items-center gap-2 min-w-0 font-mono text-xs text-wm-muted">
          <span className="w-2 h-2 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
          <span className="truncate text-wm-text">World Monitor · {t('nav.pro')}</span>
        </span>
        <div
          role="tablist"
          aria-label={t('heroPreview.tablistLabel')}
          className="flex flex-wrap items-center gap-1 rounded-lg border border-wm-border bg-wm-card p-1"
        >
          {LENSES.map((item, index) => {
            const selected = item.id === lens.id;
            return (
              <button
                key={item.id}
                ref={(el) => { tabRefs.current[index] = el; }}
                id={`hero-preview-tab-${item.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="hero-preview-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveLens(item.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer ${
                  selected
                    ? 'bg-wm-raised text-wm-text border border-white/10'
                    : 'text-wm-muted hover:text-wm-text border border-transparent'
                }`}
              >
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${item.dotClass}`} aria-hidden="true" />
                <span>{t(item.tabKey)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main 2-column layout: Ask It (left) | Subscribe + Build (right) */}
      <div
        id="hero-preview-panel"
        role="tabpanel"
        aria-labelledby={`hero-preview-tab-${lens.id}`}
        className="grid grid-cols-1 lg:grid-cols-[1.22fr_0.98fr] divide-y lg:divide-y-0 lg:divide-x divide-wm-border"
      >
        {/* LEFT PANE: ASK IT */}
        <div className="p-4 sm:p-5 min-w-0 flex flex-col gap-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-wm-muted">
              <MessageSquare className="w-3.5 h-3.5 text-wm-green shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span>{t('pillars.askIt')}</span>
            </span>
            <span className="font-mono text-wm-muted shrink-0">{t('heroPreview.analystTag')}</span>
          </div>

          {/* Prompt chip */}
          <div className="rounded-lg bg-wm-raised border border-wm-border px-3 py-2.5 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 min-w-0 text-xs font-medium text-wm-text leading-snug">
              <span
                className="w-5 h-5 rounded-md bg-wm-green/15 text-wm-green inline-flex items-center justify-center shrink-0"
                aria-hidden="true"
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                  <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z" />
                </svg>
              </span>
              <span>{t(lens.promptKey)}</span>
            </span>
            <span className="shrink-0 rounded-md border border-wm-green/25 bg-wm-green/10 px-2 py-0.5 font-mono text-xs text-wm-green">
              {t(lens.badgeKey)}
            </span>
          </div>

          {/* Visual answer: Global signal map + 3 cross-domain sparklines */}
          <div className="grid grid-cols-1 sm:grid-cols-[1.06fr_1fr] gap-3 flex-1">
            {/* Global vector signal map */}
            <div className="relative rounded-lg border border-wm-border bg-wm-bg overflow-hidden min-h-44 flex flex-col justify-between">
              <div className="p-2.5 pb-0 flex items-center justify-between relative z-10">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-wm-green/30 bg-wm-bg/90 px-2 py-0.5 font-mono text-xs font-medium text-wm-green">
                  <span className="w-1.5 h-1.5 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
                  <span>{t('heroPreview.mapBadge')}</span>
                </span>
              </div>

              <svg
                viewBox="0 0 360 190"
                className="w-full h-auto block"
                role="img"
                aria-label={t('heroPreview.mapAriaLabel')}
              >
                <defs>
                  <radialGradient id="wmHeroGreen" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#4ade80" stopOpacity="0.42" />
                    <stop offset="100%" stopColor="#4ade80" stopOpacity="0" />
                  </radialGradient>
                  <radialGradient id="wmHeroBlue" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#60a5fa" stopOpacity="0.42" />
                    <stop offset="100%" stopColor="#60a5fa" stopOpacity="0" />
                  </radialGradient>
                  <radialGradient id="wmHeroAmber" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#f59e0b" stopOpacity="0.42" />
                    <stop offset="100%" stopColor="#f59e0b" stopOpacity="0" />
                  </radialGradient>
                  <radialGradient id="wmHeroPurple" cx="50%" cy="50%" r="50%">
                    <stop offset="0%" stopColor="#c084fc" stopOpacity="0.42" />
                    <stop offset="100%" stopColor="#c084fc" stopOpacity="0" />
                  </radialGradient>
                </defs>

                {/* Tactical grid */}
                <g stroke="rgba(255,255,255,0.04)" strokeWidth="1">
                  <line x1="0" y1="48" x2="360" y2="48" />
                  <line x1="0" y1="95" x2="360" y2="95" />
                  <line x1="0" y1="142" x2="360" y2="142" />
                  <line x1="72" y1="0" x2="72" y2="190" />
                  <line x1="144" y1="0" x2="144" y2="190" />
                  <line x1="216" y1="0" x2="216" y2="190" />
                  <line x1="288" y1="0" x2="288" y2="190" />
                </g>

                {/* Minimalist world silhouettes */}
                <g fill="#151b18" stroke="#28332e" strokeWidth="1.2">
                  <path d="M24,42 L64,30 L102,42 L109,62 L88,84 L72,98 L61,95 L48,76 L27,62 Z" />
                  <path d="M83,108 L107,114 L120,136 L109,168 L96,182 L85,165 L77,136 Z" />
                  <path d="M152,42 L192,34 L208,48 L195,70 L168,72 L149,62 Z" />
                  <path d="M152,80 L192,80 L208,102 L203,142 L184,168 L165,160 L157,126 L144,102 Z" />
                  <path d="M205,54 L277,38 L323,50 L325,80 L301,102 L277,110 L253,96 L229,102 L211,83 Z" />
                  <path d="M285,140 L325,138 L333,162 L312,172 L285,162 Z" />
                </g>

                {/* Cross-domain correlation arcs */}
                <path d="M88,72 Q132,30 173,58" fill="none" stroke="rgba(96,165,250,0.45)" strokeWidth="1.5" strokeDasharray="4 4" />
                <path d="M173,58 Q232,46 291,85" fill="none" stroke="rgba(74,222,128,0.45)" strokeWidth="1.5" strokeDasharray="4 4" />
                <path d="M219,93 Q255,110 291,85" fill="none" stroke="rgba(245,158,11,0.45)" strokeWidth="1.5" strokeDasharray="4 4" />

                {/* Live domain signal nodes */}
                {MAP_NODES.map((node) => {
                  const active = lens.activeNodes.includes(node.id);
                  return (
                    <g key={node.id} opacity={active ? 1 : 0.35}>
                      <circle cx={node.cx} cy={node.cy} r={active ? 24 : 14} fill={`url(#${node.gradId})`} />
                      <circle cx={node.cx} cy={node.cy} r={active ? 9 : 6} fill="none" stroke={node.color} strokeOpacity="0.6" strokeWidth="1.2" />
                      <circle cx={node.cx} cy={node.cy} r={3.6} fill={node.color} />
                      {node.label && (
                        <text
                          x={node.lx}
                          y={node.ly}
                          fill={node.color}
                          fontFamily="var(--font-mono)"
                          fontSize={12}
                          fontWeight={600}
                        >
                          {node.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>

              <div className="px-2.5 pb-2 grid grid-cols-2 gap-x-2 gap-y-1 font-mono text-xs text-wm-muted">
                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('welcome.live.cardMarkets')}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-wm-blue shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('heroPreview.legendMacro')}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#f59e0b] shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('heroPreview.legendGeo')}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#c084fc] shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('heroPreview.legendCyber')}</span>
                </span>
              </div>
            </div>

            {/* 3 aligned cross-domain KPI sparklines */}
            <div className="flex flex-col justify-between gap-2">
              {lens.kpis.map((kpi) => (
                <div
                  key={kpi.labelKey}
                  className="rounded-lg border border-wm-border bg-wm-raised px-3 py-2 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="inline-flex items-center gap-1.5 text-xs font-medium text-wm-text truncate max-w-full">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${TONE_DOT[kpi.tone]}`} aria-hidden="true" />
                      <span className="truncate">{t(kpi.labelKey)}</span>
                    </div>
                    <div className="font-mono text-xs text-wm-muted pl-3 truncate">{kpi.source}</div>
                  </div>
                  <div className="inline-flex items-center gap-2 shrink-0">
                    {kpi.kind === 'line' && kpi.points ? (
                      <svg width="44" height="18" viewBox="0 0 44 18" aria-hidden="true">
                        <polyline
                          fill="none"
                          stroke={TONE_HEX[kpi.tone]}
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          points={kpi.points}
                        />
                      </svg>
                    ) : (
                      <svg width="44" height="18" viewBox="0 0 44 18" aria-hidden="true">
                        {(kpi.bars ?? []).map((height, idx) => (
                          <rect
                            key={idx}
                            x={2 + idx * 7}
                            y={17 - height}
                            width="5"
                            height={height}
                            rx="1"
                            fill={idx >= 3 ? TONE_HEX[kpi.tone] : '#36413c'}
                            opacity={idx === 3 ? 0.65 : idx === 4 ? 0.85 : 1}
                          />
                        ))}
                      </svg>
                    )}
                    <span className={`font-mono text-xs font-semibold tabular-nums min-w-12 text-right ${TONE_TEXT[kpi.tone]}`}>
                      {kpi.value}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 1-line synthesis */}
          <div className="rounded-lg border border-wm-green/20 bg-wm-green/5 px-3 py-2 flex items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className={`shrink-0 rounded px-1.5 py-0.5 font-mono font-semibold uppercase bg-wm-raised ${TONE_TEXT[lens.verdictTone]}`}>
                {t(lens.verdictLabelKey)}
              </span>
              <span className="text-wm-text truncate">{t(lens.verdictCopyKey)}</span>
            </span>
            <span className="font-mono text-wm-muted shrink-0">{t('heroPreview.sourced')}</span>
          </div>
        </div>

        {/* RIGHT COLUMN: SUBSCRIBE + BUILD */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-1 divide-y md:divide-y-0 md:divide-x lg:divide-x-0 lg:divide-y divide-wm-border min-w-0">
          {/* TOP RIGHT: SUBSCRIBE TO IT */}
          <div className="p-4 sm:p-5 flex flex-col justify-between gap-3 min-w-0">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-wm-muted">
                <Bell className="w-3.5 h-3.5 text-wm-green shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{t('pillars.subscribeIt')}</span>
              </span>
              <span className="font-mono text-wm-muted shrink-0">{t('heroPreview.digestsTag')}</span>
            </div>

            {/* Multi-domain ranked brief preview */}
            <div className="rounded-lg border border-wm-border bg-wm-raised p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-wm-border text-xs">
                <span className="inline-flex items-center gap-2 min-w-0 font-medium text-wm-text">
                  <span className="shrink-0 rounded bg-wm-green/15 px-1.5 py-0.5 font-mono font-semibold text-wm-green">
                    {t('heroPreview.briefBadge')}
                  </span>
                  <span className="truncate">{t('heroPreview.briefTitle')}</span>
                </span>
                <span className="font-mono text-wm-muted shrink-0">{t('heroPreview.briefDaily')}</span>
              </div>

              <div className="flex flex-col gap-1.5 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-wm-green shrink-0" aria-hidden="true" />
                  <span className="text-wm-text truncate">{t('heroPreview.briefMarkets')}</span>
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-wm-blue shrink-0" aria-hidden="true" />
                  <span className="text-wm-text truncate">{t('heroPreview.briefMacro')}</span>
                </div>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-[#c084fc] shrink-0" aria-hidden="true" />
                  <span className="text-wm-text truncate">{t('heroPreview.briefCyber')}</span>
                </div>
              </div>
            </div>

            {/* Channel badges + encryption */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 rounded-md border border-wm-border bg-wm-bg px-2 py-1 text-wm-muted">
                  <span className="text-[#e01e5a] font-mono font-bold" aria-hidden="true">#</span>
                  <span>Slack</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-wm-border bg-wm-bg px-2 py-1 text-wm-muted">
                  <span className="w-1.5 h-1.5 rounded-full bg-wm-blue" aria-hidden="true" />
                  <span>Telegram</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-md border border-wm-border bg-wm-bg px-2 py-1 text-wm-muted">
                  <span>Email</span>
                </span>
                <span className="font-mono text-wm-muted px-0.5">+3</span>
              </div>
              <span className="inline-flex items-center gap-1 font-mono text-wm-muted shrink-0">
                <Lock className="w-3 h-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>AES-256</span>
              </span>
            </div>
          </div>

          {/* BOTTOM RIGHT: BUILD ON IT */}
          <div className="p-4 sm:p-5 flex flex-col justify-between gap-3 min-w-0">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-wm-muted">
                <Terminal className="w-3.5 h-3.5 text-wm-green shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span>{t('pillars.buildOnIt')}</span>
              </span>
              <span className="font-mono text-wm-muted shrink-0">MCP · API</span>
            </div>

            {/* Visual MCP Flow: Claude -> MCP -> Live signal */}
            <div className="grid grid-cols-1 sm:grid-cols-[1.08fr_auto_0.92fr] items-center gap-2.5">
              <div className="rounded-lg border border-wm-border bg-wm-raised p-2.5 flex flex-col gap-1.5 min-w-0">
                <div className="inline-flex items-center gap-1.5 text-xs font-medium text-wm-muted">
                  <span
                    className="w-4 h-4 rounded bg-[#d97757]/20 border border-[#d97757]/40 text-[#e89b7e] inline-flex items-center justify-center font-mono text-xs font-bold shrink-0"
                    aria-hidden="true"
                  >
                    C
                  </span>
                  <span>Claude</span>
                </div>
                <div className="rounded border border-wm-green/25 bg-wm-green/5 px-2 py-1 font-mono text-xs text-wm-green truncate">
                  {lens.toolCall}
                </div>
              </div>

              <div className="flex sm:flex-col items-center justify-center gap-1 text-wm-green font-mono text-xs">
                <ArrowRight className="w-4 h-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="text-wm-muted">MCP</span>
              </div>

              <div className="rounded-lg border border-wm-border bg-wm-raised p-2.5 flex flex-col gap-1 font-mono text-xs min-w-0">
                {lens.payload.map((row) => (
                  <div key={row.key} className="flex items-center justify-between gap-2">
                    <span className="text-wm-muted truncate">{row.key}</span>
                    <span className={`font-semibold tabular-nums shrink-0 ${TONE_TEXT[row.tone]}`}>{row.value}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Clients + widgets */}
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs text-wm-muted">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded-md border border-wm-border bg-wm-bg px-2 py-0.5 text-wm-muted">ChatGPT</span>
                <span className="rounded-md border border-wm-border bg-wm-bg px-2 py-0.5 text-wm-muted">Cursor</span>
                <span className="rounded-md border border-wm-border bg-wm-bg px-2 py-0.5 text-wm-muted">{t('heroPreview.customWidgets')}</span>
              </div>
              <span className="shrink-0">{t('heroPreview.oneApiKey')}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
