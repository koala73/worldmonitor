import { motion } from 'motion/react';
import { Satellite, RadioTower, Anchor, Server, Cable, Megaphone } from 'lucide-react';
import { t } from '../i18n';
import { DASHBOARD_PATH } from '../routes';
import { SectionHeading } from './SectionHeading';
import depthProofStats from '../generated/depth-stats.json';

// Band proof numerals are measured at build time (see buildDepthProofStats in
// scripts/generate-public-product-facts.mjs) from the same registries that
// power the hero rail and ai-search.md — never hardcoded adjectives. The sub
// promises "Every number below is live"; labels stay in locale files, numerals
// bypass i18n because they are universal.
const DEPTH_PROOF_STATS = [
  { value: depthProofStats.mapLayers, labelKey: 'welcome.depth.s1l' },
  { value: depthProofStats.feeds, labelKey: 'welcome.depth.s2l' },
  { value: depthProofStats.providers, labelKey: 'welcome.depth.s3l' },
  { value: depthProofStats.chokepoints, labelKey: 'welcome.depth.s4l' },
  { value: depthProofStats.instabilityCountries, labelKey: 'welcome.depth.s5l' },
  { value: depthProofStats.resilienceRanked, labelKey: 'welcome.depth.s6l' },
  { value: depthProofStats.submarineCables, labelKey: 'welcome.depth.s7l' },
  { value: depthProofStats.pipelinesLng, labelKey: 'welcome.depth.s8l' },
  { value: depthProofStats.aiDatacenters, labelKey: 'welcome.depth.s9l' },
  { value: depthProofStats.hotspots, labelKey: 'welcome.depth.s10l' },
  { value: depthProofStats.stockExchanges, labelKey: 'welcome.depth.s11l' },
  { value: depthProofStats.mcpTools, labelKey: 'welcome.depth.s12l' },
  { value: depthProofStats.commands, labelKey: 'welcome.depth.s13l' },
  { value: depthProofStats.languages, labelKey: 'welcome.depth.s14l' },
  { value: depthProofStats.alertOrigins, labelKey: 'welcome.depth.s15l' },
] as const;

const NUGGETS = [
  { icon: Satellite, n: 1 },
  { icon: RadioTower, n: 2 },
  { icon: Anchor, n: 3 },
  { icon: Server, n: 4 },
  { icon: Cable, n: 5 },
  { icon: Megaphone, n: 6 },
] as const;

export const Depth = () => (
  <section id="depth" className="py-24 px-6 border-t border-wm-border relative">
    <div className="max-w-7xl mx-auto relative">
      <SectionHeading
        eyebrow={t('welcome.depth.eyebrow')}
        title={t('welcome.depth.title')}
        subtitle={t('welcome.depth.sub')}
      />
      <motion.dl
        initial={false}
        whileInView={{ opacity: 1 }}
        viewport={{ once: true, margin: '-60px' }}
        transition={{ duration: 0.6 }}
        className="data-grid !grid-cols-2 sm:!grid-cols-3 xl:!grid-cols-5 rounded-xl overflow-hidden"
      >
        {DEPTH_PROOF_STATS.map(({ value, labelKey }) => (
          <div key={labelKey} className="data-cell text-center flex flex-col max-sm:last:odd:col-span-2">
            <dt className="font-mono text-xs text-wm-muted mt-2 min-w-0 break-words hyphens-auto">{t(labelKey)}</dt>
            {/* One lead figure carries the accent: every provider is attributed. */}
            <dd className={`order-first text-3xl md:text-4xl font-display font-medium tabular-nums ${labelKey === 'welcome.depth.s3l' ? 'text-wm-green' : 'text-wm-text'}`}>{String(value)}</dd>
          </div>
        ))}
      </motion.dl>
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-10">
        {NUGGETS.map(({ icon: Icon, n }, i) => (
          <motion.a
            key={n}
            href={DASHBOARD_PATH}
            data-umami-event="welcome-cta"
            data-umami-event-target={`welcome-depth-n${n}`}
            initial={false}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, margin: '-40px' }}
            transition={{ duration: 0.4, delay: (i % 3) * 0.06 }}
            className="group bg-wm-card border border-wm-border rounded-xl p-6 hover:border-white/20 transition-colors"
          >
            <Icon className="w-5 h-5 text-wm-muted group-hover:text-wm-green transition-colors mb-3" aria-hidden="true" />
            <h3 className="font-medium text-sm mb-2">{t(`welcome.depth.n${n}Title`)}</h3>
            <p className="text-xs text-wm-muted leading-relaxed">{t(`welcome.depth.n${n}Desc`, depthProofStats)}</p>
          </motion.a>
        ))}
      </div>
      <p className="text-center font-mono text-xs text-wm-muted mt-8">
        {t('welcome.depth.faith')}{' '}
        <a
          href={DASHBOARD_PATH}
          data-umami-event="welcome-cta"
          data-umami-event-target="welcome-depth"
          className="text-wm-green hover:text-green-300 transition-colors"
        >{t('welcome.depth.faithCta')}</a>{' '}
        <a
          href="/sources/"
          data-umami-event="welcome-cta"
          data-umami-event-target="welcome-sources-depth"
          className="underline decoration-wm-border underline-offset-4 hover:text-wm-text transition-colors"
        >
          {t('welcome.depth.faithNote')}
        </a>
      </p>
    </div>
  </section>
);
