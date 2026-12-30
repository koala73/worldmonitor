#!/usr/bin/env node
// Deterministic generator for the /use-cases/ family (issues #6849, #6850, #6851).
//
// Emits the hub and child workflow pages as useful static HTML.
// Template helpers are injected by build-crawlable-corpus.mjs (the single
// owner of the corpus HTML shell). No network access; content is committed.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { USE_CASE_WORKFLOWS } from './data/use-case-workflows.mjs';

/** Bump when hub or child copy changes so lastmod advances without touching every sibling. */
export const USE_CASES_CONTENT_VERSION = '2026-12-06';

export const USE_CASE_PAGES = [
  {
    slug: 'monitor-country-risk',
    title: 'Monitor Country Risk',
    path: '/use-cases/monitor-country-risk/',
    hubCard:
      'Establish a baseline, review live instability, corroborate with independent signals, record uncertainty, and continue into an exact dashboard state.',
  },
  {
    slug: 'verify-breaking-news',
    title: 'Verify Breaking News',
    path: '/use-cases/verify-breaking-news/',
    hubCard:
      'Capture a claim, assess sources, test independent World Monitor signals, record contradictions and freshness gaps, then choose a qualified next action.',
  },
  {
    slug: 'monitor-supply-chain-disruptions',
    title: 'Monitor Supply-Chain Disruptions',
    path: '/use-cases/monitor-supply-chain-disruptions/',
    hubCard:
      'Define exposure, baseline routes and risk, detect disruption signals, test transmission paths, record uncertainty, and escalate into an exact product state.',
  },
  ...USE_CASE_WORKFLOWS.map(({ slug, title, hubCard }) => ({
    slug, title, hubCard, path: `/use-cases/${slug}/`,
  })),
];
export const HANDOFF_PRESERVE_SCRIPT = `(() => {
  const PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
  const rewrite = (anchor) => {
    try {
      const url = new URL(anchor.getAttribute('href'), window.location.origin);
      const incoming = new URLSearchParams(window.location.search);
      for (const name of PARAMS) {
        if (url.searchParams.has(name)) continue;
        const value = incoming.get(name);
        if (value !== null) url.searchParams.set(name, value.slice(0, 100));
      }
      anchor.setAttribute('href', url.pathname + url.search + url.hash);
    } catch (_) { /* keep the build-time href */ }
  };
  document.querySelectorAll('[data-use-case-handoff]').forEach(rewrite);
})();`;

const HANDOFF_UMAMI_EVENT = 'use-case-product-cta-click';
const HANDOFF_SOURCE = 'worldmonitor-use-cases';
const HANDOFF_MEDIUM = 'owned-content';

function handoffAttributes({ campaign, destination, placement }, escapeHtml) {
  const dimensions = {
    source: HANDOFF_SOURCE,
    medium: HANDOFF_MEDIUM,
    campaign,
    destination,
    placement,
  };
  const analyticsAttributes = Object.entries(dimensions)
    .flatMap(([name, value]) => [
      `data-umami-event-${name}="${escapeHtml(value)}"`,
      `data-umami-event-content-${name}="${escapeHtml(value)}"`,
    ])
    .join(' ');

  return `data-use-case-handoff data-wm-content-link data-umami-event="${HANDOFF_UMAMI_EVENT}" ${analyticsAttributes}`;
}

function withContentAttribution(url, {
  source = 'worldmonitor-use-cases',
  medium = 'owned-content',
  campaign,
  destination,
  placement,
}) {
  const parsed = new URL(url, 'https://www.worldmonitor.app');
  parsed.searchParams.set('wm_content_source', source);
  parsed.searchParams.set('wm_content_medium', medium);
  parsed.searchParams.set('wm_content_campaign', campaign);
  parsed.searchParams.set('wm_content_destination', destination);
  parsed.searchParams.set('wm_content_placement', placement);
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function assertMetaDescription(description, label, bounds = { min: 155, max: 160 }) {
  const length = [...description].length;
  if (length < bounds.min || length > bounds.max) {
    throw new Error(`${label} meta description must be ${bounds.min}–${bounds.max} chars (got ${length})`);
  }
}


/** FAQPage + HowTo/ItemList companions for HowTo-shaped use-case pages (#7381, #7462). */
const WORLD_MONITOR_ORG = Object.freeze({
  '@id': 'https://www.worldmonitor.app/#organization',
  '@type': 'Organization',
  name: 'World Monitor',
  url: 'https://www.worldmonitor.app/',
});

function faqPageLd(questions) {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: questions.map(([name, text]) => ({
      '@type': 'Question',
      name,
      acceptedAnswer: { '@type': 'Answer', text },
    })),
  };
}

function stepSlug(name) {
  return `step-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;
}

function stepUrl(pageUrl, name) {
  return `${pageUrl}#${stepSlug(name)}`;
}

function howToLd({ name, description, url, steps }) {
  return {
    '@context': 'https://schema.org',
    '@id': `${url}#howto`,
    '@type': 'HowTo',
    name,
    description,
    url,
    publisher: { ...WORLD_MONITOR_ORG },
    step: steps.map((step, index) => ({
      '@type': 'HowToStep',
      position: index + 1,
      name: step.name,
      url: stepUrl(url, step.name),
      text: step.text,
    })),
  };
}

function useCaseWebPageLd({ name, description, url, lastmod }) {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${url}#webpage`,
    name,
    description,
    url,
    inLanguage: 'en-US',
    dateModified: lastmod,
    isPartOf: { '@id': 'https://www.worldmonitor.app/#website' },
    publisher: { ...WORLD_MONITOR_ORG },
    breadcrumb: { '@id': `${url}#breadcrumb` },
    mainEntity: { '@id': `${url}#howto` },
  };
}

function renderUseCasesIndex({ tpl, baseUrl, lastmod }) {
  const { escapeHtml, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const path = '/use-cases/';
  const description =
    'Step-by-step World Monitor workflows for monitoring supply-chain disruption, country risk and breaking news, with sources, limits and clear next steps.';
  assertMetaDescription(description, 'use-cases hub', { min: 120, max: 160 });

  const cards = USE_CASE_PAGES.map((page) => `        <a class="card" href="${escapeHtml(page.path)}"><strong>${escapeHtml(page.title)}</strong><br><span>${escapeHtml(page.hubCard)}</span></a>`).join('\n');

  const body = `      <p class="eyebrow">Use cases</p>
      <h1>Intelligence monitoring use cases</h1>
      <p class="lede">${escapeHtml(description)}</p>
      <h2>What this collection is</h2>
      <p>Choose the task you need to complete. Each guide explains what to check, which sources to compare, what the evidence cannot prove, and how to open the relevant World Monitor view.</p>
      <h2>Who it serves</h2>
      <p>These workflows help security analysts, newsrooms, shipping and travel teams, energy and procurement researchers, continuity teams, and humanitarian coordinators prepare evidence-based briefs.</p>
      <h2>How use cases differ from editorial posts</h2>
      <p>Use these guides for repeatable monitoring tasks. Read the linked source documentation for coverage and methods, and the supporting articles for background. Check the dashboard and original sources for current observations.</p>
      <h2>Published workflows</h2>
      <div class="grid">
${cards}
      </div>
      <p class="source">Live country evidence stays on <a href="/countries/">/countries/</a>. Chokepoint evidence stays on <a href="/chokepoints/">/chokepoints/</a>. Supporting editorial includes the <a href="/blog/posts/country-risk-monitoring-workflow-for-analysts/">country-risk monitoring workflow article</a>, the <a href="/blog/posts/verify-breaking-news-osint-workflow-journalists/">OSINT breaking-news verification article</a>, and the <a href="/blog/posts/monitor-global-supply-chains-and-commodity-disruptions/">supply-chain monitoring article</a>.</p>`;
  return pageDocument({
    baseUrl,
    path,
    title: 'Geopolitical Monitoring Use Cases | World Monitor',
    description,
    lastmod,
    ogType: 'website',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: 'Intelligence monitoring use cases',
      description,
      url: absoluteUrl(baseUrl, path),
      inLanguage: 'en-US',
    },
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' },
      { name: 'Use cases', path },
    ]),
    body,
    footerBody: `World Monitor use-case corpus. Evergreen workflows use committed product evidence; live API results belong on dashboard and country pages.`,
  });
}

function renderCountryRiskUseCase({ tpl, baseUrl, lastmod, toolAccessLabel }) {
  const { escapeHtml, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const path = '/use-cases/monitor-country-risk/';
  const description =
    'A repeatable World Monitor country-risk workflow: establish a baseline, review live instability, check corroborating signals, record uncertainty, then act.';
  assertMetaDescription(description, 'monitor-country-risk');

  const handoffs = {
    dashboard: {
      campaign: 'monitor-country-risk',
      destination: 'dashboard',
      placement: 'use-case-cta-dashboard',
    },
    pro: {
      campaign: 'monitor-country-risk',
      destination: 'pro',
      placement: 'use-case-cta-pro',
    },
    api: {
      campaign: 'monitor-country-risk',
      destination: 'api',
      placement: 'use-case-cta-api',
    },
    mcp: {
      campaign: 'monitor-country-risk',
      destination: 'mcp',
      placement: 'use-case-cta-mcp',
    },
  };
  const dashboardHref = withContentAttribution('/dashboard?country=TW&expanded=1', handoffs.dashboard);
  const proHref = withContentAttribution('/pro', handoffs.pro);
  const apiHref = withContentAttribution('/docs/api-reference', handoffs.api);
  const mcpHref = withContentAttribution('/docs/mcp-quickstart', handoffs.mcp);

  const body = `      <p class="eyebrow">Use case</p>
      <h1>Monitor country risk</h1>
      <p class="lede"><strong>Direct answer:</strong> treat country risk as a continuous watch, not an annual PDF. Establish structural and live baselines, review movers and corroborating signals, record what you cannot prove, and continue into an exact World Monitor country brief.</p>

      <h2>Who this is for</h2>
      <p>Risk analysts, corporate security teams at companies with staff, employees, and offices across multiple countries, procurement, investors, and NGO security officers who need a repeatable country risk scoring and monitoring decision for a defined country set.</p>
      <p><strong>Not for:</strong> emergency dispatch, individual employee GPS tracking, medical evacuation, legal certification, military targeting, or any decision that requires primary field reporting. World Monitor aggregates public and licensed signals; it does not certify events.</p>

      <h2>Workflow inputs and output</h2>
      <ul>
        <li><strong>User:</strong> an analyst accountable for a named country exposure list.</li>
        <li><strong>Decision:</strong> whether to keep routine watch, deepen the dossier, escalate alerting, or brief stakeholders.</li>
        <li><strong>Trigger:</strong> a new exposure, a score move, a hotspot near an exposure, or a scheduled daily check.</li>
        <li><strong>Expected output:</strong> a dated monitoring note with baseline, live pressure, corroboration, uncertainty, and the next action.</li>
      </ul>

      <h2>End-to-end workflow</h2>
      <ol>
        <li id="step-establish-a-baseline"><strong>Establish a baseline.</strong> Read the Country Instability Index (fast clock) beside the Country Resilience Index (slow clock) for each exposure. Record the score, band, and 24-hour delta. Live country pages publish the current snapshot at <a href="/countries/">/countries/</a>.</li>
        <li id="step-review-current-instability-and-forecasts"><strong>Review current instability and forecasts.</strong> Open the country brief, inspect component drivers (unrest, conflict, security, information), and note any prediction-market contracts tied to the country without treating them as proof.</li>
        <li id="step-check-corroborating-economic-and-security-signals"><strong>Check corroborating economic and security signals.</strong> Look for independent families near the exposure — hotspot trends, keyword monitors, infrastructure adjacency, chokepoints, travel advisories, or sanctions context — and require more than repeated headlines.</li>
        <li id="step-record-uncertainty"><strong>Record uncertainty.</strong> Write what is observed, what is inferred, what is stale, and what coverage gaps can explain missing signals. Absence of a sensor is not proof of calm.</li>
        <li id="step-set-the-follow-up-or-escalation"><strong>Set the follow-up or escalation.</strong> Choose routine watch, deepen dossier, enable Pro alerting, or automate via API/MCP. Continue into the exact product state below rather than the generic homepage.</li>
      </ol>

      <h2>Product proof used by this workflow</h2>
      <ul>
        <li>Country Instability Index (0–100 live stress across 31 monitored countries) and Country Resilience Index (0–100 structural capacity across 196 countries) on crawlable country pages and in the live dashboard country brief.</li>
        <li>Country brief dossier with component breakdown, government travel advisories (US State Department, UK FCDO, Australian Smartraveller, CDC), and infrastructure context.</li>
        <li>Hotspot trends, keyword monitors, and convergence cues for daily watch.</li>
        <li>Optional Pro and Pro Business notification channels (configured per variant for either country-filtered real-time alerts or a scheduled daily, twice-daily, or weekly digest filtered by sensitivity, not country, to email, Slack, Teams, Discord, Telegram, or signed webhooks) and Pro Business Travel Risk Assessment drafts for up to 6 countries.</li>
        <li>Optional API and MCP <code>get_country_risk</code> (${escapeHtml(toolAccessLabel('get_country_risk'))}) / country-brief tools for programmable checks.</li>
      </ul>

      <h2>Worked example: five-country supplier footprint</h2>
      <p>Suppose exposure is Taiwan (semiconductors), Mexico (assembly), Poland (logistics), Egypt (Suez and cable landings), and Vietnam (electronics).</p>
      <p>Baseline reading places Taiwan in a moderate-instability / high-resilience quadrant where a single chokepoint dominates, while Egypt sits in a more fragile calm. The monitoring decision changes when Taiwan Strait or Suez signals move, or when a supplier-city keyword monitor fires — not when a generic “regional tension” headline repeats. The analyst leaves the session with a dated note, threshold watchers, and an opened Taiwan country brief rather than a vague “keep an eye on Asia” reminder.</p>

      <h2>Worked example: multi-country staff and office footprint</h2>
      <p>Suppose a company operates regional offices with local employees in Brazil (Sao Paulo), India (Bengaluru), Poland (Warsaw), Kenya (Nairobi), and the Philippines (Manila), with traveling staff rotating between sites.</p>
      <p>The operations lead sets a structural baseline for all five countries using the Country Resilience Index (covering 196 countries), pairs it with the live Country Instability Index for the three offices inside the 31-country CII monitored set (Brazil, India, and Poland), and monitors the non-CII countries (Kenya and the Philippines) through their CRI profiles alongside US, UK, and Australian travel advisories, protest clusters, airport delays, internet outages, and seismic or storm alerts near those offices. Instead of polling government sites manually, the team configures its Pro Business alert rule in email or Slack — choosing either country-filtered real-time alerts scoped to those five country codes or a scheduled daily briefing digest (daily, twice-daily, or weekly, filtered by sensitivity with followed countries prioritized rather than hard-filtered by country; each variant rule uses one delivery mode, so selecting a daily digest replaces immediate alerts on that variant). Before staff travel between offices, a Pro Business user generates a sourced 9-section Travel Risk Assessment draft (Markdown, Word HTML, or PDF) covering up to six countries in itinerary order. World Monitor provides the continuous country risk scoring and awareness layer across every office; the company keeps its assistance retainer separately for traveler check-ins, medical care, or physical evacuation.</p>

      <h2>Provenance, freshness, and limits</h2>
      <ul>
        <li><strong>Provenance:</strong> CII/CRI methodology pages and country corpus pages disclose inputs; treat blog methodology posts as supporting editorial.</li>
        <li><strong>Freshness:</strong> live instability updates continuously in product; resilience snapshots refresh on a published cadence. Always record observation time in the monitoring note.</li>
        <li><strong>Blind spots:</strong> media-based event data can lag or miss closed societies; multipliers and baselines are model judgments; prediction markets are forecasts, not observations.</li>
        <li><strong>What World Monitor cannot prove:</strong> intent, classified activity, or that a quiet sensor means a quiet ground truth.</li>
      </ul>

      <h2>Exact next action</h2>
      <p>Open the Taiwan country brief in the live dashboard to continue the worked example, then swap the country code for your own exposure list.</p>
      <p><a class="cta" ${handoffAttributes(handoffs.dashboard, escapeHtml)} data-dashboard-link href="${escapeHtml(dashboardHref)}">Open Taiwan country brief →</a></p>
      <p>Secondary handoffs when they continue this workflow:</p>
      <ul class="related">
        <li><a ${handoffAttributes(handoffs.pro, escapeHtml)} href="${escapeHtml(proHref)}">Pro alerting</a></li>
        <li><a ${handoffAttributes(handoffs.api, escapeHtml)} href="${escapeHtml(apiHref)}">API reference</a></li>
        <li><a ${handoffAttributes(handoffs.mcp, escapeHtml)} href="${escapeHtml(mcpHref)}">MCP quickstart</a></li>
      </ul>

      <h2>Supporting material</h2>
      <ul class="related">
        <li><a href="/use-cases/">All use cases</a></li>
        <li><a href="/countries/">Country risk and resilience corpus</a></li>
        <li><a href="/tools/travel-advisory-map/">Government travel advisory map</a></li>
        <li><a href="/docs/travel-risk-assessment">Travel Risk Assessment drafts</a></li>
        <li><a href="/blog/posts/country-risk-monitoring-workflow-for-analysts/">Editorial workflow article</a></li>
        <li><a href="/blog/posts/country-instability-index-methodology-explained/">CII methodology</a></li>
        <li><a href="/docs/methodology/country-resilience-index">CRI methodology</a></li>
      </ul>
      <p class="source">Canonical treatment: this page owns the evergreen task framing. <a href="/countries/">/countries/</a> remains the live evidence surface. The blog workflow article remains distinct supporting editorial — not a duplicate indexable procedure.</p>`;

  const pageUrl = absoluteUrl(baseUrl, path);
  const workflowSteps = [
    {
      name: 'Establish a baseline',
      text: 'Read the Country Instability Index (fast clock) beside the Country Resilience Index (slow clock) for each exposure. Record the score, band, and 24-hour delta.',
    },
    {
      name: 'Review current instability and forecasts',
      text: 'Open the country brief, inspect component drivers (unrest, conflict, security, information), and note any prediction-market contracts tied to the country without treating them as proof.',
    },
    {
      name: 'Check corroborating economic and security signals',
      text: 'Look for independent families near the exposure — hotspot trends, keyword monitors, infrastructure adjacency, chokepoints, travel advisories, or sanctions context — and require more than repeated headlines.',
    },
    {
      name: 'Record uncertainty',
      text: 'Write what is observed, what is inferred, what is stale, and what coverage gaps can explain missing signals. Absence of a sensor is not proof of calm.',
    },
    {
      name: 'Set the follow-up or escalation',
      text: 'Choose routine watch, deepen dossier, enable Pro alerting, or automate via API/MCP. Continue into the exact product state below rather than the generic homepage.',
    },
  ];

  return pageDocument({
    baseUrl,
    path,
    title: 'Monitor Country Risk | World Monitor Use Cases',
    description,
    lastmod,
    ogType: 'article',
    jsonLd: [
      useCaseWebPageLd({
        name: 'Monitor country risk',
        description,
        url: pageUrl,
        lastmod,
      }),
      faqPageLd([
        [
          'How do you monitor country risk with World Monitor?',
          'Establish a baseline with the Country Instability Index and Country Resilience Index, review live instability and forecasts, check corroborating economic and security signals, record uncertainty, then set the follow-up or escalation into an exact product state.',
        ],
        [
          'Who is the country-risk workflow for?',
          'Risk analysts, corporate security, procurement, investors, and NGO security officers who need a repeatable monitoring decision for a defined country set — not emergency dispatch, legal certification, or military targeting.',
        ],
        [
          'What is the expected output of a country-risk watch?',
          'A dated monitoring note with baseline, live pressure, corroboration, uncertainty, and the next action, continuing into an exact World Monitor country brief rather than a generic homepage.',
        ],
      ]),
      howToLd({
        name: 'Country-risk end-to-end workflow',
        description,
        url: pageUrl,
        steps: workflowSteps,
      }),
    ],
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' },
      { name: 'Use cases', path: '/use-cases/' },
      { name: 'Monitor country risk', path },
    ]),
    body,
    inlineScript: HANDOFF_PRESERVE_SCRIPT,
    footerBody: `World Monitor use-case corpus. Evergreen workflows use committed product evidence; live API results belong on dashboard and country pages.`,
  });
}

function renderVerifyBreakingNewsUseCase({ tpl, baseUrl, lastmod }) {
  const { escapeHtml, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const path = '/use-cases/verify-breaking-news/';
  const description =
    'Verify a breaking claim with World Monitor: capture it, assess sources, check independent signals, record contradictions, then take a qualified next action.';
  assertMetaDescription(description, 'verify-breaking-news');

  const handoffs = {
    dashboard: {
      campaign: 'verify-breaking-news',
      destination: 'dashboard',
      placement: 'use-case-cta-dashboard',
    },
    pro: {
      campaign: 'verify-breaking-news',
      destination: 'pro',
      placement: 'use-case-cta-pro',
    },
    api: {
      campaign: 'verify-breaking-news',
      destination: 'api',
      placement: 'use-case-cta-api',
    },
    mcp: {
      campaign: 'verify-breaking-news',
      destination: 'mcp',
      placement: 'use-case-cta-mcp',
    },
  };
  const dashboardHref = withContentAttribution(
    '/dashboard?view=mena&layers=ais,flights,fires,outages,hotspots,natural,military&timeRange=24h',
    handoffs.dashboard,
  );
  const proHref = withContentAttribution('/pro', handoffs.pro);
  const apiHref = withContentAttribution('/docs/api-reference', handoffs.api);
  const mcpHref = withContentAttribution('/docs/mcp-quickstart', handoffs.mcp);

  const body = `      <p class="eyebrow">Use case</p>
      <h1>Verify breaking news</h1>
      <p class="lede"><strong>Direct answer:</strong> treat a viral claim as a hypothesis. Capture the exact claim and window, assess the source chain, test only the World Monitor signal families that can support or contradict it, record contradictions and coverage gaps, then assign a qualified outcome before you brief anyone.</p>

      <h2>Who this is for</h2>
      <p>Newsroom researchers, OSINT analysts, duty-of-care officers, and desk editors who need a bounded verification record in minutes — not a rewritten article and not a generic homepage tour.</p>
      <p><strong>Not for:</strong> sole basis for emergency, military, legal, medical, or safety decisions. World Monitor aggregates public and licensed signals; correlated sensors are evidence, not certainty, and this workflow does not certify that an event is true.</p>

      <h2>Workflow inputs and output</h2>
      <ul>
        <li><strong>User:</strong> someone accountable for publishing, escalating, or briefing on a developing claim.</li>
        <li><strong>Decision:</strong> whether the claim is supported, contradicted, unresolved, or stale relative to available evidence.</li>
        <li><strong>Trigger:</strong> a social post, tip, wire alert, or recycled video that needs a fast independent check.</li>
        <li><strong>Expected output:</strong> a dated verification note with claim text, source assessment, signal checks, contradictions, uncertainty, and the next product action.</li>
      </ul>

      <h2>End-to-end workflow</h2>
      <ol>
        <li id="step-capture-the-claim-precisely"><strong>Capture the claim precisely.</strong> Write the exact wording, claimed location, time window, and decision deadline. Separate what is asserted from what is merely implied.</li>
        <li id="step-assess-the-original-source"><strong>Assess the original source.</strong> Note publication time, first-hand vs derivative media, and the repost chain. Treat wire pickup as reach, not independent confirmation.</li>
        <li id="step-check-news-velocity-without-equating-repetition-to-proof"><strong>Check news velocity without equating repetition to proof.</strong> Look at topic velocity, hotspot movement, and outlet diversity. Many copies of one video are still one source family.</li>
        <li id="step-test-only-relevant-independent-signals"><strong>Test only relevant independent signals.</strong> Use AIS/maritime, aviation/NOTAMs, FIRMS thermal, seismic, connectivity/outages, webcams, or country context when the claim’s physics or geography would leave a fingerprint. Skip layers that cannot speak to this claim.</li>
        <li id="step-record-freshness-fit-and-contradictions"><strong>Record freshness, fit, and contradictions.</strong> Log observation time, spatial/temporal mismatch, missing coverage that can explain a quiet sensor, and any signal that conflicts with the claim.</li>
        <li id="step-assign-a-qualified-outcome"><strong>Assign a qualified outcome.</strong> Choose supported, contradicted, unresolved, or stale — with uncertainty visible — then continue into the exact dashboard, Pro alert, API, or MCP action below.</li>
      </ol>

      <h2>Product proof used by this workflow</h2>
      <ul>
        <li>Live map layers for AIS density and dark-ship cues, flights/military aviation, fires/thermal, natural hazards, outages, and hotspot escalation.</li>
        <li>Geographic convergence cues when multiple independent event types cluster in one cell.</li>
        <li>Country briefs and instability context to calibrate priors — not to validate the claim alone.</li>
        <li>Optional Pro notification channels for continuing watch after the first pass.</li>
        <li>Optional API and MCP tools for maritime, conflict, news, and related programmable checks.</li>
      </ul>

      <h2>Worked example: Gulf port explosion claim</h2>
      <p>A social post claims a major explosion at a Gulf port with operations halted. Capture the exact port name, claimed minute, and the video’s alleged capture time.</p>
      <p><strong>Supporting path:</strong> AIS cells near the berth show ships holding offshore, FIRMS records a thermal anomaly inside the claimed window, and a nearby webcam shows an abnormal skyline. The note records “supported pending primary reporting” with observation timestamps.</p>
      <p><strong>Uncertainty path:</strong> the same claim with only social reposts, no AIS anomaly in a thinly covered AIS region, no thermal hit on the next satellite pass, and a silent seismic network near a dense station field becomes “unresolved / possibly recycled.” Absence of AIS here is weak evidence of calm, not proof the event did not occur.</p>

      <h2>Provenance, freshness, and limits</h2>
      <ul>
        <li><strong>Provenance:</strong> AIS aggregators, NASA FIRMS, USGS seismic catalogs, flight/NOTAM feeds, Cloudflare Radar-style connectivity signals, and World Monitor convergence scoring each disclose different publishers and coverage.</li>
        <li><strong>Freshness:</strong> AIS and flights can move in minutes; thermal passes can lag hours; news velocity can spike before sensors settle. Always stamp the verification note with observation time.</li>
        <li><strong>Blind spots:</strong> thin AIS regions, small events below sensor thresholds, cloud-obscured thermal passes, webcam geometry, and claims about intent rather than physics.</li>
        <li><strong>What World Monitor cannot prove:</strong> that a quiet map means nothing happened, or that repeated headlines are independent confirmations.</li>
      </ul>

      <h2>Exact next action</h2>
      <p>Open the MENA verification map with AIS, flights, fires, outages, hotspots, natural, and military layers for a 24-hour window, then retarget the view to the claimed coordinates.</p>
      <p><a class="cta" ${handoffAttributes(handoffs.dashboard, escapeHtml)} data-dashboard-link href="${escapeHtml(dashboardHref)}">Open verification map layers →</a></p>
      <p>Secondary handoffs when they continue this workflow:</p>
      <ul class="related">
        <li><a ${handoffAttributes(handoffs.pro, escapeHtml)} href="${escapeHtml(proHref)}">Pro alerting</a></li>
        <li><a ${handoffAttributes(handoffs.api, escapeHtml)} href="${escapeHtml(apiHref)}">API reference</a></li>
        <li><a ${handoffAttributes(handoffs.mcp, escapeHtml)} href="${escapeHtml(mcpHref)}">MCP quickstart</a></li>
      </ul>

      <h2>Supporting material</h2>
      <ul class="related">
        <li><a href="/use-cases/">All use cases</a></li>
        <li><a href="/use-cases/monitor-country-risk/">Monitor country risk</a></li>
        <li><a href="/blog/posts/verify-breaking-news-osint-workflow-journalists/">OSINT editorial workflow article</a></li>
        <li><a href="/countries/">Country risk and resilience corpus</a></li>
        <li><a href="/docs/natural-disasters">Natural disaster tracking</a></li>
      </ul>
      <p class="source">Canonical treatment: this page owns the evergreen verification procedure. The <a href="/blog/posts/verify-breaking-news-osint-workflow-journalists/">OSINT blog article</a> remains dated supporting editorial with minute-by-minute narrative — not a duplicate indexable task page. No redirect.</p>`;

  const pageUrl = absoluteUrl(baseUrl, path);
  const workflowSteps = [
    {
      name: 'Capture the claim precisely',
      text: 'Write the exact wording, claimed location, time window, and decision deadline. Separate what is asserted from what is merely implied.',
    },
    {
      name: 'Assess the original source',
      text: 'Note publication time, first-hand vs derivative media, and the repost chain. Treat wire pickup as reach, not independent confirmation.',
    },
    {
      name: 'Check news velocity without equating repetition to proof',
      text: 'Look at topic velocity, hotspot movement, and outlet diversity. Many copies of one video are still one source family.',
    },
    {
      name: 'Test only relevant independent signals',
      text: 'Use AIS/maritime, aviation/NOTAMs, FIRMS thermal, seismic, connectivity/outages, webcams, or country context when the claim’s physics or geography would leave a fingerprint. Skip layers that cannot speak to this claim.',
    },
    {
      name: 'Record freshness, fit, and contradictions',
      text: 'Log observation time, spatial/temporal mismatch, missing coverage that can explain a quiet sensor, and any signal that conflicts with the claim.',
    },
    {
      name: 'Assign a qualified outcome',
      text: 'Choose supported, contradicted, unresolved, or stale — with uncertainty visible — then continue into the exact dashboard, Pro alert, API, or MCP action below.',
    },
  ];

  return pageDocument({
    baseUrl,
    path,
    title: 'Verify Breaking News | World Monitor Use Cases',
    description,
    lastmod,
    ogType: 'article',
    jsonLd: [
      useCaseWebPageLd({
        name: 'Verify breaking news',
        description,
        url: pageUrl,
        lastmod,
      }),
      faqPageLd([
        [
          'How do you verify breaking news with World Monitor?',
          'Treat a viral claim as a hypothesis: capture the exact claim and window, assess the source chain, test only the World Monitor signal families that can support or contradict it, record contradictions and coverage gaps, then assign a qualified outcome before you brief anyone.',
        ],
        [
          'Who is the breaking-news verification workflow for?',
          'Newsroom researchers, OSINT analysts, duty-of-care officers, and desk editors who need a bounded verification record in minutes — not a rewritten article and not a generic homepage tour.',
        ],
        [
          'What can World Monitor not prove about a breaking claim?',
          'That a quiet map means nothing happened, or that repeated headlines are independent confirmations. Correlated sensors are evidence, not certainty, and this workflow does not certify that an event is true.',
        ],
      ]),
      howToLd({
        name: 'Breaking-news verification workflow',
        description,
        url: pageUrl,
        steps: workflowSteps,
      }),
    ],
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' },
      { name: 'Use cases', path: '/use-cases/' },
      { name: 'Verify breaking news', path },
    ]),
    body,
    inlineScript: HANDOFF_PRESERVE_SCRIPT,
    footerBody: `World Monitor use-case corpus. Evergreen workflows use committed product evidence; live API results belong on dashboard and country pages.`,
  });
}

function renderSupplyChainDisruptionsUseCase({ tpl, baseUrl, lastmod }) {
  const { escapeHtml, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const path = '/use-cases/monitor-supply-chain-disruptions/';
  const description =
    'Monitor supply-chain disruption with World Monitor: define exposure, baseline routes, detect signals, test transmission paths, record uncertainty, then act.';
  assertMetaDescription(description, 'monitor-supply-chain-disruptions');

  const handoffs = {
    dashboard: {
      campaign: 'monitor-supply-chain-disruptions',
      destination: 'dashboard',
      placement: 'use-case-cta-dashboard',
    },
    pro: {
      campaign: 'monitor-supply-chain-disruptions',
      destination: 'pro',
      placement: 'use-case-cta-pro',
    },
    api: {
      campaign: 'monitor-supply-chain-disruptions',
      destination: 'api',
      placement: 'use-case-cta-api',
    },
    mcp: {
      campaign: 'monitor-supply-chain-disruptions',
      destination: 'mcp',
      placement: 'use-case-cta-mcp',
    },
  };
  const dashboardHref = withContentAttribution(
    '/dashboard?chokepoint=bab_el_mandeb&layers=ais,tradeRoutes,hotspots,sanctions,flights,cables&timeRange=24h',
    handoffs.dashboard,
  );
  const proHref = withContentAttribution('/pro', handoffs.pro);
  const apiHref = withContentAttribution('/docs/api-reference', handoffs.api);
  const mcpHref = withContentAttribution('/docs/mcp-quickstart', handoffs.mcp);

  const body = `      <p class="eyebrow">Use case</p>
      <h1>Monitor supply-chain disruptions</h1>
      <p class="lede"><strong>Direct answer:</strong> define the exposure first, keep a routine baseline, then switch to incident mode only when a signal can touch that exposure. Separate observed evidence, forecasts, and analyst inference before you escalate.</p>

      <h2>Who this is for</h2>
      <p>Procurement, logistics risk, commodity, and corporate security teams who need a monitoring procedure across chokepoints, maritime activity, country risk, sanctions, and markets.</p>
      <p><strong>Not for:</strong> ERP inventory planning, shipment tracking, route optimization, or guaranteed forecasts of price, shortage, delay, or downstream impact. World Monitor does not replace specialist logistics platforms.</p>

      <h2>Workflow inputs and output</h2>
      <ul>
        <li><strong>User:</strong> an operator accountable for a named commodity, supplier geography, facility, route, or chokepoint exposure.</li>
        <li><strong>Decision:</strong> keep routine watch, reassess exposure fit, brief stakeholders, or escalate alerting/automation.</li>
        <li><strong>Trigger:</strong> a scheduled check, a chokepoint/maritime anomaly, a sanctions/trade-policy change, or a supplier-country risk move.</li>
        <li><strong>Expected output:</strong> a dated note with baseline, detected signal, exposure fit, transmission hypotheses, uncertainty, and the next product action.</li>
      </ul>

      <h2>Routine monitoring checklist</h2>
      <ol>
        <li id="step-define-the-exposure"><strong>Define the exposure.</strong> Name the commodity, supplier geography, facility, route, chokepoint, market, and decision horizon.</li>
        <li id="step-establish-a-baseline"><strong>Establish a baseline.</strong> Record normal route conditions, country-risk bands, price ranges, policy restrictions, and usual data latency for each exposure.</li>
        <li id="step-run-the-daily-scan"><strong>Run the daily scan.</strong> Check unusual maritime or route activity, security events near the exposure, weather/disaster signals, sanctions or trade-policy changes, and market confirmation — without treating any single ticker move as proof of disruption.</li>
        <li id="step-set-watch-thresholds"><strong>Set watch thresholds.</strong> Write explicit reassess and escalate conditions before an incident starts.</li>
      </ol>

      <h2>Incident-response checklist</h2>
      <ol>
        <li id="step-identify-the-first-order-constraint"><strong>Identify the first-order constraint.</strong> Is the signal a closed waterway, delayed berth, sanctions change, facility risk, or market spike?</li>
        <li id="step-test-exposure-fit"><strong>Test exposure fit.</strong> Confirm the event can reach <em>your</em> suppliers, routes, or customers — not only the same region in headlines.</li>
        <li id="step-map-transmission-paths"><strong>Map transmission paths.</strong> Consider substitute capacity, country dependencies, prices, lead times, and downstream sectors as hypotheses, not deterministic outcomes.</li>
        <li id="step-separate-evidence-classes"><strong>Separate evidence classes.</strong> Label observed AIS/port/chokepoint signals, model or forecast outputs, and analyst inference in distinct lines.</li>
        <li id="step-record-stale-missing-or-contradictory-sources"><strong>Record stale, missing, or contradictory sources.</strong> Then choose watch, reassess, or escalate and open the exact product state below.</li>
      </ol>

      <h2>Product proof used by this workflow</h2>
      <ul>
        <li>Chokepoint and waterway pages plus live <code>chokepoint=</code> map deep links.</li>
        <li><strong>Route Explorer</strong> (Pro, $39.99/month): evaluate an origin, destination, HS2 commodity chapter, and cargo type (<code>container</code>, <code>tanker</code>, <code>bulk</code>, <code>roro</code>) across four tabs (Current, Alternatives, Land, Impact) to inspect chokepoint exposure, maritime bypass corridors with added transit days and added-cost multipliers, land-corridor substitutes, and country import dependency.</li>
        <li><strong>Scenario Engine</strong> (Pro, $39.99/month): run pre-built disruption templates — including a simultaneous Suez and Bab el-Mandeb closure, Hormuz tanker blockade, Panama Canal drought, sanctions, or tariff shock — with country scoping and 0–100% physical closure severity controls to highlight affected chokepoints and rank affected countries, with country/HS2-sector records as supporting evidence, using a cost-shock multiplier and downloadable JSON output.</li>
        <li>AIS / trade-route layers, hotspot escalation, sanctions context, flights, and cable/infrastructure adjacency where relevant.</li>
        <li>Country risk and resilience pages for supplier geographies.</li>
        <li>Commodity Monitor and related market surfaces for confirmation — labeled as markets, not causal proof.</li>
        <li>Optional Pro alerts (including real-time chokepoint disruption alerts) plus API/MCP automation for continuing watch.</li>
      </ul>

      <h2>Worked example: Red Sea container exposure</h2>
      <p>Exposure is Asia–Europe containerized electronics for a mid-size importer that normally transit Bab el-Mandeb / Suez, with a Vietnam assembly node and a Netherlands DC.</p>
      <p><strong>Observed:</strong> AIS density and chokepoint stress near Bab el-Mandeb rise inside the watch window; several carriers announce Cape diversions.</p>
      <p><strong>Route &amp; scenario check:</strong> in <strong>Route Explorer</strong>, the importer enters Vietnam to the Netherlands with its HS2 electronics chapter and container cargo type to inspect the baseline Bab el-Mandeb / Suez exposure, then switches to the Alternatives tab to compare a Cape of Good Hope reroute's added transit days and added-cost multiplier and checks the Land tab for rail-corridor options. In <strong>Scenario Engine</strong>, the team runs the simultaneous Suez and Bab el-Mandeb closure template at 100% severity to review the cost-shock multiplier, ranked country impact scores, and country/HS2-sector evidence records — treating them as exposure-modeling inputs rather than carrier spot-rate quotes.</p>
      <p><strong>Forecast / market:</strong> freight indices and energy prices move; treat them as market signals, not proof your SKU will stock out.</p>
      <p><strong>Inference:</strong> lead times may extend if substitute Cape capacity stays constrained — recorded as analyst judgment with a reassess date. Contradictory calm on an alternate Pacific lane stays in the note so the team does not over-generalize “global shipping is broken.”</p>

      <h2>Provenance, freshness, and limits</h2>
      <ul>
        <li><strong>Provenance:</strong> chokepoint methodology, AIS aggregators, sanctions lists, country indexes, and market feeds each have distinct publishers.</li>
        <li><strong>Freshness:</strong> maritime and hotspot layers can move within hours; resilience and some policy datasets refresh more slowly. Stamp observation time.</li>
        <li><strong>Blind spots:</strong> dark shipping, delayed AIS in thin-coverage regions, model latency, and commodity series that lag the physical constraint.</li>
        <li><strong>What World Monitor cannot prove:</strong> that an event will cause a specific price, shortage, delay, or customer impact.</li>
      </ul>

      <h2>Exact next action</h2>
      <p>Open the Bab el-Mandeb chokepoint state with AIS, trade routes, hotspots, sanctions, flights, and cables for a 24-hour window, then retarget to your exposure list.</p>
      <p><a class="cta" ${handoffAttributes(handoffs.dashboard, escapeHtml)} data-dashboard-link href="${escapeHtml(dashboardHref)}">Open Bab el-Mandeb disruption map →</a></p>
      <p>Secondary handoffs when they continue this workflow:</p>
      <ul class="related">
        <li><a ${handoffAttributes(handoffs.pro, escapeHtml)} href="${escapeHtml(proHref)}">Pro alerting</a></li>
        <li><a ${handoffAttributes(handoffs.api, escapeHtml)} href="${escapeHtml(apiHref)}">API reference</a></li>
        <li><a ${handoffAttributes(handoffs.mcp, escapeHtml)} href="${escapeHtml(mcpHref)}">MCP quickstart</a></li>
      </ul>

      <h2>Supporting material</h2>
      <ul class="related">
        <li><a href="/use-cases/">All use cases</a></li>
        <li><a href="/use-cases/monitor-country-risk/">Monitor country risk</a></li>
        <li><a href="/chokepoints/">Chokepoint reference corpus</a></li>
        <li><a href="/blog/posts/monitor-global-supply-chains-and-commodity-disruptions/">Supply-chain monitoring article</a></li>
        <li><a href="/blog/posts/tracking-global-trade-routes-chokepoints-freight-costs/">Trade routes and chokepoints article</a></li>
        <li><a href="/docs/route-explorer">Route Explorer workflow</a></li>
        <li><a href="/docs/scenario-engine">Scenario Engine disruption modeling</a></li>
        <li><a href="/docs/methodology/chokepoints">Chokepoint methodology</a></li>
      </ul>
      <p class="source">Canonical treatment: this page owns the evergreen supply-chain monitoring workflow. <a href="/chokepoints/">/chokepoints/</a> and commodity surfaces remain factual evidence. The <a href="/blog/posts/monitor-global-supply-chains-and-commodity-disruptions/">supply-chain blog article</a> remains distinct supporting editorial — no redirect.</p>`;

  const pageUrl = absoluteUrl(baseUrl, path);
  const workflowSteps = [
    {
      name: 'Define the exposure',
      text: 'Name the commodity, supplier geography, facility, route, chokepoint, market, and decision horizon.',
    },
    {
      name: 'Establish a baseline',
      text: 'Record normal route conditions, country-risk bands, price ranges, policy restrictions, and usual data latency for each exposure.',
    },
    {
      name: 'Run the daily scan',
      text: 'Check unusual maritime or route activity, security events near the exposure, weather/disaster signals, sanctions or trade-policy changes, and market confirmation — without treating any single ticker move as proof of disruption.',
    },
    {
      name: 'Set watch thresholds',
      text: 'Write explicit reassess and escalate conditions before an incident starts.',
    },
    {
      name: 'Identify the first-order constraint',
      text: 'Is the signal a closed waterway, delayed berth, sanctions change, facility risk, or market spike?',
    },
    {
      name: 'Test exposure fit',
      text: 'Confirm the event can reach your suppliers, routes, or customers — not only the same region in headlines.',
    },
    {
      name: 'Map transmission paths',
      text: 'Consider substitute capacity, country dependencies, prices, lead times, and downstream sectors as hypotheses, not deterministic outcomes.',
    },
    {
      name: 'Separate evidence classes',
      text: 'Label observed AIS/port/chokepoint signals, model or forecast outputs, and analyst inference in distinct lines.',
    },
    {
      name: 'Record stale, missing, or contradictory sources',
      text: 'Then choose watch, reassess, or escalate and open the exact product state below.',
    },
  ];

  return pageDocument({
    baseUrl,
    path,
    title: 'Monitor Supply-Chain Disruptions | World Monitor Use Cases',
    description,
    lastmod,
    ogType: 'article',
    jsonLd: [
      useCaseWebPageLd({
        name: 'Monitor supply-chain disruptions',
        description,
        url: pageUrl,
        lastmod,
      }),
      faqPageLd([
        [
          'How do you monitor supply-chain disruptions with World Monitor?',
          'Define the exposure first, keep a routine baseline, then switch to incident mode only when a signal can touch that exposure. Separate observed evidence, forecasts, and analyst inference before you escalate.',
        ],
        [
          'What is the difference between routine monitoring and incident response?',
          'Routine monitoring defines exposure, establishes a baseline, runs the daily scan, and sets watch thresholds. Incident response identifies the first-order constraint, tests exposure fit, maps transmission paths, separates evidence classes, and records stale or contradictory sources before escalating.',
        ],
        [
          'What can World Monitor not prove about a disruption?',
          'That an event will cause a specific price, shortage, delay, or customer impact. Market moves are confirmation signals, not causal proof.',
        ],
      ]),
      howToLd({
        name: 'Supply-chain disruption monitoring steps',
        description,
        url: pageUrl,
        steps: workflowSteps,
      }),
    ],
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' },
      { name: 'Use cases', path: '/use-cases/' },
      { name: 'Monitor supply-chain disruptions', path },
    ]),
    body,
    inlineScript: HANDOFF_PRESERVE_SCRIPT,
    footerBody: `World Monitor use-case corpus. Evergreen workflows use committed product evidence; live API results belong on dashboard and country pages.`,
  });
}

const USE_CASE_RENDERERS = {
  'monitor-country-risk': renderCountryRiskUseCase,
  'verify-breaking-news': renderVerifyBreakingNewsUseCase,
  'monitor-supply-chain-disruptions': renderSupplyChainDisruptionsUseCase,
};

/**
 * Render a USE_CASE_WORKFLOWS record as a crawlable page with matching structured data.
 * Reject invalid descriptions and unknown related slugs before publishing the page.
 */
function renderMonitoringWorkflow({ page, tpl, baseUrl, lastmod }) {
  const { escapeHtml: esc, absoluteUrl, breadcrumbLd, pageDocument } = tpl;
  const path = `/use-cases/${page.slug}/`;
  const url = absoluteUrl(baseUrl, path);
  assertMetaDescription(page.description, page.slug);
  const handoff = { campaign: page.slug, destination: 'dashboard', placement: 'use-case-cta-dashboard' };
  const steps = page.steps.map(([name, text]) => ({ name, text }));
  const related = page.related.map((slug) => {
    const sibling = USE_CASE_PAGES.find((candidate) => candidate.slug === slug);
    if (!sibling) throw new Error(`Unknown related use case: ${slug}`);
    return `        <li><a href="${esc(sibling.path)}">${esc(sibling.title)}</a></li>`;
  }).join('\n');
  const body = `      <p class="eyebrow">Use cases</p>
      <h1>${esc(page.title)}</h1>
      <p class="lede">${esc(page.description)}</p>
      <p><a class="cta" href="${esc(withContentAttribution(page.dashboard, handoff))}" ${handoffAttributes(handoff, esc)}>Open this monitoring view</a></p>
      <h2>Who this workflow helps</h2><p>${esc(page.audience)}</p>
      <h2>When to start</h2><p>${esc(page.trigger)}</p>
      <h2>What you will produce</h2><p>${esc(page.output)}</p>
      <h2>End-to-end workflow</h2>
      <ol>
${steps.map(({ name, text }) => `        <li id="${stepSlug(name)}"><strong>${esc(name)}</strong><p>${esc(text)}</p></li>`).join('\n')}
      </ol>
      <h2>Worked example</h2><p>${esc(page.example)}</p>
      <h2>Provenance, freshness, and limits</h2><p>${esc(page.limits)}</p>
      <p>Check the observation time and original source before each decision. This guide describes a repeatable procedure, not a live incident report. Data availability depends on provider coverage and the selected product view.</p>
      <ul>
${page.sources.map(([href, label]) => `        <li><a href="${esc(href)}">${esc(label)}</a></li>`).join('\n')}
      </ul>
      <h2>Common question</h2><h3>${esc(page.question)}</h3><p>${esc(page.answer)}</p>
      <h2>Related workflows</h2>
      <ul>
${related}
      </ul>
      <p><a href="/use-cases/">Browse all monitoring workflows</a></p>`;
  return pageDocument({
    baseUrl, path, title: `${page.title} | World Monitor`, description: page.description,
    lastmod, ogType: 'website',
    jsonLd: [
      useCaseWebPageLd({ name: page.title, description: page.description, url, lastmod }),
      howToLd({ name: page.title, description: page.description, url, steps }),
      faqPageLd([[page.question, page.answer]]),
    ],
    breadcrumbs: breadcrumbLd(baseUrl, [
      { name: 'Home', path: '/' }, { name: 'Use cases', path: '/use-cases/' }, { name: page.title, path },
    ]),
    body, inlineScript: HANDOFF_PRESERVE_SCRIPT,
    footerBody: `World Monitor use-case corpus. Check original sources and their observation times before acting.`,
  });
}

export function writeUseCasesSection({ outDir, baseUrl, tpl, toolAccessLabel, lastmod = USE_CASES_CONTENT_VERSION }) {
  mkdirSync(join(outDir, 'use-cases'), { recursive: true });
  writeFileSync(
    join(outDir, 'use-cases', 'index.html'),
    renderUseCasesIndex({ tpl, baseUrl, lastmod }),
  );
  for (const page of USE_CASE_PAGES) {
    const render = USE_CASE_RENDERERS[page.slug];
    const workflow = USE_CASE_WORKFLOWS.find((candidate) => candidate.slug === page.slug);
    if (!render && !workflow) {
      throw new Error(`Missing use-case renderer for slug ${page.slug}`);
    }
    mkdirSync(join(outDir, 'use-cases', page.slug), { recursive: true });
    writeFileSync(
      join(outDir, 'use-cases', page.slug, 'index.html'),
      render ? render({ tpl, baseUrl, lastmod, toolAccessLabel }) : renderMonitoringWorkflow({ page: workflow, tpl, baseUrl, lastmod }),
    );
  }
}

export const __test = {
  assertMetaDescription,
  withContentAttribution,
  renderUseCasesIndex,
  renderCountryRiskUseCase,
  renderVerifyBreakingNewsUseCase,
  renderSupplyChainDisruptionsUseCase,
};
