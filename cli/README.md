# worldmonitor

[![npm version](https://img.shields.io/npm/v/worldmonitor?logo=npm)](https://www.npmjs.com/package/worldmonitor)
[![npm downloads](https://img.shields.io/npm/dm/worldmonitor)](https://www.npmjs.com/package/worldmonitor)
[![license](https://img.shields.io/npm/l/worldmonitor)](https://github.com/koala73/worldmonitor/blob/main/cli/LICENSE)

Official command-line client for the [World Monitor](https://worldmonitor.app)
global-intelligence platform. Run `worldmonitor` for a full terminal dashboard
(news, markets, conflict, military flights, cyber, climate, predictions, live
news channels and webcams, intel, platform health) with mouse support, themes
and animations. Script country briefs, risk scores, and
conflict / cyber / market / news feeds — plus any registered MCP tool — from
your shell or an agent, without writing an API integration.

The package is dependency-free ESM and runs on Node 18+. The dashboard reads the
same public bootstrap tiers the web app reads, so it needs no API key; the
scripting commands are a thin wrapper over the
[MCP server](https://worldmonitor.app/mcp) with a REST escape hatch.

📖 **Full documentation:** [Terminal dashboard](https://www.worldmonitor.app/docs/cli-dashboard) · [Command-line client](https://www.worldmonitor.app/docs/cli)

![World Monitor terminal dashboard](https://raw.githubusercontent.com/koala73/worldmonitor/main/docs/images/tui/overview.webp)

## Install

```sh
npm install -g worldmonitor   # installs the `worldmonitor` command (alias: `wm`)
# or with Homebrew (macOS, Linux):
brew install worldmonitor
# or run without installing:
npx worldmonitor tools
```

## Terminal dashboard

```sh
worldmonitor            # open the dashboard (same as `worldmonitor tui`)
worldmonitor web        # open the original web dashboard instead
```

The dashboard boots in a couple of seconds. Views:

| Key | View | What it shows |
|---|---|---|
| `1` | Overview | Braille world map with live blips and a radar sweep, AI world brief, ranked top stories, market strip, theater posture |
| `2` | Map | Zoomable world map and rotating globe with every dashboard layer, NASA satellite imagery, hover highlighting, info cards, search |
| `3` | Brief | The AI world brief as a page: story lines beside the sources they cite and related live headlines |
| `4` | Phenomena | Scientific-discovery monitor: live detector, space-weather, preprint, journal, lab and declassified-archive feeds; a research run by your local Claude that streams sourced findings; cinematic 3D explainers for each, spoken aloud |
| `5` | News | Digest sections, ranked and classified headlines, story detail |
| `6` | Markets | Indices, commodities, FX, crypto with sparklines, sector heatmap, macro signals, fear & greed, ETF flows, Gulf markets |
| `7` | Conflict | Country instability ranking, UCDP armed-conflict events, unrest signals, posture, correlation cards |
| `8` | Air & Sea | Live military aircraft on the map, airport delays, chokepoints, vessel density, shipping stress |
| `9` | Cyber | Threat indicators, DDoS mix, service status, internet outages and traffic anomalies |
| `0` | Climate | Earthquakes, hazards and outbreaks, weather alerts, climate anomalies, planet vitals |
| `Alt+1` | Predict | Prediction markets by domain and AI scenario forecasts |
| `Alt+2` | Live | The dashboard's live news channels and webcams, played in the terminal |
| `Alt+3` | Intel | GDELT topic feeds, sanctions pressure, travel advisories, social velocity, spending |
| `Alt+4` | System | Platform health, per-source freshness, themes, player status |

Controls: `Tab` / `Shift+Tab` switch views, `←` `→` move between panes, `↑` `↓`
move in lists, `Enter` expands the selected row of any view into a detail
overlay, `o` opens its link in the browser, `t` cycles themes (`T` picks one),
`a` toggles animations, `r` refreshes, `?` shows help, `q` quits. Everything is
also clickable, and the wheel scrolls lists.

The Map view zooms (wheel, `+` `-`) and pans (drag, arrows) a world map drawn
from the dashboard's own 50 m geometry, or an auto-rotating globe (`g`), with
NASA satellite imagery (`s`, `i` cycles Blue Marble, daily true colour and
night lights) and the live day/night terminator (`d`). `L` picks the
layers: cables, pipelines, energy storage and disruptions, data centers,
ports, airports and delays, chokepoints, trade routes, bases, nuclear sites,
radiation monitors, spaceports, military aircraft, satellites, hotspots,
conflict zones, quakes, fires, storms, weather alerts, outbreaks, protests,
outages, cyber infrastructure, ship-traffic density, exchanges, mines, tech
HQs, choropleths and more. Hover anything to highlight its whole layer and read
its card; click pins, `Enter` opens the full record, `/` searches.
The [dashboard guide](https://www.worldmonitor.app/docs/cli-dashboard) has
screenshots of every view, all keys, options and troubleshooting.

Themes: Neon Horizon, Matrix, Amber CRT, Red Alert, Glacier, Synthwave. The
choice persists in `$XDG_CONFIG_HOME/worldmonitor/tui.json`. Flags:
`--theme <id>`, `--no-anim`, `--fps <n>`, `--base-url <url>`.

Live video plays through [mpv](https://mpv.io) (with `yt-dlp` for YouTube):
inside the terminal using the Kitty graphics protocol on Ghostty, Kitty and
WezTerm, or truecolor cells elsewhere (`Enter`), in an mpv window (`w`), or in
the browser (`b`). Without mpv the browser is used.

`worldmonitor web` opens
[worldmonitor.app/dashboard](https://www.worldmonitor.app/dashboard). When the
CLI itself runs from a repository checkout (`node cli/bin/worldmonitor.mjs web`),
it starts that checkout's Vite dev server and opens it instead. The installed
CLI never runs a dev server from the current directory. Flags:
`--hosted`, `--port <n>`, `--no-open`, `--url <url>`.

## Quick start

```sh
# Discover every tool — public, no key needed
worldmonitor tools

# All data commands except `call get_sources` need an account: sign in
# with your browser (a free account covers the free-account tools)...
worldmonitor login
# ...or use an API key (https://www.worldmonitor.app/pro), which takes precedence
export WORLDMONITOR_API_KEY=wm_xxxxxxxx

worldmonitor markets --asset_class crypto
worldmonitor conflicts --country IR --limit 5
worldmonitor call get_cyber_threats --min_severity 7

# These need a Pro plan or an API key
worldmonitor world                       # live global situation brief
worldmonitor country IR                  # AI strategic brief for a country
worldmonitor risk DE                     # country risk / resilience scores
```

## Commands

Account:

- `login` — sign in with your browser over OAuth. A free account covers the
  free-account tools (`markets`, `conflicts`, `news`, `disasters`, `cyber`,
  and more) within the free daily allowance. The sign-in is saved to
  `~/.config/worldmonitor/credentials.json` (mode 0600 on macOS and Linux; on Windows it
  takes the permissions of the folder it is saved in: your user profile unless
  $XDG_CONFIG_HOME points elsewhere), renewed on its own,
  and sent only to the MCP endpoint you signed in to. `--no-open` prints the link
  instead of opening a browser; with `--port <n>`, forward that port over
  `ssh -L <n>:127.0.0.1:<n>` to sign in on a remote machine.
- `logout` — revoke the sign-in and delete it from this machine

Dashboard:

- `tui` (or no command on a terminal) — interactive terminal dashboard
- `web` — the original web dashboard (dev server in a checkout, hosted otherwise)

Data commands map to MCP `tools/call`. `call get_sources` is the sole credential-free, daily-quota-free data call; its anonymous path has a separate fail-closed ceiling of 10 calls/minute/IP. Every other data command needs `worldmonitor login` or `--api-key`:

- `world` — live global situation brief
- `country <ISO>` — AI strategic brief for a country (ISO 3166-1 alpha-2)
- `risk <ISO>` — country risk / resilience scores
- `markets` — equities, commodities, crypto, FX quotes
- `conflicts` — recent conflict events (`--country`, `--min_fatalities`, `--limit`)
- `cyber` — cyber-threat indicators (`--min_severity`, `--threat_type`, `--country`)
- `news` — classified news intelligence (`--topic`, `--country`, `--alerts_only`)
- `disasters` — earthquakes, fires, storms (`--dataset`, `--active_only`)
- `sanctions` — sanctions designations (`--country`, `--query`)
- `forecasts` — scenario forecasts (`--domain`, `--region`)
- `maritime <ISO>` — maritime / port activity for a country

For regional warning references during an NGA outage, run `wm ukho navarea-i`
for the northeast Atlantic or `wm ukho uk-coastal` for UK coastal warnings.
Both commands read the [UK Hydrographic Office list](https://msi.admiralty.co.uk/RadioNavigationalWarnings)
directly without an API key. Output requires a terminal. Check the time of the
list and consult official broadcasts before making navigation decisions.

MCP and REST:

- `tools` — list every MCP tool (public — no key needed)
- `call <tool> [--arg val]` — call any MCP tool (`--args '<json>'` for typed args)
- `prompts` / `resources` — list MCP prompt / resource templates
- `health` — API status / health check (requires `--api-key`)
- `get <path> [--param val]` — call a raw REST path (host-relative `/api/…`)
- `list [service]` — list documented REST operations from the live OpenAPI spec

Any `--key value` pair you pass that is not a recognised flag becomes a tool or
request parameter, so every tool argument is reachable without special wiring.

Every tool also accepts a `jmespath` argument that projects the response
server-side before it crosses the wire — typically 80–95% smaller:

```sh
worldmonitor markets --jmespath 'data."stocks-bootstrap".quotes[?symbol==`AAPL`].{s:symbol,p:price}'
```

See the [JMESPath guide](https://worldmonitor.app/docs/mcp-jmespath) for worked examples.

## Flags

- `--api-key <key>` — user API key (or env `WORLDMONITOR_API_KEY`)
- `--mcp-url <url>` — MCP endpoint (default `https://worldmonitor.app/mcp`)
- `--base-url <url>` — REST base (default `https://api.worldmonitor.app`)
- `--args <json>` — typed arguments object for a tool call
- `--timeout <ms>` — request timeout (default 30000)
- `--theme <id>`, `--no-anim`, `--fps <n>` — dashboard only; other commands
  pass them to the API as parameters
- `--hosted`, `--url <url>` — `web` only; other commands pass them to the API
  as parameters
- `--port <n>`, `--no-open` — `web` and `login` only; other commands pass them
  to the API as parameters
- `--raw` — print the response body verbatim; on a terminal, control
  characters print as `\uXXXX` escapes
- `--compact` — print single-line JSON
- `-h, --help` / `-v, --version`

## Exit codes

- `0` — success
- `1` — request or transport error (the response body is written to stderr)
- `2` — usage error

## Programmatic use

```js
import { run } from 'worldmonitor/run';

const code = await run(['risk', 'IR'], { env: process.env });
```

## License

MIT-licensed thin client (the World Monitor platform itself remains AGPL-3.0). Part of the
[World Monitor](https://github.com/koala73/worldmonitor) project.
