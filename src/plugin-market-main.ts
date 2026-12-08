import './bootstrap/abort-signal-fallbacks';
import './bootstrap/dom-fallbacks';
import './styles/plugin-market.css';
import './styles/plugin-refusal.css';
import { parseMcpToolRefusal, renderMcpRefusalCard } from '../shared/mcp-refusal-ui';
import { setTrustedHtml, trustedHtml } from '@/utils/dom-utils';
import { terminalChart } from '@/utils/terminal-chart';
import { miniSparkline } from '@/utils/sparkline';
import { loaderHostChannel } from './plugin-host-channel';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const text = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const groups = [
  { key: 'stocks-bootstrap', list: 'quotes', label: 'Equities' },
  { key: 'commodities-bootstrap', list: 'quotes', label: 'Commodities' },
  { key: 'crypto', list: 'quotes', label: 'Crypto' },
  { key: 'gulf-quotes', list: 'quotes', label: 'Gulf' },
  { key: 'sectors', list: 'sectors', label: 'Sectors' },
  { key: 'projection', list: 'quotes', label: 'Projected quotes' },
] as const;

function mount(): void {
  const content = document.getElementById('marketContent')!;
  const status = document.getElementById('marketStatus')!;
  const usage = document.getElementById('marketUsage')!;
  const snapshot = document.getElementById('marketSnapshot')!;
  const send = (message: object) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const reportSize = () => {
    const height = document.body.classList.contains('wm-market-refusal-only')
      ? Math.ceil(document.body.getBoundingClientRect().height)
      : document.documentElement.scrollHeight;
    send({
      method: 'ui/notifications/size-changed',
      params: { height },
    });
  };
  let openLinks = false;
  let hasLoadedData = false;
  let nextId = 2;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const request = (method: string, params: object): Promise<unknown> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Host request timed out')); }, 30_000);
      pending.set(id, { resolve, reject, timer });
      send({ id, method, params });
    });
  };
  const applyInitializeResult = (initResult: unknown): void => {
    const initObj = record(initResult);
    openLinks = Boolean(record(initObj.hostCapabilities).openLinks);
    theme(initObj.hostContext);
  };
  const node = (tag: string, className: string, value = ''): HTMLElement => {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = value;
    return element;
  };
  const theme = (context: unknown): void => {
    const value = record(context).theme;
    if (value === 'light' || value === 'dark') document.documentElement.dataset.theme = value;
  };
  const format = (value: number | null): string =>
    value == null ? '—' : value.toLocaleString(undefined, { maximumFractionDigits: 2 });
  const renderQuote = (quote: RecordValue): HTMLElement => {
    const name = text(quote.name);
    const symbol = text(quote.display) || text(quote.displaySymbol) || text(quote.symbol) || text(quote.ticker) || name || 'Unknown asset';
    const change = number(quote.change);
    const series = Array.isArray(quote.sparkline)
      ? quote.sparkline.filter((value): value is number => number(value) != null) : [];
    const charted = series.length >= 2;
    const row = node(charted ? 'details' : 'div', 'quote');
    const heading = node(charted ? 'summary' : 'div', '');
    const line = node('div', 'quote-line');
    const identity = node('div', 'qidentity');
    identity.append(node('span', 'qsym', symbol));
    if (charted) {
      const preview = node('span', '');
      setTrustedHtml(preview, trustedHtml(miniSparkline(series, change), 'SVG geometry from finite numeric points'));
      identity.append(preview);
    }
    line.append(identity, node('span', 'qprice', format(number(quote.price))),
      node('span', 'qchg' + (change == null ? '' : change >= 0 ? ' up' : ' down'),
        change == null ? '—' : (change > 0 ? '+' : '') + change.toFixed(2) + '%'));
    heading.append(line);
    if (name && name !== symbol) heading.append(node('div', 'qname', name));
    row.append(heading);
    if (charted) {
      const chart = node('div', 'market-chart');
      row.append(chart);
      row.addEventListener('toggle', () => {
        if (!row.hasAttribute('open') || chart.childElementCount) return;
        setTrustedHtml(chart, trustedHtml(terminalChart(series, { change, ariaLabel: symbol + ' loaded intraday price chart' }), 'Shared chart renderer escapes the label and uses finite numeric points'));
        chart.append(node('p', 'qcoverage', 'Loaded intraday series. ' + series.length + ' observed points. Expansion reuses this snapshot.'));
      });
    } else {
      row.append(node('p', 'qcoverage', 'Intraday chart unavailable in this snapshot.'));
    }
    return row;
  };

  const render = (result: RecordValue): void => {
    const allocation = record(record(result._meta)['worldmonitor/usage']);
    const remaining = number(allocation.remaining);
    const windowsRemaining = number(allocation.windowsRemaining);
    const finalWindow = windowsRemaining === 0 && remaining != null && remaining > 0
      ? ' (final session window today)'
      : '';
    const isCalls = allocation.unit === 'calls';
    const unitOk = allocation.unit === 'requests' || isCalls;
    usage.hidden = !unitOk || !text(allocation.resetsAt) ||
      (allocation.remaining !== null && (remaining == null || remaining < 0));
    const unitLabel = isCalls ? 'cached-data calls' : 'panel requests';
    usage.textContent = usage.hidden ? '' : (remaining == null ? `Unlimited ${unitLabel}.` : `${remaining} ${unitLabel} remaining${finalWindow}.`) +
      ' Resets ' + text(allocation.resetsAt) + '. Navigation and chart expansion reuse loaded data.';
    if (result.isError === true) {
      const refusal = parseMcpToolRefusal(result, { fallbackMessage: 'Market data unavailable.' })!;
      document.body.classList.toggle('wm-market-refusal-only', !hasLoadedData);
      const card = renderMcpRefusalCard(refusal, {
        openLinks,
        asBanner: hasLoadedData,
        requestOpenLink: async (url) => {
          const reply = await request('ui/open-link', { url }) as { isError?: boolean } | undefined;
          if (reply && typeof reply === 'object' && reply.isError === true) throw new Error('Host refused link');
        },
        onLayoutChange: reportSize,
      });
      status.replaceChildren(card);
      reportSize();
      return;
    }
    document.body.classList.remove('wm-market-refusal-only');
    content.replaceChildren();
    const structured = record(result.structuredContent);
    const projected = Object.prototype.hasOwnProperty.call(structured, 'projection');
    const value = projected ? structured.projection : structured;
    let payload = Array.isArray(value) ? { data: { projection: { quotes: value } } } :
      record(value);
    if (projected && (Array.isArray(payload.quotes) || Array.isArray(record(payload.quotes).sample))) {
      payload = { ...payload, data: { projection: payload } };
    } else if (projected && (Array.isArray(payload.sample) || typeof payload.symbol === 'string' || typeof payload.name === 'string')) {
      payload = { data: { projection: { quotes: Array.isArray(payload.sample) ? payload : [payload] } } };
    }
    if (!Object.keys(payload).length && Array.isArray(result.content)) {
      for (const item of result.content) {
        if (record(item).type !== 'text') continue;
        try { payload = record(JSON.parse(text(record(item).text))); } catch { continue; }
        if (Object.keys(payload).length) break;
      }
    }
    snapshot.textContent = text(payload.cached_at) ? 'Snapshot ' + text(payload.cached_at) + (payload.stale ? ' (stale)' : '') : '';
    if (payload.error || payload._budget_exceeded || payload._jmespath_error || !Object.keys(payload).length) {
      status.textContent = text(payload.error) || (payload._budget_exceeded ? 'Response too large. Narrow the market request.' :
        payload._jmespath_error ? 'Projection unavailable. Remove the projection and retry.' : 'Market data unavailable. Ask again to retry.');
      return;
    }
    const data = Object.keys(record(payload.data)).length ? record(payload.data) : payload;
    const transport = projected ? {} : record(payload.transportCoverage);
    const transportCollections = transport.count_scope === 'post_filter_snapshot' && transport.default_list_limit === 30
      ? record(transport.collections) : {};
    const omittedByBudget = (key: string, list: string): boolean => {
      const coverage = record(transportCollections[key + '.' + list]);
      return coverage.state === 'available' && number(coverage.returned_count) === 0
        && (number(coverage.omitted_count) ?? 0) > 0;
    };
    if (Object.keys(transportCollections).length) {
      const notice = node('p', 'qcoverage market-transport-coverage');
      notice.textContent = [...groups.filter(group => group.key !== 'projection'), { key: 'etf-flows', list: 'etfs', label: 'ETF flows' }]
        .map(group => {
          const coverage = record(transportCollections[group.key + '.' + group.list]);
          const original = number(coverage.original_count), returned = number(coverage.returned_count), omitted = number(coverage.omitted_count);
          return coverage.state === 'available' && original != null && returned != null && omitted != null
            && [original, returned, omitted].every(count => Number.isInteger(count) && count >= 0) && original === returned + omitted
            ? group.label + ': ' + returned + ' of ' + original + ' rows returned' + (omitted ? '; ' + omitted + ' omitted to fit the response budget.' : '.')
            : group.label + ': count unavailable.';
        }).join(' ');
      content.append(notice);
    }
    const fear = record(data['fear-greed']);
    const composite = record(fear.composite);
    const score = number(composite.score) ?? number(fear.composite);
    if (score != null) {
      const fearCard = node('div', 'fg-card');
      const color = score >= 55 ? 'var(--green)' : score <= 45 ? 'var(--red)' : 'var(--muted)';
      const scoreNode = node('div', 'fg-score', String(Math.round(score)));
      scoreNode.style.color = color;
      const fearMeta = node('div', 'fg-meta');
      fearMeta.append(node('h2', '', 'Fear & Greed'), node('div', 'fg-label', text(composite.label)));
      const track = node('div', 'fg-track');
      const bar = node('span', '');
      bar.style.width = Math.max(0, Math.min(100, score)) + '%';
      bar.style.background = color;
      track.append(bar);
      fearMeta.append(track);
      fearCard.append(scoreNode, fearMeta);
      content.append(fearCard);
    }
    let flowCount = 0;
    let flowStatus = '';
    if ('etf-flows' in data) {
      const source = record(data['etf-flows']);
      const collection = source.etfs;
      const sampled = record(collection);
      const items = Array.isArray(collection) ? collection : Array.isArray(sampled.sample) ? sampled.sample : null;
      const flows = items?.filter(item => Object.keys(record(item)).length) ?? [];
      flowCount = flows.length;
      const section = node('section', 'market-etf-flows');
      section.append(node('h2', 'sec-label', 'ETF flows'),
        node('p', 'qcoverage', 'Estimated USD flows use a volume/price heuristic, not verified net subscriptions or redemptions.'));
      if (source.rateLimited === true) section.append(node('p', 'qcoverage', 'Provider rate limit reported for this ETF snapshot.'));
      const timestamp = text(source.timestamp);
      const fetchedAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
        && Number.isFinite(Date.parse(timestamp)) ? timestamp : 'unavailable';
      section.append(node('p', 'qcoverage etf-fetch-time', 'ETF data fetched: ' + fetchedAt));
      const usd = (value: unknown): string => {
        const amount = number(value);
        return amount == null ? '—' : amount.toLocaleString('en-US', {
          style: 'currency', currency: 'USD', maximumFractionDigits: 2, signDisplay: 'exceptZero',
        });
      };
      const knownCount = (value: unknown): number | null => {
        const count = number(value);
        return count != null && Number.isInteger(count) && count >= 0 ? count : null;
      };
      const total = knownCount(sampled.count) ?? knownCount(sampled.total);
      flowStatus = !items ? 'ETF flow data unavailable in this response.' : !flows.length
        ? omittedByBudget('etf-flows', 'etfs') ? 'ETF flow rows omitted to fit the response budget.'
          : items.length ? 'No usable ETF flow rows in this response.'
            : Array.isArray(collection) || total === 0 ? 'No ETF flow rows in this snapshot.' : 'No ETF flow rows in this response sample.'
        : flowCount + ' loaded ETF flow rows.';
      section.append(node('p', 'qcoverage etf-row-coverage', total != null && total > flowCount
        ? 'Showing ' + flowCount + ' of ' + total + ' ETF flow rows from the response sample.' : flowStatus));
      if (items) {
        const summary = record(source.summary);
        const summaryDirection = ['NET INFLOW', 'NET OUTFLOW', 'NEUTRAL'].includes(text(summary.netDirection)) ? text(summary.netDirection) : 'Unknown';
        section.append(node('p', 'qcoverage etf-source-summary', 'Source summary (before filtering, list caps and response-budget omissions): '
          + summaryDirection + '; estimated flow (USD): ' + usd(summary.totalEstFlow)
          + '; trading volume: ' + format(number(summary.totalVolume))
          + '; ETFs: ' + format(knownCount(summary.etfCount))
          + '; inflows: ' + format(knownCount(summary.inflowCount))
          + '; outflows: ' + format(knownCount(summary.outflowCount)) + '.'));
      }
      for (const item of flows) {
        const flow = record(item);
        const row = node('article', 'etf-flow-row');
        const identity = node('div', 'etf-identity');
        identity.append(node('strong', 'etf-ticker', text(flow.ticker) || 'Unknown fund'),
          node('div', 'qname', text(flow.issuer) || 'Issuer unavailable'));
        const direction = ['inflow', 'outflow', 'neutral'].includes(text(flow.direction)) ? text(flow.direction) : 'unknown';
        const change = number(flow.priceChange);
        const metrics = node('dl', 'etf-metrics');
        for (const [label, value, className] of [
          ['Estimated flow (USD)', usd(flow.estFlow), 'etf-amount'],
          ['Direction', direction, 'etf-direction'],
          ['Trading volume', format(number(flow.volume)), 'etf-volume'],
          ['Price change', change == null ? '—' : (change > 0 ? '+' : '') + change.toFixed(2) + '%', 'etf-price-change'],
        ]) {
          const metric = node('div', '');
          metric.append(node('dt', '', label!), node('dd', className!, value!));
          metrics.append(metric);
        }
        row.append(identity, metrics);
        section.append(row);
      }
      content.append(section);
    }
    let count = 0;
    for (const group of groups) {
      if (!(group.key in data)) continue;
      const source = record(data[group.key]);
      const collection = source[group.list];
      const budgeted = record(collection);
      const items = Array.isArray(collection) ? collection : Array.isArray(budgeted.sample) ? budgeted.sample : null;
      const section = node('section', 'mgroup');
      section.append(node('h2', 'sec-label', group.label));
      if (source.rateLimited === true) section.append(node('p', 'qcoverage', 'Provider rate limit reported for this snapshot.'));
      if (text(source.skipReason)) section.append(node('p', 'qcoverage', 'Source coverage: ' + text(source.skipReason)));
      if (text(source.asOf)) section.append(node('p', 'qcoverage', 'Observed ' + text(source.asOf)));
      if (!items) section.append(node('p', 'qcoverage', 'Source data unavailable.'));
      else {
        const quotes = items.filter(item => Object.keys(record(item)).length);
        const total = number(budgeted.count) ?? number(budgeted.total);
        section.append(node('p', 'qcoverage', total != null && total > quotes.length
          ? 'Showing ' + quotes.length + ' of ' + total + ' quotes from the response sample.'
          : quotes.length + ' loaded quotes.'));
        for (const item of quotes) { section.append(renderQuote(record(item))); count++; }
        if (!quotes.length) section.append(node('p', 'qcoverage', omittedByBudget(group.key, group.list)
          ? 'Quotes omitted to fit the response budget.'
          : 'No quotes in this response. The curated snapshot does not establish why a requested symbol is absent.'));
      }
      content.append(section);
    }
    hasLoadedData = count > 0 || flowCount > 0 || score != null;
    status.textContent = count ? count + ' loaded quotes. Select a chart row to expand its details.' + (flowStatus ? ' ' + flowStatus : '') :
      flowStatus ? flowStatus :
      projected ? 'This projection contains no quote groups. Request market data without this projection.' :
        groups.some(group => omittedByBudget(group.key, group.list)) ? 'Quotes omitted to fit the response budget.' : 'No market quotes available in this response.';
  };

  const onHostMessage = (event: MessageEvent): void => {
    if (event.source !== window.parent) return;
    const message = record(event.data);
    if (message.jsonrpc !== '2.0') return;
    if (!message.method && typeof message.id === 'number' && pending.has(message.id)) {
      const call = pending.get(message.id)!;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(text(record(message.error).message) || 'Host request failed'));
      else call.resolve(message.result);
      return;
    }
    if (message.id === 1) {
      if (message.error) { status.textContent = 'The host connection is unavailable. Reload to retry.'; return; }
      applyInitializeResult(message.result);
      send({ method: 'ui/notifications/initialized', params: {} });
    } else if (message.method === 'ui/notifications/tool-result') {
      const params = record(message.params);
      render(record(params.result ?? params));
    } else if (message.method === 'ui/notifications/host-context-changed') {
      theme(record(message.params).hostContext ?? message.params);
    }
  };
  const resize = new ResizeObserver(reportSize);
  resize.observe(document.body);
  window.addEventListener('pagehide', () => {
    resize.disconnect();
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('Market view closed.')); }
    pending.clear();
  }, { once: true });
  const channel = loaderHostChannel();
  if (channel) {
    channel.initialized.then(result => {
      applyInitializeResult(result);
      channel.adopt(onHostMessage);
    }, () => { status.textContent = 'The host connection is unavailable. Reload to retry.'; });
    return;
  }
  window.addEventListener('message', onHostMessage);
  send({ id: 1, method: 'ui/initialize', params: {
    protocolVersion: '2026-01-26', appInfo: { name: 'worldmonitor-market-radar', version: '2.0.0' }, appCapabilities: {},
  } });
}
if (document.documentElement.dataset.wmPluginManagedBoot === 'true') {
  const attempt = new URL(import.meta.url).pathname.match(/\/plugin\/assets\/boot-(\d+)\//)?.[1];
  const mountEvent = attempt ? 'wm-plugin-boot-' + attempt : 'wm-plugin-mount';
  document.addEventListener(mountEvent, mount, { once: true });
} else {
  mount();
}
