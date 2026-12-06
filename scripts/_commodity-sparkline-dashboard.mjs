// Commodity quotes carry the 24-trading-hour 5-minute sparkline (up to 288
// points, scripts/shared/quote-sparkline.cjs) and ship in the fast bootstrap
// tier that every dashboard visit downloads. The dashboard draws them 60 px
// wide, so 96 points draw the same line at a third of the bytes.
//
// The client spaces points evenly from sparklineStartAt, sparklineIntervalSeconds
// apart, and labels the span from those two fields. So the cap keeps every k-th
// point counted back from the latest close (which matches the quote price) and
// widens the interval k times: each kept value stays at its own wall-clock time.
// Redis keeps the full series; only the bootstrap response is trimmed.
//
// Mirrored byte for byte at api/_commodity-sparkline-dashboard.js for the Edge
// handler, which cannot import scripts/.

export const COMMODITY_SPARKLINE_DASHBOARD_POINTS = 96;

function capQuote(quote, maxPoints) {
  const series = quote?.sparkline;
  if (!Array.isArray(series) || series.length <= maxPoints) return quote;
  const factor = Math.ceil(series.length / maxPoints);
  let first = (series.length - 1) % factor;
  // Each kept point stands for the `factor` source bars that end at it, and the
  // label counts points times interval. A first point with fewer bars behind it
  // would claim time the series does not cover and can turn a partial session
  // into "24h", so the series then starts one point later.
  if (first < factor - 1) first += factor;
  const sparkline = [];
  for (let i = first; i < series.length; i += factor) sparkline.push(series[i]);
  const capped = { ...quote, sparkline };
  const interval = quote.sparklineIntervalSeconds;
  if (typeof interval === 'number' && interval > 0) {
    capped.sparklineIntervalSeconds = interval * factor;
    if (typeof quote.sparklineStartAt === 'number' && Number.isFinite(quote.sparklineStartAt)) {
      capped.sparklineStartAt = quote.sparklineStartAt + first * interval * 1000;
    }
  }
  return capped;
}

/** The payload with every over-long sparkline cut to the dashboard cap; the same object when none is. */
export function capCommoditySparklines(payload, maxPoints = COMMODITY_SPARKLINE_DASHBOARD_POINTS) {
  if (payload == null || typeof payload !== 'object' || !Array.isArray(payload.quotes)) return payload;
  let changed = false;
  const quotes = payload.quotes.map((quote) => {
    const capped = capQuote(quote, maxPoints);
    if (capped !== quote) changed = true;
    return capped;
  });
  return changed ? { ...payload, quotes } : payload;
}
