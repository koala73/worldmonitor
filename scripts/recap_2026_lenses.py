"""
Five questions per country for WorldMonitor Recap 2026, plus the "built to cope"
scatter. Reads two committed inputs only (no network, no Redis):

- scripts/data/recap-2026-lenses-snapshot.json, written by
  scripts/snapshot-recap-2026-lenses.mjs
- docs/snapshots/resilience-ranking-2027-01-01.json

Every answer is one measured figure with its period. A question with no
honest answer for a country is left out; nothing is padded with zeros.
"""
from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
LENS_SNAPSHOT_PATH = REPO_ROOT / "scripts" / "data" / "recap-2026-lenses-snapshot.json"
RESILIENCE_PATH = REPO_ROOT / "docs" / "snapshots" / "resilience-ranking-2027-01-01.json"
RESILIENCE_AS_OF = "1 Jan 2027"

MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
MONTHS_SHORT = [m[:3] for m in MONTHS]

# Ports need this many calls in 2025 before a year-on-year change means anything.
PORT_CALLS_FLOOR = 300
# A currency, oil or self-supply figure has to clear these to count as telling.
# Most currencies fell against the dollar in 2026, so a fall only counts
# when it is this many points beyond the median move.
FX_TELLING_PCT = 8.0
OIL_TELLING_PCT = 25.0
OIL_LINE_PCT = 10.0
FUEL_LINE_PCT = 10.0
FUEL_EARLIEST_MONTH = "2026-09"
OIL_PROVISIONAL_FROM = "2026-11"
SELF_SUPPLY_LOW = 0.4
SELF_SUPPLY_HIGH = 1.5
CONFLICT_DEATHS_FLOOR = 25
CONFLICT_DEATHS_ALWAYS_LEADS = 1000
# Conflict deaths take the lead outright from this many; below it they compete with the other figures.
CONFLICT_DEATHS_FORCE_LEAD = 500
# A strait counts as closed when its worst month carried a tenth or less of its usual ships.
CHOKEPOINT_CLOSED_PCT = -90.0
QUAKE_TELLING_MAG = 6.5
HAZARD_TELLING_TAIL = 0.25
HAZARD_MIN_COUNT = {"wildfires": 50, "floodsStorms": 6, "quakesM5": 5}
WILDFIRE_BEATS_SMALL_FLOOD = 150
IMF_FAST_GROWTH_PCT = 6.0
IMF_SHRINK_PCT = -0.5
IMF_HIGH_INFLATION_PCT = 10.0
NEWS_SURGE_TELLING_RATIO = 3.0
# What a spike month's headlines were about: shares of that month's headlines, in percent.
SPIKE_WORLD_CUP_LINE_PCT = 25
SPIKE_WORLD_CUP_HEADLINE_PCT = 50
SPIKE_ALSO_NAMED_PCT = 50
# One site supplying this share of a month's headlines is that site's output, not a spike in world coverage.
SPIKE_SINGLE_SITE_PCT = 50
RESILIENCE_HEADLINE_RANK = 20
INSTABILITY_VERSION = "v14"
INSTABILITY_TELLING_SCORE = 50

# Lower is stronger. Harm to people outranks money; ordinary sensor counts compete fairly with economy.
# Self-supply figures are two or three years old, so they never lead a page
# about 2026; they sit beside the 2026 figures.
LEAD_WEIGHT = {"hit": 0.5, "economy": 1.0, "noticed": 2.0}
SENSOR_HIT_KINDS = {"wildfires", "floodsStorms", "quakesM5"}
SENSOR_HIT_WEIGHT = 1.2
QUESTION_ORDER = ["hit", "economy", "depend", "noticed"]
STAPLES = "wheat, corn, rice, soy, barley and palm oil"


def minus(text: str) -> str:
    return text.replace("-", "−")


def pct_text(value: float, digits: int = 1) -> str:
    return minus(f"{value:+.{digits}f}%")


def ordinal(n: int) -> str:
    if 10 <= n % 100 <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def nth(n: int, adjective: str) -> str:
    """'largest' for 1, '2nd-largest' after that."""
    return adjective if n == 1 else f"{ordinal(n)}-{adjective}"


def short_date(iso: str) -> str:
    y, m, d = iso[:10].split("-")
    return f"{int(d)} {MONTHS_SHORT[int(m) - 1]} {y}"


def day_month(iso: str) -> str:
    _, m, d = iso[:10].split("-")
    return f"{int(d)} {MONTHS_SHORT[int(m) - 1]}"


def barrels(kbd: float) -> str:
    return f"{kbd / 1000:.1f} million barrels a day" if kbd >= 1000 else f"{kbd:,.0f} thousand barrels a day"


def ratio_text(r: float) -> str:
    return f"{r:.1f}×" if r >= 1 else f"{round(r * 100)}%"


def percentile(sorted_values: list[float], q: float) -> float:
    if not sorted_values:
        return 0.0
    pos = q * (len(sorted_values) - 1)
    lo = int(math.floor(pos))
    hi = min(lo + 1, len(sorted_values) - 1)
    return sorted_values[lo] + (sorted_values[hi] - sorted_values[lo]) * (pos - lo)


def load_lens_inputs() -> dict[str, Any]:
    snapshot = json.loads(LENS_SNAPSHOT_PATH.read_text(encoding="utf-8"))
    resilience = json.loads(RESILIENCE_PATH.read_text(encoding="utf-8"))
    snapshot["resilience"] = {
        item["countryCode"]: {"rank": item["rank"], "score": item["overallScore"]}
        for item in resilience["items"]
        if item.get("rank") and item.get("countryCode")
    }
    return snapshot


# ---------------------------------------------------------------- economy ----

def competition_ranks(values: dict[str, float], reverse: bool = False) -> dict[str, int]:
    """Standard competition ranking (1, 1, 3) so tied measurements always share the same rank."""
    ordered = sorted(values.items(), key=lambda kv: kv[1], reverse=reverse)
    ranks: dict[str, int] = {}
    prev_val: float | None = None
    prev_rank = 0
    for idx, (iso2, val) in enumerate(ordered):
        if prev_val is None or val != prev_val:
            prev_rank = idx + 1
            prev_val = val
        ranks[iso2] = prev_rank
    return ranks


def port_table(snapshot: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], float]:
    """Per-country change in port calls, and the size of an ordinary year's swing."""
    table: dict[str, dict[str, Any]] = {}
    placebo: list[float] = []
    for iso2, years in snapshot["ports"]["countries"].items():
        y24, y25, y26 = sum(years["2024"]), sum(years["2025"]), sum(years["2026"])
        if y24 >= PORT_CALLS_FLOOR and y25 > 0:
            placebo.append(abs((y25 - y24) / y24 * 100))
        if y25 >= PORT_CALLS_FLOOR:
            table[iso2] = {
                "pct": round((y26 - y25) / y25 * 100, 1), "y25": round(y25), "y26": round(y26),
                "m25": [round(v) for v in years["2025"]], "m26": [round(v) for v in years["2026"]],
            }
    band = round(percentile(sorted(placebo), 0.9), 1)
    pct_values = {iso2: row["pct"] for iso2, row in table.items()}
    fall_ranks = competition_ranks(pct_values, reverse=False)
    rise_ranks = competition_ranks(pct_values, reverse=True)
    for iso2, row in table.items():
        row["fallRank"] = fall_ranks[iso2]
        row["riseRank"] = rise_ranks[iso2]
    return table, band


PEGGED_CURRENCIES = {"AED", "BHD", "BND", "DJF", "ERN", "HKD", "JOD", "OMR", "PAB", "QAR", "SAR"}


def oil_table(snapshot: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Largest same-month change in 2026 oil output vs 2025, using confirmed calendar-year months only."""
    oil = snapshot["oil"]
    start_year, start_month = (int(x) for x in oil["startMonth"].split("-"))
    py, pm = (int(x) for x in (oil.get("provisionalFrom") or OIL_PROVISIONAL_FROM).split("-"))
    prov_ym = (py, pm)
    table: dict[str, dict[str, Any]] = {}
    for iso2, kbd in oil["countries"].items():
        by_ym: dict[tuple[int, int], float] = {}
        for idx, val in enumerate(kbd):
            if val is None:
                continue
            abs_m = (start_year * 12 + (start_month - 1)) + idx
            y, m = divmod(abs_m, 12)
            m += 1
            if (y, m) < prov_ym:
                by_ym[(y, m)] = float(val)
        best = None
        for m in range(1, 13):
            now = by_ym.get((2026, m))
            before = by_ym.get((2025, m))
            if now is None or before is None or before <= 0:
                continue
            change = (now - before) / before * 100
            if best is None or abs(change) > abs(best["pct"]):
                best = {"pct": round(change, 1), "month": m - 1, "now": round(now), "before": round(before)}
        if best:
            months_2026 = sorted(m for (y, m) in by_ym if y == 2026)
            if not months_2026:
                continue
            latest_m = months_2026[-1]
            best["latest"] = round(by_ym[(2026, latest_m)])
            best["latestMonth"] = latest_m - 1
            best["m25"] = [round(by_ym[(2025, m)]) if (2025, m) in by_ym else None for m in range(1, 13)]
            best["m26"] = [round(by_ym[(2026, m)]) if (2026, m) in by_ym else None for m in range(1, latest_m + 1)]
            table[iso2] = best
    pct_values = {iso2: row["pct"] for iso2, row in table.items()}
    fall_ranks = competition_ranks(pct_values, reverse=False)
    rise_ranks = competition_ranks(pct_values, reverse=True)
    for iso2, row in table.items():
        row["fallRank"] = fall_ranks[iso2]
        row["riseRank"] = rise_ranks[iso2]
    return table


def fx_table(snapshot: dict[str, Any]) -> dict[str, dict[str, Any]]:
    # Currencies held to the dollar barely move; leave pegs out of the floating-currency
    # comparison population, while keeping quiet floating currencies in the ranks and median.
    table = {
        iso2: dict(row)
        for iso2, row in snapshot["fx"].items()
        if row.get("currency") not in PEGGED_CURRENCIES
    }
    ranked = sorted(table.items(), key=lambda kv: kv[1]["pct"])
    median = ranked[len(ranked) // 2][1]["pct"]
    pct_values = {iso2: row["pct"] for iso2, row in table.items()}
    fall_ranks = competition_ranks(pct_values, reverse=False)
    rise_ranks = competition_ranks(pct_values, reverse=True)
    for iso2, row in table.items():
        row["fallRank"] = fall_ranks[iso2]
        row["riseRank"] = rise_ranks[iso2]
        row["median"] = median
        row["telling"] = row["pct"] <= median - FX_TELLING_PCT or row["pct"] >= FX_TELLING_PCT
    return table


def economy_question(iso2: str, name: str, ctx: dict[str, Any], direct_cp: dict[str, Any] | None) -> dict[str, Any] | None:
    ports, oil, fx = ctx["ports"].get(iso2), ctx["oil"].get(iso2), ctx["fx"].get(iso2)
    fuel, imf = ctx["snapshot"]["fuel"].get(iso2), ctx["snapshot"]["imf"].get(iso2)
    candidates: list[dict[str, Any]] = []

    if ports:
        fell = ports["pct"] < 0
        rank = ports["fallRank"] if fell else ports["riseRank"]
        telling = abs(ports["pct"]) > ctx["portBand"]
        candidates.append({
            "kind": "ports", "telling": telling, "tail": rank / len(ctx["ports"]), "dir": -1 if fell else 1,
            "big": pct_text(ports["pct"]),
            "label": "ship calls at its ports, 2026 against 2025",
            "line": f"{ports['y25']:,} ship calls in 2025, {ports['y26']:,} in 2026 (1 Jan to 27 Dec both years)",
            "rank": f"{nth(rank, 'largest fall' if fell else 'largest rise').capitalize()} of {len(ctx['ports'])} countries" if telling
            else f"Inside the usual year-to-year swing of ±{ctx['portBand']:.0f}%",
            "asLine": f"Ship calls at its ports: {pct_text(ports['pct'])} on 2025",
            "strip": "ports", "value": ports["pct"],
            "spark": {"a": ports["m26"], "b": ports["m25"], "aLabel": "2026", "bLabel": "2025", "caption": "Ship calls by month"},
        })
    if oil:
        fell = oil["pct"] < 0
        rank = oil["fallRank"] if fell else oil["riseRank"]
        month = MONTHS[oil["month"]]
        candidates.append({
            "kind": "oil", "telling": abs(oil["pct"]) >= OIL_TELLING_PCT, "showLine": abs(oil["pct"]) >= OIL_LINE_PCT, "tail": rank / len(ctx["oil"]), "dir": -1 if fell else 1,
            "big": pct_text(oil["pct"], 0),
            "label": f"oil output in {month} 2026 against {month} 2025",
            "line": f"{barrels(oil['now'])}, {'down' if fell else 'up'} from {barrels(oil['before'])}. In {MONTHS[oil['latestMonth']]}: {barrels(oil['latest'])}",
            "rank": f"{nth(rank, 'largest fall' if fell else 'largest rise').capitalize()} of {len(ctx['oil'])} oil producers",
            "asLine": f"Oil output in {month}: {barrels(oil['now'])}, {'down' if fell else 'up'} from {barrels(oil['before'])} a year earlier",
            "strip": "oil", "value": oil["pct"],
            "spark": {"a": oil["m26"], "b": oil["m25"], "aLabel": "2026", "bLabel": "2025", "caption": "Oil output by month"},
        })
    if fx and abs(fx["pct"]) >= 1:
        fell = fx["pct"] < 0
        rank = fx["fallRank"] if fell else fx["riseRank"]
        period = f"{short_date(fx['from'])} to {short_date(fx['to'])}"
        candidates.append({
            "kind": "fx", "telling": fx["telling"], "tail": rank / len(ctx["fx"]), "dir": -1 if fell else 1,
            "big": pct_text(fx["pct"]),
            "label": f"its currency ({fx['currency']}) against the US dollar",
            "line": f"{period}. The typical floating currency moved {pct_text(fx['median'])}",
            "rank": f"{nth(rank, 'largest fall' if fell else 'largest rise').capitalize()} of {len(ctx['fx'])} floating currencies" if fx["telling"]
            else f"Close to the typical move of {pct_text(fx['median'])} against the dollar",
            "asLine": f"Its currency ({fx['currency']}): {pct_text(fx['pct'])} against the US dollar, {period}",
            "strip": "fx", "value": fx["pct"],
        })

    telling = sorted((c for c in candidates if c["telling"]), key=lambda c: c["tail"])
    lead = telling[0] if telling else (candidates[0] if candidates else None)

    lines: list[str] = []
    has_2026_estimate = bool(imf and imf.get("growthYear") == 2026)
    has_2026_inflation = bool(imf and imf.get("inflationYear") == 2026 and imf.get("inflationPct") is not None)
    if has_2026_estimate:
        g = imf["growthPct"]
        verb = "shrank" if g < 0 else "grew"
        estimate = f"IMF estimate for 2026 (published October): economy {verb} {abs(g):.1f}%"
        if has_2026_inflation:
            p = imf["inflationPct"]
            estimate += f", prices {'rose' if p >= 0 else 'fell'} {abs(p):.1f}%"
    elif imf:
        estimate = f"The IMF published no 2026 estimate for {name}"
    else:
        estimate = ""

    # When no measured signal cleared its noise band, let a genuinely notable
    # 2026 IMF growth or inflation estimate promote the economy card while
    # keeping any measured port/FX/oil figure right underneath.
    imf_growth_telling = bool(
        has_2026_estimate
        and (
            imf["growthPct"] <= IMF_SHRINK_PCT
            or imf["growthPct"] >= IMF_FAST_GROWTH_PCT
            or (ctx["growthFallRank"][iso2] if imf["growthPct"] < 0 else ctx["growthRiseRank"][iso2]) / len(ctx["growthFallRank"]) <= 0.05
        )
    )
    imf_inflation_telling = bool(has_2026_inflation and imf["inflationPct"] >= IMF_HIGH_INFLATION_PCT)

    if not telling and (lead is None or imf_growth_telling or imf_inflation_telling):
        if has_2026_estimate and (imf_growth_telling or (lead is None and not imf_inflation_telling)):
            g = imf["growthPct"]
            rank = ctx["growthFallRank"][iso2] if g < 0 else ctx["growthRiseRank"][iso2]
            total = len(ctx["growthFallRank"])
            imf_lines: list[str] = []
            if lead is not None:
                imf_lines.append(lead["asLine"])
            if has_2026_inflation:
                imf_lines.append(f"Prices {'rose' if imf['inflationPct'] >= 0 else 'fell'} {abs(imf['inflationPct']):.1f}% (same estimate)")
            return {
                "id": "economy", "kind": "imf", "dir": -1 if g < 0 else 1,
                "big": pct_text(g),
                "label": "IMF estimate of its economy's growth in 2026, published October",
                "lines": imf_lines,
                "rank": f"{nth(rank, 'largest fall' if g < 0 else 'fastest growth').capitalize()} of {total} countries",
                "strip": "growth", "value": g,
                "tail": rank / total * 2, "telling": imf_growth_telling,
            }
        if imf_inflation_telling:
            p = imf["inflationPct"]
            rank = ctx["inflationRank"][iso2]
            total = len(ctx["inflationRank"])
            inf_lines: list[str] = []
            if has_2026_estimate:
                g = imf["growthPct"]
                inf_lines.append(f"Economy {'shrank' if g < 0 else 'grew'} {abs(g):.1f}% (same estimate)")
            if lead is not None:
                inf_lines.append(lead["asLine"])
            return {
                "id": "economy", "kind": "inflation", "dir": -1,
                "big": f"{p:.1f}%",
                "label": "IMF estimate of consumer price inflation in 2026, published October",
                "lines": inf_lines,
                "rank": f"{nth(rank, 'highest').capitalize()} of {total} countries",
                "strip": "inflation", "value": p,
                "tail": rank / total * 2, "telling": True,
            }
        if lead is None:
            return None

    lines.append(lead["line"])
    for other in telling[1:] + [c for c in candidates if not c["telling"] and c is not lead]:
        if other is not lead and len(lines) < 3 and other.get("showLine", True):
            lines.append(other["asLine"])
    if direct_cp is not None and direct_cp["maxDropPct"] <= -15:
        base_v = direct_cp.get("baseline", direct_cp["feb"])
        base_m = direct_cp.get("baselineMonth", "February")
        trough_v = direct_cp["trough"]
        fmt = (lambda v: f"{v:.1f}" if base_v < 10 else f"{v:.0f}")
        lines.append(f"{direct_cp['name']}: ships a day fell from {fmt(base_v)} ({base_m}) to {fmt(trough_v)}")
    if fuel and abs(fuel["pct"]) >= FUEL_LINE_PCT and fuel["month"] >= FUEL_EARLIEST_MONTH:
        fy, fm = fuel["month"].split("-")
        lines.append(f"Fuel demand in {MONTHS[int(fm) - 1]} {fy}: {pct_text(fuel['pct'])} on a year earlier")
    q = {
        "id": "economy", "kind": lead["kind"], "dir": lead["dir"],
        "big": lead["big"], "label": lead["label"], "lines": lines, "rank": lead["rank"],
        "strip": lead["strip"], "value": lead["value"],
        "tail": lead["tail"] if lead["telling"] else 1.0, "telling": lead["telling"],
    }
    if estimate:
        q["note"] = estimate
    if lead.get("spark"):
        q["spark"] = lead["spark"]
    # A strait at its door emptied, and both its ship calls and its oil output fell outside the usual range:
    # the headline names the strait. The large figure stays the full-year ship calls, which never recovered.
    oil_fall = next((c for c in candidates if c["kind"] == "oil" and c["telling"] and c["dir"] < 0), None)
    if (
        direct_cp is not None
        and direct_cp["maxDropPct"] <= CHOKEPOINT_CLOSED_PCT
        and lead["kind"] == "ports" and lead["telling"] and lead["dir"] < 0
        and oil_fall is not None
    ):
        q["closedChokepoint"] = direct_cp["name"]
        # The share images print the first one or two lines: put the two facts the headline names there.
        named = [oil_fall["asLine"]] + [l for l in lines if l.startswith(f"{direct_cp['name']}: ")]
        q["lines"] = named + [l for l in lines if l not in named]
    return q


# -------------------------------------------------------------------- hit ----

def hit_question(iso2: str, win: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any] | None:
    s = win["sensors"]
    deaths = ctx["deaths"].get(iso2, 0)
    lines: list[str] = []
    hazards = []
    flood_storm_noun = (
        "floods" if s["storms"] == 0
        else "severe storms" if s["floods"] == 0
        else "floods and severe storms"
    )
    for key, noun in (("wildfires", "wildfires"), ("floodsStorms", flood_storm_noun), ("quakesM5", "earthquakes of magnitude 5 or more")):
        value = ctx["hazards"][key].get(iso2, 0)
        if value > 0:
            ranks = ctx["hazardRank"][key]
            hazards.append({"key": key, "noun": noun, "value": value, "rank": ranks[iso2], "tail": ranks[iso2] / len(ranks)})
    max_mag = s.get("maxQuakeMag") or 0

    def hazard_lines(skip: str | None) -> list[str]:
        out = []
        if max_mag >= 6.0 and skip != "quake":
            out.append(f"Strongest earthquake inside its borders: M{max_mag:.1f}")
        for h in hazards:
            if h["key"] != skip and (h["tail"] <= 0.5 or h["value"] >= 10):
                out.append(f"{h['value']:,} {h['noun']} recorded inside its borders")
        return out

    if deaths >= CONFLICT_DEATHS_FLOOR:
        ranks = ctx["deathRank"]
        total = ctx["deathTotal"]
        shared = iso2 in ("IL", "PS")
        where = "in Israel, Gaza and the West Bank together" if shared else "inside its borders"
        lines.append(f"{s['conflicts'] if iso2 != 'PS' else ctx['conflicts']['IL']:,} recorded attacks and clashes")
        if shared:
            lines.append("The records do not separate Israel from Gaza and the West Bank")
        else:
            places = [h["name"] for h in win.get("hotspots", []) if win["name"] not in h["name"]][:3]
            if places:
                lines.append("Most recorded attacks: " + ", ".join(places))
        lines += hazard_lines(None)[:1]
        return {
            "id": "hit", "kind": "deaths", "dir": -1,
            "big": f"{deaths:,}",
            "label": f"people killed in armed violence {where}, 1 Jan to 30 Nov",
            "lines": lines,
            "rank": f"{nth(ranks[iso2], 'highest').capitalize()} of {total} countries with recorded conflict deaths",
            "strip": "deaths", "value": deaths,
            "tail": ranks[iso2] / total, "telling": True,
        }

    if max_mag >= QUAKE_TELLING_MAG:
        ranks = ctx["quakeMagRank"]
        count = ctx["hazards"]["quakesM5"].get(iso2, 0)
        lines.append(f"{count:,} earthquake{'s' if count != 1 else ''} of magnitude 5 or more inside its borders")
        lines += hazard_lines("quakesM5")[:2]
        return {
            "id": "hit", "kind": "quake", "dir": -1,
            "big": f"M{max_mag:.1f}",
            "label": "strongest earthquake inside its borders",
            "lines": [line for line in lines if not line.startswith("Strongest")],
            "rank": f"{nth(ranks[iso2], 'strongest').capitalize()} of {len(ranks)} countries with a magnitude 5 or more",
            "strip": "quakeMag", "value": max_mag,
            "tail": ranks[iso2] / len(ranks), "telling": True,
        }

    telling = sorted(
        (h for h in hazards if h["tail"] <= HAZARD_TELLING_TAIL and h["value"] >= HAZARD_MIN_COUNT[h["key"]]),
        key=lambda h: h["tail"],
    )
    if not telling:
        return None
    top = telling[0]
    if top["key"] == "floodsStorms" and top["value"] < 10:
        big_fire = next((h for h in telling if h["key"] == "wildfires" and h["value"] >= WILDFIRE_BEATS_SMALL_FLOOD), None)
        if big_fire is not None:
            top = big_fire
    lines += hazard_lines(top["key"])[:3]
    total = len(ctx["hazardRank"][top["key"]])
    return {
        "id": "hit", "kind": top["key"], "dir": -1,
        "big": f"{top['value']:,}",
        "label": f"{top['noun']} recorded inside its borders",
        "lines": lines,
        "rank": f"{nth(top['rank'], 'most').capitalize()} of {total} countries with any",
        "strip": top["key"], "value": top["value"],
        "tail": top["tail"], "telling": True,
    }


# ----------------------------------------------------------------- depend ----

def depend_question(iso2: str, ctx: dict[str, Any]) -> dict[str, Any] | None:
    supply = ctx["snapshot"]["selfSupply"].get(iso2, {})
    parts = []
    for key in ("food", "energy"):
        entry = supply.get(key)
        if not entry:
            continue
        r = entry["ratio"]
        if not (r <= SELF_SUPPLY_LOW or r >= SELF_SUPPLY_HIGH):
            continue
        ranks = ctx["supplyRank"][key]
        if r < 1:
            import_pct = round((1 - r) * 100)
            big = "~100%" if r < 0.005 else f"{import_pct}%"
            if key == "food":
                label = f"gap between recorded staple crops grown and used ({entry['year']})"
            else:
                label = f"of the energy it uses is imported ({entry['year']})"
        else:
            big = ratio_text(r)
            if key == "food":
                label = f"as much recorded staple crop grown as it uses ({entry['year']})"
            else:
                label = f"as much energy produced at home as it uses ({entry['year']})"
        parts.append({
            "key": key, "ratio": r, "big": big, "label": label,
            "extremity": abs(math.log(max(r, 0.02))), "tail": ranks[iso2] / len(ranks),
        })
    if not parts:
        return None
    parts.sort(key=lambda p: p["extremity"], reverse=True)
    top = parts[0]
    q: dict[str, Any] = {
        "id": "depend", "kind": f"{top['key']}{'Low' if top['ratio'] < 1 else 'High'}", "dir": -1 if top["ratio"] < 1 else 1,
        "big": top["big"], "label": top["label"], "lines": [],
        "strip": top["key"], "value": round(max(top["ratio"], 0.02), 2),
        "tail": top["tail"], "telling": True,
    }
    if len(parts) > 1:
        q["big2"], q["label2"] = parts[1]["big"], parts[1]["label"]
    return q


# --------------------------------------------------------------- unstable ----

def unstable_question(iso2: str, ctx: dict[str, Any]) -> dict[str, Any] | None:
    series = ctx["instability"].get(iso2)
    if not series:
        return None
    dates, scores = series["dates"], series["scores"]
    last = scores[-1]
    hi = max(range(len(scores)), key=lambda i: scores[i])
    lo = min(range(len(scores)), key=lambda i: scores[i])
    ranks = ctx["instabilityRank"]
    low_ranks = ctx["instabilityLowRank"]
    return {
        "id": "unstable", "kind": "instability", "dir": -1 if last >= INSTABILITY_TELLING_SCORE else 1,
        "big": f"{last:.0f}",
        "label": f"out of 100 on WorldMonitor's instability score, {day_month(dates[-1])}",
        "lines": [
            f"Highest {scores[hi]:.0f} on {day_month(dates[hi])}, lowest {scores[lo]:.0f} on {day_month(dates[lo])}" if scores[hi] != scores[lo]
            else f"Unchanged at {last:.0f} throughout",
            f"Scored every day from {day_month(dates[0])} to {day_month(dates[-1])} 2026",
        ],
        "rank": (f"{nth(ranks[iso2], 'highest').capitalize()}" if ranks[iso2] <= len(ranks) / 2
                 else f"{nth(low_ranks[iso2], 'lowest').capitalize()}") + f" of the {len(ranks)} countries scored daily",
        "strip": "instability", "value": last,
        "spark": {"a": scores, "aLabel": f"{day_month(dates[0])} to {day_month(dates[-1])}", "caption": "Instability score by day", "fixed": [0, 100]},
        "tail": ranks[iso2] / len(ranks) if last >= INSTABILITY_TELLING_SCORE else 1.0,
        "telling": last >= INSTABILITY_TELLING_SCORE,
    }


# ---------------------------------------------------------------- noticed ----

def with_article(name: str) -> str:
    takes_the = name.startswith("United ") or name.endswith((" Republic", " Islands")) or name in ("Netherlands", "Philippines", "Bahamas", "Gambia", "Maldives")
    return f"the {name}" if takes_the else name


def spike_reason(note: dict[str, Any] | None, month: str) -> tuple[str | None, str | None]:
    """What the spike month's headlines were about, as (line, cause). Measured, never inferred."""
    if not note:
        return None, None
    if note["worldCupPct"] >= SPIKE_WORLD_CUP_LINE_PCT:
        cause = "worldCup" if note["worldCupPct"] >= SPIKE_WORLD_CUP_HEADLINE_PCT else None
        return f"{note['worldCupPct']}% of its {month} headlines mentioned the World Cup", cause
    named = [c for c in note["alsoNamed"] if c["pct"] >= SPIKE_ALSO_NAMED_PCT][:2]
    if not named:
        return None, None
    line = f"{named[0]['pct']}% of its {month} headlines also named {with_article(named[0]['name'])}"
    if len(named) > 1:
        line += f", {named[1]['pct']}% {with_article(named[1]['name'])}"
    return line, None


def noticed_question(win: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any] | None:
    rank = win.get("attentionRank")
    if not rank or win["totalMentions"] <= 0:
        return None
    total = ctx["attentionTotal"]
    monthly = win["monthlyMentions"]
    surge = round(win["surgeRatio"], 1)
    peak_month = MONTHS[monthly.index(max(monthly))] if max(monthly) > 0 else ""
    note = ctx["spikeNotes"].get(win["code"])
    if note and note["month"] != monthly.index(max(monthly)):
        note = None
    single_site = bool(note and note["topSitePct"] >= SPIKE_SINGLE_SITE_PCT)
    if surge >= NEWS_SURGE_TELLING_RATIO and peak_month and not single_site:
        surge_ranks = ctx["surgeRank"]
        s_rank = surge_ranks[win["code"]]
        s_total = len(surge_ranks)
        reason, cause = spike_reason(note, peak_month)
        return {
            "id": "noticed", "kind": "attentionSurge", "dir": 1,
            "big": f"{surge:.1f}×",
            "label": f"normal monthly news coverage in {peak_month} 2026",
            "lines": ([reason] if reason else []) + [
                f"#{rank} of {total} countries and territories by news coverage in 2026",
                f"{win['totalMentions']:,} mentions in headlines across {win['outlets']:,} news sites",
            ],
            "rank": f"{nth(s_rank, 'sharpest monthly spike').capitalize()} of {s_total} countries tracked",
            "strip": "surge", "value": surge,
            "tail": s_rank / s_total, "telling": True, "cause": cause,
        }
    lines = [f"{win['totalMentions']:,} mentions in headlines across {win['outlets']:,} news sites"]
    if single_site:
        lines.append(f"{note['topSitePct']}% of its {peak_month} headlines came from a single news site")
    elif win["surgeRatio"] >= 1.5 and peak_month:
        lines.append(f"Loudest month: {peak_month}, {win['surgeRatio']:.1f} times a typical month")
    return {
        "id": "noticed", "kind": "attention", "dir": 1,
        "big": f"#{rank}",
        "label": f"of {total} countries and territories by news coverage in 2026",
        "lines": lines,
        "strip": "attention", "value": win["totalMentions"],
        # Only #1 overall (US) leads on raw English-language volume; other countries lead on surges or events.
        "tail": rank / total, "telling": rank == 1,
    }


# ------------------------------------------------------------------ cope ----

def cope_table(snapshot: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[list[Any]], int]:
    resilience = snapshot["resilience"]
    total = len(resilience)
    points = []
    for iso2, r in resilience.items():
        imf = snapshot["imf"].get(iso2)
        if imf and imf.get("growthYear") == 2026:
            points.append((iso2, r["rank"], imf["growthPct"]))
    n = len(points)
    mean_x = sum(p[1] for p in points) / n
    mean_y = sum(p[2] for p in points) / n
    sxx = sum((p[1] - mean_x) ** 2 for p in points)
    slope = sum((p[1] - mean_x) * (p[2] - mean_y) for p in points) / sxx
    residuals = {p[0]: p[2] - (mean_y + slope * (p[1] - mean_x)) for p in points}
    sd = math.sqrt(sum(v * v for v in residuals.values()) / n)
    table: dict[str, dict[str, Any]] = {}
    for iso2, rank, growth in points:
        z = residuals[iso2] / sd
        outlier = abs(z) >= 2
        verdict = ""
        if outlier and z < 0 and rank <= total / 2:
            verdict = "Few countries ranked this high had a year this bad."
        elif outlier and z > 0 and rank > total / 2:
            verdict = "Few countries ranked this low grew this fast."
        elif outlier:
            verdict = "Far from where most countries with a similar ranking ended the year."
        table[iso2] = {"rank": rank, "of": total, "growthPct": growth, "outlier": outlier, "verdict": verdict}
    packed = [[iso2, rank, growth] for iso2, rank, growth in sorted(points, key=lambda p: p[1])]
    return table, packed, total


# --------------------------------------------------------------- headline ----

HEADLINES = {
    "deathsHigh": "Thousands killed in armed violence",
    "deaths": "Armed violence at home",
    "disasterHigh": "Thousands killed in a major disaster",
    "disaster": "Major disaster losses",
    "heat": "A deadly summer of extreme heat",
    "boat": "A migrant boat capsized off its coast",
    "outbreakHigh": "Thousands killed in a disease outbreak",
    "outbreak": "A deadly disease outbreak",
    "quake": "The ground shook",
    "wildfires": "A year of fire",
    "floodsStorms": "A year of floods and storms",
    "floods": "A year of floods",
    "quakesM5": "A restless fault line",
    "ports-1": "Its ports went quiet",
    "chokepointClosed": "The {name} closed on its oil and ports",
    "ports1": "Its ports got busier",
    "oil-1": "Its oil output collapsed",
    "oil1": "Its oil output surged",
    "fx-1": "Its currency slid",
    "fx1": "Its currency climbed",
    "imf-1": "An economy that shrank",
    "imf1": "An economy that grew fast",
    "inflation": "Prices climbed fast",
    "instability": "Among the least stable places tracked",
    "attentionTop": "At the center of world news",
    "attentionSurge": "A sudden spike in world news",
    "attentionWorldCup": "The World Cup put it in the news",
    "attentionMid": "In the news now and then",
    "attentionLow": "Mostly out of the headlines",
    "toll": "Forced from their homes",
    "steady": "A steadier year than most",
    "quiet": "A quiet year, mostly out of the headlines",
    "resilient": "Among the most resilient countries",
}
# Accent colours reuse the existing palette ids.
ACCENT_FOR_LEAD = {"hit": "faultline", "economy": "chokepoint", "depend": "safehaven", "unstable": "faultline", "noticed": "signal"}
ACCENT_FOR_KIND = {"quake": "seismic", "quakesM5": "seismic", "wildfires": "thermal", "floodsStorms": "thermal", "disaster": "seismic"}


def headline_for(
    lead: dict[str, Any] | None,
    deaths: int,
    rank: int | None,
    total: int,
    disaster: dict[str, Any] | None = None,
    storms_count: int = 0,
) -> str:
    if lead is None:
        return HEADLINES["steady"]
    kind = lead["kind"]
    if kind == "deaths":
        return HEADLINES["deathsHigh" if deaths >= CONFLICT_DEATHS_ALWAYS_LEADS else "deaths"]
    if kind == "disaster":
        cause = disaster["cause"] if disaster else "natural"
        high = bool(disaster and disaster["count"] >= CONFLICT_DEATHS_ALWAYS_LEADS)
        if cause in ("heat", "boat"):
            return HEADLINES[cause]
        if cause == "outbreak":
            # "Thousands" needs at least two thousand: Bangladesh's toll is "1,000+".
            return HEADLINES["outbreakHigh" if disaster["count"] >= 2 * CONFLICT_DEATHS_ALWAYS_LEADS else "outbreak"]
        return HEADLINES["disasterHigh" if high else "disaster"]
    if kind == "floodsStorms" and storms_count == 0:
        return HEADLINES["floods"]
    if kind in ("ports", "oil", "fx", "imf"):
        if not lead["telling"]:
            return HEADLINES["steady"]
        if lead.get("closedChokepoint"):
            return HEADLINES["chokepointClosed"].format(name=lead["closedChokepoint"])
        return HEADLINES[f"{kind}{lead['dir']}"]
    if kind == "inflation":
        return HEADLINES["inflation"]
    if kind == "attentionSurge":
        return HEADLINES["attentionWorldCup" if lead.get("cause") == "worldCup" else "attentionSurge"]
    if kind == "attention":
        if rank == 1:
            return HEADLINES["attentionTop"]
        return HEADLINES["attentionLow" if rank and rank > total / 2 else "attentionMid"]
    return HEADLINES[kind]


STORY_NAME_FILLER = {"republic", "democratic", "north", "south", "united", "saint"}


def story_headline(win: dict[str, Any]) -> str | None:
    """The country's own top story, as a headline.

    A story that does not name the country reads as an unattributed claim under the country's
    name (North Korea's top story is a theft the FBI blamed on it), so the highest-ranked story
    that names the country is used; when none does, the top story stands.
    """
    events = win.get("topEvents") or []
    if not events:
        return None
    candidates = [c for c in [win.get("definingMoment"), *(e["headline"] for e in events)] if c]
    stems = [w[:6].lower() for w in re.findall(r"[A-Za-z]+", win["name"]) if len(w) > 3 and w.lower() not in STORY_NAME_FILLER]
    named = next((c for c in candidates if any(stem in c.lower() for stem in stems)), None)
    return (named or candidates[0]).rstrip(".")


# ------------------------------------------------------------------ apply ----

def rank_desc(values: dict[str, float]) -> dict[str, int]:
    return competition_ranks(values, reverse=True)


TOLL_QUANTITY = re.compile(r"^((?:[\d][\d,.]*|[\d.]+ (?:million|thousand))\+?)\s+(.+)$")


def add_toll(hit: dict[str, Any] | None, toll: dict[str, str] | None) -> dict[str, Any] | None:
    """Displacement or evacuation recorded in the country's own top stories."""
    if not toll:
        return hit
    when = day_month(toll["date"])
    if hit is not None:
        hit["lines"].insert(0, toll["toll"] if " by " in toll["toll"] else f"{toll['toll']} (reported {when})")
        return hit
    match = TOLL_QUANTITY.match(toll["toll"])
    if not match:
        return None
    return {
        "id": "hit", "kind": "toll", "dir": -1,
        "big": match.group(1), "label": f"people {match.group(2)}, reported {when}", "lines": [],
        "tail": 0.2, "telling": True,
    }


def apply_disaster_toll(
    hit: dict[str, Any] | None,
    disaster: dict[str, Any] | None,
    conflict_deaths: int,
    defining_moment: str = "",
) -> dict[str, Any] | None:
    """Promote verified major non-conflict disaster tolls (>= 100 deaths) when they exceed conflict deaths."""
    if not disaster or disaster["count"] < 100:
        return hit
    if disaster["count"] <= conflict_deaths:
        return hit
    lines: list[str] = []
    if disaster["detail"] and disaster["detail"] != defining_moment:
        lines.append(disaster["detail"])
    if conflict_deaths >= CONFLICT_DEATHS_FLOOR:
        lines.append(f"{conflict_deaths:,} people killed in armed violence inside its borders, 1 Jan to 30 Nov")
    elif hit is not None and hit.get("kind") != "deaths":
        lines.append(f"{hit['big']} {hit['label']}")
    return {
        "id": "hit",
        "kind": "disaster",
        "dir": -1,
        "big": disaster["big"],
        "label": disaster["label"],
        "lines": lines,
        "tail": 0.01 if disaster["count"] >= CONFLICT_DEATHS_ALWAYS_LEADS else 0.12,
        "telling": True,
    }


def apply_lenses(
    windows: dict[str, dict[str, Any]],
    direct_chokepoints: dict[str, dict[str, Any] | None],
    attention_total: int,
    toll_notes: dict[str, dict[str, str]],
    disaster_notes: dict[str, dict[str, Any]] | None = None,
    spike_notes: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Attach questions, lead, headline and cope to every country window.

    Returns the shared block (strip distributions, scatter points, notes).
    """
    snapshot = load_lens_inputs()
    ports, port_band = port_table(snapshot)
    oil = oil_table(snapshot)
    fx = fx_table(snapshot)
    cope, scatter_points, resilience_total = cope_table(snapshot)
    country_codes = [code for code in windows if code != "GLOBAL"]

    deaths = {c: windows[c]["sensors"]["conflictDeaths"] for c in country_codes}
    conflicts = {c: windows[c]["sensors"]["conflicts"] for c in country_codes}
    # The conflict records file Gaza and the West Bank under Israel.
    if "PS" in deaths and "IL" in deaths:
        deaths["PS"] = deaths["IL"]
    hazards = {
        "wildfires": {c: windows[c]["sensors"]["wildfires"] for c in country_codes},
        "floodsStorms": {c: windows[c]["sensors"]["floods"] + windows[c]["sensors"]["storms"] for c in country_codes},
        "quakesM5": {c: windows[c]["sensors"]["quakesM5"] for c in country_codes},
    }
    quake_mag = {c: windows[c]["sensors"]["maxQuakeMag"] for c in country_codes if windows[c]["sensors"]["maxQuakeMag"]}

    instability: dict[str, dict[str, Any]] = {}
    for iso2, points in snapshot["instability"].items():
        kept = [(d, s) for d, v, s in points if v == INSTABILITY_VERSION]
        if len(kept) >= 30:
            instability[iso2] = {"dates": [d for d, _ in kept], "scores": [s for _, s in kept]}

    growth = {iso2: row["growthPct"] for iso2, row in snapshot["imf"].items() if row.get("growthYear") == 2026 and "growthPct" in row}
    growth_rise = competition_ranks(growth, reverse=True)
    growth_fall = competition_ranks(growth, reverse=False)
    inflation = {iso2: row["inflationPct"] for iso2, row in snapshot["imf"].items() if row.get("inflationYear") == 2026 and row.get("inflationPct") is not None}
    inflation_rank = rank_desc(inflation)
    surges = {c: round(windows[c]["surgeRatio"], 1) for c in country_codes if windows[c].get("attentionRank") and windows[c]["totalMentions"] > 0}
    surge_rank = rank_desc(surges)
    supply_values = {
        key: {iso2: row[key]["ratio"] for iso2, row in snapshot["selfSupply"].items() if key in row}
        for key in ("food", "energy")
    }

    # Count Israel/Palestine's shared conflict record once in the population; add PS as a lookup alias.
    canonical_deaths = {c: v for c, v in deaths.items() if v > 0 and c != "PS"}
    death_rank = rank_desc(canonical_deaths)
    death_total = len(canonical_deaths)
    if "IL" in death_rank and deaths.get("PS"):
        death_rank["PS"] = death_rank["IL"]

    ctx = {
        "snapshot": snapshot, "ports": ports, "portBand": port_band, "oil": oil, "fx": fx,
        "deaths": deaths, "conflicts": conflicts,
        "deathRank": death_rank,
        "deathTotal": death_total,
        "hazards": hazards,
        "hazardRank": {k: rank_desc({c: v for c, v in vals.items() if v > 0}) for k, vals in hazards.items()},
        "quakeMagRank": rank_desc(quake_mag),
        "instability": instability,
        "instabilityRank": rank_desc({c: s["scores"][-1] for c, s in instability.items()}),
        "instabilityLowRank": competition_ranks({c: s["scores"][-1] for c, s in instability.items()}, reverse=False),
        "growthRiseRank": growth_rise,
        "growthFallRank": growth_fall,
        "inflationRank": inflation_rank,
        "surgeRank": surge_rank,
        "supplyRank": {
            key: rank_desc({c: abs(math.log(max(v, 0.02))) for c, v in vals.items()})
            for key, vals in supply_values.items()
        },
        "attentionTotal": attention_total,
        "spikeNotes": spike_notes or {},
    }

    disaster_notes = disaster_notes or {}
    for iso2 in country_codes:
        win = windows[iso2]
        disaster = disaster_notes.get(iso2)
        base_hit = apply_disaster_toll(hit_question(iso2, win, ctx), disaster, deaths.get(iso2, 0), win.get("definingMoment", ""))
        built = [
            add_toll(base_hit, toll_notes.get(iso2)),
            economy_question(iso2, win["name"], ctx, direct_chokepoints.get(iso2)),
            depend_question(iso2, ctx),
            noticed_question(win, ctx),
        ]
        questions = [q for q in built if q]

        res = snapshot["resilience"].get(iso2)
        if res:
            win["resilience"] = {"rank": res["rank"], "of": resilience_total, "asOf": RESILIENCE_AS_OF}
        if iso2 in cope:
            win["cope"] = cope[iso2]

        lead = None
        # A large death toll, a major disaster and mass displacement come before markets and coverage.
        # Fewer conflict deaths than CONFLICT_DEATHS_FORCE_LEAD compete with the other figures instead.
        forced = next(
            (
                q for q in questions
                if q["id"] == "hit" and (
                    q["kind"] in ("disaster", "toll")
                    or (q["kind"] == "deaths" and deaths.get(iso2, 0) >= CONFLICT_DEATHS_FORCE_LEAD)
                )
            ),
            None,
        )
        if forced:
            lead = forced
        else:
            current = [q for q in questions if q["id"] != "depend"]
            telling = [q for q in current if q["telling"]]
            if telling:
                lead = min(
                    telling,
                    key=lambda q: (
                        q["tail"] * (SENSOR_HIT_WEIGHT if q["kind"] in SENSOR_HIT_KINDS else LEAD_WEIGHT[q["id"]]),
                        QUESTION_ORDER.index(q["id"]),
                    ),
                )
            elif questions:
                lead = next((q for q in current if q["id"] == "economy"), (current or questions)[0])

        stands_out = bool(lead and lead["telling"] and lead["id"] != "depend")
        win["lead"] = lead["id"] if lead else None
        # The page and the image set the lead figure large only when it stands out.
        win["leadStandsOut"] = stands_out
        win["headline"] = headline_for(
            lead if stands_out else None,
            deaths.get(iso2, 0),
            win.get("attentionRank"),
            attention_total,
            disaster,
            win["sensors"].get("storms", 0),
        )
        win["headlineIsStory"] = False
        if win["headline"] == HEADLINES["steady"]:
            rank = win.get("attentionRank")
            # No figure stands out: the country's own top story is the headline, and the page prints it once.
            story = story_headline(win)
            if story:
                win["headline"] = story
                win["headlineIsStory"] = True
            elif res and res["rank"] <= RESILIENCE_HEADLINE_RANK:
                win["headline"] = HEADLINES["resilient"]
            elif rank and rank > attention_total / 2:
                win["headline"] = HEADLINES["quiet"]
        if not questions:
            win["headline"] = "No figures recorded for 2026"
        win["archetypeId"] = ACCENT_FOR_KIND.get(lead["kind"], ACCENT_FOR_LEAD[lead["id"]]) if stands_out else "signal"
        for q in questions:
            q.pop("tail", None)
            q.pop("telling", None)
            q.pop("dir", None)
            q.pop("cause", None)
            q.pop("closedChokepoint", None)
        win["questions"] = questions

    def strip(values: list[float], scale: str, lo: str, hi: str) -> dict[str, Any]:
        return {"values": sorted(round(v, 2) for v in values), "scale": scale, "lo": lo, "hi": hi}

    return {
        "strips": {
            "deaths": strip([v for c, v in deaths.items() if v > 0 and c != "PS"], "log", "fewer", "more deaths"),
            "wildfires": strip([v for v in hazards["wildfires"].values() if v > 0], "log", "fewer", "more fires"),
            "floodsStorms": strip([v for v in hazards["floodsStorms"].values() if v > 0], "log", "fewer", "more"),
            "quakesM5": strip([v for v in hazards["quakesM5"].values() if v > 0], "log", "fewer", "more quakes"),
            "quakeMag": strip(list(quake_mag.values()), "linear", "weaker", "stronger"),
            "ports": strip([r["pct"] for r in ports.values()], "linear", "fewer ships", "more ships"),
            "oil": strip([r["pct"] for r in oil.values()], "linear", "less oil", "more oil"),
            "fx": strip([r["pct"] for r in fx.values()], "linear", "weaker", "stronger"),
            "growth": strip(list(growth.values()), "linear", "shrank", "grew"),
            "inflation": strip(list(inflation.values()), "linear", "lower", "higher"),
            "surge": strip(list(surges.values()), "linear", "steady", "spiked"),
            "food": strip([max(v, 0.02) for v in supply_values["food"].values()], "log", "grows less", "grows a surplus"),
            "energy": strip([max(v, 0.02) for v in supply_values["energy"].values()], "log", "imports it", "produces a surplus"),
            "attention": strip([w["totalMentions"] for c, w in windows.items() if c != "GLOBAL" and w["totalMentions"] > 0], "log", "less coverage", "more coverage"),
        },
        "scatter": {"points": scatter_points, "of": resilience_total, "resilienceAsOf": RESILIENCE_AS_OF},
        "portBandPct": port_band,
        "snapshotTakenAt": snapshot["takenAt"],
    }
