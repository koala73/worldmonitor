export const SectionHeading = ({ eyebrow, title, subtitle }: { eyebrow: string; title: string; subtitle?: string }) => (
  <div className="text-center mb-14">
    <div className="font-mono text-xs text-wm-muted mb-3">{eyebrow}</div>
    <h2 className="text-3xl md:text-5xl font-display font-medium tracking-tight">{title}</h2>
    {subtitle && <p className="text-wm-muted mt-4 max-w-2xl mx-auto">{subtitle}</p>}
  </div>
);
