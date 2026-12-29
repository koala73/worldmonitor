---
title: "Conflict OSINT Data Sources: What Analysts Use to Track Wars and Crises"
description: "A structured guide to the five primary open-source intelligence (OSINT) data categories used to monitor armed conflicts: geospatial telemetry, social media, coded event databases, local media, and official records."
metaTitle: "Conflict OSINT Data Sources Guide (2026) | World Monitor"
keywords: "conflict OSINT data sources, open-source intelligence conflicts, ACLED UCDP GDELT, NASA FIRMS conflict tracking, ADS-B AIS conflict OSINT, satellite imagery conflict monitoring"
audience: "OSINT analysts and researchers, think tank researchers and academics, journalists, corporate security teams"
heroImage: "/blog/images/blog/track-global-conflicts-in-real-time.jpg"
pubDate: "2026-12-05"
modifiedDate: "2026-12-05"
---

Open-source intelligence (OSINT) on armed conflicts draws from **five core data categories**: physical geospatial telemetry (satellite imagery, NASA FIRMS thermal hotspots, ADS-B flight tracking, and maritime AIS), crowdsourced social media and messaging channels, coded institutional event databases ([ACLED](https://acleddata.com/), [UCDP](https://ucdp.uu.se/), [GDELT](https://www.gdeltproject.org/)), local and international news reporting, and public government or sanctions filings. No single source is sufficient on its own — analysts fuse fast, noisy primary feeds with slower, verified institutional datasets to separate confirmed escalation from fog-of-war rumors.

## The five primary categories of conflict OSINT data sources

| Category | Core public sources | Typical latency | Best used for | Key limitation |
| --- | --- | --- | --- | --- |
| **1. Physical & geospatial telemetry** | [Copernicus Sentinel Hub](https://dataspace.copernicus.eu/), [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/), ADS-B networks, maritime AIS | Minutes to 24 hours | Corroborating strikes/fires, troop & airlift logistics, naval/shipping diversions, damage assessment | Cloud cover (optical satellites), transponder switch-offs, GPS jamming |
| **2. Social media & messaging apps** | Regional Telegram channels, X, TikTok, YouTube, local forums | Seconds to minutes | Earliest ground-level eyewitness footage and local incident leads | High rate of recycled footage, propaganda, and unverified rumors |
| **3. Coded conflict event databases** | [ACLED](https://acleddata.com/), [UCDP](https://ucdp.uu.se/), [GDELT](https://www.gdeltproject.org/) | Near real-time (GDELT) to weekly/annual (ACLED/UCDP) | Rigorous casualty counts, actor tracking, historical baselines, academic & policy research | Publication lag (ACLED/UCDP) or automated coding noise (GDELT) |
| **4. Open-source news & local broadcast** | Wire services (Reuters, AP, AFP), native-language regional press, official press agencies | Minutes to hours | Context, diplomatic reactions, multi-source reporting trails | State-media bias, syndication echo chambers, access restrictions |
| **5. Official, legal & humanitarian records** | UN / [UNHCR](https://www.unhcr.org/) displacement data, NOTAMs, NGA navigational warnings, OFAC/EU sanctions lists, defense procurement filings | Hours to weeks | Authoritative legal status, airspace/sea closures, displacement scale, logistics supply chains | Bureaucratic lag; official casualty claims are often contested |

## 1. Geospatial and physical movement telemetry

Physical sensors provide objective measurements that are harder to fake than text claims:

- **Satellite imagery (optical & SAR):** Open medium-resolution constellations like [Copernicus Sentinel-2](https://dataspace.copernicus.eu/) (optical) and Sentinel-1 (synthetic aperture radar, which penetrates cloud cover) let researchers track trench construction, damaged bridges, burned villages, and naval port occupancy over time.
- **Thermal anomaly detection (NASA FIRMS):** Originally designed to detect wildfires, [NASA FIRMS](https://firms.modaps.eosdis.nasa.gov/) (MODIS/VIIRS satellites) is widely used by conflict analysts to corroborate heavy artillery exchanges, refinery strikes, and large-scale fire signatures along active frontlines.
- **Flight (ADS-B) and ship (AIS) tracking:** Monitoring heavy military airlift, ISR patrol aircraft, tanker orbits, and dark-fleet shipping reveals force movements and maritime blockades — see our dedicated [ADS-B and AIS geopolitical OSINT guide](/blog/posts/adsb-flight-tracking-ais-shipping-geopolitical-osint/).

## 2. Crowdsourced social media and messaging feeds

In modern conflicts across Eastern Europe, the Middle East, Africa, and Southeast Asia, eyewitness videos posted to regional **Telegram** channels, X, and short-video platforms routinely surface kinetic incidents minutes after impact. Professional researchers treat social media strictly as an **unverified lead**: every claim requires rooting to the original uploader, reverse image/video checks against recycled clips, chronolocation, and landmark geolocation (detailed in our [breaking-news OSINT verification guide](/blog/posts/verify-breaking-news-osint-workflow-journalists/)).

## 3. Structured conflict event databases and think tanks

When the question shifts from *"what just happened?"* to *"how intense is this conflict compared to last year?"*, analysts rely on standardized academic and research corpora:

- **ACLED (Armed Conflict Location & Event Data Project):** Disaggregated, human-coded political violence, battles, explosions, civilian targeting, and protest events worldwide with actor and fatality fields.
- **Uppsala Conflict Data Program (UCDP):** The primary academic benchmark for organized armed violence and historical conflict-intensity classification.
- **GDELT Project:** Automated near-real-time ingestion of global broadcast, print, and web news across international languages for narrative velocity and tone tracking.
- **Think-tank trackers:** Public assessments from organizations such as the [Council on Foreign Relations Global Conflict Tracker](https://www.cfr.org/global-conflict-tracker) and the [Institute for the Study of War (ISW)](https://www.understandingwar.org/) add strategic and operational theater context.

## 4. Local media, wires, and provenance tiering

International newswires provide baseline editorial scrutiny, while native-language regional outlets often capture localized escalations first. Because state-affiliated outlets and partisan aggregators frequently frame conflict events selectively, disciplined analysts classify every news feed by **editorial tier** (wire/official vs. regional reporting vs. aggregator) and **state-affiliation or propaganda risk** before citing it.

## 5. Official, humanitarian, and regulatory records

Notices to Air Missions (NOTAMs), National Geospatial-Intelligence Agency (NGA) maritime navigational warnings, [UNHCR](https://www.unhcr.org/) refugee displacement logs, and government sanctions updates (OFAC, EU, UN) anchor breaking reports in formal operational and humanitarian reality.

## Inspecting conflict OSINT sources together on World Monitor

World Monitor integrates curated public feeds across all five categories — conflict event feeds (UCDP and GDELT on the hosted map, with optional self-hosted ACLED integration using your own credentials), NASA FIRMS thermal hotspots, ADS-B military/civil aviation, maritime AIS and monitored chokepoints, internet outages, UNHCR displacement, and tiered international news with explicit source provenance — onto one free live map at [worldmonitor.app/dashboard](https://www.worldmonitor.app/dashboard). Browse the full attributed catalog on the [geopolitics data sources directory](https://www.worldmonitor.app/sources/geopolitics/), track active theaters on the [global crises hub](https://www.worldmonitor.app/crises/), or learn how to fuse streams in our [multi-feed OSINT signal correlation guide](/blog/posts/osint-multi-feed-signal-correlation-early-warning/).

## Frequently Asked Questions

**What data sources are most commonly used for open-source intelligence on conflicts?**

Analysts rely on five primary categories: geospatial telemetry (satellite imagery, NASA FIRMS thermal hotspots, ADS-B flight tracking, and maritime AIS), crowdsourced social media/Telegram footage, coded event databases (ACLED, UCDP, GDELT), tiered local and wire news, and official/humanitarian records (NOTAMs, NGA warnings, UNHCR, sanctions lists).

**What is the difference between ACLED, UCDP, and GDELT for conflict tracking?**

ACLED and UCDP are human-coded event datasets prized for rigorous trend analysis, actor tracking, and casualty methodology, with slower publication cadences than breaking wires. GDELT is an automated near-real-time global news event graph ideal for narrative velocity and early-warning screening, but noisier for exact casualty counting.

**How does NASA FIRMS help monitor armed conflicts?**

NASA FIRMS detects satellite thermal anomalies (MODIS/VIIRS) worldwide. While built for wildfire monitoring, conflict OSINT analysts cross-reference FIRMS heat clusters with frontline maps and reporting to corroborate artillery barrages, airstrikes, and energy-infrastructure fires.

**Where can I view multiple conflict OSINT feeds on one free map?**

World Monitor aggregates conflict event datasets, NASA FIRMS thermal detections, live ADS-B aviation, maritime AIS, internet outages, and source-tiered news onto a single free, open-source live map with no signup required.
