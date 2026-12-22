#!/usr/bin/env python3
"""
Write src/config/exchange-holidays.generated.ts: the full closures and the days
with unusual hours of every non-US exchange on the World Clock panel. New York
and Chicago follow the NYSE rules in src/shared/us-equity-session.ts.

The dates come from the open-source `exchange_calendars` package, corrected by
OFFICIAL below using exchange notices and documented estimates. Regular
hours are not taken from the package: they live in WorldClockPanel.ts, checked
against each exchange, and the package lags them (on 2026-12-21 it still had the
old Moscow and Buenos Aires hours and no lunch break for Bangkok or Singapore).

To refresh:
    1. Move FIRST_DAY and LAST_DAY, and raise PACKAGE to the current release, here
       and in .github/workflows/exchange-holiday-horizon.yml.
    2. pip install the PACKAGE version, run this script, and delete the
       corrections it reports as out of date.
    3. Compare the result with the official calendars and correct OFFICIAL. End a
       short day when its closing auction or pre-close starts, as the panel does.
       Check each one: the package already does that for some exchanges (London at
       12:30) and uses the later quoted close for others (Paris at 14:05).
    4. EXCHANGE_HOLIDAYS_THROUGH in the output shows where each city's dates end.
       For a city that ends early, add its dates and move its `through`.

Usage:
    pip install exchange-calendars==4.13.4
    python3 scripts/generate-exchange-holidays.py            # rewrite the file
    python3 scripts/generate-exchange-holidays.py --check    # exit 1 if stale
"""

from __future__ import annotations

import argparse
import sys
from importlib.metadata import version
from pathlib import Path

import exchange_calendars
import pandas as pd

PACKAGE = "4.13.4"
FIRST_DAY = "2026-12-21"
LAST_DAY = "2027-12-31"
OUTPUT = Path(__file__).resolve().parent.parent / "src/config/exchange-holidays.generated.ts"

# World Clock city id -> exchange_calendars code. Mumbai uses the BSE calendar,
# which shares its holidays with NSE.
CALENDARS = {
    "sao-paulo": "BVMF",
    "london": "XLON",
    "paris": "XPAR",
    "frankfurt": "XETR",
    "zurich": "XSWX",
    "moscow": "XMOS",
    "istanbul": "XIST",
    "riyadh": "XSAU",
    "dubai": "XDFM",
    "mumbai": "XBOM",
    "bangkok": "XBKK",
    "singapore": "XSES",
    "hong-kong": "XHKG",
    "shanghai": "XSHG",
    "seoul": "XKRX",
    "tokyo": "XTKS",
    "sydney": "XASX",
    "auckland": "XNZE",
    "toronto": "XTSE",
    "mexico-city": "XMEX",
    "buenos-aires": "XBUE",
    "johannesburg": "XJSE",
    "jakarta": "XIDX",
    "taipei": "XTAI",
    "kuala-lumpur": "XKLS",
}

# Calendar corrections and estimates, checked on 2026-12-21.
#   closed   trading weekdays the package is missing
#   open     days the package closes and the exchange trades
#   special  sessions for one day, as (open, close) in HHMM; replaces the package's
#   regular  days the package shortens and the exchange trades in full
#   through  last day these corrections cover, where the package stops earlier
# A correction the package has caught up with fails the run, so it can be deleted.
OFFICIAL: dict[str, dict] = {
    # B3 circular 057/2026-VNC, Annex 2: the Ash Wednesday closing call starts at 17:55.
    "sao-paulo": {"special": {"2027-02-10": [(1300, 1755)]}},
    # Euronext trading manual appendix for 24 and 31 December 2026: continuous
    # trading ends 13:55. 14:05 is the end of trading at last. The 2027 hours
    # are not published; the dates are.
    "paris": {
        "special": {
            "2026-12-24": [(900, 1355)],
            "2026-12-31": [(900, 1355)],
            "2027-12-24": [(900, 1355)],
            "2027-12-31": [(900, 1355)],
        },
    },
    # moex.com/n106462: ordinary sessions on these Mondays, and on the working
    # Saturday. 7 January, 23 February, 8 March and 4 November stay closed here:
    # MOEX holds only its additional weekend session, which the panel leaves out.
    "moscow": {
        "open": ["2027-01-04", "2027-05-03", "2027-05-10", "2027-06-14"],
        "special": {"2027-02-20": [(900, 1855)]},
    },
    # Nasdaq Dubai circular 56/2026, for equities outsourced to the DFM. The
    # DFM's own 2027 circular was not out. It has 18 May as a trading day, but the
    # DFM closed for all three days of this Eid in 2026. Eid dates can move by a day.
    "dubai": {
        "through": "2027-12-31",
        "closed": [
            "2027-01-01", "2027-03-09", "2027-03-10", "2027-03-11", "2027-05-17", "2027-05-18",
            "2027-12-02", "2027-12-03",
        ],
    },
    # BYMA 2026 calendar: 24 December ends at 15:00 and 31 December is closed.
    # 2027 is not published, so it repeats 2026. Law 27.399 moves the 17 June
    # holiday to Monday 21 June. It leaves the one on Saturday 20 November in place:
    # Decree 614/2025 lets the government move it to the Friday or the Monday, and
    # it had not done so by 18 December 2026.
    "buenos-aires": {
        "closed": ["2026-12-31", "2027-06-21", "2027-12-31"],
        "open": ["2027-06-17", "2027-11-22"],
        "special": {"2026-12-24": [(1030, 1500)], "2027-12-24": [(1030, 1500)]},
    },
    # JSE hotline 130/2025: on 24 and 31 December the closing auction runs from
    # 11:50 to 12:00. No later notice was found, so these repeat 2025.
    "johannesburg": {
        "special": {
            "2026-12-24": [(900, 1150)],
            "2026-12-31": [(900, 1150)],
            "2027-12-24": [(900, 1150)],
            "2027-12-31": [(900, 1150)],
        },
    },
    # EGX announces each closure a few days ahead and often moves a holiday to
    # the Thursday. Only dates that are unlikely to move are listed: Coptic
    # Christmas and Easter, Sham El Nessim, and the expected Eid days. The short
    # days are the expected Ramadan, with the 13:15 closing auction EGX announced
    # for 2026.
    "cairo": {
        "through": "2027-12-31",
        "closed": [
            "2027-01-07", "2027-03-09", "2027-03-10", "2027-03-11", "2027-05-02", "2027-05-03",
            "2027-05-16", "2027-05-17", "2027-05-18",
        ],
        "special": {
            day.strftime("%Y-%m-%d"): [(1000, 1315)]
            for day in pd.date_range("2027-02-08", "2027-03-08")
            if day.day_name() not in ("Friday", "Saturday")
        },
    },
    # NGX lists 2026 only. 2027 has the fixed national holidays, the usual
    # Mondays in place of weekend holidays, and the expected Eid and Mawlid days.
    "lagos": {
        "through": "2027-12-31",
        "closed": [
            "2026-12-25", "2026-12-28", "2027-01-01", "2027-03-10", "2027-03-11", "2027-03-26",
            "2027-03-29", "2027-05-03", "2027-05-17", "2027-05-18", "2027-06-14", "2027-08-16",
            "2027-10-01", "2027-12-27", "2027-12-28",
        ],
    },
    # Provisional until NSE publishes its 2027 Capital Market circular. Use only
    # weekday holidays in the Maharashtra Gazette (21 Dec 2026, Sarvasu-1126/C.R.146)
    # observed by NSE in CMTR/59722, 65587 and 71775. Diwali has no regular session.
    "mumbai": {
        "through": "2027-12-31",
        "closed": [
            "2027-01-26", "2027-03-10", "2027-03-22", "2027-03-26", "2027-04-14",
            "2027-04-15", "2027-04-19", "2027-05-17", "2027-06-16", "2027-10-29",
        ],
    },
    # 2027 public holidays from the Singapore government gazette. SGX trades the
    # morning only on the eves of Christmas, New Year and Lunar New Year.
    "singapore": {
        "through": "2027-12-31",
        "closed": [
            "2027-01-01", "2027-02-08", "2027-03-10", "2027-03-26", "2027-05-17", "2027-05-20",
            "2027-08-09", "2027-10-28",
        ],
        "special": {
            "2026-12-24": [(900, 1200)],
            "2026-12-31": [(900, 1200)],
            "2027-02-05": [(900, 1200)],
            "2027-12-24": [(900, 1200)],
            "2027-12-31": [(900, 1200)],
        },
    },
    # State Council notice and CFFEX notice of 18 December 2026. SSE's own 2027
    # notice was not out; it follows the same dates.
    "shanghai": {
        "through": "2027-12-31",
        "closed": [
            "2027-01-01", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11",
            "2027-02-12", "2027-04-05", "2027-05-03", "2027-05-04", "2027-05-05", "2027-06-09",
            "2027-09-15", "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
        ],
    },
    # KRX holiday page. The first trading day opens at 10:00. On the university
    # entrance exam day in November the whole day moves an hour later, as in 2026.
    "seoul": {
        "closed": ["2027-07-19"],
        "special": {"2027-01-04": [(1000, 1520)], "2027-11-18": [(1000, 1620)]},
    },
    # ASX notice 1245.26.10: continuous trading ends 14:00. 14:10 is the auction.
    "sydney": {
        "special": {
            "2026-12-24": [(1000, 1400)],
            "2026-12-31": [(1000, 1400)],
            "2027-12-24": [(1000, 1400)],
            "2027-12-31": [(1000, 1400)],
        },
    },
    # IDX announcement Peng-00169/BEI.POP/09-2026.
    "jakarta": {
        "closed": [
            "2027-01-05", "2027-02-05", "2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11",
            "2027-03-12", "2027-03-15", "2027-03-25", "2027-05-17", "2027-05-18", "2027-05-19",
            "2027-05-20", "2027-12-24",
        ],
    },
    # TWSE 2027 holiday schedule.
    "taipei": {"closed": ["2027-02-02", "2027-02-03", "2027-04-06", "2027-12-24"]},
    # Malaysian government list for 2027, with Mondays in place of Sunday
    # holidays. Bursa has traded full days on festive eves since February 2024.
    "kuala-lumpur": {
        "closed": ["2027-03-11", "2027-06-08", "2027-08-16"],
        "open": ["2027-03-09"],
        "regular": ["2027-02-05", "2027-03-08"],
    },
}


def hhmm(moment: pd.Timestamp, tz) -> int:
    local = moment.tz_convert(tz)
    return local.hour * 100 + local.minute


Sessions = dict[str, list[tuple[int, int]]]


def package_days(code: str) -> tuple[set[str], Sessions, str]:
    """Closed trading weekdays, unusual sessions, and the last day the package knows."""
    first, last = pd.Timestamp(FIRST_DAY), pd.Timestamp(LAST_DAY)
    # A calendar bounded by unpublished holidays rejects a later end date.
    bound = exchange_calendars.calendar_utils._default_calendar_factories[code].bound_max()
    end = min(last, bound) if bound is not None else last
    if end < first:
        return set(), {}, end.strftime("%Y-%m-%d")
    calendar = exchange_calendars.get_calendar(code, start=first - pd.Timedelta(days=60), end=end)

    sessions = {}
    for day, row in calendar.schedule.iterrows():
        bounds = [row["open"], row["break_start"], row["break_end"], row["close"]]
        times = [hhmm(moment, calendar.tz) for moment in bounds if pd.notna(moment)]
        sessions[day] = list(zip(times[::2], times[1::2]))
    patterns = [str(value) for value in sessions.values()]
    usual = max(set(patterns), key=patterns.count)

    closed, special = set(), {}
    for day in pd.date_range(first, end):
        if calendar.weekmask[day.weekday()] != "1":
            continue
        if day not in sessions:
            closed.add(day.strftime("%Y-%m-%d"))
        elif str(sessions[day]) != usual:
            special[day.strftime("%Y-%m-%d")] = sessions[day]
    return closed, special, end.strftime("%Y-%m-%d")


def corrected_days(city: str, problems: list[str]) -> tuple[list[str], Sessions, str]:
    fix = OFFICIAL.get(city, {})
    if city in CALENDARS:
        closed, special, through = package_days(CALENDARS[city])
    else:
        closed, special, through = set(), {}, ""

    def usable(day: str, redundant: bool) -> bool:
        if not FIRST_DAY <= day <= LAST_DAY:
            problems.append(f"{city} {day}: outside {FIRST_DAY} to {LAST_DAY}")
        elif redundant:
            problems.append(f"{city} {day}: the package already agrees")
        else:
            return True
        return False

    for day in fix.get("closed", []):
        if usable(day, day in closed):
            closed.add(day)
            special.pop(day, None)
    for day in fix.get("open", []):
        if usable(day, day not in closed):
            closed.remove(day)
    for day in fix.get("regular", []):
        if usable(day, day not in special):
            del special[day]
    for day, sessions in fix.get("special", {}).items():
        if usable(day, special.get(day) == sessions):
            assert day not in closed, f"{city}: {day} is both closed and special"
            special[day] = sessions
    if "through" in fix:
        if fix["through"] <= through:
            problems.append(f"{city} through: the package already reaches {through}")
        through = max(through, fix["through"])
    return sorted(closed), dict(sorted(special.items())), through


def render() -> str:
    problems: list[str] = []
    cities = {
        city: corrected_days(city, problems)
        for city in [*CALENDARS, *(city for city in OFFICIAL if city not in CALENDARS)]
    }
    if problems:
        sys.exit("Delete these corrections from OFFICIAL:\n  " + "\n  ".join(problems))
    lines = [
        "// Generated by scripts/generate-exchange-holidays.py. Do not edit.",
        f"// Source: exchange_calendars {PACKAGE} (Apache-2.0), with corrections and estimates documented in the generator.",
        "",
        "export interface ExchangeHolidays {",
        "  /** Trading weekdays, local date, on which the exchange stays shut. */",
        "  closed: readonly string[];",
        "  /** Local date to the sessions held that day, as [open, close] in HHMM. */",
        "  special: Readonly<Record<string, readonly (readonly [open: number, close: number])[]>>;",
        "}",
        "",
        "/** By World Clock city id, the last day its dates cover. */",
        "export const EXCHANGE_HOLIDAYS_THROUGH: Readonly<Record<string, string>> = {",
        *(f"  '{city}': '{through}'," for city, (_, _, through) in cities.items()),
        "};",
        "",
        "/** By World Clock city id. */",
        "export const EXCHANGE_HOLIDAYS: Readonly<Record<string, ExchangeHolidays>> = {",
    ]
    for city, (closed, special, _) in cities.items():
        lines.append(f"  '{city}': {{")
        lines.append("    closed: [" + ", ".join(f"'{day}'" for day in closed) + "],")
        days = ", ".join(
            f"'{day}': [" + ", ".join(f"[{o}, {c}]" for o, c in sessions) + "]" for day, sessions in special.items()
        )
        lines.append(f"    special: {{ {days} }}," if days else "    special: {},")
        lines.append("  },")
    lines += ["};", ""]
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--check", action="store_true", help="exit 1 if the file is stale")
    args = parser.parse_args()
    installed = version("exchange-calendars")
    if installed != PACKAGE:
        print(f"Needs exchange-calendars=={PACKAGE}, found {installed}.", file=sys.stderr)
        return 1
    content = render()
    if args.check:
        current = OUTPUT.read_text(encoding="utf-8") if OUTPUT.exists() else ""
        if current != content:
            print(f"{OUTPUT.name} is stale. Run python3 scripts/generate-exchange-holidays.py", file=sys.stderr)
            return 1
        return 0
    OUTPUT.write_text(content, encoding="utf-8")
    print(f"Wrote {OUTPUT.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
