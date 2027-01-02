# Global search

The command palette is the dashboard's one search surface: countries, panels, hotspots, pipelines, nuclear sites and dashboard commands all resolve from the same box. It opens from the header, opens from ⌘K, ranks matches as the user types, and closes on Escape.

## Sub-features

- `search-open-button` opens the palette from the header `⌘K Search` button.
- `search-open-shortcut` opens it from ⌘K / Ctrl+K.
- `search-tips` shows the hint rows when the query is empty.
- `search-match` returns ranked entity and command matches for a typed query.
- `search-close` closes the palette on Escape without trapping focus.
- `search-mobile` opens the bottom sheet from `#mobileSearchBtn`.
- `search-headline-history` lists headlines the dashboard served earlier and no longer holds, fetched from the server for the typed query (24 hours signed out or free; on Pro up to 7 days, by language).
- `search-flights` answers a flight number, a route or an airport in the Flights tab (⌘J / Ctrl+J) and at the top of All, and opens the answer inside the palette.
- `search-sent-alerts` lists realtime alerts delivered to the signed-in Pro account under "Alerts sent to you", whether or not the dashboard still has the story loaded.

## How to get to it (user POV)

- Choose the `⌘K Search` button in the header.
- Press ⌘K (macOS) or Ctrl+K while focus is outside an editable field.
- On mobile, choose the search button in the bottom bar.

## Driving it with wm-verify

Preconditions:

- `wm-verify.sh doctor` reports OK.
- The dashboard has booted; the search index builds during boot.

- **Header entry.** Choose `⌘K Search`. Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/global-search.mjs --name global-search`. `#searchBtn` click makes `.search-modal .search-input` visible.
- **Empty state.** With no query the results list holds `.search-result-item.tip-item` hint rows (7 on this checkout) and zero real results.
- **Typed match.** Type `ukraine` with `pressSequentially`. `.search-modal .search-results .search-result-item[data-index]` becomes visible. Observed top results: `🇺🇦 Brief: Ukraine Country`, `⚔️ Ukraine War …`, `📍 Kyiv Conflict Zone Hotspot`, `☢️ South Ukraine Nuclear Power Plant`.
- **Relevance.** At least one result's text contains the query.
- **Escape.** Press `Escape`. `.search-modal` reaches hidden state.
- **Shortcut entry.** Press `Meta+k` (`Control+k` off macOS). The palette reopens with its input visible.
- **Proof.** `01-search-results.png` (the ranked list for the query) and `02-search-palette-via-shortcut.png`.
- **Headline history.** Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/headline-history-search.mjs --name headline-history` (add `WM_VERIFY_MOBILE=1` for the phone sheet). The loaded news is a fixed digest served by `page.route`; the drive scrolls World News into view, then types `hormuz`. A headline that is not in World News is listed with `<publisher> · <age>` under it, a headline that is both loaded and in the history is listed once, and a signed-out browser asks only `/api/news/v1/search-headlines`. Selecting the older headline opens its article in a new tab. By default the history answers are `page.route` fixtures; `WM_VERIFY_HEADLINE_LIVE=1` sends them to the dev server's real handlers, which need a Redis seeded for the run (a local stand-in, never production).
- **Alerts sent to you.** Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/search-sent-alerts.mjs --name search-sent-alerts`. The step answers `GET /api/news/v1/list-sent-alerts` itself and installs a signed-in Pro test account through `__setClerkInstanceForTests`, so it needs no Redis, relay or Clerk key. It proves: an anonymous visitor gets no result and sends no request; the signed-in account finds the headline under `[data-search-section="alerts"]` with publisher, sent time and link host; selecting it opens the article in a new tab with no `window.opener`; the phone sheet lists it too. It does not prove the relay write or the gateway's auth: `tests/notification-relay-sent-alerts.test.mjs` and `server/__tests__/gateway-list-sent-alerts.test.ts` do.
- **Flight lookups.** Run `wm-verify.sh drive .agents/skills/verify-worldmonitor/steps/search-flights.mjs --name search-flights`. The step answers `/api/aviation/v1/search-google-flights` and `/api/aviation/v1/get-flight-status` itself and wraps `hasPremiumAccess` in the served `panel-gating.ts`, so it needs no relay or account. It proves: `Meta+j` opens on `.search-scope[data-search-scope="flights"]`; `London to Dubai` puts `.search-result-flight-lookup` "Search flights · LHR → DXB" first; Enter lists `.flight-answer-fare` rows in `.search-flight-answer`; a Flights-tab query sends no `/api/news/v1/search-headlines` request; Escape returns to the list and a second Escape closes; a free visitor selecting `EY63` gets `[data-flight-answer-gate]` and no `get-flight-status` request; `EY63` is first in All; the phone sheet scrolls the Flights tab into view. On a phone the selector is `.search-overlay .search-input`, since the sheet has no `.search-modal`. It does not prove the aviation handlers or the Pro entitlement.

## Gotchas

- **`.search-result-item` alone is a vacuous assertion.** The empty palette already renders 7 tip rows with that class, so a drive that waits on `.search-result-item` passes without ever searching — that is exactly what happened on the first attempt here. Real matches are the only rows carrying `data-index`; tips carry `.tip-item`.
- Results are debounced. Wait for the first `[data-index]` row, never a fixed sleep.
- `fill()` sets the value in one shot; `pressSequentially` better matches a user typing and reliably drives the incremental index.
- Command rows also carry `data-index` (plus `data-command`). If a drive must isolate entity matches, exclude `.command-item`.
- Flight search rows are PRO-gated and will not resolve on an unauthenticated local run.
- The mobile sheet is a different DOM (`.search-sheet`, `.search-sheet-cancel`), not the desktop `.search-modal`.
- A news panel loads its items when it scrolls into view, and the search index reads the loaded news when the palette opens. A drive that searches without first bringing the panel on screen sees no loaded-news rows at all.
- History headlines arrive after the list first renders (one request about 250 ms after the typing pause). Wait for the row by its title; `.search-result-item[data-index]` alone resolves on the loaded rows.
- The phone sheet hides result subtitles except on history headlines (`.search-result-headline`), which keep publisher and age.
- The dev server runs RPC handlers without the gateway, so it answers `/api/news/v1/search-headline-archive` for anyone. Plan gating is proven by `tests/search-headlines-gateway.test.mts`, not by a local drive.
- On the phone layout the visible search entry is the tab bar's `[data-mobile-tab="search"]`.
- A headline's words often match panel commands too ("strait", "tankers"). Commands list first under their own heading, so do not assert that the alert is the first row; read the rows under `[data-search-section="alerts"]`.
- The alert request starts when the palette opens and can answer mid-typing. Wait until `.search-results-status` ends with the whole query before reading rows.
