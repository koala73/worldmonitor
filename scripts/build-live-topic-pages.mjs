// /tools/<slug>/ live data pages, built with the reading frozen in the weekly
// pulse. The routing middleware replaces the marked section with the current
// reading at request time (middleware.ts), so crawlers quote today's value.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { corpusHandoffAttributes, withCorpusContentAttribution } from './lib/corpus-product-handoff.mjs';
import { renderLiveTopicHeader } from './live-pages/common.mjs';
import { LIVE_TOPIC_PAGES } from './live-pages/index.mjs';
import { LIVE_PAGE_RELATED, renderLiveDataLinks } from './live-pages/related-links.mjs';
import { renderWorldMapSvg, WORLD_MAP_INPUT_PATHS } from './live-pages-world-map.mjs';

export const LIVE_TOPIC_PAGES_CONTENT_VERSION = '2026-12-12';
export const LIVE_TOPIC_PAGES_INPUT_PATHS = Object.freeze([
  'scripts/build-live-topic-pages.mjs',
  'scripts/lib/corpus-product-handoff.mjs',
  'scripts/live-pages',
  ...WORLD_MAP_INPUT_PATHS,
]);

export function renderLiveTopicPage({ page, record, baseUrl, lastmod, tpl }) {
  const { escapeHtml, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const url = absoluteUrl(baseUrl, page.path);
  const header = renderLiveTopicHeader(page, record, { live: false });
  const section = page.renderSection(record, { live: false });
  // A figure is built once and sits outside the live section, so the routing
  // middleware never re-renders it (a map's geometry stays out of the Edge
  // bundle); the section restyles it.
  const figure = page.renderFigure ? `${page.renderFigure({ worldMapSvg: renderWorldMapSvg })}\n` : '';
  const dashboardMeta = { source: 'worldmonitor-tools', campaign: page.slug, destination: 'dashboard', placement: 'tool-cta-dashboard' };
  const proMeta = { source: 'worldmonitor-tools', campaign: page.slug, destination: 'pro', placement: 'tool-cta-pro' };
  const apiMeta = { source: 'worldmonitor-tools', campaign: page.slug, destination: 'api', placement: 'tool-cta-api' };
  const mcpMeta = { source: 'worldmonitor-tools', campaign: page.slug, destination: 'mcp', placement: 'tool-cta-mcp' };
  const dashboardHref = withCorpusContentAttribution(baseUrl, '/dashboard', dashboardMeta);
  const proHref = withCorpusContentAttribution(baseUrl, '/pro#pricing', proMeta);
  const apiHref = withCorpusContentAttribution(baseUrl, '/docs/api-reference', apiMeta);
  const mcpHref = withCorpusContentAttribution(baseUrl, '/docs/mcp-quickstart', mcpMeta);
  const body = `${header}
${figure}${section}
${page.explainer}
${renderLiveDataLinks(LIVE_PAGE_RELATED[page.slug] ?? [], escapeHtml, 'Related live data')}
      <h2>See it on the dashboard</h2>
      <p>Track ${escapeHtml(page.dashboardPanel)} live beside global alerts, market panels, and interactive map layers, or unlock automated Pro alerting and programmatic API access.</p>
      <div class="cta-row">
        <a class="cta" data-dashboard-link ${corpusHandoffAttributes(dashboardMeta, escapeHtml)} href="${escapeHtml(dashboardHref)}">Open ${escapeHtml(page.dashboardPanel)} in World Monitor →</a>
        <a class="cta cta-secondary" ${corpusHandoffAttributes(proMeta, escapeHtml)} href="${escapeHtml(proHref)}">Explore Pro alerts →</a>
      </div>
      <div class="product-handoff" data-product-handoffs>
        <ul class="related">
          <li><a ${corpusHandoffAttributes(apiMeta, escapeHtml)} href="${escapeHtml(apiHref)}">API Reference</a></li>
          <li><a ${corpusHandoffAttributes(mcpMeta, escapeHtml)} href="${escapeHtml(mcpHref)}">MCP Quickstart</a></li>
          <li><a href="/tools/">All live tools</a></li>
        </ul>
      </div>`;
  return pageDocument({
    baseUrl,
    path: page.path,
    title: page.title,
    description: page.description,
    lastmod,
    ogType: 'website',
    // The FAQ markup is inside the live section, so it changes with the reading.
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      '@id': `${url}#webpage`,
      name: page.h1,
      description: page.description,
      url,
      inLanguage: 'en-US',
      dateModified: lastmod,
    },
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' },
      { name: 'Live tools', path: '/tools/' },
      { name: page.h1, path: page.path },
    ]),
    body,
    inlineScript: page.script ?? '',
  });
}

export function writeLiveTopicPages({ outDir, baseUrl, lastmod, liveTopics = {}, tpl }) {
  for (const page of LIVE_TOPIC_PAGES) {
    const dir = join(outDir, ...page.path.split('/').filter(Boolean));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'index.html'),
      renderLiveTopicPage({ page, record: liveTopics[page.slug] ?? null, baseUrl, lastmod, tpl }),
    );
  }
}
