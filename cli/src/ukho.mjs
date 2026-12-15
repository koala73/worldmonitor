export const UKHO_URL = 'https://msi.admiralty.co.uk/RadioNavigationalWarnings';
const fullMonths = 'JANUARY FEBRUARY MARCH APRIL MAY JUNE JULY AUGUST SEPTEMBER OCTOBER NOVEMBER DECEMBER'.split(' ');
const months = fullMonths.map(month => month.slice(0, 3));
const monthNames = [...months, 'SEPT', ...fullMonths].join('|');
const datedActivity = new RegExp('\\b\\d{1,6}\\s*(?:' + monthNames + ')\\d*\\b');

function timestamp(value) {
  const [, day, hour, minute, month, year] =
    /^(\d\d)(\d\d)(\d\d) UTC ([A-Z]{3}) (?:20)?(\d\d)$/.exec(value.toUpperCase()) || [];
  const index = months.indexOf(month);
  const date = new Date(Date.UTC(2000 + Number(year), index, +day, +hour, +minute));
  if (index < 0 || +hour > 23 || +minute > 59 || date.getUTCMonth() !== index) throw new Error();
  return date.getTime();
}

function reference(value) {
  const [, series, number, year] = /^(WZ|NAVAREA I) (\d{1,4})\/(\d\d)$/.exec(value) || [];
  if (!Number(number)) throw new Error();
  return `${series} ${Number(number)}/${year}`;
}

function field(row, tag, id) {
  const pattern = new RegExp(`<${tag} id="${id}"[^>]*>([^<]+)</${tag}>`, 'g');
  const matches = [...row.matchAll(pattern)];
  const value = matches[0]?.[1].trim();
  if (matches.length !== 1 || !value) throw new Error();
  return value;
}

function includeNotice(body, cancelled, now) {
  // A replacement can cancel an older warning and still be current itself.
  const remaining = body.replace(/\b(?:CANCEL|SUPERSEDES?) ((?:WZ|NAVAREA I) [^.]+)/g, (_, list) => {
    let series;
    for (const item of list.split(/, (?:AND )?| AND /)) {
      if (/^(WZ|NAVAREA I) /.test(item)) series = item.split(/ \d/)[0];
      cancelled.add(reference(/^\d/.test(item) ? `${series} ${item}` : item));
    }
    return '';
  });
  const expiry = /\bCANCEL THIS (?:MESSAGE|MSG|WARNING) (?:AT )?(\d{6} UTC [A-Z]{3} (?:20)?\d{2})\.?$/;
  const end = remaining.match(expiry);
  const content = remaining.replace(expiry, '');
  if (/\b(?:CANCEL|SUPERSED)/.test(content)) throw new Error();
  if (end && timestamp(end[1]) <= now) return false;
  if (/WARNINGS IN FORCE|\bRIGLIST\b/.test(body)) return false;
  const ambiguous = /\b(?:UNTIL|TILL|VALID|EXPIR\w*|BETWEEN|DURING|TEMPORAR\w*|UTC|DAILY|TONIGHT|TOMORROW)\b/;
  const duration = /\b\d+\s*(?:MINUTE|MIN|HOUR|HR|H|DAY|WEEK|MONTH)S?\b|\d{4,6}\s*(?:-|TO)\s*\d{4,6}/;
  return /[A-Z]/.test(content) && !ambiguous.test(content) && !duration.test(content)
    && !datedActivity.test(content);
}

export function parseUkho(html, now) {
  const stamps = [...html.matchAll(/NAVAREA 1 and UK Coastal Warnings \(WZs\) were in force at:\s*([^<]+)<\/p>/g)];
  const tables = [...html.matchAll(/<tbody[^>]* id="accordionAllwarning"[^>]*>([\s\S]*?)<\/tbody>/g)];
  if (stamps.length !== 1 || tables.length !== 1 || !Number.isFinite(now)) throw new Error();
  const asOf = timestamp(stamps[0][1].trim());
  if (asOf > now || now - asOf > 86_400_000) throw new Error();

  const warnings = new Map();
  const cancelled = new Set();
  const rows = tables[0][1].trim().split(/(?=<tr\b)/);
  if (!rows.length || rows.length % 2) throw new Error();
  for (let i = 0; i < rows.length / 2; i++) {
    const summary = rows[2 * i];
    const detail = rows[2 * i + 1];
    const type = field(detail, 'h1', `Details_WarningType_${i}`);
    const ref = reference(field(detail, 'h2', `Details_Reference_${i}`));
    const issued = timestamp(field(detail, 'h3', `Details_DateTimeGroupRnwFormat_${i}`));
    if (type !== (ref.startsWith('WZ') ? 'UK Coastal' : 'NAVAREA 1')
        || ref !== reference(field(summary, 'td', `Reference_${i}`))
        || issued !== timestamp(field(summary, 'td', `DateTimeGroupRnwFormat_${i}`))
        || issued > asOf || !ref.endsWith(String(new Date(issued).getUTCFullYear()).slice(-2))
        || !/<\/tr>\s*$/.test(summary) || !/<\/section>\s*(?:<\/div>\s*)?<\/td>\s*<\/tr>\s*$/.test(detail)) throw new Error();
    const body = field(detail, 'pre', `Details_Description_${i}`)
      .replace(/&#(?:x[AD]|10|13);/gi, ' ').replace(/\s+/g, ' ').trim().toUpperCase();
    if (!body) throw new Error();
    const previous = warnings.get(ref);
    if (previous && (previous.issued !== issued || previous.body !== body)) throw new Error();
    if (!includeNotice(body, cancelled, now)) cancelled.add(ref);
    warnings.set(ref, { issued, body });
  }
  for (const ref of cancelled) warnings.delete(ref);
  return { asOf, warnings: Array.from(warnings, ([ref, { issued }]) => ({ ref, issued })) };
}

export function renderUkho({ asOf, warnings }, region) {
  const coastal = region === 'uk-coastal';
  const lines = [];
  for (const { ref, issued } of warnings) {
    if (ref.startsWith('WZ') === coastal) lines.push(`${ref}  issued ${new Date(issued).toISOString()}`);
  }
  return [
    `UKHO · ${coastal ? 'UK Coastal' : 'NAVAREA I'} · as of ${new Date(asOf).toISOString()}`,
    `© Crown copyright · ${UKHO_URL}`,
    `Displayed references: ${lines.length}`, ...lines,
    'Regional only. This filtered list cannot establish local safety or global conditions. Consult official broadcasts.',
    '',
  ].join('\n');
}
