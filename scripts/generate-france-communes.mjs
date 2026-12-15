// See docs/eu-public-safety-source-matrix.md for the upstream query and attribution.
// Read a reviewed API Découpage administratif export on stdin, never fetch at runtime.
import { readFileSync, writeFileSync } from 'node:fs';

const rows = JSON.parse(readFileSync(0, 'utf8'));
const departments = new Map();
const seen = new Set();
for (const { code, nom, centre, mairie, departement, region, surface } of rows) {
  if (!/^(?:\d\d|2[AB]|97[12346])$/.test(departement.code)) continue;
  const [lon, lat] = centre.coordinates;
  const [townLon, townLat] = mairie.coordinates;
  if (!code.startsWith(departement.code) || seen.has(code) || !nom || !region.nom ||
      !Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90 ||
      !Number.isFinite(townLon) || !Number.isFinite(townLat) || Math.abs(townLon) > 180 || Math.abs(townLat) > 90 ||
      !Number.isFinite(surface) || surface <= 0) throw new Error('Invalid commune ' + code);
  seen.add(code);
  if (!departments.has(departement.code)) {
    departments.set(departement.code, { name: departement.nom, region: region.nom, communes: [] });
  }
  // Equivalent-area diameter in km (surface in hectares), with a 5 km minimum.
  // An uncertainty estimate only, never a precise boundary or incident address.
  const radius = Math.max(5, Math.ceil(2 * Math.sqrt(surface / (100 * Math.PI))));
  // Some centres fall offshore or far from town. Use the town hall in those
  // cases and include the centre in the estimate (local distance in km).
  const distance = 111.2 * Math.hypot(lat - townLat, (lon - townLon) * Math.cos((lat + townLat) * Math.PI / 360));
  departments.get(departement.code).communes.push(distance > radius
    ? [code, nom, townLat, townLon, Math.ceil(distance)]
    : [code, nom, lat, lon, radius]);
}
if (departments.size !== 101 || seen.size < 34000) throw new Error('Incomplete commune export');
const lines = [...departments.entries()].sort(([a], [b]) => a.localeCompare(b, 'fr-FR')).map(([, dept]) => {
  dept.communes.sort(([a], [b]) => a.localeCompare(b, 'fr-FR'));
  return JSON.stringify(dept);
});
writeFileSync(new URL('./shared/france-communes.json', import.meta.url), '[\n' + lines.join(',\n') + '\n]\n');
console.log(seen.size, 'communes');
