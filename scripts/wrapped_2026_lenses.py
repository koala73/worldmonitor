"""
Five questions per country for Earth Wrapped 2026, plus the "built to cope"
scatter. Reads two committed inputs only (no network, no Redis):

- scripts/data/wrapped-2026-lenses-snapshot.json, written by
  scripts/snapshot-wrapped-2026-lenses.mjs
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
LENS_SNAPSHOT_PATH = REPO_ROOT / "scripts" / "data" / "wrapped-2026-lenses-snapshot.json"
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
QUAKE_TELLING_MAG = 6.5
HAZARD_TELLING_TAIL = 0.25
INSTABILITY_VERSION = "v14"
INSTABILITY_TELLING_SCORE = 50

# Lower is stronger. Harm to people outranks money, which outranks headlines.
# Self-supply figures are two or three years old, so they never lead a page
# about 2026; they sit beside the 2026 figures.
LEAD_WEIGHT = {"hit": 0.5, "economy": 1.0, "unstable": 1.0, "noticed": 2.0}
QUESTION_ORDER = ["hit", "economy", "depend", "unstable", "noticed"]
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
    # Currencies held to the dollar barely move (and Yahoo's monthly prints carry noise on pegs like QAR/SAR);
    # leave pegs out of the floating-currency ranking.
    table = {
        iso2: dict(row)
        for iso2, row in snapshot["fx"].items()
        if abs(row["pct"]) >= 1 and row.get("currency") not in PEGGED_CURRENCIES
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
    if fx:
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
    if has_2026_estimate:
        g = imf["growthPct"]
        verb = "shrank" if g < 0 else "grew"
        estimate = f"IMF estimate for 2026 (published October): economy {verb} {abs(g):.1f}%"
        if imf.get("inflationYear") == 2026 and imf.get("inflationPct") is not None:
            p = imf["inflationPct"]
            estimate += f", prices {'rose' if p >= 0 else 'fell'} {abs(p):.1f}%"
    elif imf:
        estimate = f"The IMF published no 2026 estimate for {name}"
    else:
        estimate = ""

    if lead is None:
        if not has_2026_estimate:
            return None
        g = imf["growthPct"]
        rank = ctx["growthFallRank"][iso2] if g < 0 else ctx["growthRiseRank"][iso2]
        total = len(ctx["growthFallRank"])
        q: dict[str, Any] = {
            "id": "economy", "kind": "imf", "dir": -1 if g < 0 else 1,
            "big": pct_text(g),
            "label": "IMF estimate of its economy's growth in 2026, published October",
            "lines": [],
            "rank": f"{nth(rank, 'largest fall' if g < 0 else 'fastest growth').capitalize()} of {total} countries",
            "strip": "growth", "value": g,
            "tail": rank / total * 2, "telling": rank / total <= 0.05,
        }
        if imf.get("inflationYear") == 2026 and imf.get("inflationPct") is not None:
            q["lines"].append(f"Prices {'rose' if imf['inflationPct'] >= 0 else 'fell'} {abs(imf['inflationPct']):.1f}% (same estimate)")
        return q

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
    return q


# -------------------------------------------------------------------- hit ----

def hit_question(iso2: str, win: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any] | None:
    s = win["sensors"]
    deaths = ctx["deaths"].get(iso2, 0)
    lines: list[str] = []
    hazards = []
    for key, noun in (("wildfires", "wildfires"), ("floodsStorms", "floods and severe storms"), ("quakesM5", "earthquakes of magnitude 5 or more")):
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

    telling = sorted((h for h in hazards if h["tail"] <= HAZARD_TELLING_TAIL), key=lambda h: h["tail"])
    if not telling:
        return None
    top = telling[0]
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
        if key == "food":
            label = (f"of its recorded staple crops ({STAPLES}) is grown at home ({entry['year']})" if r < 1
                     else f"as much of its recorded staple crops ({STAPLES}) grown as it uses ({entry['year']})")
        else:
            label = (f"of the energy it uses is produced at home ({entry['year']})" if r < 1
                     else f"as much energy produced as it uses ({entry['year']})")
        parts.append({
            "key": key, "ratio": r, "big": ratio_text(r), "label": label,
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

def noticed_question(win: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any] | None:
    rank = win.get("attentionRank")
    if not rank or win["totalMentions"] <= 0:
        return None
    total = ctx["attentionTotal"]
    lines = [f"{win['totalMentions']:,} mentions in headlines across {win['outlets']:,} news sites"]
    monthly = win["monthlyMentions"]
    if win["surgeRatio"] >= 1.5 and max(monthly) > 0:
        lines.append(f"Loudest month: {MONTHS[monthly.index(max(monthly))]}, {win['surgeRatio']:.1f} times a typical month")
    return {
        "id": "noticed", "kind": "attention", "dir": 1,
        "big": f"#{rank}",
        "label": f"of {total} countries and territories by news coverage in 2026",
        "lines": lines,
        "strip": "attention", "value": win["totalMentions"],
        "tail": rank / total, "telling": rank <= max(10, total // 10),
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
    "quake": "The ground shook",
    "wildfires": "A year of fire",
    "floodsStorms": "A year of floods and storms",
    "quakesM5": "A restless fault line",
    "ports-1": "Its ports went quiet",
    "ports1": "Its ports got busier",
    "oil-1": "Its oil output collapsed",
    "oil1": "Its oil output surged",
    "fx-1": "Its currency slid",
    "fx1": "Its currency climbed",
    "imf-1": "An economy that shrank",
    "imf1": "An economy that grew fast",
    "instability": "Among the least stable places tracked",
    "attentionTop": "Constantly in the news",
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


def headline_for(lead: dict[str, Any] | None, deaths: int, rank: int | None, total: int, disaster_count: int = 0) -> str:
    if lead is None:
        return HEADLINES["steady"]
    kind = lead["kind"]
    if kind == "deaths":
        return HEADLINES["deathsHigh" if deaths >= CONFLICT_DEATHS_ALWAYS_LEADS else "deaths"]
    if kind == "disaster":
        return HEADLINES["disasterHigh" if disaster_count >= CONFLICT_DEATHS_ALWAYS_LEADS else "disaster"]
    if kind in ("ports", "oil", "fx", "imf"):
        if not lead["telling"]:
            return HEADLINES["steady"]
        return HEADLINES[f"{kind}{lead['dir']}"]
    if kind == "attention":
        if rank and rank <= max(10, total // 10):
            return HEADLINES["attentionTop"]
        return HEADLINES["attentionLow" if rank and rank > total / 2 else "attentionMid"]
    return HEADLINES[kind]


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
        "supplyRank": {
            key: rank_desc({c: abs(math.log(max(v, 0.02))) for c, v in vals.items()})
            for key, vals in supply_values.items()
        },
        "attentionTotal": attention_total,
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
            unstable_question(iso2, ctx),
            noticed_question(win, ctx),
        ]
        questions = [q for q in built if q]

        res = snapshot["resilience"].get(iso2)
        if res:
            win["resilience"] = {"rank": res["rank"], "of": resilience_total, "asOf": RESILIENCE_AS_OF}
        if iso2 in cope:
            win["cope"] = cope[iso2]

        lead = None
        # Deaths and mass displacement always come before markets and coverage.
        forced = next((q for q in questions if q["id"] == "hit" and q["kind"] in ("deaths", "disaster", "toll")), None)
        if forced:
            lead = forced
        else:
            current = [q for q in questions if q["id"] != "depend"]
            telling = [q for q in current if q["telling"]]
            if telling:
                lead = min(telling, key=lambda q: (q["tail"] * LEAD_WEIGHT[q["id"]], QUESTION_ORDER.index(q["id"])))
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
            disaster["count"] if disaster else 0,
        )
        if win["headline"] == HEADLINES["steady"]:
            rank = win.get("attentionRank")
            if res and res["rank"] <= 10:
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
            "food": strip([max(v, 0.02) for v in supply_values["food"].values()], "log", "imports it", "grows a surplus"),
            "energy": strip([max(v, 0.02) for v in supply_values["energy"].values()], "log", "imports it", "produces a surplus"),
            "instability": strip([s["scores"][-1] for s in instability.values()], "linear", "calmer", "less stable"),
            "attention": strip([w["totalMentions"] for c, w in windows.items() if c != "GLOBAL" and w["totalMentions"] > 0], "log", "less coverage", "more coverage"),
        },
        "scatter": {"points": scatter_points, "of": resilience_total, "resilienceAsOf": RESILIENCE_AS_OF},
        "portBandPct": port_band,
        "snapshotTakenAt": snapshot["takenAt"],
    }
