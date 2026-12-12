// TopoJSON already stores integer deltas. Encode each signed integer as
// ZigZag + five-bit groups with a continuation bit (as in encoded polylines).
// A URL-safe alphabet needs no escaping in generated JSON or JS bundles.
const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function encodeArc(arc: number[][]): string {
  let result = '';
  for (const point of arc) {
    for (const delta of point) {
      let value = (delta << 1) ^ (delta >> 31);
      while (value >= 32) {
        result += digits[32 + (value & 31)];
        value >>>= 5;
      }
      result += digits[value]!;
    }
  }
  return result;
}

export function decodeArc(encoded: string): number[][] {
  const points: number[][] = [];
  let i = 0;
  function read(): number {
    let value = 0;
    for (let shift = 0; shift <= 30 && i < encoded.length; shift += 5) {
      const digit = digits.indexOf(encoded[i++]!);
      if (digit < 0) break;
      value |= (digit & 31) << shift;
      if (digit < 32) return (value >>> 1) ^ -(value & 1);
    }
    throw new Error('Invalid population boundary arc');
  }
  while (i < encoded.length) points.push([read(), read()]);
  return points;
}
