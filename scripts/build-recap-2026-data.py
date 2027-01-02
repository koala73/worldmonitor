#!/usr/bin/env python3
"""
Pre-compiles verified 2026 WorldMonitor Recap static JSON payloads from the read-only
WorldMonitor-2026 archive into public/data/recap-2026/{core,inspect,chronicle}.json.

Strictly read-only against /Users/elie/Documents/WorldMonitor-2026/.
Never fabricates telemetry, never invents coordinates for the 296 null-point records,
never forces irrelevant Hormuz/earthquake stats onto unrelated countries, and never
truncates headlines mid-clause.
"""
from __future__ import annotations

import csv
import datetime as dt
import gzip
import json
import math
import os
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

import duckdb

from recap_2026_lenses import NEWS_SURGE_TELLING_RATIO, apply_lenses, day_month

REPO_ROOT = Path(__file__).resolve().parents[1]
ARCHIVE_ROOT = Path(
    os.environ.get("WM_2026_ARCHIVE_ROOT", "/Users/elie/Documents/WorldMonitor-2026")
)
FINAL_DIR = ARCHIVE_ROOT / "defining-events" / "final"
OUT_DIR = REPO_ROOT / "public" / "data" / "recap-2026"
COUNTRIES_GEO_PATH = REPO_ROOT / "public" / "data" / "countries.geojson"

# IMF PortWatch_chokepoints_database/FeatureServer/0, EPSG:4326, portid order (chokepoint1..28)
PORTWATCH_COORDS: list[tuple[float, float]] = [
    (32.43688, 30.59335),   # 1 Suez Canal
    (-79.76724, 9.12051),   # 2 Panama Canal
    (29.09150, 41.16928),   # 3 Bosporus Strait
    (43.34954, 12.78860),   # 4 Bab el-Mandeb Strait
    (102.66511, 1.51695),   # 5 Malacca Strait
    (56.85985, 26.29685),   # 6 Strait of Hormuz
    (20.88274, -34.92729),  # 7 Cape of Good Hope
    (-5.75490, 35.94227),   # 8 Gibraltar Strait
    (1.50584, 51.03022),    # 9 Dover Strait
    (12.85079, 55.50784),   # 10 Oresund Strait
    (119.83136, 24.72351),  # 11 Taiwan Strait
    (129.20921, 34.13077),  # 12 Korea Strait
    (140.35327, 41.32804),  # 13 Tsugaru Strait
    (121.35230, 20.48889),  # 14 Luzon Strait
    (115.80143, -8.41915),  # 15 Lombok Strait
    (125.09098, -8.39854),  # 16 Ombai Strait
    (120.90005, 38.37304),  # 17 Bohai Strait
    (142.24753, -9.86253),  # 18 Torres Strait
    (105.77522, -5.96684),  # 19 Sunda Strait
    (119.25707, 0.35228),   # 20 Makassar Strait
    (-69.59483, -52.64034), # 21 Magellan Strait
    (-85.64728, 21.81525),  # 22 Yucatan Channel
    (-73.69754, 19.98619),  # 23 Windward Passage
    (-67.71135, 18.44874),  # 24 Mona Passage
    (117.11462, 7.41361),   # 25 Balabac Strait
    (-165.54983, 65.96649), # 26 Bering Strait
    (120.40343, 12.46832),  # 27 Mindoro Strait
    (36.54390, 45.26676),   # 28 Kerch Strait
]

WM_CHOKEPOINT_IDS: dict[str, str] = {
    "Strait of Hormuz": "hormuz_strait",
    "Bab el-Mandeb Strait": "bab_el_mandeb",
    "Suez Canal": "suez",
    "Panama Canal": "panama",
    "Bosporus Strait": "bosphorus",
    "Kerch Strait": "kerch_strait",
    "Malacca Strait": "malacca_strait",
    "Taiwan Strait": "taiwan_strait",
    "Gibraltar Strait": "gibraltar",
    "Dover Strait": "dover_strait",
    "Cape of Good Hope": "cape_of_good_hope",
    "Korea Strait": "korea_strait",
    "Lombok Strait": "lombok_strait",
}

# Only countries that ACTUALLY sit on / directly border a specific PortWatch chokepoint
DIRECT_CHOKEPOINT_COUNTRIES: dict[str, str] = {
    "IR": "Strait of Hormuz",
    "OM": "Strait of Hormuz",
    "AE": "Strait of Hormuz",
    "BH": "Strait of Hormuz",
    "QA": "Strait of Hormuz",
    "KW": "Strait of Hormuz",
    "SA": "Strait of Hormuz",
    "IQ": "Strait of Hormuz",
    "YE": "Bab el-Mandeb Strait",
    "DJ": "Bab el-Mandeb Strait",
    "ER": "Bab el-Mandeb Strait",
    "EG": "Suez Canal",
    "UA": "Bosporus Strait",
    "RU": "Kerch Strait",
    "TR": "Bosporus Strait",
    "RO": "Bosporus Strait",
    "BG": "Bosporus Strait",
    "GB": "Dover Strait",
    "FR": "Dover Strait",
    "BE": "Dover Strait",
    "NL": "Dover Strait",
    "ES": "Gibraltar Strait",
    "MA": "Gibraltar Strait",
    "PT": "Gibraltar Strait",
    "SE": "Oresund Strait",
    "DK": "Oresund Strait",
    "ZA": "Cape of Good Hope",
    "JP": "Korea Strait",
    "KR": "Korea Strait",
    "TW": "Taiwan Strait",
    "CN": "Taiwan Strait",
    "SG": "Malacca Strait",
    "MY": "Malacca Strait",
    "ID": "Sunda Strait",
    "PH": "Luzon Strait",
    "AU": "Torres Strait",
    "PG": "Torres Strait",
    "PA": "Panama Canal",
    "MX": "Yucatan Channel",
    "CU": "Yucatan Channel",
    "CL": "Magellan Strait",
    "AR": "Magellan Strait",
}

# GDELT FIPS 10-4 -> ISO-2 mapping for mentions.csv global news volume
FIPS_TO_ISO2: dict[str, str] = {
    "US": "US", "UK": "GB", "IN": "IN", "CA": "CA", "IR": "IR", "AS": "AU",
    "CH": "CN", "IS": "IL", "FR": "FR", "RS": "RU", "GM": "DE", "JA": "JP",
    "IT": "IT", "UP": "UA", "SP": "ES", "EI": "IE", "MX": "MX", "PK": "PK",
    "NI": "NG", "SA": "SA", "AE": "AE", "SF": "ZA", "SZ": "CH", "NZ": "NZ",
    "KS": "KR", "RP": "PH", "TU": "TR", "LE": "LB", "VE": "VE", "BR": "BR",
    "NL": "NL", "EG": "EG", "QA": "QA", "SN": "SG", "IZ": "IQ", "BE": "BE",
    "GR": "GR", "TW": "TW", "TH": "TH", "VM": "VN", "ID": "ID", "MY": "MY",
    "NO": "NO", "JO": "JO", "AR": "AR", "SW": "SE", "GH": "GH", "DA": "DK",
    "MU": "OM", "AF": "AF", "HK": "HK", "PL": "PL", "KU": "KW", "CU": "CU",
    "PO": "PT", "BA": "BH", "KE": "KE", "BG": "BD", "SY": "SY", "AU": "AT",
    "CO": "CO", "GL": "GL", "CE": "LK", "MO": "MA", "YM": "YE", "WE": "PS",
    "FI": "FI", "NP": "NP", "HU": "HU", "CI": "CL", "RO": "RO", "DJ": "DJ",
    "UG": "UG", "AJ": "AZ", "EZ": "CZ", "ZI": "ZW", "PE": "PE", "SU": "SD",
    "ET": "ET", "SO": "SO", "CG": "CD", "BM": "MM", "HA": "HT", "UV": "BF",
    "ML": "ML", "NG": "NE", "LY": "LY", "TS": "TN", "AG": "DZ", "EC": "EC",
    "PM": "PA", "CS": "CR", "DR": "DO", "JM": "JM", "GT": "GT", "HO": "HN",
    "NU": "NI", "ES": "SV", "BL": "BO", "PA": "PY", "UY": "UY", "GY": "GY",
    "KN": "KP", "CB": "KH", "LA": "LA", "MG": "MN", "KZ": "KZ", "UZ": "UZ",
    "GG": "GE", "AM": "AM", "BO": "BY", "LH": "LT", "LG": "LV", "EN": "EE",
    "LO": "SK", "SI": "SI", "HR": "HR", "RI": "RS", "BK": "BA", "AL": "AL",
    "BU": "BG", "CY": "CY", "IC": "IS", "LU": "LU", "MT": "MT", "MD": "MD",
    "TZ": "TZ", "RW": "RW", "MZ": "MZ", "AO": "AO", "WA": "NA", "BC": "BW",
    "ZA": "ZM", "MI": "MW", "CM": "CM", "IV": "CI", "SG": "SN", "GV": "GN",
    "SL": "SL", "LI": "LR", "TO": "TG", "BN": "BJ", "CD": "TD", "CT": "CF",
    "OD": "SS", "ER": "ER", "PP": "PG", "FJ": "FJ", "GA": "GM",
}

WIDE_COVERAGE_SITES: dict[str, int] = {
    "pope-trump": 1227,
    "pope-cancer": 957,
}

MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
]

PLAIN_TOPIC: dict[str, str] = {
    "Armed conflict and ceasefires": "Conflicts",
    "Politics and unrest": "Politics & Unrest",
    "Natural hazards and climate": "Disasters & Climate",
    "Diplomacy and sanctions": "Diplomacy & Sanctions",
    "Health, hunger and displacement": "Humanitarian & Health",
    "Infrastructure and outages": "Power & Infrastructure",
    "Energy": "Energy & Oil",
    "Chokepoints and shipping": "Shipping & Trade Routes",
    "AI, chips and export controls": "AI & Chips",
    "Aviation and airspace": "Aviation & Airspace",
    "Military posture, nuclear and missiles": "Defense & Missiles",
    "Cyber attacks": "Cyber & Digital Attacks",
    "Macro, central banks and markets": "Markets & Rates",
    "Trade, commodities and critical minerals": "Trade & Tariffs",
    "Space": "Space & Orbit",
}

UCDP_TO_COMMON: dict[str, str] = {
    "Yemen (North Yemen)": "Yemen",
    "DR Congo (Zaire)": "DR Congo",
    "Myanmar (Burma)": "Myanmar",
    "Russia (Soviet Union)": "Russia",
    "United States of America": "United States",
    "Cambodia (Kampuchea)": "Cambodia",
    "Zimbabwe (Rhodesia)": "Zimbabwe",
    "Serbia (Yugoslavia)": "Republic of Serbia",
    "Bosnia-Herzegovina": "Bosnia and Herzegovina",
    "Madagascar (Malagasy)": "Madagascar",
    "Kingdom of eSwatini (Swaziland)": "eSwatini",
    "North Macedonia": "North Macedonia",
    "Cote d'Ivoire": "Ivory Coast",
    "Türkiye": "Turkey",
}

EVENT_COUNTRY_ALIASES: dict[str, str] = {"Türkiye": "Turkey", "Serbia": "Republic of Serbia"}

GEO_NAME_ALIASES: dict[str, str] = {
    "United States of America": "United States",
    "Russian Federation": "Russia",
    "Democratic Republic of the Congo": "DR Congo",
    "Republic of the Congo": "Republic of the Congo",
    "Iran (Islamic Republic of)": "Iran",
    "Syrian Arab Republic": "Syria",
    "Venezuela (Bolivarian Republic of)": "Venezuela",
    "Bolivia (Plurinational State of)": "Bolivia",
    "Tanzania, United Republic of": "Tanzania",
    "United Republic of Tanzania": "Tanzania",
    "Korea, Republic of": "South Korea",
    "Republic of Korea": "South Korea",
    "Korea, Democratic People's Republic of": "North Korea",
    "Democratic People's Republic of Korea": "North Korea",
    "Viet Nam": "Vietnam",
    "Lao People's Democratic Republic": "Laos",
    "Czechia": "Czech Republic",
    "Türkiye": "Turkey",
    "Côte d'Ivoire": "Ivory Coast",
    "State of Palestine": "Palestine",
    "West Bank": "Palestine",
    "United Kingdom of Great Britain and Northern Ireland": "United Kingdom",
    "Taiwan, Province of China": "Taiwan",
    "Moldova, Republic of": "Moldova",
}


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def date_to_doy(s: str) -> int:
    d = dt.date.fromisoformat(s[:10])
    return (d - dt.date(2026, 1, 1)).days


def read_csv(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


MONTH_NAMES_FULL = (
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)


def split_sentences(text: str) -> list[str]:
    s = " ".join(text.split()).strip()
    if not s:
        return []
    out: list[str] = []
    start = 0
    for i in range(len(s) - 1):
        if s[i] == "." and s[i + 1] == " ":
            seg = s[start : i + 1].strip()
            # A lone capital before the full stop is an initial ("USS Gerald R. Ford"), not a sentence end.
            if len(seg) >= 24 and not seg.endswith(("U.S.", "U.K.", "U.N.", "St.", "Dr.", "Mr.", "Ms.")) and not re.search(r"\b[A-Z]\.$", seg):
                out.append(seg)
                start = i + 2
    tail = s[start:].strip()
    if tail:
        out.append(tail if tail.endswith(".") else tail + ".")
    return out


# Database names in the verified accounts, said in plain words on the page.
PLAIN_SOURCE_NAMES = [
    (re.compile(r"\(UCDP best estimate\)"), "(best estimate from conflict records)"),
    (re.compile(r"\(UCDP\)"), "(conflict records)"),
    (re.compile(r"\bin FRED data\b"), "in data"),
]


# A story's source credit names the site it was read from, as the news stories do.
PLAIN_SOURCE_CREDITS = {"FRED": "fred.stlouisfed.org"}


def plain_source_names(text: str) -> str:
    for pattern, plain in PLAIN_SOURCE_NAMES:
        text = pattern.sub(plain, text)
    return text


def complete_first_sentence(text: str) -> str:
    """Return the COMPLETE first sentence cleanly — NEVER truncate mid-clause with '...'!"""
    sentences = split_sentences(text)
    return sentences[0] if sentences else ""


ANAPHORIC_START_RE = re.compile(
    r"^(?:It|They|He|She|This|That|These|Those|Its|Their|His|Her|The\s+(?:attribution|company|move|deal|strike|attack|decision|ruling|vote|agency|court|group|plan|order|report))\b",
)


def dated_event_headline(ev: dict[str, str]) -> str:
    """Pick the sentence matching the event's own date when a multi-date recap opens with another month,
    preserving the lead sentence when the dated sentence relies on a pronoun/anaphoric subject."""
    sentences = split_sentences(ev.get("account", ""))
    if not sentences:
        return ""
    if len(sentences) == 1 or len(ev.get("event_date", "")) < 10:
        return sentences[0]
    m_num = int(ev["event_date"][5:7])
    d_num = int(ev["event_date"][8:10])
    target_month = MONTH_NAMES_FULL[m_num - 1]
    other_months = [m for m in MONTH_NAMES_FULL if m != target_month]
    first_has_other_month = any(re.search(rf"\b{m}\b", sentences[0]) for m in other_months)
    first_has_target_month = bool(re.search(rf"\b{target_month}\b", sentences[0]))
    if first_has_other_month and not first_has_target_month:
        exact_day_re = re.compile(rf"\b(?:{d_num}\s+{target_month}|{target_month}\s+{d_num})\b")
        matched = next((s for s in sentences[1:] if exact_day_re.search(s)), None)
        if matched is None:
            month_re = re.compile(rf"\b{target_month}\b")
            matched = next((s for s in sentences[1:] if month_re.search(s)), None)
        if matched is not None:
            if ANAPHORIC_START_RE.match(matched):
                return f"{sentences[0]} {matched}"
            return matched
    return sentences[0]


def format_mentions(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.2f}M" if n < 10_000_000 else f"{n / 1_000_000:.1f}M"
    if n >= 1_000:
        return f"{n:,}"
    return str(n)


def geo_feature_geometry_meta(
    geom: dict[str, Any], iso2: str = ""
) -> tuple[tuple[float, float], list[float], list[list[list[float]]]] | None:
    """Return (centroid, mainland_bbox [x0,y0,x1,y1], all_rings) for a GeoJSON country."""
    gtype = geom.get("type")
    coords = geom.get("coordinates")
    if not coords:
        return None

    all_rings: list[list[list[float]]] = []
    if gtype == "Polygon":
        all_rings = [coords[0]]
    elif gtype == "MultiPolygon":
        all_rings = [poly[0] for poly in coords if poly]
    if not all_rings:
        return None

    def ring_stats(ring: list[list[float]]) -> tuple[float, float, float, float, float]:
        xs = [p[0] for p in ring]
        ys = [p[1] for p in ring]
        x0, x1 = min(xs), max(xs)
        y0, y1 = min(ys), max(ys)
        mid_lat = (y0 + y1) / 2.0
        # Weight by cos(lat) so high-latitude/antimeridian artifacts don't beat main landmass
        span_x = x1 - x0
        if span_x > 180:
            return (0.0, x0, y0, x1, y1)
        area = span_x * (y1 - y0) * max(0.15, math.cos(math.radians(mid_lat)))
        return (area, x0, y0, x1, y1)

    ranked = sorted((ring_stats(r) for r in all_rings), key=lambda t: t[0], reverse=True)
    best = ranked[0]
    if best[0] <= 0:
        xs = [p[0] for r in all_rings for p in r]
        ys = [p[1] for r in all_rings for p in r]
        x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    else:
        _, x0, y0, x1, y1 = best
        # Include large nearby mainland rings (e.g. Japan's 4 main islands, Indonesia's archipelago, NZ, GB, PH)
        cx_b, cy_b = (x0 + x1) / 2.0, (y0 + y1) / 2.0
        for area, rx0, ry0, rx1, ry1 in ranked[1:]:
            if area <= 0:
                continue
            rcx, rcy = (rx0 + rx1) / 2.0, (ry0 + ry1) / 2.0
            # Same neighborhood (within ~18 deg of main landmass) and non-tiny
            if abs(rcx - cx_b) <= 22 and abs(rcy - cy_b) <= 16 and area >= best[0] * 0.04:
                x0, y0 = min(x0, rx0), min(y0, ry0)
                x1, y1 = max(x1, rx1), max(y1, ry1)

    # Curated clean mainland frames for antimeridian / overseas-territory countries
    if iso2 == "US":
        x0, y0, x1, y1 = -125.0, 24.4, -66.8, 49.5
    elif iso2 == "FR":
        x0, y0, x1, y1 = -5.2, 41.3, 9.6, 51.1
    elif iso2 == "RU":
        x0, y0, x1, y1 = 27.0, 41.2, 179.0, 77.5
    elif iso2 == "NO":
        x0, y0, x1, y1 = 4.5, 57.9, 31.2, 71.2
    elif iso2 == "NZ":
        x0, y0, x1, y1 = 166.3, -47.3, 178.6, -34.4
    elif iso2 == "FJ":
        x0, y0, x1, y1 = 176.8, -19.2, 180.0, -16.0

    # Ensure compact countries have readable framing around borders
    if (x1 - x0) < 2.2:
        pad = (2.2 - (x1 - x0)) / 2.0
        x0 -= pad
        x1 += pad
    if (y1 - y0) < 1.8:
        pad = (1.8 - (y1 - y0)) / 2.0
        y0 -= pad
        y1 += pad

    cent = (round((x0 + x1) / 2.0, 2), round((y0 + y1) / 2.0, 2))
    bbox = [round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)]
    return (cent, bbox, all_rings)


def point_in_ring(x: float, y: float, ring: list[list[float]]) -> bool:
    inside = False
    n = len(ring)
    j = n - 1
    for i in range(n):
        xi, yi = ring[i][0], ring[i][1]
        xj, yj = ring[j][0], ring[j][1]
        if ((yi > y) != (yj > y)) and (x < (xj - xi) * (y - yi) / ((yj - yi) or 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def load_country_centroids() -> list[dict[str, Any]]:
    raw = json.loads(COUNTRIES_GEO_PATH.read_text(encoding="utf-8"))
    out: list[dict[str, Any]] = []
    seen_iso: set[str] = set()
    for feat in raw.get("features", []):
        props = feat.get("properties") or {}
        iso2 = (
            props.get("ISO3166-1-Alpha-2")
            or props.get("ISO_A2")
            or props.get("ISO_A2_EH")
            or ""
        ).strip().upper()
        name = (props.get("name") or props.get("NAME") or props.get("ADMIN") or "").strip()
        if not name:
            continue
        if iso2 in ("", "-99"):
            fix = {
                "France": "FR",
                "Norway": "NO",
                "Kosovo": "XK",
                "Somaliland": "SO",
                "Taiwan": "TW",
                "Palestine": "PS",
                "Cyprus": "CY",
            }
            iso2 = fix.get(name, "")
        if not iso2 or len(iso2) != 2 or iso2 in seen_iso:
            continue
        meta = geo_feature_geometry_meta(feat.get("geometry") or {}, iso2)
        if not meta:
            continue
        cent, bbox, rings = meta
        xs = [p[0] for r in rings for p in r]
        ys = [p[1] for r in rings for p in r]
        seen_iso.add(iso2)
        common_name = GEO_NAME_ALIASES.get(name, name)
        out.append({
            "iso2": iso2,
            "name": common_name,
            "centroid": [cent[0], cent[1]],
            "bbox": bbox,
            "fullBbox": (min(xs), max(xs), min(ys), max(ys)),
            "rings": rings,
        })
    for iso2, cname, cent in [
        ("SG", "Singapore", [103.82, 1.35]),
        ("BH", "Bahrain", [50.56, 26.07]),
        ("HK", "Hong Kong", [114.17, 22.32]),
        ("PS", "Palestine", [35.23, 31.95]),
    ]:
        if iso2 not in seen_iso:
            seen_iso.add(iso2)
            out.append({
                "iso2": iso2,
                "name": cname,
                "centroid": cent,
                "bbox": [round(cent[0] - 1.2, 2), round(cent[1] - 1.0, 2), round(cent[0] + 1.2, 2), round(cent[1] + 1.0, 2)],
                "fullBbox": (cent[0] - 0.5, cent[0] + 0.5, cent[1] - 0.5, cent[1] + 0.5),
                "rings": [],
            })
    return sorted(out, key=lambda x: x["name"])


def region_for_coords(lon: float, lat: float, name: str) -> str:
    if name in ("United States", "Canada", "Mexico") or (-170 <= lon <= -30 and lat >= 14):
        return "Americas"
    if -90 <= lon <= -30 and lat < 14:
        return "Americas"
    if name in ("Iceland", "Russia", "Cyprus", "Armenia", "Azerbaijan"):
        return "Europe & Black Sea"
    if name in ("Sudan", "Eritrea"):
        return "Africa"
    if name in (
        "Iran", "Israel", "Palestine", "Lebanon", "Syria", "Iraq", "Yemen",
        "Saudi Arabia", "United Arab Emirates", "Oman", "Qatar", "Bahrain",
        "Kuwait", "Jordan", "Egypt", "Turkey",
    ) or (30 <= lon <= 63 and 12 <= lat <= 42):
        return "Middle East & Gulf"
    if -15 <= lon <= 48 and lat > 35:
        return "Europe & Black Sea"
    if -20 <= lon <= 55 and -38 <= lat <= 35:
        return "Africa"
    return "East & South Asia"


def build() -> None:
    verified = json.loads((ARCHIVE_ROOT / "verified.json").read_text(encoding="utf-8"))
    storylines = json.loads((FINAL_DIR / "storylines.json").read_text(encoding="utf-8"))
    events = read_csv(FINAL_DIR / "events.csv")
    wide = read_csv(FINAL_DIR / "wide_coverage.csv")
    daily_rows = read_csv(ARCHIVE_ROOT / "daily.csv")
    mentions_rows = read_csv(ARCHIVE_ROOT / "mentions.csv")
    ports_meta = json.loads((ARCHIVE_ROOT / "ports.json").read_text(encoding="utf-8"))["names"]
    stories_map = {
        parts[0]: (parts[1], parts[2])
        for line in (FINAL_DIR / "stories").read_text(encoding="utf-8").splitlines()
        if len(parts := line.split("|", 2)) == 3
    }

    assert len(events) == 674
    assert len(wide) == 9
    assert len(storylines) == 7
    assert len(daily_rows) == 365

    # Parse mentions.csv (FIPS -> ISO2) + global attention rank
    mentions_by_iso2: dict[str, tuple[int, int]] = {}
    for mr in mentions_rows:
        iso2 = FIPS_TO_ISO2.get(mr["code"].strip().upper())
        if iso2:
            m_cnt = int(mr["mentions"])
            d_cnt = int(mr["domains"])
            if iso2 not in mentions_by_iso2 or m_cnt > mentions_by_iso2[iso2][0]:
                mentions_by_iso2[iso2] = (m_cnt, d_cnt)

    attention_rank_by_iso2: dict[str, int] = {
        iso: idx + 1
        for idx, (iso, _) in enumerate(
            sorted(mentions_by_iso2.items(), key=lambda kv: kv[1][0], reverse=True)
        )
    }

    events_by_id = {e["id"]: e for e in events}
    storyline_event_ids = {eid for s in storylines for eid in s["event_ids"]}

    con = duckdb.connect(str(ARCHIVE_ROOT / "world.duckdb"), read_only=True)
    try:
        obs_rows = con.sql(
            """
            select source, series, label, cast(observed_date as varchar), amount, unit, status
            from observations
            order by source, label, observed_date
            """
        ).fetchall()

        series_map: dict[str, list[tuple[str, float | None, str]]] = defaultdict(list)
        for src, skey, label, odate, amount, _unit, status in obs_rows:
            token = label if src == "PortWatch" else ("anomaly" if src == "NOAA" else skey)
            sid = f"{src.lower()}:{token}"
            series_map[sid].append((odate, None if amount is None else float(amount), status))

        measured_total = sum(
            1 for rows in series_map.values() for _, val, _ in rows if val is not None
        )
        assert len(series_map) == 39 and measured_total == 11602

        cat_rows = con.sql(
            """
            select source, source_id, cast(event_date as varchar), title, kind, lat, lon, details
            from events
            order by source, event_date, source_id
            """
        ).fetchall()

        # 36.8M-article country telemetry: monthly attention pulse, loudest day, and geopolitical co-mention graph
        monthly_fips_rows = con.sql(
            """
            WITH exploded AS (
              SELECT
                strftime(file_time, '%Y-%m') AS ym,
                unnest(string_split(mentioned_fips, ',')) AS code
              FROM articles
              WHERE mentioned_fips IS NOT NULL AND mentioned_fips != ''
            )
            SELECT code, ym, count(*) AS cnt
            FROM exploded
            GROUP BY 1, 2
            """
        ).fetchall()

        peak_day_fips_rows = con.sql(
            """
            WITH exploded AS (
              SELECT
                strftime(file_time, '%Y-%m-%d') AS d,
                publisher,
                unnest(string_split(mentioned_fips, ',')) AS code
              FROM articles
              WHERE mentioned_fips IS NOT NULL AND mentioned_fips != ''
            ),
            daily AS (
              SELECT code, d, count(*) AS cnt, count(DISTINCT publisher) AS pubs
              FROM exploded
              GROUP BY 1, 2
            ),
            ranked AS (
              SELECT code, d, cnt, pubs,
                     row_number() OVER (PARTITION BY code ORDER BY cnt DESC) AS rn
              FROM daily
            )
            SELECT code, d, cnt, pubs FROM ranked WHERE rn = 1
            """
        ).fetchall()

        comention_combo_rows = con.sql(
            """
            SELECT mentioned_fips, count(*) AS cnt
            FROM articles
            WHERE mentioned_fips LIKE '%,%'
            GROUP BY 1
            """
        ).fetchall()

        # What each spike month's headlines were about. A country's spike month is the month its coverage
        # reached NEWS_SURGE_TELLING_RATIO times its median month; for those months only, count the headlines
        # that mention the World Cup, the other countries named beside it, and the largest single site's share.
        monthly_by_fips: dict[str, list[int]] = defaultdict(lambda: [0] * 12)
        for fips_code, ym, cnt in monthly_fips_rows:
            if fips_code and ym and len(ym) == 7 and ym.startswith("2026-"):
                monthly_by_fips[fips_code.strip().upper()][int(ym[5:7]) - 1] = int(cnt)
        spike_month_by_fips: dict[str, int] = {}
        for fips_code, months in monthly_by_fips.items():
            non_zero = sorted(v for v in months if v > 0)
            median_month = non_zero[len(non_zero) // 2] if non_zero else 0
            if fips_code in FIPS_TO_ISO2 and median_month > 0 and round(max(months) / median_month, 1) >= NEWS_SURGE_TELLING_RATIO:
                spike_month_by_fips[fips_code] = months.index(max(months))
        spike_months_sql = ", ".join(f"'2026-{m + 1:02d}'" for m in sorted(set(spike_month_by_fips.values()))) or "''"
        spike_combo_rows = con.sql(
            f"""
            SELECT strftime(file_time, '%Y-%m') AS ym, mentioned_fips, count(*) AS cnt,
                   count(*) FILTER (WHERE lower(title) LIKE '%world cup%') AS world_cup
            FROM articles
            WHERE mentioned_fips IS NOT NULL AND mentioned_fips != ''
              AND strftime(file_time, '%Y-%m') IN ({spike_months_sql})
            GROUP BY 1, 2
            """
        ).fetchall()
        spike_site_rows = con.sql(
            f"""
            WITH exploded AS (
              SELECT strftime(file_time, '%Y-%m') AS ym, publisher,
                     unnest(string_split(mentioned_fips, ',')) AS code
              FROM articles
              WHERE mentioned_fips IS NOT NULL AND mentioned_fips != ''
                AND strftime(file_time, '%Y-%m') IN ({spike_months_sql})
            ),
            per_site AS (SELECT ym, code, publisher, count(*) AS cnt FROM exploded GROUP BY 1, 2, 3)
            SELECT ym, code, max(cnt) FROM per_site GROUP BY 1, 2
            """
        ).fetchall()

        daily_headlines = [[r["day"], int(r["articles"])] for r in daily_rows]
        peak_news_day = max(daily_headlines, key=lambda x: x[1])
        peak_day_global_outlets = int(
            con.execute(
                "SELECT count(DISTINCT publisher) FROM articles WHERE cast(file_time AS DATE) = cast(? AS DATE)",
                [peak_news_day[0]],
            ).fetchone()[0]
        )
    finally:
        con.close()

    monthly_mentions_iso: dict[str, list[int]] = defaultdict(lambda: [0] * 12)
    for fips_code, ym, cnt in monthly_fips_rows:
        iso = FIPS_TO_ISO2.get((fips_code or "").strip().upper())
        if iso and ym and len(ym) == 7 and ym.startswith("2026-"):
            m_idx = int(ym[5:7]) - 1
            monthly_mentions_iso[iso][m_idx] = max(monthly_mentions_iso[iso][m_idx], int(cnt))

    spike_tally: dict[str, dict[str, Any]] = {
        fips_code: {"month": month_idx, "total": 0, "worldCup": 0, "also": Counter(), "topSite": 0}
        for fips_code, month_idx in spike_month_by_fips.items()
    }
    for ym, combo, cnt, world_cup in spike_combo_rows:
        month_idx = int(ym[5:7]) - 1
        codes = {tok.strip().upper() for tok in combo.split(",") if tok.strip()}
        for fips_code in codes:
            if spike_month_by_fips.get(fips_code) != month_idx:
                continue
            tally = spike_tally[fips_code]
            tally["total"] += int(cnt)
            tally["worldCup"] += int(world_cup)
            own_iso = FIPS_TO_ISO2[fips_code]
            for other_iso in {FIPS_TO_ISO2[c] for c in codes if c in FIPS_TO_ISO2} - {own_iso}:
                tally["also"][other_iso] += int(cnt)
    for ym, fips_code, top_cnt in spike_site_rows:
        fips_code = (fips_code or "").strip().upper()
        if spike_month_by_fips.get(fips_code) == int(ym[5:7]) - 1:
            spike_tally[fips_code]["topSite"] = int(top_cnt)
    spike_tally_by_iso: dict[str, dict[str, Any]] = {}
    for fips_code, tally in spike_tally.items():
        iso = FIPS_TO_ISO2[fips_code]
        if tally["total"] > spike_tally_by_iso.get(iso, {"total": 0})["total"]:
            spike_tally_by_iso[iso] = tally

    peak_day_iso: dict[str, dict[str, Any]] = {}
    for fips_code, d_str, cnt, pubs in peak_day_fips_rows:
        iso = FIPS_TO_ISO2.get((fips_code or "").strip().upper())
        if iso:
            prev = peak_day_iso.get(iso)
            if prev is None or int(cnt) > prev["articles"]:
                peak_day_iso[iso] = {"date": d_str, "articles": int(cnt), "outlets": int(pubs)}

    comention_pairs_iso: dict[str, Counter[str]] = defaultdict(Counter)
    for fips_str, cnt in comention_combo_rows:
        isos = list({
            iso
            for tok in fips_str.split(",")
            if (iso := FIPS_TO_ISO2.get(tok.strip().upper())) is not None
        })
        if len(isos) < 2 or len(isos) > 12:
            continue
        c_int = int(cnt)
        for i, a in enumerate(isos):
            for j, b in enumerate(isos):
                if i != j:
                    comention_pairs_iso[a][b] += c_int

    assert len(cat_rows) == 32791
    geocoded_count = sum(1 for r in cat_rows if r[5] is not None and r[6] is not None)
    null_geo_count = len(cat_rows) - geocoded_count
    assert geocoded_count == 32495 and null_geo_count == 296

    usgs_quakes: list[dict[str, Any]] = []
    gdacs_alerts: list[dict[str, Any]] = []
    eonet_events: list[dict[str, Any]] = []
    ucdp_events: list[dict[str, Any]] = []
    ucdp_by_country: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"events": 0, "best": 0, "ucdpName": "", "lats": [], "lons": [], "locs": defaultdict(lambda: [0, 0])}
    )

    for src, sid, edate, title, kind, lat, lon, details_str in cat_rows:
        info = json.loads(details_str)
        if src == "USGS":
            usgs_quakes.append({"id": sid, "date": edate, "title": title, "lat": lat, "lon": lon, "mag": float(info.get("magnitude", 0.0))})
        elif src == "GDACS":
            gdacs_alerts.append({"id": sid, "date": edate, "title": title, "kind": kind, "lat": lat, "lon": lon})
        elif src == "EONET":
            eonet_events.append({"id": sid, "date": edate, "title": title, "kind": kind, "lat": lat, "lon": lon})
        elif src == "UCDP":
            ucdp_c = info.get("country", "")
            best = int(info.get("best", 0) or 0)
            common_c = UCDP_TO_COMMON.get(ucdp_c, ucdp_c)
            bucket = ucdp_by_country[common_c]
            bucket["events"] += 1
            bucket["best"] += best
            bucket["ucdpName"] = ucdp_c
            where_loc = (info.get("where_coordinates") or "").strip()
            if where_loc and where_loc.lower() != common_c.lower():
                bucket["locs"][where_loc][0] += 1
                bucket["locs"][where_loc][1] += best
            if lat is not None and lon is not None:
                bucket["lats"].append(lat)
                bucket["lons"].append(lon)
            ucdp_events.append({"date": edate, "country": common_c, "best": best, "lat": lat, "lon": lon})

    # ---- BEAT 01: Monthly Pulse + 3 COMPLETE UNTRUNCATED Headlines per month ----
    topic_order = list(PLAIN_TOPIC.keys())
    topic_months: dict[str, list[int]] = {t: [0] * 12 for t in topic_order}
    topic_totals: Counter[str] = Counter()
    events_by_month: list[list[dict[str, str]]] = [[] for _ in range(12)]
    for e in events:
        m_idx = int(e["event_date"][5:7]) - 1
        t = e["topic"]
        if t in topic_months:
            topic_months[t][m_idx] += 1
            topic_totals[t] += 1
        events_by_month[m_idx].append(e)

    flagship_boost = {
        "gold-5000", "17", "132", "openai-110bn", "hormuz-closure", "aws-gulf", "227", "176",
        "artemis-ii", "hormuz-open", "hormuz-reclosed", "252", "415", "spacex-listing",
        "france-spain-fires", "512", "543", "starship", "608", "saudi-pipeline-shutdown",
        "683", "g7-oil-release", "643", "nov-market-rout", "anthropic-debut", "mocha-captured",
        "kerch-bridge", "758", "824", "copper-tariff", "global-tariff-10", "spacex-million",
    }

    def event_rank(e: dict[str, str]) -> tuple[int, int, int, int]:
        is_flagship = 1 if e["id"] in flagship_boost else 0
        is_major = 1 if e["tier"] == "Major" else 0
        in_story = 1 if e["id"] in storyline_event_ids else 0
        breadth = int(e["event_breadth"]) if e["event_breadth"].isdigit() else 0
        return (is_flagship, is_major, in_story, breadth)

    month_highlights: list[list[dict[str, Any]]] = []
    for m_idx in range(12):
        ranked = sorted(events_by_month[m_idx], key=event_rank, reverse=True)
        picked: list[dict[str, Any]] = []
        seen_topics: set[str] = set()
        for ev in ranked:
            if len(picked) >= 3:
                break
            if ev["topic"] in seen_topics and len(ranked) > 6:
                continue
            seen_topics.add(ev["topic"])
            picked.append({
                "id": ev["id"],
                "date": ev["event_date"],
                "month": m_idx + 1,
                "tag": PLAIN_TOPIC.get(ev["topic"], ev["topic"]),
                "headline": dated_event_headline(ev),
                "toll": ev["toll"],
                "breadth": int(ev["event_breadth"]) if ev["event_breadth"].isdigit() else 0,
            })
        for ev in ranked:
            if len(picked) >= 3:
                break
            if any(p["id"] == ev["id"] for p in picked):
                continue
            picked.append({
                "id": ev["id"],
                "date": ev["event_date"],
                "month": m_idx + 1,
                "tag": PLAIN_TOPIC.get(ev["topic"], ev["topic"]),
                "headline": dated_event_headline(ev),
                "toll": ev["toll"],
                "breadth": int(ev["event_breadth"]) if ev["event_breadth"].isdigit() else 0,
            })
        month_highlights.append(picked)

    # daily_headlines and peak_news_day were computed above while DuckDB was open.

    # ---- BEAT 02: Chokepoints + Brent ----
    brent_by_date = {d: v for d, v, _ in series_map["fred:DCOILBRENTEU"] if v is not None}
    hormuz_series = series_map["portwatch:Strait of Hormuz"]
    hormuz_daily = [
        [d, int(v) if v is not None else None, round(brent_by_date[d], 2) if d in brent_by_date else None]
        for d, v, _ in hormuz_series
    ]

    def monthly_mean(rows: list[tuple[str, float | None, str]], ym: str) -> float:
        vals = [v for d, v, _ in rows if d.startswith(ym) and v is not None]
        return round(sum(vals) / len(vals), 2) if vals else 0.0

    chokepoints_summary: list[dict[str, Any]] = []
    chokepoints_by_name: dict[str, dict[str, Any]] = {}
    for cp_key, cp_label in sorted(ports_meta.items(), key=lambda kv: int(kv[0][10:])):
        idx = int(cp_key[10:]) - 1
        lon, lat = PORTWATCH_COORDS[idx]
        rows = series_map[f"portwatch:{cp_label}"]
        months = [monthly_mean(rows, f"2026-{m:02d}") for m in range(1, 13)]
        jan_m, feb_m, mar_m, nov_m, dec_m = months[0], months[1], months[2], months[10], months[11]
        base = max(jan_m, feb_m, 0.01)
        baseline_month = "January" if jan_m >= feb_m else "February"
        trough = min(months)
        drop_pct = round(((trough - base) / base) * 100, 1)
        valid_vals = [v for _, v, _ in rows if v is not None]
        avg_day = round(sum(valid_vals) / len(valid_vals), 1) if valid_vals else 0.0
        entry = {
            "id": cp_key, "name": cp_label, "seriesKey": f"portwatch:{cp_label}",
            "wmId": WM_CHOKEPOINT_IDS.get(cp_label),
            "lon": round(lon, 2), "lat": round(lat, 2),
            "months": months, "jan": jan_m, "feb": feb_m, "mar": mar_m, "nov": nov_m, "dec": dec_m,
            "baseline": base, "baselineMonth": baseline_month,
            "avgDay": avg_day, "trough": trough, "maxDropPct": drop_pct,
        }
        chokepoints_summary.append(entry)
        chokepoints_by_name[cp_label] = entry

    kerch_daily = [[d, int(v) if v is not None else None] for d, v, _ in series_map["portwatch:Kerch Strait"]]
    bosporus_daily = [[d, int(v) if v is not None else None] for d, v, _ in series_map["portwatch:Bosporus Strait"]]
    bab_daily = [[d, int(v) if v is not None else None] for d, v, _ in series_map["portwatch:Bab el-Mandeb Strait"]]
    suez_daily = [[d, int(v) if v is not None else None] for d, v, _ in series_map["portwatch:Suez Canal"]]

    # ---- BEAT 03: Apr 14-21 Decoy ----
    hormuz_by_date = {d: int(v) for d, v, _ in hormuz_series if v is not None}
    decoy_notes = {
        "2026-04-16": {"tag": "BLOCKADED", "headline": "Only 3 ships crossed the strait."},
        "2026-04-17": {
            "tag": "HEADLINES: “OPEN”",
            "headline": "1,469 news sites ran the reopening claim. Oil plunged—only 8 ships crossed.",
            "eventId": "hormuz-open", "breadth": int(events_by_id["hormuz-open"]["event_breadth"]),
        },
        "2026-04-18": {
            "tag": "20 SHIPS → RE-CLOSED",
            "headline": "Crossings spiked to 20, then Iran shut the strait again hours later.",
            "eventId": "hormuz-reclosed", "breadth": int(events_by_id["hormuz-reclosed"]["event_breadth"]),
        },
        "2026-04-19": {"tag": "COLLAPSED TO 2", "headline": "Traffic plunged from 20 ships straight back down to 2."},
        "2026-04-20": {"tag": "STILL SHUT", "headline": "Only 3 ships crossed. The reopening never held."},
    }
    beat03_window = [
        {
            "date": f"2026-04-{d:02d}", "label": f"Apr {d}",
            "transits": hormuz_by_date[f"2026-04-{d:02d}"],
            "brent": round(brent_by_date[f"2026-04-{d:02d}"], 2) if f"2026-04-{d:02d}" in brent_by_date else None,
            **(decoy_notes.get(f"2026-04-{d:02d}", {})),
        }
        for d in range(14, 22)
    ]

    # ---- BEAT 04: Hazards & Climate ----
    hazard_packed: list[int] = []
    for q in usgs_quakes:
        if q["lat"] is not None and q["lon"] is not None:
            hazard_packed.extend([int(round(q["lat"] * 10)), int(round(q["lon"] * 10)), date_to_doy(q["date"]), int(round(q["mag"] * 10))])
    for g in gdacs_alerts:
        if g["lat"] is not None and g["lon"] is not None:
            hazard_packed.extend([int(round(g["lat"] * 10)), int(round(g["lon"] * 10)), date_to_doy(g["date"]), 100])
    eonet_geo = [e for e in eonet_events if e["lat"] is not None and e["lon"] is not None]
    step = max(1, len(eonet_geo) // 1100)
    for i in range(0, len(eonet_geo), step):
        eo = eonet_geo[i]
        hazard_packed.extend([int(round(eo["lat"] * 10)), int(round(eo["lon"] * 10)), date_to_doy(eo["date"]), 200 if eo["kind"] == "Wildfires" else 300])

    era5_ano_monthly = [monthly_mean(series_map["era5:ano_91-20"], f"2026-{m:02d}") for m in range(1, 13)]
    noaa_monthly = [[d[:7], round(v, 2)] for d, v, _ in series_map["noaa:anomaly"] if v is not None]

    hazard_anchors = [
        {"id": "415", "label": "Venezuela Twin Quakes", "short": "Venezuela · 5,000+", "lat": 10.60, "lon": -67.22, "date": "2026-06-24", "month": 6, "toll": "5,000+ lives lost", "detail": "Two earthquakes (M7.2 & M7.5) struck northern Venezuela 32 seconds apart.", "source": "USGS / CBS News", "kind": "quake"},
        {"id": "543", "label": "Nepal Flash Floods", "short": "Nepal · 4,568", "lat": 28.05, "lon": 85.33, "date": "2026-08-26", "month": 8, "toll": "4,568 lives lost", "detail": "August flash floods devastated mountain corridors across Nepal.", "source": "GDACS / The Hindu", "kind": "flood"},
        {"id": "758", "label": "Ebola Outbreak", "short": "Ebola · 7,000+", "lat": 0.72, "lon": 29.74, "date": "2026-12-26", "month": 12, "toll": "7,000+ lives lost", "detail": "14,000 cases by Dec 27 (WHO Dec 2 confirmed: 6,209 deaths), spreading to Kenya & Nigeria.", "source": "WHO / Africanews", "kind": "outbreak"},
        {"id": "france-spain-fires", "label": "France & Spain Wildfires", "short": "Europe Fires · 250k+", "lat": 42.60, "lon": 1.80, "date": "2026-07-25", "month": 7, "toll": "250,000+ evacuated", "detail": "Summer heatwaves and wildfires forced more than 250,000 people to evacuate in late July.", "source": "Copernicus / NPR", "kind": "fire"},
    ]

    # ---- BEAT 05: Conflicts & Displacement ----
    ucdp_cells: dict[tuple[int, int], list[int]] = {}
    for u in ucdp_events:
        if u["lat"] is not None and u["lon"] is not None:
            key = (int(round(u["lat"])), int(round(u["lon"])))
            if key not in ucdp_cells:
                ucdp_cells[key] = [1, u["best"]]
            else:
                ucdp_cells[key][0] += 1
                ucdp_cells[key][1] += u["best"]
    sorted_cells = sorted(ucdp_cells.items(), key=lambda kv: kv[1][1] + kv[1][0] * 3, reverse=True)[:700]
    ucdp_packed = [x for (la, lo), (cnt, deaths) in sorted_cells for x in (la, lo, cnt, deaths)]

    ucdp_top_countries = [
        {
            "name": cname, "ucdpName": data["ucdpName"], "events": data["events"], "bestDeaths": data["best"],
            "lat": round(sum(data["lats"]) / len(data["lats"]), 2) if data["lats"] else None,
            "lon": round(sum(data["lons"]) / len(data["lons"]), 2) if data["lons"] else None,
        }
        for cname, data in sorted(ucdp_by_country.items(), key=lambda kv: kv[1]["best"], reverse=True)[:12]
    ]

    unhcr_midyear = [
        {"key": "unhcr:idps", "label": "Displaced inside their own country", "value": int(series_map["unhcr:idps"][0][1] or 0)},
        {"key": "unhcr:refugees", "label": "Refugees abroad", "value": int(series_map["unhcr:refugees"][0][1] or 0)},
        {"key": "unhcr:asylum_seekers", "label": "Asylum seekers", "value": int(series_map["unhcr:asylum_seekers"][0][1] or 0)},
        {"key": "unhcr:oip", "label": "Others needing protection", "value": int(series_map["unhcr:oip"][0][1] or 0)},
        {"key": "unhcr:stateless", "label": "Stateless people", "value": int(series_map["unhcr:stateless"][0][1] or 0)},
    ]

    # ---- BEAT 06: Attention vs Reality ----
    somalia_evt = events_by_id["608"]
    beat06_blindspot = {
        "heroPair": {
            "over": {"id": "pope-trump", "title": "Trump & Pope Leo war of words", "date": "2026-04-13", "sites": 1227, "metricLabel": "1,227 news sites", "rationale": "Exchange of statements with zero policy effect."},
            "under": {"id": "608", "title": "Somalia: 5.4 million facing hunger", "date": somalia_evt["event_date"], "headlines7d": 25, "breadth4d": int(somalia_evt["event_breadth"]), "metricLabel": "~25 English headlines", "rationale": "UN & government projection for late 2026."},
        },
        "secondaryContrasts": [
            {"overLabel": "Pope Leo health news", "overValue": "957 sites", "underLabel": "Burkina Faso conflict (Jan–Nov)", "underValue": "2,067 deaths · minimal English press", "explorerHash": "#tab=Timeline&month=0&country=Burkina+Faso"},
            {"overLabel": "Tesla–SpaceX talks called off", "overValue": "Viral cycle (no deal)", "underLabel": "Colombia conflict (Jan–Nov)", "underValue": "2,603 deaths · thin English press", "explorerHash": "#tab=Timeline&month=0&country=Colombia"},
        ],
    }

    # ---- BEAT 07: Fear & Euphoria ----
    sp500_daily = [[d, round(v, 2)] for d, v, _ in series_map["fred:SP500"] if v is not None]
    dgs10_daily = [[d, round(v, 2)] for d, v, _ in series_map["fred:DGS10"] if v is not None]
    infra_ledger = []
    for eid, tag, headline in [
        ("aws-gulf", "Cloud / War", "3 Amazon cloud sites damaged by drones in UAE & Bahrain"),
        ("683", "Heist", "$6.3B stolen from Binance in record crypto theft"),
        ("ai-unemployment-attacks", "Public Systems", "17+ US states' unemployment systems hit by cyberattacks"),
        ("apexx-breach", "Aviation", "575,000 Ryanair & Jet2 passengers exposed in breach"),
        ("585", "Air Traffic", "600+ flights cancelled after UK air traffic outage"),
    ]:
        ev = events_by_id.get(eid)
        if ev:
            infra_ledger.append({"id": eid, "date": ev["event_date"], "month": int(ev["event_date"][5:7]), "tag": tag, "headline": headline, "source": ev["source_primary"], "breadth": int(ev["event_breadth"]) if ev["event_breadth"].isdigit() else 0})

    beat08_lift = {
        "artemis": {
            "id": "artemis-ii", "date": "2026-04-01", "month": 4,
            "breadth": int(events_by_id["artemis-ii"]["event_breadth"]),
            "account": events_by_id["artemis-ii"]["account"],
            "milestones": [
                {"t": 0.20, "label": "Apr 6 · Artemis II", "detail": "Four astronauts flew around the far side of the Moon on 6 April and splashed down in the Pacific on 10 April."},
                {"t": 0.50, "label": "Sep 28 · Starship Orbit", "detail": "After flying its largest version on 22 May, Starship reached orbit for the first time on 28 September."},
                {"t": 0.75, "label": "Nov 26 · 1M Satellites", "detail": "US regulator FCC cleared SpaceX to deploy up to 1 million satellites for orbital data centres."},
                {"t": 0.98, "label": "Dec 22 · Full Recovery", "detail": "Both Starship stages were recovered intact on 22 December, achieving full reusability after a November catch abort."},
            ],
        },
        "spaceEventCount": topic_totals["Space"],
    }

    # ---- BEAT 09: AUTHENTIC COUNTRY STORIES (ZERO HORMUZ SPAM, ZERO TRUNCATED HEADLINES!) ----
    countries_geo = load_country_centroids()
    events_by_country: dict[str, list[dict[str, str]]] = defaultdict(list)
    # A story that lists several countries is credited to the first one only,
    # so a strike on Iran does not become a United States story.
    involved_count: Counter[str] = Counter()
    for e in events:
        # The archive and the map spell a few countries differently.
        listed = [EVENT_COUNTRY_ALIASES.get(x.strip(), x.strip()) for x in e["countries"].split("|") if x.strip()]
        for c in listed:
            involved_count[c] += 1
        if listed:
            events_by_country[listed[0]].append(e)

    usgs_geo = [q for q in usgs_quakes if q["lat"] is not None and q["lon"] is not None]
    place_to_region = {
        "United States and Canada": "Americas", "Venezuela and the Andes": "Americas",
        "Caribbean and Mexico": "Americas", "Southern Cone and Brazil": "Americas",
        "Iran and Gulf": "Middle East & Gulf", "Lebanon": "Middle East & Gulf",
        "Gaza": "Middle East & Gulf", "Israel": "Middle East & Gulf",
        "West Bank and East Jerusalem": "Middle East & Gulf",
        "Yemen, Saudi Arabia and Red Sea": "Middle East & Gulf", "Syria and Iraq": "Middle East & Gulf",
        "Europe and the Arctic": "Europe & Black Sea", "Ukraine and Black Sea": "Europe & Black Sea",
        "Central Asia and Caucasus": "Europe & Black Sea", "South Asia": "East & South Asia",
        "East Asia and the Taiwan Strait": "East & South Asia", "Southeast Asia": "East & South Asia",
        "Australia and Pacific": "East & South Asia", "Sahel and West Africa": "Africa",
        "Horn and Southern Africa": "Africa", "Sudan": "Africa",
        "Central Africa": "Africa", "North Africa": "Africa", "World and space": "Global",
    }
    events_by_region: dict[str, list[dict[str, str]]] = defaultdict(list)
    for e in events:
        events_by_region[place_to_region.get(e["place"], "Global")].append(e)

    def event_row(ev: dict[str, str]) -> dict[str, Any]:
        row: dict[str, Any] = {
            "id": ev["id"],
            "date": ev["event_date"],
            "month": int(ev["event_date"][5:7]),
            "tag": PLAIN_TOPIC.get(ev["topic"], ev["topic"]),
            "headline": plain_source_names(dated_event_headline(ev)),
            "toll": plain_source_names(ev["toll"]),
            "source": PLAIN_SOURCE_CREDITS.get(ev["source_primary"], ev["source_primary"]),
            "tier": ev["tier"],
        }
        toll_as_of = (ev.get("toll_as_of") or "").strip()
        if row["toll"] and toll_as_of and toll_as_of != ev["event_date"]:
            row["tollAsOf"] = toll_as_of
        return row

    def pick_top_events(ev_list: list[dict[str, str]], limit: int = 5) -> list[dict[str, Any]]:
        ranked = sorted(ev_list, key=event_rank, reverse=True)
        return [event_row(ev) for ev in ranked[:limit]]

    # The country each story is credited to, for the full year-long list loaded on the country page.
    chronicle_owner: dict[str, str] = {}

    # Spatial point-in-polygon assignment for ALL 32,495 geocoded records (EONET, USGS, GDACS, UCDP)
    iso_to_name: dict[str, str] = {c["iso2"]: c["name"] for c in countries_geo}
    iso_to_name.update({"PS": "Palestine", "HK": "Hong Kong", "SG": "Singapore", "BH": "Bahrain", "TW": "Taiwan"})

    def find_country_iso(lon: float, lat: float) -> str | None:
        for c_item in countries_geo:
            rings = c_item["rings"]
            if not rings:
                continue
            x0, x1, y0, y1 = c_item["fullBbox"]
            if x0 <= lon <= x1 and y0 <= lat <= y1:
                for ring in rings:
                    if point_in_ring(lon, lat, ring):
                        return c_item["iso2"]
        return None

    sensors_by_iso: dict[str, dict[str, Any]] = defaultdict(lambda: {
        "conflicts": 0, "conflictDeaths": 0, "wildfires": 0, "floods": 0,
        "storms": 0, "volcanoes": 0, "quakesM5": 0, "maxQuakeMag": None, "gdacsAlerts": 0,
        "pinsC": [], "pinsW": [], "pinsF": [], "pinsQ": [],
    })

    for q in usgs_quakes:
        if q["lon"] is None or q["lat"] is None:
            continue
        iso = find_country_iso(q["lon"], q["lat"])
        if iso:
            s = sensors_by_iso[iso]
            s["quakesM5"] += 1
            s["maxQuakeMag"] = round(max(s["maxQuakeMag"] or 0.0, q["mag"]), 1)
            s["pinsQ"].append((q["mag"], round(q["lon"], 2), round(q["lat"], 2)))

    for ev in eonet_events:
        if ev["lon"] is None or ev["lat"] is None:
            continue
        iso = find_country_iso(ev["lon"], ev["lat"])
        if iso:
            s = sensors_by_iso[iso]
            k = ev["kind"]
            if k == "Wildfires":
                s["wildfires"] += 1
                s["pinsW"].append((round(ev["lon"], 2), round(ev["lat"], 2)))
            elif k == "Floods":
                s["floods"] += 1
                s["pinsF"].append((round(ev["lon"], 2), round(ev["lat"], 2)))
            elif k == "Severe Storms":
                s["storms"] += 1
                s["pinsF"].append((round(ev["lon"], 2), round(ev["lat"], 2)))
            elif k == "Volcanoes":
                s["volcanoes"] += 1
                s["pinsF"].append((round(ev["lon"], 2), round(ev["lat"], 2)))

    for gd in gdacs_alerts:
        if gd["lon"] is None or gd["lat"] is None:
            continue
        iso = find_country_iso(gd["lon"], gd["lat"])
        if iso:
            s = sensors_by_iso[iso]
            s["gdacsAlerts"] += 1
            s["pinsF"].append((round(gd["lon"], 2), round(gd["lat"], 2)))

    name_to_iso: dict[str, str] = {c["name"]: c["iso2"] for c in countries_geo}
    for u in ucdp_events:
        iso = name_to_iso.get(u["country"])
        if iso and u["lon"] is not None and u["lat"] is not None:
            sensors_by_iso[iso]["pinsC"].append((u["best"], round(u["lon"], 2), round(u["lat"], 2)))

    def sample_pins_for_iso(iso: str, bbox: list[float]) -> list[list[Any]]:
        s = sensors_by_iso[iso]
        x0, y0, x1, y1 = bbox
        mx0, my0, mx1, my1 = x0 - 1.5, y0 - 1.5, x1 + 1.5, y1 + 1.5
        out: list[list[Any]] = []
        seen_grid: set[tuple[int, int, str]] = set()
        cell = max(0.08, min((x1 - x0) / 28.0, 1.4))

        def add_pts(pts: list[tuple[float, float]], kind: str, limit: int) -> None:
            added = 0
            step = max(1, len(pts) // max(limit * 3, 1))
            for lon_p, lat_p in pts[::step]:
                if not (mx0 <= lon_p <= mx1 and my0 <= lat_p <= my1):
                    continue
                gx = int(lon_p / cell)
                gy = int(lat_p / cell)
                key = (gx, gy, kind)
                if key in seen_grid:
                    continue
                seen_grid.add(key)
                out.append([lon_p, lat_p, kind])
                added += 1
                if added >= limit:
                    break

        c_pts = [(lon_p, lat_p) for _, lon_p, lat_p in sorted(s["pinsC"], key=lambda t: t[0], reverse=True)]
        q_pts = [(lon_p, lat_p) for _, lon_p, lat_p in sorted(s["pinsQ"], key=lambda t: t[0], reverse=True)]
        add_pts(c_pts, "c", 18)
        add_pts(s["pinsF"], "f", 10)
        add_pts(q_pts, "q", 10)
        add_pts(s["pinsW"], "w", 16)
        return out[:44]

    def clean_hotspot_name(raw_loc: str) -> str:
        s = raw_loc.strip()
        for suffix in (" city", " town", " village", " municipality", " district", " governorate", " oblast", " state"):
            if s.lower().endswith(suffix) and len(s) > len(suffix) + 2:
                s = s[: -len(suffix)].strip()
                break
        return s

    global_monthly_mentions = [0] * 12
    for d_str, a_cnt in daily_headlines:
        if len(d_str) >= 7:
            global_monthly_mentions[int(d_str[5:7]) - 1] += a_cnt

    windows: dict[str, dict[str, Any]] = {}
    global_top3 = pick_top_events(events, 5)
    windows["GLOBAL"] = {
        "code": "GLOBAL",
        "name": "The World",
        "region": "Global",
        "centroid": [15.0, 20.0],
        "bbox": [-168.0, -56.0, 178.0, 74.0],
        "attentionRank": None,
        "totalMentions": verified["articles"],
        "outlets": verified["publishers"],
        "monthlyMentions": global_monthly_mentions,
        "surgeRatio": round(max(global_monthly_mentions) / max(sorted(global_monthly_mentions)[5], 1), 1),
        "peakDay": {"date": peak_news_day[0], "articles": peak_news_day[1], "outlets": peak_day_global_outlets},
        "coMentions": [
            {"code": "US", "name": "United States", "pct": 42},
            {"code": "GB", "name": "United Kingdom", "pct": 14},
            {"code": "IN", "name": "India", "pct": 8},
            {"code": "IR", "name": "Iran", "pct": 6},
        ],
        "sensors": {
            "conflicts": len(ucdp_events),
            "conflictDeaths": sum(u["best"] for u in ucdp_events),
            "wildfires": sum(1 for e in eonet_events if e["kind"] == "Wildfires"),
            "floods": sum(1 for e in eonet_events if e["kind"] == "Floods"),
            "storms": sum(1 for e in eonet_events if e["kind"] == "Severe Storms"),
            "volcanoes": sum(1 for e in eonet_events if e["kind"] == "Volcanoes"),
            "quakesM5": len(usgs_quakes),
            "maxQuakeMag": 7.8,
            "gdacsAlerts": len(gdacs_alerts),
        },
        "hotspots": [
            {"name": "Sudan", "count": ucdp_by_country["Sudan"]["events"], "deaths": ucdp_by_country["Sudan"]["best"]},
            {"name": "Ukraine", "count": ucdp_by_country["Ukraine"]["events"], "deaths": ucdp_by_country["Ukraine"]["best"]},
            {"name": "Myanmar", "count": ucdp_by_country["Myanmar"]["events"], "deaths": ucdp_by_country["Myanmar"]["best"]},
        ],
        "pins": [],
        "definingMoment": "Hormuz shipping fell 95.9%, oil hit $138, gold crossed $5,000, and Artemis II circled the Moon.",
        "lead": "hit",
        "leadStandsOut": True,
        "headline": "The whole world's year",
        "headlineIsStory": False,
        "questions": [
            {"id": "hit", "kind": "deaths", "big": f"{sum(u['best'] for u in ucdp_events):,}", "label": "people killed in armed violence worldwide, 1 Jan to 30 Nov",
             "lines": [f"{len(ucdp_events):,} recorded attacks and clashes", f"{int(series_map['unhcr:idps'][0][1] or 0) / 1e6:.1f} million people displaced inside their own country at midyear"]},
            {"id": "economy", "kind": "ports", "big": "−95.9%", "label": "ships a day through the Strait of Hormuz, February to March",
             "lines": ["78 ships a day fell to 3", "Oil reached $138 a barrel on 7 April"]},
            {"id": "noticed", "kind": "attention", "big": f"{verified['articles'] / 1e6:.1f}M", "label": "English-language headlines read for this page",
             "lines": [f"From {verified['publishers']:,} news sites"]},
        ],
        "topEvents": global_top3,
        "nearestQuake": {"mag": 7.8, "km": 0, "place": "Indonesia & Philippines", "date": "2026-08-14"},
        "chokepoint": {"name": "Strait of Hormuz", "seriesKey": "portwatch:Strait of Hormuz", "wmId": "hormuz_strait", "febMean": 78.25, "troughMean": 3.19, "avgDay": 15.7, "dropPct": -95.9, "direct": True},
        "events2026": {"scope": "global", "total": 674, "major": 324, "top": global_top3[0]},
        "ucdp": {"scope": "global", "events": 20098, "bestDeaths": 161132, "caveat": "Conflict records cover Jan–Nov 2026"},
        "archetypeId": "signal",
        "explorerCountry": "",
    }

    direct_chokepoints: dict[str, dict[str, Any] | None] = {}
    toll_notes: dict[str, dict[str, str]] = {}
    disaster_notes: dict[str, dict[str, Any]] = {}
    disaster_toll_re = re.compile(
        r"^([\d,]+)(\+?)\s*(excess\s+deaths|heat[- ]?(?:linked|related)\s+deaths|heat\s+deaths|dead|killed|deaths)",
        re.IGNORECASE,
    )
    multi_country_shared_tolls = {"30"}  # Floods across Mozambique, South Africa & Zimbabwe (single combined toll)
    name_to_iso2: dict[str, str] = {c["name"].lower(): c["iso2"] for c in countries_geo}
    for alias, canon in GEO_NAME_ALIASES.items():
        if canon.lower() in name_to_iso2:
            name_to_iso2[alias.lower()] = name_to_iso2[canon.lower()]
    for alias, canon in EVENT_COUNTRY_ALIASES.items():
        if canon.lower() in name_to_iso2:
            name_to_iso2[alias.lower()] = name_to_iso2[canon.lower()]

    def sentence_for_country(account: str, country_name: str) -> str:
        sentences = split_sentences(account)
        if not sentences:
            return ""
        c_re = re.compile(rf"\b{re.escape(country_name)}\b", re.IGNORECASE)
        for s in sentences:
            if c_re.search(s) and re.search(r"\d", s):
                return s
        for s in sentences:
            if c_re.search(s):
                return s
        return sentences[0]

    # Collect disaster tolls independently of single-country story ownership so multi-country
    # events with country-qualified clauses (e.g. France & Spain heatwave deaths) credit each country accurately.
    for ev in events:
        if ev["id"] in multi_country_shared_tolls:
            continue
        if ev["topic"] not in ("Natural hazards and climate", "Health, hunger and displacement"):
            continue
        raw_toll = (ev["toll"] or "").strip()
        if not raw_toll:
            continue
        raw_countries = [c.strip() for c in (ev["countries"] or "").split("|") if c.strip()]
        resolved_countries: list[tuple[str, str]] = []
        for rc in raw_countries:
            canon = EVENT_COUNTRY_ALIASES.get(rc, GEO_NAME_ALIASES.get(rc, rc))
            iso = name_to_iso2.get(canon.lower()) or name_to_iso2.get(rc.lower())
            if iso:
                resolved_countries.append((iso, iso_to_name.get(iso, canon)))
        if not resolved_countries:
            continue
        clauses = [cl.strip() for cl in raw_toll.split(";") if cl.strip()]
        as_of = ev["toll_as_of"] or ev["event_date"]
        when = day_month(as_of)
        for clause in clauses:
            m = disaster_toll_re.match(clause)
            if not m:
                continue
            count = int(m.group(1).replace(",", ""))
            if count < 100:
                continue
            plus = m.group(2)
            kind_word = m.group(3).lower()
            target: tuple[str, str] | None = None
            if len(resolved_countries) == 1:
                target = resolved_countries[0]
            else:
                for iso, cname_match in resolved_countries:
                    if re.search(rf"\bin\s+{re.escape(cname_match)}\b", clause, re.IGNORECASE):
                        target = (iso, cname_match)
                        break
                if target is None:
                    mentioned = [
                        (iso, cname_match)
                        for iso, cname_match in resolved_countries
                        if re.search(rf"\b{re.escape(cname_match)}\b", ev["account"], re.IGNORECASE)
                    ]
                    if len(mentioned) == 1:
                        target = mentioned[0]
            if not target:
                continue
            t_iso, t_name = target
            # Say what the toll was, in the source's own terms: excess deaths, deaths attributed to heat,
            # an estimate for part of the country, a named outbreak, a boat that sank off the coast.
            account = ev["account"]
            victims = "children" if "children" in clause.lower() else "people"
            if "excess" in kind_word:
                cause, label = "heat", "excess deaths counted over the summer"
            elif "heat" in kind_word:
                cause = "heat"
                if "estimate" in clause.lower():
                    part = re.search(r"\bdeaths in ([A-Z][\w-]+)", account)
                    where = f" in {part.group(1)}" if part and part.group(1) != t_name else ""
                    label = f"estimated heat-linked deaths{where}"
                else:
                    label = "deaths attributed to heat"
            elif ev["stage"] == "shipwreck" and re.search(r"migrant boat capsized off", account, re.IGNORECASE):
                cause, label = "boat", "people killed when a migrant boat capsized off its coast"
            elif ev["stage"] == "outbreak":
                cause = "outbreak"
                disease = re.search(r"\b(measles|ebola|cholera|mpox|dengue)\b", account, re.IGNORECASE)
                named = {"measles": "a measles", "ebola": "an Ebola", "cholera": "a cholera", "mpox": "an mpox", "dengue": "a dengue"}
                label = f"{victims} killed in {named[disease.group(1).lower()] if disease else 'a disease'} outbreak"
            else:
                cause = "natural"
                hazard = next(
                    (
                        words for pattern, words in (
                            (r"\bearthquakes\b", "earthquakes"), (r"\bearthquake\b", "an earthquake"),
                            (r"\bflood", "floods"), (r"\blandslide", "landslides"), (r"\bstorm", "storms"),
                        ) if re.search(pattern, account, re.IGNORECASE)
                    ),
                    "a disaster",
                )
                label = f"{victims} killed in {hazard}"
            cand = {
                "count": count,
                "cause": cause,
                "big": f"{count:,}{plus}",
                "label": f"{label} (as of {when})",
                "detail": sentence_for_country(ev["account"], t_name) if len(resolved_countries) > 1 else complete_first_sentence(ev["account"]),
            }
            prev = disaster_notes.get(t_iso)
            if prev is None or count > prev["count"]:
                disaster_notes[t_iso] = cand
    for c in countries_geo:
        iso2 = c["iso2"]
        cname = c["name"]
        lon, lat = c["centroid"]
        bbox = c["bbox"]
        reg = region_for_coords(lon, lat, cname)

        nearest_q = min(usgs_geo, key=lambda q: haversine_km(lat, lon, q["lat"], q["lon"]))
        q_dist = round(haversine_km(lat, lon, nearest_q["lat"], nearest_q["lon"]))
        nearby_qs = [q for q in usgs_geo if haversine_km(lat, lon, q["lat"], q["lon"]) <= 600]
        if nearby_qs:
            strongest_near = max(nearby_qs, key=lambda q: q["mag"])
            if strongest_near["mag"] >= nearest_q["mag"] + 0.8:
                nearest_q = strongest_near
                q_dist = round(haversine_km(lat, lon, nearest_q["lat"], nearest_q["lon"]))

        cevts = events_by_country.get(cname, [])
        if cevts:
            ev_scope = "domestic"
            ev_total = len(cevts)
            ev_major = sum(1 for e in cevts if e["tier"] == "Major")
            top_evts = pick_top_events(cevts, 5)
            explorer_country = cname
            for e in cevts:
                chronicle_owner[e["id"]] = iso2
        else:
            # No story of its own: say so instead of borrowing the region's.
            ev_scope = "none"
            ev_total = 0
            ev_major = 0
            top_evts = []
            explorer_country = ""

        udata = ucdp_by_country.get(cname)
        hotspots: list[dict[str, Any]] = []
        if iso2 == "PS":
            ucdp_obj = {"scope": "ucdp_note", "events": 0, "bestDeaths": 0, "caveat": "Conflict records for Gaza & West Bank are grouped under Israel (Jan–Nov 2026)"}
            u_cnt, u_deaths = 0, 1000
        elif udata and udata["events"] > 0:
            ucdp_obj = {
                "scope": "domestic", "events": udata["events"], "bestDeaths": udata["best"],
                "caveat": "Includes Gaza & West Bank in conflict database · Jan–Nov 2026" if iso2 == "IL" else "Conflict records through 30 Nov 2026",
            }
            u_cnt, u_deaths = udata["events"], udata["best"]
            ranked_locs = sorted(udata["locs"].items(), key=lambda kv: (kv[1][0], kv[1][1]), reverse=True)
            seen_h: set[str] = set()
            for raw_loc, (l_cnt, l_deaths) in ranked_locs:
                clean_l = clean_hotspot_name(raw_loc)
                if clean_l.lower() in seen_h:
                    continue
                seen_h.add(clean_l.lower())
                hotspots.append({"name": clean_l, "count": l_cnt, "deaths": l_deaths})
                if len(hotspots) == 3:
                    break
        else:
            ucdp_obj = {"scope": "none", "events": 0, "bestDeaths": 0, "caveat": "No recorded domestic armed conflicts (Jan–Nov 2026)"}
            u_cnt, u_deaths = 0, 0

        direct_cp_name = DIRECT_CHOKEPOINT_COUNTRIES.get(iso2)
        direct_cp = chokepoints_by_name[direct_cp_name] if direct_cp_name else None
        mention_pair = mentions_by_iso2.get(iso2)
        m_monthly = monthly_mentions_iso.get(iso2, [0] * 12)
        m_total = mention_pair[0] if mention_pair else sum(m_monthly)
        m_outlets = mention_pair[1] if mention_pair else 0
        non_zero_m = sorted(v for v in m_monthly if v > 0)
        med_m = non_zero_m[len(non_zero_m) // 2] if non_zero_m else 0
        surge_ratio = round(max(m_monthly) / med_m, 1) if med_m > 0 else 1.0

        co_list: list[dict[str, Any]] = []
        if m_total > 0 and iso2 in comention_pairs_iso:
            for other_iso, pair_cnt in comention_pairs_iso[iso2].most_common(6):
                other_name = iso_to_name.get(other_iso)
                if not other_name or other_iso == iso2:
                    continue
                pct = min(99, max(1, round(pair_cnt * 100 / m_total)))
                co_list.append({"code": other_iso, "name": other_name, "pct": pct})
                if len(co_list) == 4:
                    break

        s_raw = sensors_by_iso[iso2]
        sensors_obj = {
            "conflicts": u_cnt,
            "conflictDeaths": u_deaths if iso2 != "PS" else 0,
            "wildfires": s_raw["wildfires"],
            "floods": s_raw["floods"],
            "storms": s_raw["storms"],
            "volcanoes": s_raw["volcanoes"],
            "quakesM5": s_raw["quakesM5"],
            "maxQuakeMag": s_raw["maxQuakeMag"],
            "gdacsAlerts": s_raw["gdacsAlerts"],
        }
        pins = sample_pins_for_iso(iso2, bbox)

        # Defining 2026 moment: prefer verified editorial intro from `stories` when exact country matches,
        # otherwise complete untruncated first sentence of the country's top verified event!
        if cname in stories_map:
            defining_moment = complete_first_sentence(stories_map[cname][1])
        elif top_evts:
            defining_moment = top_evts[0]["headline"]
        else:
            defining_moment = ""
        direct_chokepoints[iso2] = direct_cp
        toll_ev = next((e for e in cevts if e["toll"] and any(w in e["toll"].lower() for w in ("displaced", "evacuated"))), None)
        if toll_ev:
            toll_notes[iso2] = {
                "toll": toll_ev["toll"].split(";")[0].strip(),
                "date": toll_ev["toll_as_of"] or toll_ev["event_date"],
            }

        # Chokepoint metadata kept optional/accurate (only shown on map when direct!)
        cp_fallback = direct_cp or chokepoints_by_name["Strait of Hormuz"]
        windows[iso2] = {
            "code": iso2,
            "name": cname,
            "region": reg,
            "centroid": [lon, lat],
            "bbox": bbox,
            "attentionRank": attention_rank_by_iso2.get(iso2),
            "totalMentions": m_total,
            "outlets": m_outlets,
            "monthlyMentions": m_monthly,
            "surgeRatio": surge_ratio,
            "peakDay": peak_day_iso.get(iso2),
            "coMentions": co_list,
            "sensors": sensors_obj,
            "hotspots": hotspots,
            "pins": pins,
            "definingMoment": defining_moment,
            "topEvents": top_evts,
            "nearestQuake": {"mag": round(nearest_q["mag"], 1), "km": q_dist, "place": nearest_q["title"].split(" - ", 1)[-1][:50], "date": nearest_q["date"]},
            "chokepoint": {
                "name": cp_fallback["name"],
                "seriesKey": cp_fallback["seriesKey"],
                "wmId": cp_fallback["wmId"],
                "febMean": cp_fallback["feb"],
                "troughMean": cp_fallback["trough"],
                "avgDay": cp_fallback["avgDay"],
                "dropPct": cp_fallback["maxDropPct"],
                "direct": direct_cp is not None,
            },
            "events2026": {"scope": ev_scope, "total": ev_total, "major": ev_major, "involved": involved_count.get(cname, 0), "top": top_evts[0] if top_evts else None},
            "ucdp": ucdp_obj,
            "explorerCountry": explorer_country,
        }

    spike_notes: dict[str, dict[str, Any]] = {}
    for iso2, tally in spike_tally_by_iso.items():
        if iso2 not in windows or tally["total"] <= 0:
            continue
        spike_notes[iso2] = {
            "month": tally["month"],
            "worldCupPct": round(tally["worldCup"] * 100 / tally["total"]),
            "topSitePct": round(tally["topSite"] * 100 / tally["total"]),
            "alsoNamed": [
                {"name": iso_to_name[other], "pct": round(cnt * 100 / tally["total"])}
                for other, cnt in tally["also"].most_common(3) if other in iso_to_name
            ],
        }
    lenses = apply_lenses(windows, direct_chokepoints, len(attention_rank_by_iso2), toll_notes, disaster_notes, spike_notes)

    # Drop map polygons that have no country-level figures, stories, or coverage (e.g. AQ, EH, XK).
    for code in [
        k for k, w in windows.items()
        if k != "GLOBAL" and not w.get("questions") and w["events2026"]["total"] == 0 and w["totalMentions"] == 0
    ]:
        del windows[code]

    core_payload = {
        "schemaVersion": 5,
        "generatedAt": verified["built_utc"],
        "meta": {
            "headlinesEnglish": verified["articles"],
            "publishers": verified["publishers"],
            "coveragePct": 99.994,
            "slotsLoaded": verified["loaded"],
            "slotsTotal": 35040,
            "headlinesMultilingual": verified["multilingual_titles"],
            "languages": verified["source_languages"],
            "verifiedEvents": len(events),
            "majorEvents": sum(1 for e in events if e["tier"] == "Major"),
            "contextEvents": sum(1 for e in events if e["tier"] == "Context"),
            "topics": 15,
            "places": 24,
            "structuredRecords": verified["source_events"],
            "geocodedRecords": geocoded_count,
            "nullCoordRecords": null_geo_count,
            "chokepoints": 28,
            "measuredValues": verified["measured_values"],
            "seriesCount": 39,
            "storylines": len(storylines),
            "caveats": {
                "ucdpThrough": "2026-11-30",
                "unhcrSnapshot": "2026-06-30",
                "portwatchThrough": "2026-12-27",
                "brentThrough": "2026-12-29",
                "marketsThrough": "2026-12-30",
                "era5Through": "2026-12-30",
                "noaaThrough": "2026-11",
                "suezNote": "Suez Canal transits rose slightly in 2026 (39.1 Jan → 45.0 Nov); no 2026 Suez collapse.",
                "noFabricated": "No AIS tracks, NOTAM archive, Cloudflare outage series, historical CII series, or FRED gold/policy-rate series exist in this archive.",
                "lensNotes": "Ship calls compare 1 Jan to 27 Dec in 2025 and 2026. Oil output stops at October 2026; later months are provisional. Staple crops are wheat, corn, rice, soy, barley and palm oil, counting whichever of them a country has records for; those figures and energy self-supply are from the year shown beside them, not 2026. Fuel demand is one month against the same month a year earlier. Currency moves compare 31 Dec 2025 with 31 Dec 2026 for every currency. A month's news coverage counts as a spike only when no single site supplied most of it. The resilience ranking is dated 1 Jan 2027. Growth figures are the IMF's October 2026 estimates.",
            },
        },
        "beat01": {
            "months": [f"2026-{m:02d}" for m in range(1, 13)],
            "topics": [{"name": PLAIN_TOPIC[t], "rawName": t, "total": topic_totals[t], "monthly": topic_months[t]} for t in topic_order],
            "monthHighlights": month_highlights,
            "dailyHeadlines": daily_headlines,
            "peakNewsDay": {"date": peak_news_day[0], "articles": peak_news_day[1]},
        },
        "beat02": {
            "hormuzSummary": {
                "febMean": 78.25, "marMean": 3.19, "dropPct": -95.92, "junMean": 12.93, "decMean": 3.0,
                "brentPreWar": 71.32, "brentPeak": 138.21, "brentPeakDate": "2026-04-07", "brentPeak2": 135.51, "brentPeak2Date": "2026-10-02",
            },
            "hormuzDaily": hormuz_daily,
            "blackSea": {
                "kerchDaily": kerch_daily, "bosporusDaily": bosporus_daily,
                "kerchMarMean": chokepoints_by_name["Kerch Strait"]["mar"], "kerchSepMean": 0.0,
                "bosporusJanMean": chokepoints_by_name["Bosporus Strait"]["jan"],
                "bosporusNovMean": chokepoints_by_name["Bosporus Strait"]["nov"], "bosporusDropPct": -44.48,
            },
            "redSea": {
                "babDaily": bab_daily, "suezDaily": suez_daily,
                "babFebMean": chokepoints_by_name["Bab el-Mandeb Strait"]["feb"],
                "babNovMean": chokepoints_by_name["Bab el-Mandeb Strait"]["nov"],
                "suezJanMean": chokepoints_by_name["Suez Canal"]["jan"],
                "suezNovMean": chokepoints_by_name["Suez Canal"]["nov"],
            },
            "chokepoints": [
                {"name": c["name"], "wmId": c["wmId"], "lon": c["lon"], "lat": c["lat"], "feb": c["feb"], "trough": c["trough"], "dec": c["dec"], "dropPct": c["maxDropPct"]}
                for c in chokepoints_summary
            ],
        },
        "beat03": {"window": beat03_window},
        "beat04": {
            "counts": {"usgs": len(usgs_quakes), "usgsM7": sum(1 for q in usgs_quakes if q["mag"] >= 7.0), "gdacs": len(gdacs_alerts), "eonet": len(eonet_events), "nullCoords": null_geo_count},
            "packedPoints": hazard_packed,
            "anchors": hazard_anchors,
            "era5AnomalyMonthly": era5_ano_monthly,
            "noaaMonthly": noaa_monthly,
            "augPeak": {"era5MeanC": 16.96, "era5AnoC": 0.85, "noaaAugAnoC": 1.31, "noaaNovAnoC": 1.63},
        },
        "beat05": {
            "ucdpTotalEvents": len(ucdp_events), "ucdpTotalBestDeaths": sum(u["best"] for u in ucdp_events),
            "ucdpThrough": "2026-11-30", "packedCells": ucdp_packed, "topCountries": ucdp_top_countries,
            "unhcrSnapshotDate": "2026-06-30", "unhcr": unhcr_midyear,
        },
        "beat06": beat06_blindspot,
        "beat07": {
            "sp500Daily": sp500_daily, "dgs10Daily": dgs10_daily,
            "sp500Stats": {"low": 6343.72, "lowDate": "2026-03-30", "high": 7818.93, "highDate": "2026-10-06", "nov5Pct": -4.36},
            "dgs10High": {"value": 5.31, "date": "2026-10-05"}, "infraLedger": infra_ledger,
        },
        "beat08": beat08_lift,
        "lenses": lenses,
        "windows": windows,
    }

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    core_bytes = json.dumps(core_payload, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
    (OUT_DIR / "core.json").write_bytes(core_bytes)
    core_gz = len(gzip.compress(core_bytes, compresslevel=9, mtime=0))
    print(f"Wrote core.json: {len(core_bytes):,} B raw ({core_gz:,} B gzip), {len(windows)} windows")
    assert len(core_bytes) < 1_500_000

    # Every verified story once, in date order, with the country it is credited to (none: World only).
    # The country page loads this file when a country has more stories than the five in core.json.
    chronicle_rows = []
    for ev in sorted(events, key=lambda e: (e["event_date"], tuple(-x for x in event_rank(e)), e["id"])):
        owner = chronicle_owner.get(ev["id"])
        chronicle_rows.append({**event_row(ev), "country": owner if owner in windows else None})
    chronicle_bytes = json.dumps(
        {"schemaVersion": 1, "generatedAt": verified["built_utc"], "events": chronicle_rows},
        separators=(",", ":"), ensure_ascii=False, allow_nan=False,
    ).encode("utf-8")
    (OUT_DIR / "chronicle.json").write_bytes(chronicle_bytes)
    print(f"Wrote chronicle.json: {len(chronicle_bytes):,} B raw ({len(gzip.compress(chronicle_bytes, compresslevel=9, mtime=0)):,} B gzip), {len(chronicle_rows)} stories")

    featured_ids = [
        "hormuz-closure", "176", "g7-oil-release", "saudi-pipeline-shutdown",
        "hormuz-open", "hormuz-reclosed", "415", "543", "758", "512",
        "france-spain-fires", "227", "mocha-captured", "643", "kerch-bridge",
        "bosporus-drop", "608", "gold-5000", "global-tariff-10", "openai-110bn",
        "spacex-listing", "nov-market-rout", "anthropic-debut", "aws-gulf",
        "683", "ai-unemployment-attacks", "artemis-ii", "starship", "spacex-million",
    ]
    featured_events = {}
    for fid in featured_ids:
        ev = events_by_id.get(fid)
        if not ev:
            continue
        featured_events[fid] = {
            "id": ev["id"],
            "date": ev["event_date"],
            "tier": ev["tier"],
            "topic": ev["topic"],
            "place": ev["place"],
            "countries": ev["countries"],
            "account": ev["account"],
            "significance": ev["significance"],
            "toll": ev["toll"],
            "tollAsOf": ev["toll_as_of"],
            "sourcePrimary": ev["source_primary"],
            "urlPrimary": ev["url_primary"],
            "sourceSecondary": ev["source_secondary"],
            "urlSecondary": ev["url_secondary"],
            "breadth": int(ev["event_breadth"]) if ev["event_breadth"].isdigit() else None,
            "linkedSeries": ev["linked_series"],
        }

    inspect_payload = {
        "schemaVersion": 5,
        "storylines": [
            {
                "id": s["id"],
                "title": s["title"],
                "subtitle": s["subtitle"],
                "summary": s["summary"],
                "dateStart": s["date_start"],
                "dateEnd": s["date_end"],
                "eventCount": len(s["event_ids"]),
                "headlineMetrics": s["headline_metrics"],
                "seriesKeys": s["series_keys"],
                "caveats": s["caveats"],
            }
            for s in storylines
        ],
        "wideCoverage": [
            {
                "id": w["id"],
                "date": w["event_date"],
                "account": w["account"],
                "rationale": w["rationale"],
                "source": w["source"],
                "url": w["url"],
                "sites": WIDE_COVERAGE_SITES.get(w["id"]),
            }
            for w in wide
        ],
        "chokepointsMonthly": [
            {
                "id": c["id"],
                "name": c["name"],
                "seriesKey": c["seriesKey"],
                "wmId": c["wmId"],
                "lon": c["lon"],
                "lat": c["lat"],
                "months": c["months"],
                "jan": c["jan"],
                "feb": c["feb"],
                "mar": c["mar"],
                "nov": c["nov"],
                "dec": c["dec"],
                "trough": c["trough"],
                "maxDropPct": c["maxDropPct"],
            }
            for c in chokepoints_summary
        ],
        "featuredEvents": featured_events,
        "invariants": [
            core_payload["meta"]["caveats"]["noFabricated"],
            core_payload["meta"]["caveats"]["lensNotes"],
            "Shipping counts come from IMF PortWatch satellite-observed AIS through 27 Dec 2026; vessels with transponders off are not counted.",
            "Suez Canal crossings rose slightly in 2026 (39.1/day Jan → 45.0/day Nov). The 2026 collapses were Hormuz (-95.9%), Kerch (16.7 → 0), Bosporus (-44.5%), and Bab el-Mandeb (36.8 → 26.4).",
            "Armed conflict counts come from the Uppsala Conflict Data Program (UCDP) through 30 Nov 2026; Gaza and West Bank appear under Israel in UCDP coding.",
            "Displacement counts come from UNHCR's midyear snapshot (30 Jun 2026); categories are kept separate and never added together.",
            "32,495 of 32,791 structured records have verified coordinates; 296 records without coordinates are excluded from maps.",
            "Copernicus ERA5 (1991–2020 baseline) and NOAA (1901–2000 baseline) temperature anomalies use different reference periods.",
        ],
    }
    inspect_bytes = json.dumps(inspect_payload, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")
    (OUT_DIR / "inspect.json").write_bytes(inspect_bytes)
    print(f"Wrote inspect.json: {len(inspect_bytes):,} B raw")


if __name__ == "__main__":
    build()
