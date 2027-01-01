import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import type { StockAnalysisResult } from '@/services/stock-analysis';
import { isAnalyzableSymbol } from '@/services/stock-analysis';
import {
  getStockAnalysisRatingAction,
  getStockAnalysisRatingBullishFactors,
  getStockAnalysisRatingConfidence,
  getStockAnalysisRatingRiskFactors,
  getStockAnalysisRatingScore,
  getStockAnalysisRatingSignal,
  getStockAnalysisRatingSummary,
  getStockAnalysisRatingWhyNow,
} from '@/services/stock-analysis-rating';
import { getMarketWatchlistEntries } from '@/services/market-watchlist';
import type { AnalystConsensus, PriceTarget, UpgradeDowngrade } from '@/generated/client/worldmonitor/market/v1/service_client';
import type { InsiderTransactionsResult } from '@/services/insider-transactions';
import { buildFundamentalDisplayCells } from '@/services/stock-fundamentals-display';
import { escapeHtml, sanitizeUrl, unsafeRawHtml } from '@/utils/sanitize';
import type { StockAnalysisHistory } from '@/services/stock-analysis-history';
import { sparkline } from '@/utils/sparkline';
import { createWatchlistButton } from './watchlist-modal';
import { WatchlistTableView } from './WatchlistTableView';
import { semanticText } from '@/utils/theme-colors';

function formatChange(change: number): string {
  const rounded = Number.isFinite(change) ? change.toFixed(2) : '0.00';
  return `${change >= 0 ? '+' : ''}${rounded}%`;
}

function formatNewsSentiment(score: number): string {
  const rounded = Number.isFinite(score) ? score.toFixed(2) : '0.00';
  const label = score >= 0.15 ? 'Bullish' : score <= -0.15 ? 'Bearish' : 'Neutral';
  return `${label} (${score >= 0 ? '+' : ''}${rounded})`;
}

function formatPrice(price: number, currency: string): string {
  if (!Number.isFinite(price)) return 'N/A';
  return `${currency === 'USD' ? '$' : ''}${price.toFixed(2)}${currency && currency !== 'USD' ? ` ${currency}` : ''}`;
}

function stockSignalClass(signal: string): string {
  const normalized = signal.toLowerCase();
  if (normalized.includes('buy')) return 'badge-bullish';
  if (normalized.includes('hold') || normalized.includes('watch')) return 'badge-neutral';
  return 'badge-bearish';
}

function list(items: string[], cssClass: string): string {
  if (items.length === 0) return '';
  return `<ul class="${cssClass}" style="margin:8px 0 0;padding-left:18px;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.5">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function formatDollarCompact(value: number): string {
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function txCodeLabel(code: string): string {
  if (code === 'P') return 'Buy';
  if (code === 'S') return 'Sell';
  if (code === 'M') return 'Exercise';
  if (code === 'A') return 'Award';
  if (code === 'D') return 'Disposition';
  if (code === 'F') return 'Tax/Fee';
  return code;
}

export class StockAnalysisPanel extends Panel {
  private insiderBySymbol: Record<string, InsiderTransactionsResult> = {};
  // Lazily initialised. WatchlistTableView holds the sort/filter/search
  // state across data refreshes within the session — without it, every
  // refresh resets the user's chosen sort or filter pill.
  private tableView?: WatchlistTableView<StockAnalysisResult>;
  // Cached so re-renders triggered by user interaction (filter/sort
  // change) can rebuild HTML without a fresh fetch.
  private lastItems: StockAnalysisResult[] = [];
  private lastHistory: StockAnalysisHistory = {};

  constructor() {
    super({ id: 'stock-analysis', title: 'Premium Stock Analysis', infoTooltip: t('components.stockAnalysis.infoTooltip'), premium: 'locked' });
    this.header.appendChild(createWatchlistButton('Edit Watchlist'));
  }

  public override destroy(): void {
    this.tableView?.destroy();
    super.destroy();
  }

  public setInsiderData(symbol: string, data: InsiderTransactionsResult): void {
    this.insiderBySymbol[symbol] = data;
  }

  public renderAnalyses(items: StockAnalysisResult[], historyBySymbol: StockAnalysisHistory = {}, source: 'live' | 'cached' = 'live'): void {
    if (items.length === 0) {
      this.setDataBadge('unavailable');
      this.showRetrying('No premium stock analyses available yet.');
      return;
    }

    this.setDataBadge(source, `${items.length} symbols`);

    this.lastItems = items;
    this.lastHistory = historyBySymbol;

    if (!this.tableView) {
      this.tableView = new WatchlistTableView<StockAnalysisResult>({
        labelledBy: `${this.panelId}Title`,
        intro: this.buildIntro(items.length),
        columns: [
          {
            key: 'symbol', label: 'Symbol', sortable: true, sortOptionKey: 'symbol-asc',
            cell: (i) => `<strong>${escapeHtml(i.display || i.symbol)}</strong>`,
          },
          {
            key: 'price', label: 'Price', align: 'right',
            cell: (i) => escapeHtml(formatPrice(i.currentPrice, i.currency)),
          },
          {
            key: 'signal', label: 'Signal',
            cell: (i) => {
              const signal = getStockAnalysisRatingSignal(i);
              return `<span class="signal-badge ${stockSignalClass(signal)}">${escapeHtml(signal)}</span>`;
            },
          },
          {
            key: 'score', label: 'Score', align: 'right', sortable: true, sortOptionKey: 'score-desc',
            cell: (i) => escapeHtml(String(getStockAnalysisRatingScore(i))),
          },
          {
            key: 'change', label: '1d %', align: 'right', sortable: true, sortOptionKey: 'change-desc',
            cell: (i) => `<span style="color:${semanticText(i.changePercent >= 0 ? 'var(--semantic-normal)' : 'var(--semantic-critical)')}">${escapeHtml(formatChange(i.changePercent))}</span>`,
          },
        ],
        filters: [
          { key: 'all', label: 'All', match: () => true },
          { key: 'strong-buy', label: 'Strong Buy', match: (i) => getStockAnalysisRatingSignal(i).toLowerCase().includes('strong buy') },
          { key: 'buy', label: 'Buy+', match: (i) => getStockAnalysisRatingSignal(i).toLowerCase().includes('buy') },
          { key: 'hold', label: 'Hold', match: (i) => {
            const signal = getStockAnalysisRatingSignal(i).toLowerCase();
            return signal.includes('hold') || signal.includes('watch');
          } },
          { key: 'sell', label: 'Sell', match: (i) => getStockAnalysisRatingSignal(i).toLowerCase().includes('sell') },
        ],
        sortOptions: [
          { key: 'score-desc', label: 'Score ↓', cmp: (a, b) => getStockAnalysisRatingScore(b) - getStockAnalysisRatingScore(a) },
          { key: 'change-desc', label: '1d % ↓', cmp: (a, b) => b.changePercent - a.changePercent },
          { key: 'symbol-asc', label: 'Symbol A-Z', cmp: (a, b) => (a.display || a.symbol).localeCompare(b.display || b.symbol) },
        ],
        defaultSort: 'score-desc',
        defaultFilter: 'all',
        getKey: (i) => i.symbol,
        getSearchText: (i) => `${i.symbol} ${i.display || ''} ${i.name || ''}`,
        renderDetail: (i) => this.renderCard(i, this.lastHistory[i.symbol] || []),
        searchPlaceholder: 'Search ticker or name...',
      });
    } else {
      // Refresh closures that capture the latest data each render —
      // history and intro both depend on current items.
      this.tableView.updateRenderDetail((i) => this.renderCard(i, this.lastHistory[i.symbol] || []));
    }

    this.tableView.setItems(items);
    this.rerender();
  }

  // Mounts the table view's HTML and (re)binds its event handlers so
  // sort/filter/search/expand survive across refreshes.
  private rerender(): void {
    if (!this.tableView) return;
    // Keep the intro in sync with current item count + skipped-symbol
    // note even as the table view persists across refreshes.
    this.tableView.updateIntro(this.buildIntro(this.lastItems.length));
    this.setSafeContent(unsafeRawHtml(this.tableView.render(), 'legacy Panel.setContent() migration'), () => {
      this.tableView?.bind(this.content, () => this.rerender());
    });
  }

  private buildIntro(itemCount: number): string {
    const skippedCount = getMarketWatchlistEntries()
      .filter((entry) => !isAnalyzableSymbol(entry.symbol)).length;
    const tickerWord = itemCount === 1 ? 'ticker' : 'tickers';
    const skippedNote = skippedCount > 0
      ? ` <span style="color:var(--text-dim)">${skippedCount} watchlist ${skippedCount === 1 ? 'symbol is an index/FX rate' : 'symbols are indices/FX rates'} and don't get an equity report.</span>`
      : '';
    return `Analyst-grade equity reports for the ${itemCount} ${tickerWord} in your watchlist — your picks lead, popular names fill the rest. Use <strong>Edit Watchlist</strong> to add your own.${skippedNote}`;
  }

  private formatDividendRate(rate: number, currency: string): string {
    const trimmed = (currency || '').trim().toUpperCase();
    if (trimmed && trimmed !== 'USD') {
      try {
        return `${new Intl.NumberFormat(getLocale(), { style: 'currency', currency: trimmed }).format(rate)}/share`;
      } catch {
        return `${trimmed} ${rate.toFixed(2)}/share`;
      }
    }
    return `$${rate.toFixed(2)}/share`;
  }

  private renderDividendProfile(item: StockAnalysisResult): string {
    if (!item.dividendYield || item.dividendYield <= 0) return '';

    const yieldStr = `${item.dividendYield.toFixed(1)}%`;
    const rateStr = item.trailingAnnualDividendRate > 0
      ? ` (${this.formatDividendRate(item.trailingAnnualDividendRate, item.currency)})`
      : '';
    const cagrStr = item.dividendCagr !== 0
      ? `${item.dividendCagr > 0 ? '+' : ''}${item.dividendCagr.toFixed(1)}%`
      : 'N/A';
    const freqBadge = item.dividendFrequency
      ? `<span class="badge-neutral" style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));padding:2px 6px;border-radius:var(--radius-sm)">${escapeHtml(item.dividendFrequency)}</span>`
      : '';
    const exDateStr = item.exDividendDate > 0
      ? new Date(item.exDividendDate).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
      : 'N/A';

    const hasPayoutRatio = typeof item.payoutRatio === 'number' && item.payoutRatio > 0;
    const payoutPctStr = hasPayoutRatio ? `${(item.payoutRatio! * 100).toFixed(1)}%` : '';
    const payoutCell = hasPayoutRatio
      ? `<div><div style="color:var(--text-dim)">Payout Ratio</div><div style="margin-top:3px">${escapeHtml(payoutPctStr)}</div></div>`
      : '';

    return `
      <div style="border:1px solid var(--border);padding:10px 12px">
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim);margin-bottom:8px">Dividend Profile</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
          <div><div style="color:var(--text-dim)">Yield</div><div style="margin-top:3px">${escapeHtml(yieldStr)}${escapeHtml(rateStr)}</div></div>
          <div><div style="color:var(--text-dim)">5Y CAGR</div><div style="margin-top:3px">${escapeHtml(cagrStr)}</div></div>
          <div><div style="color:var(--text-dim)">Frequency</div><div style="margin-top:3px">${freqBadge || 'N/A'}</div></div>
          ${payoutCell}
          <div><div style="color:var(--text-dim)">Ex-Dividend</div><div style="margin-top:3px">${escapeHtml(exDateStr)}</div></div>
        </div>
      </div>
    `;
  }

  private renderCard(item: StockAnalysisResult, history: StockAnalysisResult[]): string {
    const ratingSignal = getStockAnalysisRatingSignal(item);
    const tone = stockSignalClass(ratingSignal);
    const priorRuns = history.filter((entry) => entry.generatedAt !== item.generatedAt).slice(0, 3);
    const previous = priorRuns[0];
    const signalDelta = previous
      ? getStockAnalysisRatingScore(item) - getStockAnalysisRatingScore(previous)
      : null;
    const headlines = item.headlines.slice(0, 2).map((headline) => {
      const href = sanitizeUrl(headline.link);
      const title = escapeHtml(headline.title);
      const source = escapeHtml(headline.source || 'Source');
      const alignment = headline.alignedTradingDate
        ? ` · aligned ${escapeHtml(headline.alignedTradingDate)}${headline.marketSessionAtPublish ? ` (${escapeHtml(headline.marketSessionAtPublish)})` : ''}`
        : '';
      return `<a href="${href}" target="_blank" rel="noreferrer" style="display:block;color:var(--text);text-decoration:none;padding:8px 10px;border:1px solid var(--border);background:var(--overlay-subtle)"><div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.45">${title}</div><div style="margin-top:4px;font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">${source}${alignment}</div></a>`;
    }).join('');

    return `
      <section class="signal-card" style="padding:14px;display:flex;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));letter-spacing:-0.02em">${escapeHtml(item.name || item.symbol)}</strong>
              <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-family:var(--font-mono);text-transform:uppercase">${escapeHtml(item.display || item.symbol)}</span>
              <span class="signal-badge ${tone}" style="font-family:var(--font-mono)">${escapeHtml(ratingSignal)}</span>
            </div>
            <div style="margin-top:6px;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);line-height:1.5">${escapeHtml(getStockAnalysisRatingSummary(item))}</div>
          </div>
          <div style="text-align:right;min-width:110px">
            <div style="font-size:calc(var(--fs-xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral)">${escapeHtml(formatPrice(item.currentPrice, item.currency))}</div>
            <div style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));color:${semanticText(item.changePercent >= 0 ? 'var(--semantic-normal)' : 'var(--semantic-critical)')}">${escapeHtml(formatChange(item.changePercent))}</div>
            <div style="margin-top:6px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Score ${escapeHtml(String(getStockAnalysisRatingScore(item)))} · ${escapeHtml(getStockAnalysisRatingConfidence(item))}</div>
          </div>
          ${history.length >= 2 ? (() => {
            const scores = history.slice(0, 6).reverse().map(getStockAnalysisRatingScore);
            const last = scores[scores.length - 1] ?? 0;
            const prev = scores[scores.length - 2] ?? last;
            return sparkline(scores, last >= prev ? 'var(--semantic-normal)' : 'var(--semantic-critical)', 60, 20, 'display:block;margin-top:4px;align-self:flex-end');
          })() : ''}
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Trend</div><div style="margin-top:4px">${escapeHtml(item.trendStatus)}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">MA5 Bias</div><div style="margin-top:4px">${escapeHtml(formatChange(item.biasMa5))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">RSI 12</div><div style="margin-top:4px">${escapeHtml(item.rsi12.toFixed(1))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Volume</div><div style="margin-top:4px">${escapeHtml(item.volumeStatus)}</div></div>
          ${item.newsSentiment != null ? `<div style="border:1px solid var(--border);padding:8px" data-news-overlay="model"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">News overlay</div><div style="margin-top:4px">${escapeHtml(formatNewsSentiment(item.newsSentiment))}</div></div>` : ''}
        </div>
        ${this.renderDividendProfile(item)}
        <div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.55;color:var(--text)"><strong style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Action</strong><div style="margin-top:4px">${escapeHtml(getStockAnalysisRatingAction(item))}</div></div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px">
          <div>
            <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Bullish Factors</div>
            ${list(getStockAnalysisRatingBullishFactors(item).slice(0, 3), 'badge-bullish')}
          </div>
          <div>
            <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Risk Factors</div>
            ${list(getStockAnalysisRatingRiskFactors(item).slice(0, 3), 'badge-bearish')}
          </div>
        </div>
        <div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.55;color:var(--text-dim)">
          <strong style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Why Now</strong>
          <div style="margin-top:4px">${escapeHtml(getStockAnalysisRatingWhyNow(item))}</div>
        </div>
        ${previous ? `
          <div style="font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));line-height:1.55;color:var(--text-dim)">
            <strong style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Signal Drift</strong>
            <div style="margin-top:4px">
              Previous run was ${escapeHtml(getStockAnalysisRatingSignal(previous))} at score ${escapeHtml(String(getStockAnalysisRatingScore(previous)))}.
              Current drift is ${escapeHtml(`${signalDelta && signalDelta > 0 ? '+' : ''}${(signalDelta || 0).toFixed(1)}`)}.
            </div>
          </div>
        ` : ''}
        ${priorRuns.length > 0 ? `
          <div style="display:grid;gap:6px">
            <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Recent History</div>
            ${priorRuns.map((entry) => `
              <div style="display:flex;justify-content:space-between;gap:12px;padding:8px 10px;border:1px solid var(--border);background:var(--overlay-subtle);font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
                <span>${escapeHtml(getStockAnalysisRatingSignal(entry))} · score ${escapeHtml(String(getStockAnalysisRatingScore(entry)))}</span>
                <span style="color:var(--text-dim)">${escapeHtml(new Date(entry.generatedAt).toLocaleString(getLocale()))}</span>
              </div>
            `).join('')}
          </div>
        ` : ''}
        ${this.renderInsiderSection(item.symbol)}
        ${headlines ? `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px">${headlines}</div>` : ''}
        ${this.renderAnalystConsensus(item)}
        ${this.renderFundamentals(item)}
      </section>
    `;
  }

  private renderFundamentals(item: StockAnalysisResult): string {
    const cell = (label: string, value: string, color?: string): string =>
      `<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:88px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">${escapeHtml(label)}</div><div style="margin-top:2px${color ? `;color:${semanticText(color)}` : ''}">${escapeHtml(value)}</div></div>`;

    const cells = buildFundamentalDisplayCells(item.fundamentals, item.currency)
      .map((entry) => cell(entry.label, entry.value, entry.color));

    if (cells.length === 0) return '';

    return `
      <div style="border-top:1px solid var(--border);margin-top:4px;padding-top:10px">
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim);margin-bottom:8px">Fundamentals</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px">${cells.join('')}</div>
      </div>
    `;
  }

  private renderAnalystConsensus(item: StockAnalysisResult): string {
    const consensus = item.analystConsensus;
    const pt = item.priceTarget;
    const upgrades = item.recentUpgrades;
    const hasConsensus = consensus && consensus.total > 0;
    const hasMean = typeof pt?.mean === 'number' && pt.mean > 0;
    const hasMedian = typeof pt?.median === 'number' && pt.median > 0;
    const hasPriceTarget = !!pt && pt.numberOfAnalysts > 0 && (hasMean || hasMedian);
    const hasUpgrades = upgrades && upgrades.length > 0;

    if (!hasConsensus && !hasPriceTarget && !hasUpgrades) return '';

    return `
      <div style="border-top:1px solid var(--border);margin-top:4px;padding-top:10px">
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim);margin-bottom:8px">Analyst Consensus</div>
        ${hasConsensus ? this.renderRatingBar(consensus) : ''}
        ${hasPriceTarget ? this.renderPriceTarget(pt, item.currentPrice, item.currency) : ''}
        ${hasUpgrades ? this.renderRecentUpgrades(upgrades) : ''}
      </div>
    `;
  }

  private renderRatingBar(c: AnalystConsensus): string {
    const total = c.total || 1;
    const pct = (v: number) => ((v / total) * 100).toFixed(1);
    const segments = [
      { label: 'Strong Buy', count: c.strongBuy, color: 'var(--semantic-normal)', pct: pct(c.strongBuy) },
      { label: 'Buy', count: c.buy, color: 'var(--semantic-positive)', pct: pct(c.buy) },
      { label: 'Hold', count: c.hold, color: 'var(--semantic-elevated)', pct: pct(c.hold) },
      { label: 'Sell', count: c.sell, color: 'var(--semantic-high)', pct: pct(c.sell) },
      { label: 'Strong Sell', count: c.strongSell, color: 'var(--semantic-critical)', pct: pct(c.strongSell) },
    ].filter((s) => s.count > 0);

    const bar = segments.map((s) =>
      `<div style="flex:${s.count};background:${s.color};height:8px;min-width:2px" title="${escapeHtml(s.label)}: ${s.count} (${s.pct}%)"></div>`
    ).join('');

    const legend = segments.map((s) =>
      `<span style="display:inline-flex;align-items:center;gap:3px"><span style="width:8px;height:8px;border-radius:2px;background:${s.color};display:inline-block"></span>${s.count}</span>`
    ).join('<span style="color:var(--border);margin:0 4px">|</span>');

    return `
      <div style="margin-bottom:8px">
        <div style="display:flex;gap:1px;border-radius:0;overflow:hidden;margin-bottom:4px">${bar}</div>
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);display:flex;align-items:center;flex-wrap:wrap;gap:2px">${legend}<span style="margin-left:6px;color:var(--text-dim)">(${total} analysts)</span></div>
      </div>
    `;
  }

  private renderPriceTarget(pt: PriceTarget, currentPrice: number, currency: string): string {
    const currSymbol = currency === 'USD' ? '$' : currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : (currency || '$');
    const isSymbolPrefix = currSymbol.length === 1;
    const fmt = (v: number) => isSymbolPrefix ? `${currSymbol}${v.toFixed(2)}` : `${v.toFixed(2)} ${currSymbol}`;

    const hasVal = (v: number | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
    const low = hasVal(pt.low) ? pt.low : undefined;
    const high = hasVal(pt.high) ? pt.high : undefined;
    const mean = hasVal(pt.mean) ? pt.mean : undefined;
    const median = hasVal(pt.median) ? pt.median : undefined;
    const displayMedian = median ?? mean;

    if (!displayMedian) return '';

    const cells: string[] = [];
    if (low !== undefined) {
      cells.push(`<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:90px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Low</div><div style="margin-top:2px">${escapeHtml(fmt(low))}</div></div>`);
    }
    cells.push(`<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:90px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Median</div><div style="margin-top:2px">${escapeHtml(fmt(displayMedian))}</div></div>`);
    if (high !== undefined) {
      cells.push(`<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:90px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">High</div><div style="margin-top:2px">${escapeHtml(fmt(high))}</div></div>`);
    }
    cells.push(`<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:90px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Analysts</div><div style="margin-top:2px">${escapeHtml(String(pt.numberOfAnalysts))}</div></div>`);

    if (currentPrice > 0) {
      const upsidePct = ((displayMedian - currentPrice) / currentPrice) * 100;
      const upsideColor = upsidePct >= 0 ? 'var(--semantic-normal)' : 'var(--semantic-critical)';
      const upsideStr = `${upsidePct >= 0 ? '+' : ''}${upsidePct.toFixed(1)}%`;
      cells.push(`<div style="border:1px solid var(--border);padding:6px 8px;flex:1;min-width:90px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">vs Current</div><div style="margin-top:2px;color:${semanticText(upsideColor)}">${escapeHtml(upsideStr)}</div></div>`);
    }

    return `<div style="display:flex;flex-wrap:wrap;gap:8px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));margin-bottom:8px">${cells.join('')}</div>`;
  }

  private renderRecentUpgrades(upgrades: UpgradeDowngrade[]): string {
    const rows = upgrades.slice(0, 3).map((u) => {
      const actionColor = u.action === 'up' || u.action === 'init' ? 'var(--semantic-normal)' : u.action === 'down' ? 'var(--semantic-critical)' : 'var(--text-dim)';
      const actionLabel = u.action === 'up' ? 'Upgrade' : u.action === 'down' ? 'Downgrade' : u.action === 'init' ? 'Initiated' : escapeHtml(u.action);
      const gradeChange = u.fromGrade ? `${escapeHtml(u.fromGrade)} → ${escapeHtml(u.toGrade)}` : escapeHtml(u.toGrade);

      return `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 8px;border:1px solid var(--border);background:var(--overlay-subtle);font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
          <span style="font-weight:var(--fw-strong)">${escapeHtml(u.firm)}</span>
          <span style="color:${semanticText(actionColor)};white-space:nowrap">${actionLabel}</span>
          <span style="color:var(--text-dim);white-space:nowrap">${gradeChange}</span>
        </div>
      `;
    }).join('');

    return `
      <div style="display:grid;gap:4px">
        <div style="font-size:calc(var(--fs-xs) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Recent Actions</div>
        ${rows}
      </div>
    `;
  }

  private renderInsiderSection(symbol: string): string {
    const data = this.insiderBySymbol[symbol];
    // Unknown / not yet fetched: omit the section entirely. A later
    // re-render from loadInsiderDataForPanel fills it in, so we avoid a
    // transient "Insider data unavailable" flash on initial render before
    // the RPC completes.
    if (data === undefined) {
      return '';
    }
    if (data.unavailable) {
      return `
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);padding:8px;border:1px solid var(--border)">
          Insider data unavailable
        </div>`;
    }
    if (data.transactions.length === 0 && data.totalBuys === 0 && data.totalSells === 0) {
      return `
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);padding:8px;border:1px solid var(--border)">
          No insider transactions in the last 6 months
        </div>`;
    }

    const buysStr = formatDollarCompact(data.totalBuys);
    const sellsStr = formatDollarCompact(data.totalSells);
    const netStr = `${data.netValue >= 0 ? '+' : ''}${formatDollarCompact(data.netValue)}`;
    const netColor = data.netValue >= 0 ? 'var(--semantic-normal)' : 'var(--semantic-critical)';

    const summary = `
      <div style="display:flex;gap:16px;flex-wrap:wrap;font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));font-family:var(--font-mono)">
        <span>Buys: <span style="color:var(--semantic-normal-text, var(--semantic-normal))">${escapeHtml(buysStr)}</span></span>
        <span>Sells: <span style="color:var(--semantic-critical-text, var(--semantic-critical))">${escapeHtml(sellsStr)}</span></span>
        <span>Net: <span style="color:${semanticText(netColor)};font-weight:var(--fw-strong)">${escapeHtml(netStr)}</span></span>
      </div>`;

    const rows = data.transactions.slice(0, 5);
    const table = rows.length > 0 ? `
      <table class="wm-table" style="margin-top:6px">
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Type</th>
            <th scope="col" style="text-align:right">Shares</th>
            <th scope="col" style="text-align:right">Value</th>
            <th scope="col">Date</th>
          </tr>
        </thead>
        <tbody>
          ${rows.map(tx => {
            const isBuy = tx.transactionCode === 'P';
            const isSell = tx.transactionCode === 'S';
            const typeColor = isBuy ? 'var(--semantic-normal)' : isSell ? 'var(--semantic-critical)' : 'var(--text-dim)';
            // Non-market rows (M/A/D/F) carry value: 0 from the server because
            // their transactionPrice is not a market execution price (strike,
            // grant price, buyback redemption, or tax withholding). Render a
            // dash so users do not read a misleading dollar figure that
            // contradicts the buy/sell totals (which only count P and S).
            const valueCell = tx.value === 0 ? '—' : formatDollarCompact(tx.value);
            return `
              <tr>
                <td style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(tx.name)}</td>
                <td style="color:${semanticText(typeColor)}">${escapeHtml(txCodeLabel(tx.transactionCode))}</td>
                <td style="text-align:right;font-family:var(--font-mono)">${Number.isFinite(tx.shares) ? tx.shares.toLocaleString(getLocale()) : '0'}</td>
                <td style="text-align:right;font-family:var(--font-mono)">${valueCell}</td>
                <td style="color:var(--text-dim)">${escapeHtml(tx.transactionDate)}</td>
              </tr>`;
          }).join('')}
        </tbody>
      </table>` : '';

    return `
      <div style="display:grid;gap:6px">
        <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Insider Activity (6 months)</div>
        ${summary}
        ${table}
      </div>`;
  }
}
