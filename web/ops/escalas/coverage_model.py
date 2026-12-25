"""Mandatory and estimated staffing references as constraints and shortages."""
import time
from datetime import date, timedelta

from ortools.sat.python import cp_model

import runtime_settings
from coverage_comparison import COMPARISON_CONFLICT, CoverageComparison
from hints import closed_holiday_dates
from leadership import PRIORITY, movement_priority
from model_input import coverage_advisory_estimate_dates, training_coverage_exclusions
from optimization import remember
from responses import PROTECTED_COVERAGE_CONFLICT
from roster_records import _coverage_month, days_between, has_no_clock
from shift_rules import instant


def _coverage_reference_slices(demands):
    """Sweep reference boundaries; duplicate functions use max, distinct ones sum.

    Confirmed and estimated references remain separate. Targets depend only on
    the supplied references, never on a candidate roster or its presence.
    """
    groups = {}
    for demand in demands:
        key = demand['date'], demand['sector'], demand.get('estimated') is True
        events = groups.setdefault(key, {})
        role, minimum = demand.get('role') or '', demand['minimum']
        events.setdefault(demand['start'], []).append((role, minimum, 1))
        events.setdefault(demand['end'], []).append((role, minimum, -1))
    for (day, sector, estimated), events in groups.items():
        counts = {}
        points = sorted(events)
        for start, end in zip(points, points[1:]):
            for role, minimum, delta in events[start]:
                levels = counts.setdefault(role, {})
                levels[minimum] = levels.get(minimum, 0) + delta
                if levels[minimum] == 0:
                    del levels[minimum]
                if not levels:
                    del counts[role]
            if not counts:
                continue
            floors = {role: max(levels) for role, levels in counts.items()}
            general = floors.pop('', 0)
            yield {'date': day, 'sector': sector, 'estimated': estimated,
                   'start': start, 'end': end, 'roles': floors,
                   'minimum': max(general, sum(floors.values()))}


def _coverage_common_boundaries(references, presence):
    """One civil partition per sector, shared by roles, dates and guard scopes.

    Only existing reference/WORK boundaries matter. Gap variables keep their
    original deficit algebra; this partition splits guard coefficients only.
    """
    sectors = {item['sector'] for item in references
               if item.get('estimated') is True and item.get('role')}
    boundaries = {sector: set() for sector in sectors}
    relevant_days = set()
    for item in references:
        if item['sector'] in sectors:
            boundaries[item['sector']].update((item['start'], item['end']))
            relevant_days.add((item['sector'], item['date']))
    origins = {}
    for (sector, day), intervals in presence.items():
        if (sector, day) not in relevant_days:
            continue
        if day not in origins:
            origins[day] = instant(day, 0)
        origin = origins[day]
        for start, end, _variable, _role in intervals:
            boundaries[sector].update((max(0, min(1440, int(start - origin))),
                                       max(0, min(1440, int(end - origin)))))
    return {sector: tuple(sorted(points)) for sector, points in boundaries.items()}


def _coverage(model, data, employees, choices, shifts, started, scope="ALL", values=None, sunday_terms=None,
              sector_terms=None, visible_sunday_terms=None, visible_sector_terms=None, closing_terms=None,
              movement_terms=None, priority_terms=None, movement_groups=None, daily_terms=None,
              role_terms=None, control=None):
    protected = scope == "PROTECTED"
    advisory = scope == "ADVISORY"
    comparison = (CoverageComparison(data["_coverageComparison"])
                  if scope == "ESTIMATED" and "_coverageComparison" in data and "_restPairTarget" not in data else None)
    advisory_dates = coverage_advisory_estimate_dates(data) if advisory or comparison is not None else frozenset()
    bounded_coverage = protected or advisory or comparison is not None
    # Mandatory and estimated floors share cooperative limits, not their coverage semantics.
    check_budget = bounded_coverage or scope in ("ESTIMATED", "HARD")

    def expired():
        if control is not None:
            control.checkpoint()
        return time.monotonic() - started > runtime_settings.MAX_SECONDS - 1

    closed_holidays = closed_holiday_dates(data["policy"])
    relevant = data.get("_coverageProtection", []) if protected else [
        d for d in data['demands'] if d['minimum'] > 0
        and not (comparison is None and d.get('estimated') is True and d['date'] in closed_holidays)
        and not (comparison is not None and not data["startDate"] <= d["date"] <= data["endDate"])
        and not (scope == 'HARD' and d.get('estimated') is True)
        and not (scope in ('ESTIMATED', 'ADVISORY') and d.get('estimated') is not True)
        and not (comparison is not None and d['date'] in advisory_dates)
        and not (advisory and d['date'] not in advisory_dates)]
    if not relevant:
        return []
    if check_budget and expired():
        return False
    if comparison is not None:
        sector_terms = {} if sector_terms is None else sector_terms
        sunday_terms = {} if sunday_terms is None else sunday_terms
        visible_sector_terms = {} if visible_sector_terms is None else visible_sector_terms
        visible_sunday_terms = {} if visible_sunday_terms is None else visible_sunday_terms
        closing_terms = {} if closing_terms is None else closing_terms
        previous_day = (date.fromisoformat(data["startDate"]) - timedelta(days=1)).isoformat()
        if any(instant(day, 1440) - instant(day, 0) != 1440 for day in days_between(previous_day, data["endDate"])):
            return "Não foi possível projetar os limites de desfalque em um horizonte com mudança de fuso horário."
    by_id = {p["id"]: p for p in employees}
    training = training_coverage_exclusions(data)
    index = {}
    shortages, grouped = [], {}
    comparison_intervals = {}
    visible_month = _coverage_month(data)
    closing = data.get('storeClosingMinutes') if closing_terms is not None or comparison is not None else None
    if type(closing) is not int or not 1 <= closing <= 1440:
        if comparison is not None:
            branch = str(data.get("branchCode", "")).strip().lstrip("0")
            closing = 1320 if branch == "18" else 1200
        else:
            closing = None  # Older callers supplied no effective closing time.
    priorities = data.get('movementPriorities', [])
    movement_enabled = bool(priorities) and movement_terms is not None
    priority_cache = {}
    segment_cache = {}
    if bounded_coverage:
        target_days = {(floor["sector"], floor["date"]) for floor in relevant}
        source_days = target_days | {
            (sector, (date.fromisoformat(day) - timedelta(days=1)).isoformat())
            for sector, day in target_days}
        protected_records = {(record["employeeId"], record["date"]): record for record in data["assignments"]}
        closed = closed_holidays | set(data["policy"]["closedDates"])
        emitted = set()

    def register(pid, day, sid, variable):
        if (pid, day) in training:
            return
        person = by_id[pid]
        key = day, sid
        if key not in segment_cache:
            segments = []
            for segment in shifts[sid]["segments"]:
                if segment["kind"] != "WORK":
                    continue
                start, end = instant(day, segment["start"]), instant(day, segment["end"])
                for offset in range(segment["start"] // 1440, (segment["end"] - 1) // 1440 + 1):
                    civil = (date.fromisoformat(day) + timedelta(days=offset)).isoformat()
                    segments.append((civil, start, end))
            segment_cache[key] = segments
        for civil, start, end in segment_cache[key]:
            sector_day = person["sector"], civil
            if bounded_coverage:
                if sector_day not in target_days or civil in closed:
                    continue
                if civil < person["activeFrom"] or person.get("activeUntil") and civil > person["activeUntil"]:
                    continue
                record = protected_records.get((pid, civil), {})
                if record.get("kind") in ("ABSENCE", "HOLIDAY") or record.get("kind") == "OFF" and record.get("locked"):
                    continue
            index.setdefault(sector_day, []).append((start, end, variable, person["role"]))

    for position, ((pid, day), options) in enumerate(choices.items()):
        if check_budget and position % 64 == 0 and expired():
            return False
        if bounded_coverage and (by_id[pid]["sector"], day) not in source_days:
            continue
        for sid, variable in options.items():
            register(pid, day, sid, variable)
    previous_day = (date.fromisoformat(data["startDate"]) - timedelta(days=1)).isoformat()
    for position, person in enumerate(employees):
        if check_budget and position % 64 == 0 and expired():
            return False
        if has_no_clock(person):
            continue
        for assignment in {a["date"]: a for a in person.get("planningHistory", []) + person["history"]}.values():
            day = assignment["date"]
            if assignment["kind"] == "WORK" and day >= previous_day and (
                    not bounded_coverage or day == previous_day and day >= person["activeFrom"] and
                    (not person.get("activeUntil") or day <= person["activeUntil"])):
                register(person["id"], day, assignment["shiftId"], 1)
    common_boundaries = _coverage_common_boundaries(relevant, index) if role_terms is not None else {}
    for demand_index, demand in enumerate(_coverage_reference_slices(relevant)):
        estimated = demand.get("estimated") is True
        if (scope == "HARD" and estimated) or (scope in ("ESTIMATED", "ADVISORY") and not estimated):
            continue
        if demand["minimum"] == 0:
            continue  # A zero floor adds no constraint or shortage; keep it only in the reported estimates.
        if expired():
            return False
        begin, finish = instant(demand["date"], demand["start"]), instant(demand["date"], demand["end"])
        intervals, points = [], {begin, finish}
        for start, end, variable, role in index.get((demand["sector"], demand["date"]), []):
            if end > begin and start < finish:
                left, right = max(begin, start), min(finish, end)
                intervals.append((left, right, variable, role))
                points.update((left, right))
        ordered = sorted(points)
        in_visible_month = (visible_month and demand['date'].startswith(visible_month + '-')
                            or comparison is not None and not visible_month)
        is_sunday = estimated and date.fromisoformat(demand['date']).weekday() == 6
        closing_window = None
        if (estimated and closing is not None and (comparison is not None or not visible_month or in_visible_month)
                and demand['start'] < closing and demand['end'] > closing - 60):
            closing_window = (instant(demand['date'], max(0, closing - 60)),
                              instant(demand['date'], closing))
        priority_key = demand['sector'], demand['date']
        if priority_key not in priority_cache:
            priority_cache[priority_key] = movement_priority(priorities, *priority_key)
        priority = priority_cache[priority_key]
        # Missing movement data is neutral, not an inferred weekend peak.
        movement_weight = (priority if priority is not None else PRIORITY['NORMAL']) if movement_enabled else 0
        for interval_index, (left, right) in enumerate(zip(ordered, ordered[1:])):
            if check_budget and interval_index % 16 == 0 and expired():
                return False
            role_available = {role: [] for role in demand['roles']}
            available = []
            if role_available:
                for start, end, variable, role in intervals:
                    if start <= left and end >= right:
                        available.append(variable)
                        if role in role_available:
                            role_available[role].append(variable)
            else:
                available = [variable for start, end, variable, _ in intervals if start <= left and end >= right]
            if estimated:
                if demand["minimum"] > 0:
                    fixed = sum(v for v in available if isinstance(v, int))
                    variables = [v for v in available if not isinstance(v, int)]
                    minimum = max(0, demand['minimum'] - fixed)
                    role_requirements = []
                    for role, floor in sorted(demand['roles'].items()):
                        members = role_available[role]
                        required = max(0, floor - sum(v for v in members if isinstance(v, int)))
                        if required:
                            role_requirements.append((required, tuple(sorted(v.index for v in members if not isinstance(v, int))), role))
                    if not minimum and not role_requirements:
                        continue
                    # References are already deduplicated per exact civil slice.
                    # Only disjoint durations with identical deficit algebra share a variable.
                    key = (minimum, tuple(sorted(v.index for v in variables)), demand['sector'],
                           tuple(role_requirements))
                    if key not in grouped:
                        grouped[key] = [variables, 0, 0, 0, 0, 0, 0, {}, {}, {}]
                    grouped[key][1] += int(right - left)
                    if is_sunday:
                        grouped[key][2] += int(right - left)
                    if in_visible_month:
                        grouped[key][3] += int(right - left)
                        if is_sunday:
                            grouped[key][4] += int(right - left)
                    grouped[key][6] += movement_weight * int(right - left)
                    if comparison is not None:
                        first = int(left - begin + demand["start"])
                        last = int(right - begin + demand["start"])
                        counts = comparison_intervals.setdefault(key, {})
                        for label in ("HORIZON", *(("MONTH",) if in_visible_month else ()),
                                      *(("SUNDAYS",) if is_sunday else ()),
                                      *(("MONTH_SUNDAYS",) if is_sunday and in_visible_month else ()),
                                      *((demand["date"],) if comparison.protect_daily_bands else ())):
                            band = label, first, last
                            counts[band] = counts.get(band, 0) + 1
                    if priority_terms is not None and priority == PRIORITY['HIGH']:
                        prioritized = grouped[key][7]
                        prioritized[priority_key] = prioritized.get(priority_key, 0) + int(right - left)
                    if daily_terms is not None:
                        daily = grouped[key][8]
                        daily[priority_key] = daily.get(priority_key, 0) + int(right - left)
                    if closing_window:
                        grouped[key][5] += max(0, int(min(right, closing_window[1]) - max(left, closing_window[0])))
                    if role_terms is not None and role_requirements:
                        # A local split from an unselected alternative must not
                        # make one date's deficit an independent frozen guard.
                        # Split coefficients on the SAME civil partition for
                        # every date; no new deficit variable or daily guard.
                        first = int(left - begin + demand['start'])
                        last = int(right - begin + demand['start'])
                        cuts = [first, *(point for point in common_boundaries[demand['sector']]
                                         if first < point < last), last]
                        temporal = grouped[key][9]
                        for part_left, part_right in zip(cuts, cuts[1:]):
                            slot, duration = (part_left, part_right), part_right - part_left
                            for label, minutes in (('HORIZON', duration),
                                    ('SUNDAY', duration if is_sunday else 0),
                                    ('VISIBLE', duration if in_visible_month else 0),
                                    ('VISIBLE_SUNDAY', duration if in_visible_month and is_sunday else 0),
                                    ('CLOSING', max(0, min(part_right, closing) - max(part_left, max(0, closing - 60)))
                                     if closing_window else 0)):
                                if minutes:
                                    temporal[label, slot] = temporal.get((label, slot), 0) + minutes
                continue
            if protected:
                # Choices are exclusive per person/day and intersecting work
                # across days cannot coexist under the model's rest constraints.
                floors = [(demand["minimum"], available), *[
                    (floor, role_available[role]) for role, floor in demand["roles"].items()]]
                for floor, members in floors:
                    required = floor - sum(value for value in members if isinstance(value, int))
                    if required <= 0:
                        continue
                    variables = [value for value in members if not isinstance(value, int)]
                    if required > len(variables):
                        minute = int(left - instant(demand["date"], 0))
                        return (f"Faixa protegida sem cobertura possível em {demand['date']} às "
                                f"{minute // 60:02d}:{minute % 60:02d}. " + PROTECTED_COVERAGE_CONFLICT)
                    clause = required, tuple(sorted(variable.index for variable in variables))
                    if clause not in emitted:
                        model.add(cp_model.LinearExpr.sum(variables) >= required)
                        emitted.add(clause)
                continue
            if not available and demand["minimum"] > 0:
                minute = int(left - instant(demand["date"], 0))
                return (f"Cobertura sem horário disponível em {demand['date']} às {minute // 60:02d}:{minute % 60:02d}. "
                        "Confira os turnos permitidos, intervalos de refeição, setor e cargo da faixa antes de alterar o efetivo.")
            model.add(cp_model.LinearExpr.sum(available) >= demand["minimum"])
            for role, floor in demand['roles'].items():
                model.add(cp_model.LinearExpr.sum(role_available[role]) >= floor)
    for index, (key, (variables, weight, sunday_weight, visible_weight, visible_sunday_weight, closing_weight, movement_weight, prioritized, daily, temporal)) in enumerate(grouped.items()):
        minimum, _, sector, roles = key
        ceiling = max(minimum, sum(required for required, _, _role in roles))
        if comparison is None:
            shortage = model.new_int_var(0, ceiling, f'coverage-gap:{index}')
            model.add(cp_model.LinearExpr.sum(variables) + shortage >= minimum)
        elif index % 32 == 0 and expired():
            return False
        role_gaps = []
        initial_role_gap = 0
        for role_index, (required, indexes, role) in enumerate(roles):
            members = [model.get_int_var_from_proto_index(i) for i in indexes]
            if members:
                gap = model.new_int_var(0, required, f'coverage-role-gap:{index}:{role_index}')
                if comparison is None:
                    model.add(cp_model.LinearExpr.sum(members) + gap >= required)
                else:
                    model.add_max_equality(gap, [0, required - cp_model.LinearExpr.sum(members)])
                if values is not None:
                    initial = max(0, required - sum(values[i] for i in indexes))
                    remember(model, values, gap, initial)
                    initial_role_gap += initial
            else:
                gap = required
                initial_role_gap += required
            role_gaps.append(gap)
            if comparison is not None:
                comparison.track_band(sector, role, gap, comparison_intervals[key])
            if role_terms is not None:
                # A Fiscal shortage is not interchangeable with a Zelador
                # shortage even when their sector's combined deficit ties.
                for scope_name, duration in (('HORIZON', weight), ('SUNDAY', sunday_weight),
                        ('VISIBLE', visible_weight), ('VISIBLE_SUNDAY', visible_sunday_weight),
                        ('CLOSING', closing_weight)):
                    if duration:
                        role_terms.setdefault((sector, role, scope_name), []).append(duration * gap)
                for (scope_name, slot), duration in temporal.items():
                    role_terms.setdefault((sector, role, scope_name, slot), []).append(duration * gap)
        if comparison is not None:
            # The initial feasibility solve must report real deficits rather
            # than choosing arbitrary excess slack in the absence of a goal.
            if not variables and all(isinstance(gap, int) for gap in role_gaps):
                shortage = max(minimum, sum(role_gaps))
            elif not minimum and len(role_gaps) == 1:
                shortage = role_gaps[0]
            else:
                shortage = model.new_int_var(0, ceiling, f'coverage-gap:{index}')
                maxima = [0, minimum - cp_model.LinearExpr.sum(variables)]
                if role_gaps:
                    maxima.append(cp_model.LinearExpr.sum(role_gaps))
                model.add_max_equality(shortage, maxima)
            if not comparison.track_sector(sector, shortage):
                return COMPARISON_CONFLICT
            comparison.track_band(sector, None, shortage, comparison_intervals[key])
        elif role_gaps:
            model.add(shortage >= sum(role_gaps))
        shortages.append(weight * shortage)
        if sector_terms is not None:
            sector_terms.setdefault(sector, []).append(weight * shortage)
        if sunday_terms is not None and sunday_weight:
            sunday_terms.setdefault(sector, []).append(sunday_weight * shortage)
        # Retain horizon guards and also protect the month presented in UI/exports.
        # Closing reuses the same shortage variables and does not invent new demand.
        if visible_sector_terms is not None and visible_weight:
            visible_sector_terms.setdefault(sector, []).append(visible_weight * shortage)
        if visible_sunday_terms is not None and visible_sunday_weight:
            visible_sunday_terms.setdefault(sector, []).append(visible_sunday_weight * shortage)
        if closing_terms is not None and closing_weight:
            closing_terms.setdefault(sector, []).append(closing_weight * shortage)
        if movement_terms is not None and movement_weight:
            term = movement_weight * shortage
            movement_terms.append(term)
            if movement_groups is not None:
                movement_groups.setdefault(sector, []).append(term)
        if priority_terms is not None:
            for sector_day, minutes in prioritized.items():
                priority_terms.setdefault(sector_day, []).append(minutes * shortage)
        # Reuse the shortage variable, but retain each civil day's duration.
        if daily_terms is not None:
            for sector_day, minutes in daily.items():
                daily_terms.setdefault(sector_day, []).append(minutes * shortage)
        if values is not None and not isinstance(shortage, int):
            present = sum(values[v.index] for v in variables)
            remember(model, values, shortage, max(0, minimum - present, initial_role_gap))
    if comparison is not None:
        guarded = comparison.constrain(model, (
            (sector_terms or {}, "horizon"), (visible_sector_terms or {}, "month"),
            (sunday_terms or {}, "sundays"), (visible_sunday_terms or {}, "monthSundays"),
            (closing_terms or {}, "closing")), expired)
        if guarded is not True:
            return guarded
    return shortages
