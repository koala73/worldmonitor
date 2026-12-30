// Pure helpers for tracked product conversion CTAs across crawlable corpus and
// live topic pages (no Node or DOM builtins so Edge/corpus modules share safely).

const HANDOFF_UMAMI_EVENT = 'corpus-product-cta-click';

export function withCorpusContentAttribution(
  baseUrl,
  targetPath,
  { source, campaign, destination, placement },
) {
  const url = new URL(targetPath, baseUrl);
  url.searchParams.set('wm_content_source', source);
  url.searchParams.set('wm_content_medium', 'owned-content');
  url.searchParams.set('wm_content_campaign', campaign);
  url.searchParams.set('wm_content_destination', destination);
  url.searchParams.set('wm_content_placement', placement);
  return url.toString();
}

export function corpusHandoffAttributes(
  { source, campaign, destination, placement },
  escapeHtml,
) {
  const dimensions = {
    source,
    medium: 'owned-content',
    campaign,
    destination,
    placement,
  };
  const attrs = Object.entries(dimensions)
    .flatMap(([key, value]) => [
      `data-umami-event-${key}="${escapeHtml(value)}"`,
      `data-umami-event-content-${key}="${escapeHtml(value)}"`,
    ])
    .join(' ');
  return `data-wm-content-link data-umami-event="${HANDOFF_UMAMI_EVENT}" ${attrs}`;
}

export function renderCorpusProductHandoff({
  baseUrl,
  source,
  campaign,
  placementPrefix,
  escapeHtml,
  proLabel = 'Explore Pro alerts & workspace',
  note = 'Need automated alerts, higher limits, or programmatic access?',
  compact = false,
}) {
  const links = [
    {
      href: '/pro#pricing',
      destination: 'pro',
      placement: `${placementPrefix}-pro`,
      label: proLabel,
    },
    {
      href: '/docs/api-reference',
      destination: 'api',
      placement: `${placementPrefix}-api`,
      label: compact ? 'API' : 'API Reference',
    },
    {
      href: '/docs/mcp-quickstart',
      destination: 'mcp',
      placement: `${placementPrefix}-mcp`,
      label: compact ? 'MCP' : 'MCP Quickstart',
    },
  ];
  const anchors = links.map((item) => {
    const href = withCorpusContentAttribution(baseUrl, item.href, {
      source,
      campaign,
      destination: item.destination,
      placement: item.placement,
    });
    const attrs = corpusHandoffAttributes(
      {
        source,
        campaign,
        destination: item.destination,
        placement: item.placement,
      },
      escapeHtml,
    );
    return `<a ${attrs} href="${escapeHtml(href)}">${escapeHtml(item.label)}</a>`;
  });
  if (compact) {
    return `      <p class="handoff-note" data-product-handoffs>${anchors.join(' · ')}</p>`;
  }
  const items = anchors.map((anchor) => `        <li>${anchor}</li>`).join('\n');
  return `      <div class="product-handoff" data-product-handoffs>
        <p class="handoff-note">${escapeHtml(note)}</p>
        <ul class="related">
${items}
        </ul>
      </div>`;
}
