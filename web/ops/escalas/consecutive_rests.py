"""Mandatory consecutive rests, including the pair that crosses a period edge."""
from datetime import date, timedelta

from hints import (closed_holiday_dates, december_holiday_rest_forbidden, historical_holiday_uses_sunday_rest,
                   holiday_rest_forbidden, saturday_rest_forbidden)
from planning_calendar import planning_week_end, planning_week_start
from roster_records import days_between


def _regular_rest(day, entry, approved):
    """A published neighbouring day that counts as one of the weekly rests."""
    kind = (entry or {}).get("kind")
    return kind == "OFF" or kind == "HOLIDAY" and (day in approved or historical_holiday_uses_sunday_rest(day))


def _rest_refused(policy, person, day, old=None):
    return (holiday_rest_forbidden(policy, day) or december_holiday_rest_forbidden(policy, person, day, old)
            or saturday_rest_forbidden(policy, day, person, old))


def _week_can_hold_pair(policy, person, day, week_end, approved, baseline):
    """`day` may take a weekly rest: nothing later in that week already imposes the other one."""
    if person["offMode"] == "FIXED" and date.fromisoformat(day).weekday() not in person["fixedOffDays"]:
        return False
    holidays = closed_holiday_dates(policy)
    for later in days_between(day, week_end)[1:]:
        weekday = date.fromisoformat(later).weekday()
        old = baseline.get((person["id"], later), {})
        if (weekday in person["fixedOffDays"] or later in approved
                or later in policy["closedDates"] and (later not in holidays or weekday == 6)
                or old.get("kind") == "OFF" and old.get("locked")):
            return False
    return True


def _pair_may_follow_period(policy, person, last, boundary, approved, baseline):
    """The last day of a week cut by the period may rest before its pair is planned.

    Only while the next day is unknown, can be an ordinary rest and nothing else
    in that week already rests. _published_rest_awaits_pair then requires it.
    """
    calendar = {"planningWeekStartsOn": policy["_planningWeekStartsOn"]}
    week_end = planning_week_end(last, calendar)
    if week_end == last:
        return False
    following = (date.fromisoformat(last) + timedelta(days=1)).isoformat()
    return (following not in boundary
            and (not person.get("activeUntil") or following <= person["activeUntil"])
            and following not in closed_holiday_dates(policy)
            and not _rest_refused(policy, person, following)
            and _week_can_hold_pair(policy, person, following, week_end, approved, baseline)
            and not any(_regular_rest(day, boundary.get(day), approved)
                        for day in days_between(following, week_end)))


def _published_rest_awaits_pair(policy, person, first, boundary, approved, baseline):
    """A published rest left alone on the eve of a cut week is paired on its first day."""
    calendar = {"planningWeekStartsOn": policy["_planningWeekStartsOn"]}
    start = planning_week_start(first, calendar)
    if start == first:
        return False
    previous, before = ((date.fromisoformat(first) - timedelta(days=days)).isoformat() for days in (1, 2))
    rotation = policy.get("_workbookRotationStart")
    return (policy.get("_generationMode") != "HOURS_ONLY"  # clock-only runs keep every saved day
            and not (rotation and previous < rotation)
            and _regular_rest(previous, boundary.get(previous), approved)
            and before in boundary and not _regular_rest(before, boundary[before], approved)
            and sum(_regular_rest(day, boundary.get(day), approved) for day in days_between(start, previous)) == 1
            and _week_can_hold_pair(policy, person, first, planning_week_end(first, calendar), approved, baseline))


def add_consecutive_rests(state, context, holiday_rests, weekly):
    """Mandatory consecutive rests, inside the period and across both of its edges."""
    model, control, data, policy = state.model, state.control, state.data, state.policy
    dates, baseline, workbook_history, operational_holidays = state.dates, state.baseline, state.workbook_history, state.operational_holidays
    additional_holidays, generated_holidays, fixed_weekend = state.additional_holidays, state.generated_holidays, state.fixed_weekend
    off, active = state.off, state.active
    person, pid, future, boundary = context.person, context.pid, context.future, context.boundary
    approved_rest_days = context.approved_rest_days
    single_rest_days, single_rest_exception, extra_rest_holidays = weekly
    consecutive = not fixed_weekend and person["offPattern"] == "CONSECUTIVE"
    # The pair of a rest on the last day of a cut week may open the next period,
    # provided that day is then the only rest of the week inside this one.
    pair_follows = 0
    if consecutive and dates[-1] in active[pid] and _pair_may_follow_period(
            policy, person, dates[-1], boundary, approved_rest_days, baseline):
        week = planning_week_start(dates[-1], data)
        others = [day for day in active[pid] if day < dates[-1] and planning_week_start(day, data) == week]
        if holiday_rests.isdisjoint(others):
            pair_follows = model.new_bool_var(f"pair-follows:{pid}")
            for day in others:
                model.add(pair_follows + off[pid, day] <= 1)
    for day in active[pid]:
        if control is not None:
            control.checkpoint()
        if (not fixed_weekend and person["offPattern"] == "CONSECUTIVE"
                and day not in workbook_history and day not in extra_rest_holidays):
            neighbors = []
            for delta in (-1, 1):
                adjacent = (date.fromisoformat(day) + timedelta(days=delta)).isoformat()
                weekday = date.fromisoformat(adjacent).weekday()
                fixed_boundary = (day == dates[-1] and delta == 1
                                  and person["offMode"] in ("FIXED", "MIXED")
                                  and weekday in person["fixedOffDays"]
                                  and adjacent not in boundary
                                  and adjacent not in operational_holidays
                                  and (not person.get("activeUntil") or adjacent <= person["activeUntil"])
                                  and not holiday_rest_forbidden(policy, adjacent))
                adjacent_kind = boundary.get(adjacent, {}).get("kind")
                boundary_rest = (fixed_boundary or adjacent_kind == "OFF" or
                                 adjacent_kind == "HOLIDAY" and (adjacent in approved_rest_days
                                     or historical_holiday_uses_sunday_rest(adjacent))
                                 or adjacent_kind is None and weekday == 6
                                 and adjacent in generated_holidays and adjacent not in additional_holidays)
                neighbors.append(1 if adjacent in holiday_rests else off.get((pid, adjacent), int(boundary_rest)))
            if day == dates[-1] and not isinstance(pair_follows, int):
                neighbors.append(pair_follows)
            regular_rest = 1 if day in holiday_rests else off[pid, day]
            model.add(regular_rest <= sum(neighbors) + (single_rest_exception if day in single_rest_days else 0))
    if not fixed_weekend and person["offPattern"] == "CONSECUTIVE":
        first_future = (date.fromisoformat(dates[-1]) + timedelta(days=1)).isoformat()
        next_future = (date.fromisoformat(dates[-1]) + timedelta(days=2)).isoformat()
        next_kind = future.get(next_future, {}).get("kind")
        next_rest = (next_kind == "OFF"
                     or next_kind == "HOLIDAY" and (next_future in approved_rest_days
                         or historical_holiday_uses_sunday_rest(next_future)))
        first_kind = future.get(first_future, {}).get("kind")
        first_rest = (first_kind == "OFF" or first_kind == "HOLIDAY"
                      and (first_future in approved_rest_days or historical_holiday_uses_sunday_rest(first_future)))
        if (first_rest
                and next_kind is not None and not next_rest
                and dates[-1] not in holiday_rests
                and (pid, dates[-1]) in off):
            # Preserve the pair of a published first-day rest. Unknown later
            # information is not silently treated as either work or rest.
            model.add(off[pid, dates[-1]] == 1)
    first_day = dates[0]
    if (consecutive and (pid, first_day) in off and first_day not in workbook_history
            and first_day not in holiday_rests and first_day not in generated_holidays
            and baseline.get((pid, first_day), {}).get("kind") not in ("ABSENCE", "HOLIDAY")
            and not _rest_refused(policy, person, first_day, baseline.get((pid, first_day)))
            and _published_rest_awaits_pair(policy, person, first_day, boundary, approved_rest_days, baseline)):
        model.add(off[pid, first_day] == 1)
