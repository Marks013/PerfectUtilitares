"""Shared operational references; documentary expiry never creates a closure."""
import json
from pathlib import Path

REFERENCE = json.loads(Path(__file__).with_name("policy-reference.json").read_text(encoding="utf-8"))
TRANSITION_42_DATE = REFERENCE["transition42Date"]
TRANSITION_40_DATE = REFERENCE["transition40Date"]


def legal_weekly_hours(day):
    stage = "second" if day >= TRANSITION_40_DATE else "first" if day >= TRANSITION_42_DATE else "before"
    return REFERENCE["weeklyHours"][stage]


def effective_weekly_hours(person, week_end):
    # The lower target applies to the whole transition week; TS requires explicit acceptance.
    return min(person["weeklyHours"], legal_weekly_hours(week_end))


def effective_weekly_minutes(person, week_end, simulation=False, *, confirmed_reduced=False):
    target = effective_weekly_hours(person, week_end) * 60
    duration = person.get("simulationDailyMinutes")
    confirmed = (confirmed_reduced and type(duration) is int and 0 < duration <= 360
                 and person.get("scheduleMode") not in ("MISSING", "UNTIMED"))
    if (simulation or confirmed) and duration is not None:
        target = min(target, duration * 5)
    return target
