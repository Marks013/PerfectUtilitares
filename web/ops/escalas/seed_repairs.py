"""Guards and neighbourhoods that start from the accepted seed."""
from datetime import date

from optimization import Snapshot
from roster_records import has_no_clock
from shift_rules import occupied_dates
from weekend_balance import available_weekends


def _preserve_daily_timed_presence(model, employees, dates, choices, shifts, demands, values, control=None):
    """Preserve staffed sector-days in the feasible seed, not hourly coverage.

    Referenced days already containing timed WORK gain a guard, even when an
    automatic rounding produced a zero target. Empty Sundays with a positive
    estimate become optional recovery targets, guarded only once staffed.
    DUTY cannot replace timed presence. Existing mandatory rules stay intact.
    WORK segments count on each occupied civil date, including overnight shifts.
    """
    sectors = {person["id"]: person["sector"] for person in employees if not has_no_clock(person)}
    active_dates = set(dates)
    demanded = {(item["sector"], item["date"]) for item in demands
                if item["date"] in active_dates}
    if not demanded:
        return {}
    sundays = {day for day in active_dates if date.fromisoformat(day).weekday() == 6}
    estimated_sundays = {(item["sector"], item["date"]) for item in demands
                         if item["date"] in sundays and item.get("estimated") is True
                         and item["minimum"] > 0}
    present, occupied = {}, {}
    for (pid, day), options in choices.items():
        if control is not None:
            control.checkpoint()
        if pid not in sectors:
            continue
        for sid, variable in options.items():
            if (sid, day) not in occupied:
                occupied[sid, day] = occupied_dates(day, {"segments": [
                    segment for segment in shifts[sid]["segments"] if segment["kind"] == "WORK"]})
            for civil in occupied[sid, day]:
                key = sectors[pid], civil
                if key in demanded:
                    present.setdefault(key, {})[variable.index] = variable
    pending = {}
    for key, variables in present.items():
        if control is not None:
            control.checkpoint()
        if any(values[index] for index in variables):
            model.add(sum(variables.values()) >= 1)
        elif key in estimated_sundays:
            pending[key] = sum(variables.values())
    return pending


def _repair_clock_fixes(choices, metrics, values):
    """Keep the incumbent feasible while narrowing clocks only in a repair clone."""
    fixes = {}
    for options in choices.values():
        selected = {}
        for sid, variable in options.items():
            duration = metrics[sid][0]
            if duration not in selected or values[variable.index]:
                selected[duration] = sid
        for sid, variable in options.items():
            if sid != selected[metrics[sid][0]]:
                # The chosen incumbent clock always remains admissible. A free
                # duration uses the same ordered reference as REST_ONLY.
                fixes[variable.index] = 0
    return fixes


def _rest_repair_groups(employees, dates, work, baseline, values, policy, demands, visible_month=None,
                        sector_shortages=None, sunday_shortages=None, *, priority_sundays=()):
    """Release whole deficient sectors, without assuming sales peaks or staffing minima."""
    sectors = {}
    for person in employees:
        sectors.setdefault(person["sector"], []).append(person)
    active_dates = set(dates)
    demanded = {(item["sector"], item["date"]) for item in demands
                if item["minimum"] > 0 and item["date"] in active_dates
                and (not visible_month or item["date"].startswith(visible_month + "-"))}
    ranked = []
    snapshot = Snapshot(values)
    for sector, members in sectors.items():
        empty = []
        for day in dates:
            if (sector, day) not in demanded:
                continue
            # A presence-only manager has no hourly coverage. Keep them in the
            # exchange group, but do not let DUTY conceal an empty timed sector.
            timed = [p for p in members if not has_no_clock(p)]
            present = [work[p["id"], day] for p in timed if (p["id"], day) in work]
            eligible = [p for p in timed if (p["id"], day) in work
                        and available_weekends(p, [day], baseline, policy)]
            if eligible and not any(values[var.index] for var in present):
                empty.append(day)
        shortage = snapshot.value(sum((sector_shortages or {}).get(sector, [])))
        sunday_shortage = snapshot.value(sum((sunday_shortages or {}).get(sector, [])))
        if empty or shortage > 0 or sunday_shortage > 0:
            sunday_count = sum(date.fromisoformat(day).weekday() == 6 for day in empty)
            # Give an open Sunday with zero timed service a repair opportunity
            # before ordinary shortages; coverage bounds still decide acceptance.
            recovery_count = sum((sector, day) in priority_sundays for day in empty)
            ranked.append((-recovery_count, -shortage, -sunday_shortage, -sunday_count, -len(empty),
                           len(members), sector,
                           {person["id"] for person in members}))
    # Small sectors share one neighborhood. A large team gets its own complete
    # exchange group instead of being silently excluded by the old size limit.
    # Anchor the union at its highest-ranked member, not unconditionally first.
    # Grouping must not displace a more urgent sector from the four attempts.
    small, groups, small_rank = set(), [], None
    for rank, (_, _, _, _, _, size, _, members) in enumerate(sorted(ranked)):
        if size <= 8 and len(small | members) <= 16:
            if not small:
                small_rank = rank
            small.update(members)
        else:
            groups.append((rank, members))
    if small:
        groups.append((small_rank, small))
    return [members for _, members in sorted(groups, key=lambda item: item[0])[:4]]
