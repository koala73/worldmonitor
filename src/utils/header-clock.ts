/** UTC header clock text. English keeps the `toUTCString()` form; other languages format in their locale. */
export function headerClockFormatter(language: string, locale: string): (date: Date) => string {
  const english = (date: Date) => date.toUTCString().replace('GMT', 'UTC');
  if (language === 'en') return english;
  try {
    const formatter = new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    return (date: Date) => `${formatter.format(date)} UTC`;
  } catch {
    return english;
  }
}
