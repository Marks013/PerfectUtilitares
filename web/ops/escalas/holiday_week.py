"""Closed holidays and mandatory regular rests, including published neighbors."""
from datetime import date


_OFFICIAL_CLOSURE_MONTH_DAYS = ("01-01", "05-01", "12-25")


def is_planning_closed_holiday(day):
    """A national closure: outside the period it is read as closed even before being declared."""
    return day[5:] in _OFFICIAL_CLOSURE_MONTH_DAYS


def closed_holiday_dates(policy):
    """Additional closures use their calendar; official dates need confirmation."""
    result = set()
    confirmed_official = set(policy.get("paidHolidayDates", ()))
    for day in set(policy.get("closedDates", ())).intersection(policy.get("holidayDates", ())):
        try:
            parsed = date.fromisoformat(day)
        except (ValueError, TypeError):
            continue
        if parsed.isoformat() == day and (day[5:] not in _OFFICIAL_CLOSURE_MONTH_DAYS or day in confirmed_official):
            result.add(day)
    return result


def paid_holiday_dates(policy):
    """Official closed holidays, a strict subset of operational closures."""
    return {day for day in closed_holiday_dates(policy) if day[5:] in _OFFICIAL_CLOSURE_MONTH_DAYS}


def historical_holiday_uses_sunday_rest(day):
    """Match calendar.ts when the neighboring month's policy is not transported."""
    return day[5:] in _OFFICIAL_CLOSURE_MONTH_DAYS and date.fromisoformat(day).weekday() == 6


def approved_holiday_rest_dates(person, assignments, closed_holidays, first, last):
    """Current approvals require a closed holiday; neighboring ones require publication."""
    approved = {a["date"] for a in assignments if a.get("employeeId") == person["id"]
                and first <= a["date"] <= last and a["date"] in closed_holidays
                and a["kind"] == "HOLIDAY" and a.get("holidayRestApproved") is True}
    approved.update(a["date"] for field in ("planningHistory", "planningFuture") for a in person.get(field, [])
                    if (a["date"] < first or a["date"] > last)
                    and a["kind"] == "HOLIDAY" and a.get("holidayRestApproved") is True)
    return approved


def published_holiday_counts(person, entries):
    approved = {a["date"] for field in ("planningHistory", "planningFuture") for a in person.get(field, [])
                if a["kind"] == "HOLIDAY" and a.get("holidayRestApproved") is True}
    holidays = {a["date"] for a in entries if a["kind"] == "HOLIDAY"}
    weekdays = {day for day in holidays if not historical_holiday_uses_sunday_rest(day)}
    return len(holidays - weekdays), len(weekdays - approved), len(weekdays & approved)


def settled_previous_week(person, entries, current_weekday_holiday):
    """Only a matching publication can consume work rather than invent a new rest."""
    published = {a["date"]: a for a in person.get("planningHistory", [])}
    confirmed = current_weekday_holiday or any(
        a["kind"] == "HOLIDAY" and not historical_holiday_uses_sunday_rest(a["date"]) for a in entries)
    return confirmed and all(
        (old := published.get(a["date"])) is not None and old.get("locked") is True
        and old["kind"] == a["kind"] and (a["kind"] != "WORK" or old.get("shiftId") == a.get("shiftId"))
        for a in entries)
