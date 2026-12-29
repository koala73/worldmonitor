// markdown-it reaches node_modules through markdownlint-cli2 with no @types
// package; the export test only renders with it.
declare module 'markdown-it' {
  export default class MarkdownIt {
    constructor(options?: { html?: boolean; linkify?: boolean });
    render(src: string): string;
  }
}
