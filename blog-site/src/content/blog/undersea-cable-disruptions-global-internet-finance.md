---
title: "How Undersea Cable Disruptions Affect Global Internet and Finance"
description: "Why submarine fiber-optic cables carry ~99% of intercontinental internet traffic and trillions in daily financial settlements, how cuts happen, and how to monitor subsea cable risk live."
metaTitle: "How Undersea Cable Disruptions Affect Global Internet & Finance | World Monitor"
keywords: "undersea cable disruption, submarine cable cuts global internet, submarine cables global finance, SWIFT undersea cables, subsea cable sabotage Red Sea Baltic Taiwan, monitor undersea cables"
audience: "Cybersecurity threat intelligence teams, macro and FX traders, corporate risk analysts, telecom and infrastructure teams"
heroImage: "/blog/images/blog/cyber-threat-intelligence-for-security-teams.jpg"
pubDate: "2026-12-05"
modifiedDate: "2026-12-05"
---

Submarine fiber-optic cables — not satellites — carry **approximately 98% to 99% of all intercontinental internet traffic** and underpin **over $10 trillion in daily cross-border financial transactions** across interbank clearing networks, FX venues, and global cloud regions, according to the [International Telecommunication Union (ITU)](https://www.itu.int/), [TeleGeography](https://www.submarinecablemap.com/), and the [APEC Policy Support Unit](https://www.apec.org/). When a major subsea cable corridor is severed by an anchor drag, undersea earthquake, or deliberate gray-zone sabotage, the impact hits global internet routing within milliseconds and cascades into financial latency, payment settlement delays, and regional economic outages that can take weeks to physically repair.

## Why satellites cannot replace submarine cables during a cut

Low-Earth-orbit (LEO) satellite constellations provide valuable emergency backhaul for small sites, remote regions, and backup messaging, but they operate orders of magnitude below modern subsea fiber capacity. A single modern transoceanic cable system carries hundreds of terabits per second at lower, more stable latency than satellite hops. When multiple cables fail in the same corridor, satellite capacity cannot absorb full national broadband, hyperscale cloud replication, or institutional trading volume.

## 1. How undersea cable cuts impact the global internet

- **Immediate bandwidth loss and BGP rerouting:** Internet service providers automatically reroute traffic through surviving paths via Border Gateway Protocol (BGP). Where corridors have dense redundancy (such as North Atlantic routes between New York and London), end users mainly see higher latency and packet loss.
- **Regional slowdowns and blackouts:** Regions reliant on a small number of landing stations or chokepoint corridors — such as parts of West and East Africa, island nations, South Asia, or narrow maritime funnels — suffer severe congestion or partial internet blackouts when two or more cables fail concurrently.
- **Cloud replication and SaaS degradation:** Hyperscale cloud regions rely on continuous subsea synchronization for databases, authentication, content delivery, and enterprise SaaS workloads. Cable cuts increase cross-region replication lag and degrade latency-sensitive enterprise apps.
- **Multi-week repair windows:** Repairing a deep-sea or conflict-zone cable requires dispatching a specialized cable-laying ship, obtaining coastal permits, grappling the broken ends from the seabed, splicing fiber pairs under cleanroom conditions, and re-laying the segment. In contested waters such as the Red Sea, security clearances and war-risk insurance can stretch repairs from days into weeks or months.

## 2. How undersea cable disruptions affect global finance

Financial infrastructure is uniquely sensitive to both **microsecond latency** and **settlement continuity**, a systemic dependency highlighted by the [Financial Services Information Sharing and Analysis Center (FS-ISAC)](https://www.fsisac.com/) and central-bank resilience reviews:

| Financial function | Vulnerability to subsea cable cuts | Operational consequence |
| --- | --- | --- |
| **Cross-border payments & clearing (SWIFT / CLS)** | Interbank messaging and FX settlement rails traverse intercontinental fiber | Delayed liquidity transfers, manual fallback procedures, and heightened settlement risk for regions with limited route diversity |
| **FX, equities & algorithmic trading** | Sub-millisecond arbitrage and market-making across London, New York, Frankfurt, Tokyo, and Singapore | Sudden latency jumps widen bid-ask spreads, distort cross-exchange pricing, and trigger automated circuit-breaker pauses |
| **Market data & exchange feeds** | Real-time order books and pricing telemetry synced globally | Stale or dropped international feeds force desks to widen risk limits or temporarily halt trading in affected markets |
| **Retail banking & cloud-hosted core finance** | Card authorization, treasury portals, and cloud banking APIs | Local payment outages in emerging markets or island economies with single-corridor landing stations |

## 3. Why cables break — and where geopolitical risk is highest

Historical fault data compiled by the [International Cable Protection Committee (ICPC)](https://www.iscpc.org/) shows that commercial human activity — primarily **fishing gear and ship anchors dragged across shallow seabeds** — causes roughly 70% to 80% of all subsea cable faults worldwide, followed by natural hazards such as undersea earthquakes and submarine landslides.

However, three geographic chokepoints concentrate both commercial traffic and **geopolitical sabotage / plausible-deniability risk**:

1. **The Red Sea & Bab el-Mandeb corridor:** Carries the vast majority of Europe–Asia and Europe–East Africa internet traffic through narrow, shallow waters adjacent to active maritime conflict — where damaged vessels dragging anchors or targeted actions can sever multiple systems simultaneously.
2. **The Baltic Sea:** Shallow seabed routes linking Northern Europe, Nordic financial hubs, and critical energy interconnectors have faced repeated suspected anchor-drag incidents involving shadow-fleet or unattributed vessels.
3. **The Taiwan Strait & Luzon Strait:** High-density trans-Pacific and East Asian fiber bundles cross both seismically active trenches and contested maritime zones, making route diversity around Taiwan a tier-one national security and supply-chain priority.

## How to monitor subsea cable risk alongside live internet and maritime telemetry

Because an anchor drag or sabotage incident happens physically at sea before BGP alerts propagate ashore, analysts pair **cable route geometry** with **maritime AIS** and **live internet outage feeds**:

1. **Map infrastructure corridors:** Toggle the **Undersea Cables** layer alongside **Internet Outages** and **AIS Vessels** on [World Monitor's live dashboard](https://www.worldmonitor.app/dashboard) (or inspect our [internet outage monitoring workflow](/use-cases/monitor-internet-outages/)).
2. **Correlate anomalies in time and space:** If a regional connectivity drop appears on [IODA](https://ioda.inetintel.cc.gatech.edu/) or Cloudflare Radar, check nearby shallow-water cable landings for abnormal vessel loitering, sharp speed drops (characteristic of a dragged anchor), or active maritime warnings — the exact cross-domain method detailed in our [multi-feed OSINT signal correlation guide](/blog/posts/osint-multi-feed-signal-correlation-early-warning/).
3. **Track compounding cyber-physical threats:** Pair physical cable visibility with [cyber threat intelligence monitoring](/blog/posts/cyber-threat-intelligence-for-security-teams/) so infrastructure disruptions are triaged alongside DDoS, BGP hijacking, or state-backed cyber campaigns.

## Frequently Asked Questions

**How much global internet traffic travels through undersea cables?**

Roughly 98% to 99% of all intercontinental internet data travels through submarine fiber-optic cables rather than satellites, according to the ITU and TeleGeography.

**How do undersea cable disruptions affect global finance?**

Subsea cables carry over $10 trillion in daily cross-border financial transactions. Cuts introduce routing latency that disrupts algorithmic and FX trading, widen spreads, slow real-time market data feeds, and can delay interbank clearing or cloud banking services in regions with limited alternate cable paths.

**What causes most undersea cable breaks?**

According to the International Cable Protection Committee (ICPC), commercial fishing gear and dragged ship anchors account for roughly 70% to 80% of all subsea cable faults, with earthquakes, seabed landslides, and suspected gray-zone maritime sabotage representing high-impact secondary risks in chokepoints like the Red Sea, Baltic Sea, and Taiwan Strait.

**Can satellites replace undersea cables if a major corridor is cut?**

No. Satellite links provide critical emergency continuity for government, military, and enterprise failovers, but their total throughput is far too small to replace multi-hundred-terabit submarine fiber corridors carrying national broadband and institutional financial traffic.
