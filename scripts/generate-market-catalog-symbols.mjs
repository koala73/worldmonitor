import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const source = new URL('../shared/stocks.json', import.meta.url);
const output = new URL('./shared/market-catalog-symbols.generated.json', import.meta.url);
const { symbols } = JSON.parse(readFileSync(source, 'utf8'));
const expected = JSON.stringify(symbols.map(entry => entry.symbol), null, 2) + '\n';
if (process.argv.includes('--check')) {
  if (!existsSync(output) || readFileSync(output, 'utf8') !== expected) {
    console.error('Market catalog symbol mirror is stale; run npm run generate.');
    process.exitCode = 1;
  }
} else {
  writeFileSync(output, expected);
}
