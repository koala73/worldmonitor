import { Panel } from './Panel';
import { getLocale, t } from '@/services/i18n';
import type { StockBacktestResult } from '@/services/stock-backtest';
import { escapeHtml, unsafeRawHtml } from '@/utils/sanitize';
import { createWatchlistButton } from './watchlist-modal';
import { WatchlistTableView } from './WatchlistTableView';
import { semanticText } from '@/utils/theme-colors';

function tone(value: number): string {
  if (value > 0) return 'var(--green)';
  if (value < 0) return 'var(--red)';
  return 'var(--text-dim)';
}

function fmtPct(value: number): string {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(1)}%`;
}

function fmtRate(value: number): string {
  return `${value.toFixed(1)}%`;
}

function backtestSignalClass(winRate: number): string {
  if (winRate >= 55) return 'badge-bullish';
  if (winRate >= 45) return 'badge-neutral';
  return 'badge-bearish';
}

function backtestSignalLabel(winRate: number): string {
  if (winRate >= 55) return 'Profitable';
  if (winRate >= 45) return 'Mixed';
  return 'Losing';
}

export class StockBacktestPanel extends Panel {
  private tableView?: WatchlistTableView<StockBacktestResult>;

  constructor() {
    super({ id: 'stock-backtest', title: 'Premium Backtesting', infoTooltip: t('components.stockBacktest.infoTooltip'), premium: 'locked' });
    this.header.appendChild(createWatchlistButton('Edit Watchlist'));
  }

  public override destroy(): void {
    this.tableView?.destroy();
    super.destroy();
  }

  public renderBacktests(items: StockBacktestResult[], source: 'live' | 'cached' = 'live'): void {
    if (items.length === 0) {
      this.setDataBadge('unavailable');
      this.showRetrying('No stock backtests available yet.');
      return;
    }

    this.setDataBadge(source, `${items.length} symbols`);

    if (!this.tableView) {
      this.tableView = new WatchlistTableView<StockBacktestResult>({
        labelledBy: `${this.panelId}Title`,
        intro: 'Historical replay of the technical signal model over recent daily bars. Point-in-time fundamentals are not included.',
        columns: [
          {
            key: 'symbol', label: 'Symbol', sortable: true, sortOptionKey: 'symbol-asc',
            cell: (i) => `<strong>${escapeHtml(i.display || i.symbol)}</strong>`,
          },
          {
            key: 'winrate', label: 'Win Rate', align: 'right', sortable: true, sortOptionKey: 'winrate-desc',
            cell: (i) => escapeHtml(fmtRate(i.winRate)),
          },
          {
            key: 'direction', label: 'Direction', align: 'right', sortable: true, sortOptionKey: 'direction-desc',
            cell: (i) => escapeHtml(fmtRate(i.directionAccuracy)),
          },
          {
            key: 'avgreturn', label: 'Avg Return', align: 'right', sortable: true, sortOptionKey: 'avgreturn-desc',
            cell: (i) => `<span style="color:${semanticText(tone(i.avgSimulatedReturnPct))}">${escapeHtml(fmtPct(i.avgSimulatedReturnPct))}</span>`,
          },
          {
            key: 'signals', label: 'Signals', align: 'right', sortable: true, sortOptionKey: 'signals-desc',
            cell: (i) => escapeHtml(String(i.actionableEvaluations)),
          },
        ],
        filters: [
          { key: 'all', label: 'All', match: () => true },
          // The Win Rate ≥ 55% / ≥ 45% / < 45% bands mirror the
          // Profitable / Mixed / Losing badge classifier in
          // backtestSignalLabel so the pill semantics match the row badge.
          { key: 'profitable', label: 'Profitable', match: (i) => i.winRate >= 55 },
          { key: 'mixed', label: 'Mixed', match: (i) => i.winRate >= 45 && i.winRate < 55 },
          { key: 'losing', label: 'Losing', match: (i) => i.winRate < 45 },
        ],
        sortOptions: [
          { key: 'winrate-desc', label: 'Win Rate ↓', cmp: (a, b) => b.winRate - a.winRate },
          { key: 'direction-desc', label: 'Direction ↓', cmp: (a, b) => b.directionAccuracy - a.directionAccuracy },
          { key: 'avgreturn-desc', label: 'Avg Return ↓', cmp: (a, b) => b.avgSimulatedReturnPct - a.avgSimulatedReturnPct },
          { key: 'signals-desc', label: 'Signals ↓', cmp: (a, b) => b.actionableEvaluations - a.actionableEvaluations },
          { key: 'symbol-asc', label: 'Symbol A-Z', cmp: (a, b) => (a.display || a.symbol).localeCompare(b.display || b.symbol) },
        ],
        defaultSort: 'winrate-desc',
        defaultFilter: 'all',
        getKey: (i) => i.symbol,
        getSearchText: (i) => `${i.symbol} ${i.display || ''} ${i.name || ''}`,
        renderDetail: (i) => this.renderDetail(i),
        searchPlaceholder: 'Search ticker or name...',
      });
    }

    this.tableView.setItems(items);
    this.rerender();
  }

  private rerender(): void {
    if (!this.tableView) return;
    this.setSafeContent(unsafeRawHtml(this.tableView.render(), 'legacy Panel.setContent() migration'), () => {
      this.tableView?.bind(this.content, () => this.rerender());
    });
  }

  private renderDetail(item: StockBacktestResult): string {
    return `
      <section style="padding:14px;display:flex;flex-direction:column;gap:10px">
        <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <strong style="font-size:calc(var(--fs-md) * var(--wm-panel-effective-scale, 1));letter-spacing:-0.02em">${escapeHtml(item.name || item.symbol)}</strong>
              <span style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);font-family:var(--font-mono);text-transform:uppercase">${escapeHtml(item.display || item.symbol)}</span>
              <span class="signal-badge ${backtestSignalClass(item.winRate)}">${escapeHtml(backtestSignalLabel(item.winRate))}</span>
            </div>
            <div style="margin-top:6px;font-size:calc(var(--fs-body) * var(--wm-panel-effective-scale, 1));color:var(--text-dim);line-height:1.5">${escapeHtml(item.summary)}</div>
          </div>
          <div style="text-align:right;min-width:110px">
            <div style="font-size:calc(var(--fs-xl) * var(--wm-panel-effective-scale, 1));font-weight:var(--fw-numeral);color:${semanticText(tone(item.avgSimulatedReturnPct))}">${escapeHtml(fmtPct(item.avgSimulatedReturnPct))}</div>
            <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));color:var(--text-dim)">Avg simulated return</div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Win Rate</div><div style="margin-top:4px">${escapeHtml(fmtRate(item.winRate))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Direction Accuracy</div><div style="margin-top:4px">${escapeHtml(fmtRate(item.directionAccuracy))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Cumulative</div><div style="margin-top:4px;color:${semanticText(tone(item.cumulativeSimulatedReturnPct))}">${escapeHtml(fmtPct(item.cumulativeSimulatedReturnPct))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Signals</div><div style="margin-top:4px">${escapeHtml(String(item.actionableEvaluations))}</div></div>
          <div style="border:1px solid var(--border);padding:8px"><div style="color:var(--text-dim);text-transform:uppercase;letter-spacing:var(--tracking-caps)">Rating Basis</div><div style="margin-top:4px">${escapeHtml(item.ratingBasis === 'technical_only' ? 'Technical only' : item.ratingBasis)}</div></div>
        </div>
        <div style="display:grid;gap:6px">
          <div style="font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1));text-transform:uppercase;letter-spacing:var(--tracking-caps);color:var(--text-dim)">Recent Evaluations</div>
          ${item.evaluations.map((evaluation) => `
            <div style="display:flex;justify-content:space-between;gap:12px;padding:8px 10px;border:1px solid var(--border);background:var(--overlay-subtle);font-size:calc(var(--fs-sm) * var(--wm-panel-effective-scale, 1))">
              <span>${escapeHtml(evaluation.signal)} · ${escapeHtml(evaluation.outcome)} · ${escapeHtml(fmtPct(evaluation.simulatedReturnPct))}</span>
              <span style="color:var(--text-dim)">${escapeHtml(new Date(Number(evaluation.analysisAt)).toLocaleDateString(getLocale()))}</span>
            </div>
          `).join('')}
        </div>
      </section>
    `;
  }
}
