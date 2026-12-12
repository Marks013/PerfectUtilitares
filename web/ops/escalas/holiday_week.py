"""Weekly accounting for approved closed holidays, including published neighbors."""
from hints import historical_holiday_uses_sunday_rest


def published_holiday_counts(person, entries):
    approved = {a["date"] for field in ("planningHistory", "planningFuture") for a in person.get(field, [])
                if a["kind"] == "HOLIDAY" and a.get("holidayRestApproved") is True}
    holidays = {a["date"] for a in entries if a["kind"] == "HOLIDAY"}
    weekdays = {day for day in holidays if not historical_holiday_uses_sunday_rest(day)}
    return len(holidays - weekdays), len(weekdays), len(weekdays & approved)


def settled_previous_week(person, entries, current_weekday_holiday):
    """Only a matching publication can consume work rather than invent a new rest."""
    published = {a["date"]: a for a in person.get("planningHistory", [])}
    confirmed = current_weekday_holiday or any(
        a["kind"] == "HOLIDAY" and not historical_holiday_uses_sunday_rest(a["date"]) for a in entries)
    return confirmed and all(
        (old := published.get(a["date"])) is not None and old.get("locked") is True
        and old["kind"] == a["kind"] and (a["kind"] != "WORK" or old.get("shiftId") == a.get("shiftId"))
        for a in entries)


def holiday_rest_credit(model, approved, remaining_rests, work_target, pid, index):
    # An approval permits, but never mandates, trading one ordinary rest for
    # one workday. No work on the closed holiday itself is permitted.
    allowed = min(approved, max(0, remaining_rests), max(0, 5 - work_target))
    return model.new_int_var(0, allowed, f"holiday-rest:{pid}:{index}") if allowed else 0
