import { useEffect, useState } from 'react';
import { Globe } from 'lucide-react';
import { currentLanguageBase, t } from '../i18n';
import {
  fetchLiveTeasers, formatSnapshotDate, getFallbackTeasers,
  type TeaserState,
} from '../services/teasers';

/**
 * The /pro brief preview. It used to be a hand-written Slack message with
 * invented figures; it now renders the same data the homepage live strip
 * shows. It starts from the committed published pulse (a frozen capture of
 * real data, labelled with its date) and upgrades each block in place when the
 * live fetch succeeds. Nothing on this card is made up.
 */

const ms = (ts: number) => (ts < 1e12 ? ts * 1000 : ts);

function timeAgo(ts: number): string {
  if (!ts) return '';
  const mins = Math.max(0, Math.round((Date.now() - ms(ts)) / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

function formatChange(change: number): string {
  const sign = change > 0 ? '+' : '';
  return `${sign}${change.toFixed(2)}%`;
}

export const LiveBriefCard = () => {
  const [teasers, setTeasers] = useState<TeaserState>(getFallbackTeasers);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
    let cancelled = false;
    fetchLiveTeasers()
      .then(next => { if (!cancelled) setTeasers(next); })
      .catch(() => { /* keep the published-pulse fallback */ });
    return () => { cancelled = true; };
  }, []);

  const live = teasers.headlines.live && teasers.chokepoints.live && teasers.quotes.live;
  // Blocks refresh independently. When only some went live, each block names
  // its own source so a live headline never sits under the snapshot date.
  const mixed = !live && (teasers.headlines.live || teasers.chokepoints.live || teasers.quotes.live);
  const pulseLabel = t('welcome.live.pulseBadge', { date: formatSnapshotDate(teasers.capturedAt) });
  const blockTag = (isLive: boolean) => (mixed ? (
    <span className="ml-2 font-mono text-xs text-wm-muted">
      {isLive ? t('welcome.live.liveBadge') : pulseLabel}
    </span>
  ) : null);
  const newest = teasers.headlines.items.reduce((max, h) => Math.max(max, h.publishedAt || 0), 0);
  // Clock times depend on the reader's time zone, so they only render after
  // mount; the prerendered HTML carries the published-pulse date instead.
  const stamp = mounted && live && newest
    ? new Intl.DateTimeFormat(currentLanguageBase(), { hour: 'numeric', minute: '2-digit' }).format(new Date(ms(newest)))
    : '';
  const disrupted = teasers.chokepoints.items.filter(c => c.status !== 'green').slice(0, 3);

  return (
    <div className="bg-wm-card rounded-xl border border-wm-border overflow-hidden lg:sticky lg:top-24">
      <div className="bg-wm-bg px-4 h-10 border-b border-wm-border flex items-center justify-between gap-3">
        <span className="font-mono text-xs text-wm-muted truncate">#world-monitor-alerts</span>
        {live ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-mono text-wm-green shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-wm-green" aria-hidden="true" />
            {t('welcome.live.liveBadge')}
          </span>
        ) : mixed ? null : (
          <span className="text-xs font-mono text-wm-muted shrink-0">
            {pulseLabel}
          </span>
        )}
      </div>
      <div className="p-6 font-sans text-sm">
        <div className="flex items-center gap-3 pb-4 border-b border-wm-border">
          <div className="w-8 h-8 rounded-lg bg-wm-raised border border-wm-border flex items-center justify-center shrink-0">
            <Globe className="w-4 h-4 text-wm-green" strokeWidth={1.5} aria-hidden="true" />
          </div>
          <div className="min-w-0 flex items-baseline gap-2 flex-wrap">
            <span className="font-medium text-wm-text">World Monitor</span>
            <span className="font-mono text-xs text-wm-muted">App</span>
            {stamp && <span className="font-mono text-xs text-wm-muted tabular-nums">{stamp}</span>}
          </div>
        </div>

        <div className="divide-y divide-wm-border">
          <div className="py-4">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <span className="font-mono text-xs text-wm-muted">{t('welcome.live.cardHeadlines')}</span>
              {blockTag(teasers.headlines.live)}
            </div>
            <ul className="space-y-2.5">
              {teasers.headlines.items.slice(0, 3).map((h, i) => (
                <li key={i} className="text-wm-text leading-snug">
                  {h.url ? (
                    <a href={h.url} target="_blank" rel="noopener noreferrer nofollow" className="hover:text-wm-green transition-colors">
                      {h.title}
                    </a>
                  ) : h.title}
                  <span className="block mt-0.5 font-mono text-xs text-wm-muted tabular-nums">
                    {h.source}{mounted && h.publishedAt ? ` · ${timeAgo(h.publishedAt)}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          <div className="py-4">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="inline-flex items-center gap-2 font-mono text-xs text-wm-muted">
                <span className={`w-1.5 h-1.5 rounded-full ${disrupted.length > 0 ? 'bg-[#febc2e]' : 'bg-wm-green'}`} aria-hidden="true" />
                {t('welcome.live.cardChokepoints')}
              </span>
              {blockTag(teasers.chokepoints.live)}
            </div>
            <p className="text-sm text-wm-text leading-snug">
              {t('welcome.live.chokeSummary', { disrupted: teasers.chokepoints.disrupted, total: teasers.chokepoints.total })}
              {disrupted.length > 0 && `: ${disrupted.map(c => c.name).join(', ')}`}
            </p>
          </div>

          <div className="pt-4">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="font-mono text-xs text-wm-muted">{t('welcome.live.cardMarkets')}</span>
              {blockTag(teasers.quotes.live)}
            </div>
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">
              {teasers.quotes.items.slice(0, 4).map(q => (
                <li key={q.symbol} className="flex justify-between gap-2 font-mono text-xs tabular-nums">
                  <span className="text-wm-text truncate">{q.display}</span>
                  <span className={q.change > 0 ? 'text-wm-green' : q.change < 0 ? 'text-[#e5484d]' : 'text-wm-muted'}>
                    {formatChange(q.change)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </div>
  );
};
