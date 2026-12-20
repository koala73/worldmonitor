# Regional energy fixtures

Captured from public provider responses on 2026-10-29. Source catalog URLs and
licence caveats are in `scripts/shared/regional-energy-feeds.json` and
`docs/regional-energy-feeds.md`.

HTML and CSV fixtures retain only representative headers and rows. CAMMESA JSON
retains representative national samples. Petrobangla and GSE JSON contain text,
coordinates and widths extracted from the first page of their current English
PDFs; blank cells retain their original positions.

The Eskom fixtures include synthetic future zero placeholders and an observed
night-time solar zero to test the exclusion rule. Scientific notation is tested
inline using the format observed in the full renewable CSV. ANP price rows are
constructed inline with the actual national workbook headers and units.

Batch 2 fixtures (`evn-*`, `korem.json`, `coes.json`, `iccc-*`,
`fccc-*`) were captured on 2026-10-31 with the WorldMonitor User-Agent, except
`iccc-post-2026-11.json`, captured on 2026-11-07, and
`fccc-items-2026-12.json`, captured on 2026-12-02 from the December release,
whose LPG heading reads "DECEMEBER". The ICCC
responses are unmodified. The EVN pages are trimmed to the bulletin list and
bulletin body; each starts with a comment naming its source URL and capture
time. `coes.json` wraps the unmodified response with its capture time and POST
request. `korem.json` maps each requested
portal URL to its response. `fccc-items-*.json` hold the text items extracted
from every page of the FCCC release PDFs.

`mem-daily.json` was captured on 2026-11-01 from MEM's
`Precios-Promedio-Nacionales-Diarios-2026-3.xlsx` upload with the WorldMonitor
User-Agent. It holds the worksheet's cell values: the title and header rows,
the newest 40 dated rows and the source and note rows. Dates are stored as
`{ "date": ISO }`; the tests rebuild a workbook from these rows.

The Western Balkan grid fixtures (#10051) were captured on 2026-11-26 with the
WorldMonitor User-Agent and are unmodified responses: `ems-live-2026-11-26.json`
and `ems-live-2026-11-25.txt` (a PHP notice and `null`) from EMS's
`aload/get_results.php`, `ems-realised-2026-11-2{4,5}.json` and
`ems-realised-2026-10-25.json` (a DST change day) from `dload/get_results.php`,
and `nosbih-2026-*.json` from the NOS BiH AJAX POST for 24 November (complete),
26 November (partly metered) and 25 October (23 rows). `mepso-items-2026-11-23.json`
holds the text items of MEPSO's report for 23 November 2026, and
`mepso-home.html` is the home page trimmed to its daily report links. Expected
values are read directly from these responses; MEPSO's totals were checked
against the sum of their hourly figures and the report's energy balance.

`ems-live-2026-11-24-consolidated.json` is EMS's unmodified `aload/get_results.php`
response for 24 November, captured on 2026-12-06 with the WorldMonitor
User-Agent. For a day it no longer treats as today, EMS answers with this wide
shape (hourly values S01 to S24, then a signed row) instead of the
`DATUMVREME` rows; its first row equals the realised row in
`ems-realised-2026-11-24.json`.

`ems-realised-2026-12-16-fatal.txt` is EMS's unmodified `dload/get_results.php`
response for 16 December, captured on 2026-12-18. From 2026-12-16 the endpoint
answered every day with this PHP fatal error, so the seeder reads the day's
consolidated row from `aload/get_results.php` instead.

`ems-live-2026-12-08-gap.json` is EMS's unmodified `aload/get_results.php`
response for 8 December, captured on 2026-12-08 with a WorldMonitor
User-Agent. It skips the 14:00 local hour: row `20261208_14` (13:00) is
followed by `20261208_16` (15:00), and the hour was still missing four hours
later.

Batch 3 fixtures (#10051) were captured on 2026-11-02 with the WorldMonitor
User-Agent. `qatarenergy-items.json`, `erb-items-2026-11.json`,
`anptl-items-2026-10-20.json` and `doe-ncr-items-2026-10-27.json` hold the text
items extracted from every page of the provider PDFs. `erb-posts.json`,
`anptl-posts.json`, `anptl-post-12450.json` and
`sonabhy-tarifs.json` are unmodified REST responses. `npa-expump-2026-10-16.json`
holds the newest sheet of the ex-pump workbook, as cell values with dates
stored as `{ "date": ISO }`; the tests rebuild workbooks from these rows.
`npa-documents-expump.json` is the unmodified first page of NPA's
industry-data documents portal (`NPA_DOCUMENTS_URL`), captured on 2026-12-19
after the portal replaced the WordPress media library.
`npa-industry-data.html` is the payload fragment of `NPA_INDUSTRY_DATA_URL` that
holds the price floors, captured on 2026-12-20 with staff ids removed.
`sonabhy-page.html` keeps only the page's Nuxt state script tag and
`sonabhy-state.js` is that state. `zera-home.html` is trimmed to the price
widget, `creg-page.html` to the three newest price tables, `doe-ncr-page.html`
to the payload fragments that link each weekly PDF, and the three `ursea-*.html`
pages to their `<main>` element. Each HTML fixture starts with a comment naming
its source URL.

`fuelwatch-retail-2026-11-excerpt.csv` is a verbatim excerpt of
`https://warsydprdstafuelwatch.blob.core.windows.net/historical-reports/FuelWatchRetail-11-2026.csv`
as read on 2026-11-26 (FuelWatch Historic Fuel Prices, CC BY 4.0): every 30th
station by trading name, 24 and 25 November, all products. Its expected medians
for 25 November (ULP 2.099, PULP 2.229, 98 RON 2.319, diesel 2.569 AUD/l) and
the 24 November ULP median (1.947) were computed from the CSV independently
with Python's `statistics.median`.

`searg-surtidor-2024-02-06.csv` (#11154) is an unmodified excerpt of the
Secretaría de Energía "Precios vigentes en surtidor - Resolución 314/2016" CSV
(CC-BY-4.0): the header and every row of the first 40 stations, in file order,
from the Internet Archive capture of 2024-02-06 08:41:39 UTC
(`web.archive.org/web/20240206084139id_/http://datos.energia.gob.ar/...`). The
live host refused connections when the feed was written. The tests freeze time
at 2024-02-06 12:00 UTC.

`oil111-92.json`, `oil111-95.json`, `oil111-98.json`, `oil111-diesel.json` and
`oil111-lpg.json` are the unmodified (re-indented) responses of
`https://www2.moeaea.gov.tw/oil111/{Gasoline,LPG}/CountyCityAvg/load` posted with
`unit=week|month`, `oil=01..05` and `start=lastone` on 2026-11-26. Their expected
national and county means (92: 31.11 national, 31.2 Taipei; 95: 32.54; diesel:
29.74; LPG: 768.01 national, 844 Taipei, 1000 Lienchiang) were computed from the
JSON independently with Python, weighting groups by surveyed stations.

`osinergmin-dmin-2026-11-29.csv` (#11559) is an excerpt of Osinergmin's SCOP
daily retail-distributor price register
(`https://www.osinergmin.gob.pe/seccion/centro_documental/hidrocarburos/SCOP/SCOP-DOCS/Reporte-Diario/CL-Registro-precios-DMIN.csv`)
as read on 2026-11-30: the header, every row within 30 days of the newest
registration (2026-11-29), five older distributor rows and three service-station
rows, with fixed-width trailing cell padding shortened from ~20 KB per row to
two spaces. Its expected per-distributor midpoint medians for 2026-11-29
(Diesel B5 S-50: 23.55, DIESEL B5: 22.98, PETRÓLEO INDUSTRIAL Nº 6: 15.63,
PETRÓLEO INDUSTRIAL Nº 500: 15.36 PEN/gal) were computed independently from the
full live file.

`anre-261209.xlsx` (#12569) is ANRE's weekly detail workbook for the 9 Dec 2026
release (`261209.xlsx`), fetched on 2026-12-15 with a browser User-Agent and the
results page as Referer. `anre-results-2026-12-15.html` is that page's weekly
retail section from the same fetch. The prefecture sheet's 7 Dec 2026 survey
reads 182.7 yen/l high-octane, 171.8 regular and 161.5 diesel nationally, and
kerosene at 2,630 yen per 18 litres at the pump and 2,822 delivered. Tokyo
regular is 172.1 and Hokkaido regular is 172.6. `anre-results-2026-12-20.html`
is the same weekly section fetched on 2026-12-20, after the site moved its files
to `/files/<serial>.xlsx`.

`eppo-rows-2026-12-11.json` (#12061) holds the first sheet (rows 2 to 18) of
EPPO's daily price-structure workbook `pt-price-st-2026-12-11.xlsx` as read on
2026-12-13, with the sheet date cell stored as `{ date }` like the other
workbook fixtures. `eppo-media.json` is the WordPress media search for
`pt-price-st` on the same day: the 2026-12-11 workbook is the newest, and the
2026-12-08 file was uploaded twice (`pt-price-st-2026-12-8.xlsx` and the
`-8-1` copy). Expected Bangkok retail prices for 2026-12-11 (Gasohol 95 E10
38.19, Gasohol 91 37.82, Gasohol 95 E20 29.6, Gasohol 95 E85 31.38, premium ULG
95 47.68, diesel 39.34, diesel B20 32.9 THB/l; LPG 25.866753 THB/kg) are read
from the file directly.
