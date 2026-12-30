import type { GlossaryTerm } from '../data/glossary';

/**
 * The <title> and meta description of a glossary page. Outside the page so
 * scripts/seo-frozen-heads.mjs can hold them still during an SEO experiment,
 * and outside data/glossary.ts because that file's git date is every glossary
 * page's sitemap lastmod.
 */
export function glossaryHead(
  term: Pick<GlossaryTerm, 'term' | 'abbr' | 'short' | 'metaTitle' | 'metaDescription'>,
): { title: string; description: string } {
  const description = term.metaDescription ?? term.short;
  return {
    title: term.metaTitle ?? `${term.abbr ?? term.term} Definition | World Monitor`,
    description: description.length <= 160
      ? description
      : `${description.slice(0, 157).replace(/\s+\S*$/, '')}...`,
  };
}
