/**
 * Indices to label on a chart's date axis: at most `maxTicks`, evenly stepped, always the
 * first and last point. When the last point falls close after a regular tick, that tick is
 * dropped so the two labels don't collide.
 */
export function axisTicks(total: number, maxTicks: number): Set<number> {
  const last = total - 1;
  if (last <= 0) return new Set([0]);
  const step = Math.ceil(last / Math.max(1, maxTicks - 1));
  const ticks = new Set<number>();
  for (let i = 0; i <= last; i += step) ticks.add(i);
  const lastRegular = last - (last % step);
  if (lastRegular !== last) {
    if (lastRegular !== 0 && last - lastRegular < step * 0.8) ticks.delete(lastRegular);
    ticks.add(last);
  }
  return ticks;
}
