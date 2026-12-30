// Pass the unzipped 2024 Census national place and county Gazetteer TSVs, in that order.
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

// Census place GEOIDs keep the common names scoped to the correct municipality.
const aliases = new Map([
  ['1303440', 'Athens'], ['1304204', 'Augusta'], ['1349008', 'Macon'],
  ['2146027', 'Lexington'], ['3011397', 'Butte'],
  ['1571550', 'Honolulu'], ['1608830', 'Boise'], ['4752006', 'Nashville'],
]);
const rows = [];
for (const [index, file] of process.argv.slice(2).entries()) {
  const [header, ...lines] = readFileSync(file, 'utf8').trim().split(/\r?\n/);
  const fields = header.trim().split('\t');
  for (const line of lines) {
    const row = line.trim().split('\t');
    const [state, code, , name] = row;
    if (state === 'PR') continue;
    const label = index ? name : name.replace(/ (?:CDP|city and borough|city|town|village|borough|municipality|urban county|consolidated government|metro government|unified government)(?: \(balance\))?$/, '');
    const lat = Number(row[fields.indexOf('INTPTLAT')]);
    const lon = Number(row[fields.indexOf('INTPTLONG')]);
    if (!label || !Number.isFinite(lat + lon)) throw new Error('Invalid Gazetteer row');
    const point = index ? [code] : [+lat.toFixed(3), +lon.toFixed(3)];
    rows.push([state, label, ...point]);
    const alias = !index && aliases.get(code);
    if (alias) rows.push([state, alias, ...point]);
  }
}
if (process.argv.length !== 4 || rows.length < 30000) throw new Error('Expected national places and counties');
// NWS still uses pre-planning-region Connecticut counties for SAME alerts.
// https://www.weather.gov/box/nwr
for (const [code, name] of [
  ['09001', 'Fairfield'], ['09003', 'Hartford'], ['09005', 'Litchfield'], ['09007', 'Middlesex'],
  ['09009', 'New Haven'], ['09011', 'New London'], ['09013', 'Tolland'], ['09015', 'Windham'],
]) rows.push(['CT', name + ' County', code]);
writeFileSync(new URL('data/us-incident-places.json.gz', import.meta.url), gzipSync(JSON.stringify(rows)));
