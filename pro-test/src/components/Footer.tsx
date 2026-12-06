import { DASHBOARD_PATH } from '../routes';
import { ABOUT_DOCS_PATH } from '../../../shared/press';
import { LegalFooterNav } from './LegalFooterNav';

export const Footer = ({ disclaimer = true }: { disclaimer?: boolean }) => (
  <footer className="border-t border-wm-border bg-wm-bg pt-8 pb-12 px-6 text-center">
    <div className="flex flex-col items-center max-w-7xl mx-auto text-xs text-wm-muted font-mono">
      <div className="flex flex-col md:flex-row items-center justify-between w-full">
        <div className="flex items-center gap-3 mb-4 md:mb-0">
          <img src="/favico/favicon-32x32.png" alt="" width="28" height="28" loading="lazy" decoding="async" className="rounded-full" />
          <span className="font-display font-medium text-sm leading-none tracking-tight text-wm-text">WORLD MONITOR</span>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-2">
          <a href={DASHBOARD_PATH} className="hover:text-wm-text transition-colors">Dashboard</a>
          <a href={ABOUT_DOCS_PATH} className="hover:text-wm-text transition-colors">About</a>
          <a href="/sources/" className="hover:text-wm-text transition-colors">Sources</a>
          <a href="/countries/" className="hover:text-wm-text transition-colors">Countries</a>
          <a href="/chokepoints/" className="hover:text-wm-text transition-colors">Chokepoints</a>
          <a href="/crises/" className="hover:text-wm-text transition-colors">Crises</a>
          <a href="/monitor-the-situation/" className="hover:text-wm-text transition-colors">Situation</a>
          <a href="/tools/" className="hover:text-wm-text transition-colors">Tools</a>
          <a href="/blog/" className="hover:text-wm-text transition-colors">Blog</a>
          <a href="/docs/documentation" className="hover:text-wm-text transition-colors">Docs</a>
          <a href="https://status.worldmonitor.app/" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">Status</a>
          <a href="https://github.com/koala73/worldmonitor" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">GitHub</a>
          <a href="https://x.com/worldmonitorai" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">X (Twitter)</a>
          <a href="https://www.youtube.com/@WorldMonitorai" target="_blank" rel="noreferrer" className="hover:text-wm-text transition-colors">YouTube</a>
        </div>
      </div>
      {/* The visible byline backs the welcome page's JSON-LD `author` (#7459a).
          It sits on its own row under the logo and links at every width. */}
      <span className="text-xs text-wm-muted mt-4" suppressHydrationWarning>
        &copy; {new Date().getFullYear()} World Monitor · Built by{' '}
        <a href="/blog/authors/elie-habib/" className="hover:text-wm-text transition-colors">Elie Habib</a>
      </span>
    </div>
    <LegalFooterNav />
    {/* Mirrors the "not professional advice" clause in docs/terms.mdx. The
        welcome page shows it under its pricing teaser instead, inside <main>,
        where geo.new's YMYL disclaimer check (EAT-18) reads. */}
    {disclaimer && (
      <p className="max-w-3xl mx-auto mt-4 text-xs text-wm-muted">
        World Monitor is for informational purposes only and is not financial, investment, legal, security or safety advice.
        Verify what you see, and consult a qualified professional before decisions where an error could cause loss or harm.
      </p>
    )}
  </footer>
);
