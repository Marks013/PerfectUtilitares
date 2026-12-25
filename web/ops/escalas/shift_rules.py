"""What a shift is worth and when the law admits it on a date."""
import re
from zoneinfo import ZoneInfo
from datetime import date, datetime, time as civil_time, timedelta
from functools import lru_cache

from policy_reference import REFERENCE, TRANSITION_40_DATE, TRANSITION_42_DATE
from roster_records import _has_reduced_clock


ZONE = ZoneInfo("America/Sao_Paulo")


@lru_cache(maxsize=16384)
def instant(day, minute):
    value = datetime.combine(date.fromisoformat(day), civil_time(), ZONE)
    return (value + timedelta(minutes=minute)).timestamp() / 60


def shift_metrics(shift):
    segments = shift["segments"]
    paid = [s for s in segments if s["kind"] != "BREAK"]
    return (sum(s["end"] - s["start"] for s in paid), paid[0]["start"], paid[-1]["end"])


def occupied_dates(day, shift):
    occupied = set()
    for segment in shift["segments"]:
        if segment["kind"] != "BREAK":
            for offset in range(segment["start"] // 1440, (segment["end"] - 1) // 1440 + 1):
                occupied.add((date.fromisoformat(day) + timedelta(days=offset)).isoformat())
    return occupied


def sunday_limit(person, day="2026-12-13"):
    if person.get("allowTwoConsecutiveSundays") is True:
        return 2
    if day >= "2026-12-13":
        if person.get("sex") == "M":
            return 2
        if person.get("sex") == "F":
            return 1
    protected = 2 if person.get("sundayRestRule") == "COMMERCE" else 1
    return min(person["maxConsecutiveSundays"], protected)


def maximum_meal_minutes(policy, day):
    document = policy.get('mealIntervalAgreement')
    maximum = document.get('maximumMinutes') if isinstance(document, dict) else None
    minimum = REFERENCE["mealMinutes"]["standardMaximum"]
    ceiling = REFERENCE["mealMinutes"]["extendedMaximum"]
    return maximum if type(maximum) is int and minimum < maximum <= ceiling else minimum


def _is_mixed_42_long_shift(shift):
    segments = shift["segments"]
    if len(segments) != 3:
        return False
    first, meal, second = segments
    return (first["kind"] == second["kind"] == "WORK" and meal["kind"] == "BREAK"
            and first["end"] - first["start"] == second["end"] - second["start"] == 270
            and meal["end"] - meal["start"] == 180
            and first["end"] == meal["start"] and meal["end"] == second["start"])


def exceeds_work_block_limit(shift):
    block_start = block_end = None
    for segment in shift["segments"]:
        if segment["kind"] == "BREAK":
            continue
        if block_end is None or segment["start"] > block_end:
            block_start = segment["start"]
        block_end = segment["end"]
        if block_end - block_start > REFERENCE["workBlockMaximumMinutes"]:
            return True
    return False


def _single_work_period(shift):
    segments = shift["segments"] if shift else ()
    if len(segments) == 1 and segments[0]["kind"] == "WORK":
        return segments[0]["start"], segments[0]["end"]
    return None


_FPRE136_CLOCK_PAIR = re.compile(
    r"((?:[01][0-9]|2[0-3]):[0-5][0-9])\s*-\s*((?:[01][0-9]|2[0-3]):[0-5][0-9])")


def _preserved_fpre136_work_period(person, fixed_shift):
    """A prepared reduced clock may keep its exact official one-period marks."""
    source = person.get("sourceSchedule")
    if (not _has_reduced_clock(person) or not isinstance(source, dict) or source.get("report") != "FPRE136"
            or not isinstance(source.get("weekday"), str)):
        return None
    pairs = [_FPRE136_CLOCK_PAIR.fullmatch(part.strip()) for part in source["weekday"].split("/")]
    if len(pairs) > 2 or any(pair is None for pair in pairs):
        return None
    periods = [pair.groups() for pair in pairs if pair.groups() != ("00:00", "00:00")]
    if len(periods) != 1:
        return None
    start, end = (int(clock[:2]) * 60 + int(clock[3:]) for clock in periods[0])
    duration = end - start
    if (REFERENCE["workBlockMaximumMinutes"] < duration == person["simulationDailyMinutes"]
            and _single_work_period(fixed_shift) == (start, end)):
        return start, end
    return None


def admissible(shift, policy, day, mixed_42=False, preserved_fpre136_block=False):
    if not preserved_fpre136_block and exceeds_work_block_limit(shift):
        return False
    paid, _start, _end = shift_metrics(shift)
    stage = "second" if day >= TRANSITION_40_DATE else "first" if day >= TRANSITION_42_DATE else "before"
    ceiling = REFERENCE["dailyMinutes"][stage]
    # Only the exact, explicitly selected mixed turn gets this exception.
    long_turn = False
    if mixed_42 and day < TRANSITION_40_DATE:
        long_turn = paid == 540 and _is_mixed_42_long_shift(shift)
        if paid != 480 and not long_turn:
            return False
    if not long_turn and paid > min(policy["dailyLimitMinutes"], ceiling):
        return False
    # The regime's standard day (8h24 with 42h) needs no authorization; only what goes beyond it does.
    ordinary = 480 if stage == "before" else ceiling
    if paid > ordinary and not policy["compensationAuthorized"] and not policy.get("_simulation"):
        return False
    first, last = shift["segments"][0]["start"], shift["segments"][-1]["end"]
    meals = [s["end"] - s["start"] for s in shift["segments"]
             if s["kind"] == "BREAK" and s["start"] > first and s["end"] < last]
    if paid > 360 and max(meals, default=0) > maximum_meal_minutes(policy, day) and not policy.get('_simulation') and not long_turn:
        return False
    short_pause_flex = policy.get("_simulation") and (
        paid <= REFERENCE["mealMinutes"]["shortContinuousSimulationMaximum"]
        or policy.get("allowShortMealSimulation") is True
    )
    required = policy["minMealMinutes"] if paid > 360 else (15 if paid > 240 and not short_pause_flex else 0)
    return required == 0 or max(meals, default=0) >= required


def untimed_admissible(policy, day):
    # Presence-only planning does not certify documentary approval.
    return True
