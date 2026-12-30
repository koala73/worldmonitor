# Map layers

The layer controls under the map decide what a user sees on it — conflicts, hotspots, sanctions, military activity, weather and the rest. Toggling one must change the map, update the shareable URL, and be remembered next visit.

## Sub-features

- `layer-toggle` turns a layer on or off from the map's own control.
- `layer-url` reflects the active set in `?layers=` so the view is shareable.
- `layer-persist` stores the set under `worldmonitor-layers`.
- `layer-explain` opens the per-layer explanation from `.layer-explain-btn[data-layer="…"]`.
- `layer-svg-cap` disables further layers at 9 active in the SVG renderer (`limit-reached`).
- `layer-dimension` switches renderer between 2D and 3D from `#mapDimensionToggle`.
- `aircraft-emergencies` enables the separate 7500/7600/7700 layer on SVG and DeckGL, opens aircraft details, and checks conflict, missing position, unavailable, expiry, and successful empty states. The globe does not offer this layer.

- `notam-airspace` enables the Aviation layer, proves the on-demand `notamAirspace` key (FAA NMS airspace areas) is fetched only once Aviation is on and only on deck.gl, hovers a drawn restriction for its tooltip, and checks there is no separate NOTAM toggle.

- `no2-activity` enables the opt-in Industrial Activity layer on deck.gl, proves `GET /api/economic/v1/get-no2-activity` is read only once the layer is on, checks the legend carries every state and the Copernicus credit, hovers a country for its card, and toggles off. The layer is deck.gl only; on SVG and the globe the chip must not be offered.

Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/no2-activity.mjs --name no2-activity` with `WM_VERIFY_HEADED=1` for deck.gl, or `WM_VERIFY_MOBILE=1` for the 390px drive. The step serves the shared fixture (`tests/helpers/no2-activity-fixture.mjs`) through the real handler, so strengthening, weakening, unchanged, baseline-pending and excluded regions all appear; `WM_VERIFY_CENTER=lon,lat` and `WM_VERIFY_ZOOM` frame a region. It does not prove live Copernicus data.

Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/notam-airspace.mjs --name notam-airspace` with `WM_VERIFY_HEADED=1` for deck.gl. It replays rows built from `tests/fixtures/nms-notam-geojson.json` by the seeder's own functions, plus one labelled synthetic polygon, because NMS staging ships polygons only on runway NOTAMs. Set `WM_VERIFY_NOTAM_FIXTURE=<payload.json>`, `WM_VERIFY_CENTER=lon,lat` and `WM_VERIFY_ZOOM` for a density view of a larger payload. The step re-serves the basemap with a CORS header because the tile hosts reject localhost origins. It does not prove live NMS data.

Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/aircraft-emergencies.mjs --name aircraft-emergencies`. Set `WM_VERIFY_MOBILE=1` for 390px mobile, or `WM_VERIFY_HEADED=1` for a real GPU desktop map. The step explicitly uses synthetic responses and a controlled clock. It does not prove live provider detection.
Set `WM_VERIFY_HEADED=1 WM_VERIFY_CURRENT_ONLY=1` for a separate current-signal visual check with native animation timers. It waits for the DeckGL overlay to mount and selects the synthetic Washington marker at the fixed desktop viewport.

- `cyber-incidents` enables the opt-in Cyber Incidents layer, proves the on-demand `cyberIncidents` key is read only once the layer is on, hovers the Woolworths marker for its tooltip, opens it and the country-level Australia marker, and checks the victim, kind, country, linked source headlines and the note on a report that names no organization. The SVG map must not offer the layer.

Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/cyber-incidents.mjs --name cyber-incidents` with `WM_VERIFY_HEADED=1` for deck.gl, add `WM_VERIFY_CYBER_MAP=globe` for the 3D globe, and `WM_VERIFY_MOBILE=1` for 390px (the default mobile map is SVG, so add the globe switch to see markers there). `WM_VERIFY_CENTER=lon,lat` and `WM_VERIFY_ZOOM` frame another region and stop after the marker screenshot. The step serves the snapshot the seeder builds from the recorded 2026-12-11 digest and model replies (`tests/helpers/cyber-incidents-fixture.mjs`), with times moved to the drive's clock. It does not prove a live seeder run. The DOM companion is `npm run test:dom -- tests/dom/map-popup-cyber-incident.test.mts`.

- `weather-colocated` opens a Weather Alerts marker that several alerts share. Every alert at the point is listed, each one opens, and Back returns to the list. A description that repeats the headline is hidden.

Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/weather-colocated-alerts.mjs --name weather-colocated` with `WM_VERIFY_HEADED=1` for deck.gl, `WM_VERIFY_MOBILE=1` for the SVG map at 390px, or `WM_VERIFY_HEADED=1 WM_VERIFY_WEATHER_MAP=globe` for the 3D globe, which must draw one marker at the shared point. The step serves the 7 WMO SWIC Serbia warnings that shared one centroid on 2026-12-05, with times moved to the drive's clock, plus one lone alert. It does not prove live feed data. The DOM companion is `npm run test:dom -- tests/dom/weather-alert-groups.test.mts`.

## Displacement on the mobile SVG map

Open `/dashboard?layers=displacement` and tap **Show Map**. UNHCR origin-to-asylum routes, IOM DTM regional figures and routes, and IDMC event points share the Displacement layer with existing cross-border markers. Tap a circle or route diamond for the count, source, and available date/context. The feeds are separate measures; do not sum them.

Run `npx playwright test e2e/mobile-displacement.spec.ts --project chromium`. It checks 390px and 1280px SVG rendering, source details, empty refreshes, toggling, route cleanup, and the marker budget. Its dashboard case exercises the real loader and MapContainer through controlled RPC/bootstrap responses, including reload with the Displacement panel offscreen. It does not prove live provider data or deployed API access. The DOM companion is `npm run test:dom -- tests/dom/displacement-markers.test.mts` (coordinate validation, escaping, route limits, and renderer forwarding).

## How to get to it (user POV)

- Choose a layer chip under the map on the dashboard.
- Open a link whose `?layers=` list differs from the default.
- Apply a mission preset, which sets a layer set in one action.

## Driving it with wm-verify

Preconditions:

- `wm-verify.sh doctor` reports OK.
- The step calls `waitForMap()` first and picks its handles from the renderer it reports.

- **Boot state.** Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/map-layers.mjs --name map-layers`. `conflicts` must start enabled.
- **Turn it off.** Choose the `conflicts` chip. `.layer-toggle[data-layer="conflicts"]` click. The control turns off, `?layers=` loses `conflicts`, and `localStorage['worldmonitor-layers'].conflicts === false`.
- **Turn it back on.** Choose it again. All three observables return to on.
- **Renderer coverage.** Headless runs drive the `svg` renderer; add `WM_VERIFY_HEADED=1` to drive `deckgl`. Both were exercised on this checkout and both pass. A run that covers only one renderer has covered only one DOM.
- **Proof.** `01-layer-on.png`, `02-layer-off.png`, `03-layer-restored.png`, plus the transcript's three state triples.

## Gotchas

- **The control is a different element per renderer.** In the SVG renderer it is `button.layer-toggle[data-layer="…"]` and its state is the `active` class. In the deck.gl / globe renderers it is a label wrapping a checkbox, and the state is `.layer-toggle[data-layer="…"] input:checked`. Reading `input.checked` under SVG returns `null` and reading the `active` class under deck.gl is always false.
- **Which renderer you get is decided by WebGL, and headless has none.** `MapContainer.hasWebGLSupport()` explicitly rejects a `swiftshader` / `llvmpipe` / `software rasterizer` renderer string, so headless Chromium always lands on the SVG map — with or without `--use-gl=swiftshader`, and with or without `--enable-unsafe-swiftshader`. Only a headed run with real GPU GL mounts deck.gl. The repo's own `playwright.config.ts` forces swiftshader, so its dashboard specs also run against the SVG map.
- `?layers=` is written on a 250 ms debounce; it can be absent from the URL entirely until the first map-state sync fires. Poll for the parameter.
- `limit-reached` on a chip is the SVG renderer's 9-layer cap (`MAX_SVG_LAYERS`), not a premium gate. Turning one layer off frees a slot.
- Turning a layer on starts real data work (AIS opens a stream, flights flip the airline panel to live). Leave the layer set as you found it.
- Pick another layer with `WM_VERIFY_LAYER=<key>`. Valid keys on this checkout: `conflicts, hotspots, sanctions, protests, bases, nuclear, irradiators, military, cables, pipelines, outages, datacenters, ais, flights, gpsJamming, natural, weather, economic, waterways`.
- `datacenters` (Data Centers) draws every mark as a circle sized by power in `datacenters-layer` (facility power for AI campuses, IT power for the other sites). The globe draws only the AI campuses, and the SVG map only those with at least 10,000 GPUs or H100 equivalents, within its marker budget; the WebGL map also draws the ~11,600 OpenStreetMap and 451 Research sites, read from `/data/data-centers.json` at idle once the layer is on. Drive it with `steps/data-centers.mjs`.
