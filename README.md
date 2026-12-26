# World Monitor

[简体中文](README.zh-CN.md) | [日本語](README.ja-JP.md) | [Русский](README.ru.md)

**Real-time global intelligence dashboard** — AI-powered news aggregation, geopolitical monitoring, and infrastructure tracking in a unified situational awareness interface.
Curated news & OSINT feeds from attributed global providers, live conflict, maritime, aviation, market, cyber, and climate layers — one live map.

**[▶ Open the free dashboard](https://www.worldmonitor.app/dashboard?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=hero_free)**
— no signup, no trial clock. &nbsp;·&nbsp;
**[World Monitor Pro](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=hero_pro#pricing)**
— AI analyst, scheduled digests & alerts, higher MCP limits, from $39.99/mo.
&nbsp;·&nbsp; Prefer your own infrastructure? [Self-host it](#quick-start) — AGPL-3.0, $0.

[![GitHub stars](https://img.shields.io/github/stars/koala73/worldmonitor?style=social)](https://github.com/koala73/worldmonitor/stargazers)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-007ACC?style=flat&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Last commit](https://img.shields.io/github/last-commit/koala73/worldmonitor)](https://github.com/koala73/worldmonitor/commits/main)
[![Latest release](https://img.shields.io/github/v/release/koala73/worldmonitor?style=flat)](https://github.com/koala73/worldmonitor/releases/latest)
[![npm: worldmonitor](https://img.shields.io/npm/v/worldmonitor?logo=npm&label=npm)](https://www.npmjs.com/package/worldmonitor)
[![skills.sh](https://skills.sh/b/koala73/worldmonitor)](https://skills.sh/koala73/worldmonitor)

<p align="center">
  <a href="https://www.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_web"><img src="https://img.shields.io/badge/Web_App-worldmonitor.app-blue?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Web App"></a>&nbsp;
  <a href="https://tech.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_tech"><img src="https://img.shields.io/badge/Tech_Variant-tech.worldmonitor.app-0891b2?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Tech Variant"></a>&nbsp;
  <a href="https://finance.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_finance"><img src="https://img.shields.io/badge/Finance_Variant-finance.worldmonitor.app-059669?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Finance Variant"></a>&nbsp;
  <a href="https://commodity.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_commodity"><img src="https://img.shields.io/badge/Commodity_Variant-commodity.worldmonitor.app-b45309?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Commodity Variant"></a>&nbsp;
  <a href="https://happy.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_happy"><img src="https://img.shields.io/badge/Happy_Variant-happy.worldmonitor.app-f59e0b?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Happy Variant"></a>&nbsp;
  <a href="https://energy.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=variant_energy"><img src="https://img.shields.io/badge/Energy_Variant-energy.worldmonitor.app-eab308?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Energy Variant"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/worldmonitor"><img src="https://img.shields.io/npm/v/worldmonitor?style=for-the-badge&logo=npm&logoColor=white&label=npm%20i%20worldmonitor&color=CB3837" alt="npm i worldmonitor"></a>&nbsp;
  <a href="https://www.worldmonitor.app/docs/cli-dashboard?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=badge_cli_dashboard"><img src="https://img.shields.io/badge/Terminal_Dashboard-npx%20worldmonitor-CB3837?style=for-the-badge&logo=gnometerminal&logoColor=white" alt="Terminal dashboard: npx worldmonitor"></a>&nbsp;
  <a href="https://pypi.org/project/worldmonitor-sdk/"><img src="https://img.shields.io/pypi/v/worldmonitor-sdk?style=for-the-badge&logo=pypi&logoColor=white&label=pip%20install%20worldmonitor-sdk&color=3775A9" alt="pip install worldmonitor-sdk"></a>&nbsp;
  <a href="https://rubygems.org/gems/worldmonitor"><img src="https://img.shields.io/gem/v/worldmonitor?style=for-the-badge&logo=rubygems&logoColor=white&label=gem%20install%20worldmonitor&color=E9573F" alt="gem install worldmonitor"></a>&nbsp;
  <a href="https://pkg.go.dev/github.com/koala73/worldmonitor/sdk/go"><img src="https://img.shields.io/badge/go%20get-sdk%2Fgo-00ADD8?style=for-the-badge&logo=go&logoColor=white" alt="go get github.com/koala73/worldmonitor/sdk/go"></a>
</p>

<p align="center">
  <a href="https://www.worldmonitor.app/api/download?platform=windows-exe"><img src="https://img.shields.io/badge/Download-Windows_(.exe)-0078D4?style=for-the-badge&logo=windows&logoColor=white" alt="Download Windows"></a>&nbsp;
  <a href="https://www.worldmonitor.app/api/download?platform=macos-arm64"><img src="https://img.shields.io/badge/Download-macOS_Apple_Silicon-000000?style=for-the-badge&logo=apple&logoColor=white" alt="Download macOS ARM"></a>&nbsp;
  <a href="https://www.worldmonitor.app/api/download?platform=macos-x64"><img src="https://img.shields.io/badge/Download-macOS_Intel-555555?style=for-the-badge&logo=apple&logoColor=white" alt="Download macOS Intel"></a>&nbsp;
  <a href="https://www.worldmonitor.app/api/download?platform=linux-appimage"><img src="https://img.shields.io/badge/Download-Linux_(.AppImage)-FCC624?style=for-the-badge&logo=linux&logoColor=black" alt="Download Linux"></a>
</p>

<p align="center">
  <a href="https://www.worldmonitor.app/docs/documentation?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=nav_docs"><strong>Documentation</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/koala73/worldmonitor/releases/latest"><strong>Releases</strong></a> &nbsp;·&nbsp;
  <a href="https://www.worldmonitor.app/docs/contributing?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=nav_contributing"><strong>Contributing</strong></a>
</p>

![World Monitor Dashboard](docs/images/worldmonitor-7-mar-2026.jpg)

## Hosted or self-hosted?

World Monitor is open source (AGPL-3.0) and the core dashboard is free. Paid plans
fund the data feeds and the AI layer — they don't gate the map.

| Feature | **Free hosted** | **Pro** | **Self-hosted** |
|---|---|---|---|
| Price | $0, no signup | $39.99/mo or $359.99/yr, personal license | $0, your infrastructure |
| Dashboard | All map layers except Resilience, 3 tabs, standard refresh | + Resilience layer, 10 custom dashboards, shorter browser cache for market quotes, 2 desktop keys | Full stack via Docker, your provider & LLM keys |
| Dashboard AI | Cached briefs & browser-side Transformers.js (no hosted AI chat) | WM Analyst chat, Scenario Engine, Route Explorer, Custom Widget Builder (500 shared dashboard-AI requests/day) | Local AI via Ollama, or your own OpenAI-compatible endpoint |
| Alerts & digests | Breaking alerts in-app; free account adds critical web-push & email alerts (up to 3 countries) | Scheduled AI digest (daily / twice-daily / weekly) + real-time alert rules to Slack, Teams, Discord, Telegram, Notion, email, web push, webhook | — (bring your own) |
| MCP (`worldmonitor.app/mcp`) | Free account (OAuth): 5 cached-data calls/day across up to 3 request windows/UTC day (15-min idle opens a new window) | 50 calls/day via OAuth, live-data tools (no API key) | Run your own (`/api/mcp`) |
| REST API | — | — (see API plans; desktop keys: desktop app & self-hosted only) | Your own deployment |
| Support | Community / best effort | Best effort (Priority on Pro Business) | Community |

Working with clients or a team? [Pro Business](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=table_pro_business#pricing)
($49.99/mo or $449.99/yr) adds a commercial license, CSV/JSON/PDF export, 25 custom dashboards, 250 MCP calls/day, 2,500 dashboard-AI requests/day, and priority support.
Calling the REST API or official SDKs with a key? That starts at
[API Starter](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=table_api_starter#pricing)
($99.99/mo or $899.99/yr) — Pro and Pro Business do not include REST API keys.
Full comparison: [worldmonitor.app/pro](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=table_full_pricing#pricing)

## Ways to Use It

| Surface | Get it | Docs |
|---------|--------|------|
| **Web app — free, no signup** | [worldmonitor.app](https://www.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_web_app) and the tech, finance, commodity, happy and energy variants | [Getting Started](https://www.worldmonitor.app/docs/getting-started?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_getting_started) |
| **Desktop app** (Tauri) | Windows, macOS and Linux downloads above | [Desktop App](https://www.worldmonitor.app/docs/desktop-app?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_desktop_app) |
| **Terminal dashboard** | `npx worldmonitor` | [Terminal Dashboard](https://www.worldmonitor.app/docs/cli-dashboard?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_cli_dashboard) |
| **CLI** | `npm install -g worldmonitor` or `brew install worldmonitor` | [Command-Line Client](https://www.worldmonitor.app/docs/cli?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_cli) |
| **SDKs** | `pip install worldmonitor-sdk` · `npm install worldmonitor` · `gem install worldmonitor` · `go get github.com/koala73/worldmonitor/sdk/go` · `cargo add worldmonitor` | [SDKs](https://www.worldmonitor.app/docs/sdks?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_sdks) |
| **MCP server** | `https://worldmonitor.app/mcp` | [MCP Overview](https://www.worldmonitor.app/docs/mcp-overview?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=ways_docs_mcp) |

The terminal dashboard runs the same live data in your shell: world map, news, markets, conflict, military flights, cyber, climate, prediction markets and live TV, with mouse support and colour themes. No API key needed.

![World Monitor terminal dashboard](docs/images/tui/overview.webp)

---

## What It Does

- **Curated news feeds** across global and regional categories, AI-synthesized into briefs
- **Dual map engine** — 3D globe (globe.gl) and WebGL flat map (deck.gl) with a shared map-layer catalog
- **Panel inventory** — concrete panel implementations across specialized variants
- **Cross-stream correlation** — military, economic, disaster, and escalation signal convergence
- **[Country Instability Index (CII)](https://www.worldmonitor.app/country-instability-index/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=cii)** — live CII v14 scores, bands, and approximate 24-hour movement for 31 Tier-1 countries
- **Finance radar** — stock exchanges, commodities, crypto, and a market composite
- **Local AI** — run everything with Ollama, no API keys required
- **Site variants** from a single codebase (world, tech, finance, commodity, happy, energy)
- **Native desktop app** (Tauri 2) for macOS, Windows, and Linux
- **Multilingual UI** with native-language feeds and RTL support

For the full feature list, architecture, data sources, and algorithms, see the **[documentation](https://www.worldmonitor.app/docs/documentation?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=features_docs)**.

---

## Support Status

All site variants and desktop binaries are built from a single codebase and ship from the same release process. The table below clarifies maintenance status so you know which surfaces are safe to depend on.

| Surface | Status | Notes |
|---------|--------|-------|
| `worldmonitor.app`, `tech.`, `finance.`, `commodity.`, `happy.`, `energy.` | Stable | Public deployments built from this repo, actively maintained |
| Desktop binaries (Windows / macOS Apple Silicon / macOS Intel / Linux AppImage x64 and ARM64) | Stable | One Tauri binary for every variant — install World Monitor and switch to tech, finance, commodity, energy, or happy in-app. There is deliberately no per-variant download |
| `worldmonitor` npm package (terminal dashboard and CLI) | Stable | Published from [`cli/`](cli/) on every `cli-v*` tag |

Issues filed against any of the above are triaged from the same backlog — see the [issues board](https://github.com/koala73/worldmonitor/issues) for currently-open work.

---

## Quick Start

**One-line install** (self-host the full stack with Docker — dashboard, Redis, AIS relay, seeded public data):

```bash
curl -fsSL https://www.worldmonitor.app/install.sh | bash
```

This clones into `./worldmonitor` (or reuses your checkout), generates the required secrets, starts the stack, and seeds data. Then open [localhost:3000](http://localhost:3000). Options: `--dir`, `--port`, `--no-seed`, `--no-build`, passed after `bash -s --` (see `scripts/install.sh --help`). API keys are optional. Details, production notes, and uninstall: [SELF_HOSTING.md](./SELF_HOSTING.md).

**Local development** (hot-reload Vite server):

Requires Node.js 24, the version pinned in `.nvmrc`. Distribution packages are often older. Debian 12 and Raspberry Pi OS ship Node.js 18 with npm 9.2.0, where `npm install` stops with `Invalid comparator: file:vendor/braces`. Install Node.js 24 with [nvm](https://github.com/nvm-sh/nvm) (`nvm install` inside the checkout reads `.nvmrc`) or from [nodejs.org](https://nodejs.org/en/download).

```bash
git clone https://github.com/koala73/worldmonitor.git
cd worldmonitor
npm install
npm run dev
```

Open [localhost:3000](http://localhost:3000) (override the port with `DEV_PORT` in `.env.local`). The app runs with no environment variables.

Feature-specific data sources may require credentials. See `.env.example` for the full list.

For variant-specific development:

```bash
npm run dev:tech       # tech.worldmonitor.app
npm run dev:finance    # finance.worldmonitor.app
npm run dev:commodity  # commodity.worldmonitor.app
npm run dev:happy      # happy.worldmonitor.app
npm run dev:energy     # energy.worldmonitor.app
```

See the **[self-hosting guide](https://www.worldmonitor.app/docs/getting-started?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=quickstart_self_hosting)** for deployment options (Vercel, Docker, static).

---

## Tech Stack

| Category | Technologies |
|----------|-------------|
| **Frontend** | Vanilla TypeScript, Vite, globe.gl + Three.js, deck.gl + MapLibre GL |
| **Desktop** | Tauri 2 (Rust) with Node.js sidecar |
| **AI/ML** | Ollama / OpenRouter, Transformers.js (browser-side) |
| **API Contracts** | Protocol Buffers and sebuf HTTP annotations |
| **Deployment** | Vercel Edge Functions, Railway relay, Tauri, PWA |
| **Caching** | Redis (Upstash), 3-tier cache, CDN, service worker |

Full stack details in the **[architecture docs](https://www.worldmonitor.app/docs/architecture?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=architecture_docs)**.

---

## Programmatic Access

World Monitor is built for agents and scripts as well as browsers:

- **MCP server** — `https://worldmonitor.app/mcp` (Streamable HTTP). Public `tools/list`; `tools/call` authenticates with a `X-WorldMonitor-Key` header or OAuth.
  The server also publishes its Agent Skills through the draft `io.modelcontextprotocol/skills` extension (`skills/list`, `skills/get`, and `skill://…` resource reads).
- **Agent plugin marketplace** — this repository is an agent-agnostic skills marketplace (`.agents/plugins/marketplace.json`, with a matching `.claude-plugin/marketplace.json` for Claude Code) that points at the shared plugin package in [`claude-plugin/`](claude-plugin/). Add the marketplace, then install the `worldmonitor` plugin:

  ```sh
  # Codex
  codex plugin marketplace add koala73/worldmonitor
  codex plugin add worldmonitor@worldmonitor

  # Claude Code
  /plugin marketplace add koala73/worldmonitor
  /plugin install worldmonitor@worldmonitor
  ```

  After install, authenticate the World Monitor MCP connector (Codex: `codex mcp login worldmonitor`; Claude Code: `/mcp` → worldmonitor → Authenticate). Details: [`claude-plugin/README.md`](claude-plugin/README.md).
- **Google Antigravity and Gemini listing preparation** — install the MIT-licensed Antigravity plugin with `agy plugin install https://github.com/koala73/worldmonitor-antigravity`. Gemini custom apps and Connected Apps sign in through Google's OAuth callbacks. See [Gemini and Antigravity](https://www.worldmonitor.app/docs/gemini-antigravity?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=programmatic_gemini).
- **REST API** — base `https://api.worldmonitor.app`, described by the [OpenAPI spec](https://worldmonitor.app/openapi.yaml).
- **CLI** — the official [`worldmonitor`](https://www.npmjs.com/package/worldmonitor) npm package (source in [`cli/`](cli/)). Run it with no arguments in a terminal for the [terminal dashboard](https://www.worldmonitor.app/docs/cli-dashboard?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=programmatic_cli_dashboard):

  ```sh
  npx worldmonitor tools          # run ad-hoc — list every MCP tool (no key needed)
  npm install -g worldmonitor     # or install the `worldmonitor` (alias `wm`) command
  brew install worldmonitor       # or install it with Homebrew
  worldmonitor risk IR --api-key wm_xxx
  ```

- **SDKs** — official zero-dependency client libraries mirroring the CLI: Python [`worldmonitor-sdk`](https://pypi.org/project/worldmonitor-sdk/) (source in [`sdk/python/`](sdk/python/)), Ruby [`worldmonitor`](https://rubygems.org/gems/worldmonitor) ([`sdk/ruby/`](sdk/ruby/)), Go [`github.com/koala73/worldmonitor/sdk/go`](https://pkg.go.dev/github.com/koala73/worldmonitor/sdk/go) ([`sdk/go/`](sdk/go/)). Guide: [worldmonitor.app/docs/sdks](https://www.worldmonitor.app/docs/sdks?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=programmatic_sdks).

Agent discovery files: [`llms.txt`](https://worldmonitor.app/llms.txt) · [agent-skills manifest](https://worldmonitor.app/.well-known/agent-skills/index.json) · [api-catalog](https://worldmonitor.app/.well-known/api-catalog). MCP access: `get_sources` needs no account; Free and [Pro](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=programmatic_pro#pricing)
connect via OAuth — a free account includes 5 cached-data calls/day across up to 3 request windows per UTC day (15 minutes idle opens a new window), and Pro raises that to 50 calls/day with live-data tools. `X-WorldMonitor-Key` (`wm_…`) keys for the REST API, CLI, official SDKs, and keyed MCP start at
[API Starter](https://www.worldmonitor.app/pro?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=programmatic_api#pricing)
($99.99/mo or $899.99/yr, includes a Pro seat; Pro's desktop keys work only in the desktop app and self-hosted dashboards).

---

## Flight Data

Flight data provided graciously by [Wingbits](https://wingbits.com?utm_source=worldmonitor&utm_medium=referral&utm_campaign=worldmonitor), the most advanced ADS-B flight data solution.

---

## Supported By

World Monitor's web app and API run on [Vercel](https://vercel.com?utm_source=worldmonitor&utm_medium=referral&utm_campaign=worldmonitor). Thank you to Vercel for their generous support of the project.

---

## Data Sources

WorldMonitor aggregates attributed upstream sources across geopolitics, finance, energy, climate, aviation, cyber, military, infrastructure, and news intelligence. Curated feeds and freshness-tracked source groups are published in the full [data sources catalog](https://www.worldmonitor.app/docs/data-sources?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=data_sources_docs), with provider, feed-tier, license-posture, and collection-method details.

---

## Contributing

Contributions welcome! See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

```bash
npm run typecheck        # Type checking
npm run build:full       # Production build
```

---

## License

**AGPL-3.0-only** for the source code. Commercial use is permitted under the AGPL when you comply with its copyleft and source-availability terms.

| Use Case | Allowed? |
|----------|----------|
| Personal / research / educational | Yes, under AGPL-3.0-only |
| Self-hosted instance | Yes, under AGPL-3.0-only |
| Fork and modify | Yes, share source under AGPL-3.0-only when required |
| Commercial use / SaaS | Yes, under AGPL-3.0-only when you comply with AGPL obligations |
| Private-source proprietary use or official branding rights | Separate commercial or trademark permission needed |

The World Monitor name and wordmark identify the official site at
[www.worldmonitor.app](https://www.worldmonitor.app);
please don't present a fork as the official site.

See [LICENSE](LICENSE) for the full code license and [docs/license.mdx](docs/license.mdx) for a plain-language summary. Commercial licensing is available as an alternative option for teams that need non-AGPL terms.

Copyright (C) 2026 Elie Habib. All rights reserved.

---

## Author

**Elie Habib** — [GitHub](https://github.com/koala73)

## Contributors

<a href="https://github.com/koala73/worldmonitor/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=koala73/worldmonitor" />
</a>

## Security Acknowledgments

We thank the following researchers for responsibly disclosing security issues:

- **Cody Richard** — Disclosed three security findings covering IPC command exposure, renderer-to-sidecar trust boundary analysis, and fetch patch credential injection architecture (2026)

See our [Security Policy](./SECURITY.md) for responsible disclosure guidelines.

---

<p align="center">
  <a href="https://www.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=footer_web">worldmonitor.app</a> &nbsp;·&nbsp;
  <a href="https://www.worldmonitor.app/docs/documentation?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=footer_docs">docs.worldmonitor.app</a> &nbsp;·&nbsp;
  <a href="https://finance.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=footer_finance">finance.worldmonitor.app</a> &nbsp;·&nbsp;
  <a href="https://commodity.worldmonitor.app/?utm_source=github&utm_medium=readme&utm_campaign=readme_funnel&utm_content=footer_commodity">commodity.worldmonitor.app</a>
</p>

## Star History

<a href="https://star-history.dera.page/#koala73/worldmonitor&type=Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=koala73/worldmonitor&type=Date&theme=dark" />
   <img alt="Star History Chart" src="https://star-history.dera.page/svg?repos=koala73/worldmonitor&type=Date" />
 </picture>
</a>
