"""Civil dates and the saved records of a roster."""
from datetime import date, timedelta

from rest_quality import visible_month


def days_between(start, end):
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    return [(first + timedelta(days=n)).isoformat()
            for n in range((last - first).days + 1)]


def _coverage_month(data):
    """Match TS visibleDates for legacy monthly horizons without rewriting data."""
    return visible_month(data)


def _workbook_history_dates(data, dates):
    imported = set(data.get("scheduleWorkbookDates") or ())
    if not imported:
        return set()
    visible = _coverage_month(data)
    return {day for day in dates if not visible or day.startswith(visible + "-")} - imported


def has_no_clock(person):
    # Missing imported clocks do not establish exemption from working-time control.
    return person.get("scheduleMode") in ("UNTIMED", "MISSING")


def _has_reduced_clock(person):
    duration = person.get("simulationDailyMinutes")
    return (type(duration) is int and 0 < duration <= 360
            and person.get("scheduleMode") not in ("MISSING", "UNTIMED"))


def _optional_person_days(data, person, optional_history, workbook_history, dates):
    """Reduced clocks can still have unrecorded history and stay outside clock-only edits."""
    if not _has_reduced_clock(person):
        return optional_history
    if data.get("generationMode") == "HOURS_ONLY":
        return set(dates)
    return optional_history | workbook_history


def retained_disabled_records(data):
    retained = {p['id'] for p in data['employees'] if p.get('planningEnabled') is False}
    preserve_all = data.get('generationMode') == 'HOURS_ONLY'
    return [dict(a) for a in data['assignments'] if a['employeeId'] in retained
            and (preserve_all or a.get('locked') or a['kind'] in ('ABSENCE', 'HOLIDAY'))]


def _read_assignments(solver, employees, active, baseline, work, choices, holidays=frozenset()):
    result = []
    for person in employees:
        for day in active[person["id"]]:
            key = person["id"], day
            old = baseline.get(key, {})
            item = {"employeeId": key[0], "date": day, "kind": "OFF"}
            if old.get("kind") == "ABSENCE":
                item["kind"] = "ABSENCE"
            elif old.get('kind') == 'HOLIDAY' or day in holidays:
                item["kind"] = "HOLIDAY"
            elif has_no_clock(person) and solver.value(work[key]):
                item["kind"] = "DUTY"
            else:
                for sid, variable in choices[key].items():
                    if solver.value(variable):
                        item.update(kind="WORK", shiftId=sid)
                        break
            if old.get("locked"):
                item["locked"] = True
            result.append(item)
    return result
