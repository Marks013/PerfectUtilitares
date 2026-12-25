"""Hard limits of one person: rest streaks, rest between shifts and Sunday rotation."""
from datetime import date, timedelta

from hints import closed_holiday_dates
from holiday_week import approved_holiday_rest_dates
from planning_calendar import planning_week_start
from roster_records import days_between, has_no_clock
from shift_rules import instant, occupied_dates, sunday_limit


def _variable_rest_streaks(model, person, dates, off, prior, active, baseline, policy):
    """Cap variable regular OFF runs without rewriting imposed boundary records."""
    if person['offMode'] != 'VARIABLE':
        return
    pid = person['id']
    active_set = set(active) - set(policy.get('_workbookHistoryDates', ()))
    first = policy.get('_workbookRotationStart') or (date.fromisoformat(dates[0]) - timedelta(days=3)).isoformat()
    last = (date.fromisoformat(dates[-1]) + timedelta(days=3)).isoformat()
    timeline = days_between(first, last)
    calendar = {'planningWeekStartsOn': policy.get('_planningWeekStartsOn', 'MONDAY')}
    week_for = [planning_week_start(day, calendar) for day in timeline]
    closed = set(policy['closedDates'])
    mutable = {day for day in active_set if (pid, day) in off and day not in closed
               and baseline.get((pid, day), {}).get('kind') not in ('ABSENCE', 'HOLIDAY')
               and not baseline.get((pid, day), {}).get('locked')
               and date.fromisoformat(day).weekday() not in person['fixedOffDays']}
    approved = approved_holiday_rest_dates(person, baseline.values(), closed_holiday_dates(policy), dates[0], dates[-1])
    terms = [1 if day in approved and (baseline.get((pid, day), {}) if day in dates
              else prior.get(day, {})).get('kind') == 'HOLIDAY'
             else off.get((pid, day), int(prior.get(day, {}).get('kind') == 'OFF')) for day in timeline]
    for end in range(2, len(timeline)):
        for length in (3, 4):
            start = end - length + 1
            if start < 0 or (week_for[start] == week_for[end]) != (length == 3):
                continue  # Three permitted only across two weeks; four are never newly allowed.
            if mutable.isdisjoint(timeline[start:end + 1]):
                continue  # Fully imposed OFFs and historical-only windows remain intact.
            model.add(sum(terms[start:end + 1]) <= length - 1)


def _streaks(model, person, dates, work, off, prior, active, policy, baseline=None):
    pid = person["id"]
    _variable_rest_streaks(model, person, dates, off, prior, active, baseline or {}, policy)
    mutable_dates = set(active) - set(policy.get('_workbookHistoryDates', ()))
    first = policy.get('_workbookRotationStart') or (date.fromisoformat(dates[0]) - timedelta(days=21)).isoformat()
    timeline = days_between(first, max([dates[-1], *prior]))
    maximum = min(5, policy["maxConsecutiveWorkDays"])
    for end in range(maximum, len(timeline)):
        window = timeline[end - maximum:end + 1]
        if mutable_dates.isdisjoint(window):
            continue
        terms = [work.get((pid, d), int(prior.get(d, {}).get("kind") in ("WORK", "DUTY"))) for d in window]
        model.add(sum(terms) <= maximum)
    sundays = [d for d in timeline if date.fromisoformat(d).weekday() == 6]
    for end, day in enumerate(sundays):
        maximum = sunday_limit(person, day)
        if end < maximum:
            continue
        window = sundays[end - maximum:end + 1]
        if not mutable_dates.isdisjoint(window):
            model.add(sum(work.get((pid, d), int(prior.get(d, {}).get("kind") in ("WORK", "DUTY")))
                          for d in window) <= maximum)


def _historical_weekdays(prior, shifts, start, weekday):
    first = (date.fromisoformat(start) - timedelta(days=21)).isoformat()
    occupied = set()
    known = {day for day, entry in prior.items() if first <= day < start
             and date.fromisoformat(day).weekday() == weekday and entry["kind"] in ("WORK", "DUTY", "OFF")}
    for day, entry in prior.items():
        if entry["kind"] not in ("WORK", "DUTY"):
            continue
        civil_days = {day} if entry["kind"] == "DUTY" else occupied_dates(day, shifts[entry["shiftId"]])
        occupied.update(civil for civil in civil_days if first <= civil < start and date.fromisoformat(civil).weekday() == weekday)
    return len(occupied), len(known | occupied)


def _rest(model, person, dates, active_days, choices, off, prior, metrics, policy):
    if has_no_clock(person):
        return  # No timestamps exist to establish an hourly rest interval.
    pid = person["id"]
    current_dates = set(dates) - set(policy.get('_workbookHistoryDates', ()))
    holidays = closed_holiday_dates(policy)
    events = {}
    first_relevant = (date.fromisoformat(dates[0]) - timedelta(days=5)).isoformat()
    for day, entry in prior.items():
        if entry["kind"] == "WORK" and day >= first_relevant:
            events.setdefault(day, []).append((entry["shiftId"], 1))
    for day in active_days:
        options = choices[pid, day]
        if options:
            events.setdefault(day, []).extend(options.items())
    origin, daily = instant(dates[0], 0), []
    for day, options in sorted(events.items()):
        starts = [int(instant(day, metrics[sid][1]) - origin) for sid, _ in options]
        finishes = [int(instant(day, metrics[sid][2]) - origin) for sid, _ in options]
        variables = [variable for _, variable in options]
        if len(options) == 1 and isinstance(variables[0], int) and variables[0] == 1:
            daily.append((day, date.fromisoformat(day).toordinal(), starts[0], finishes[0], 1, starts[0], finishes[0]))
            continue
        present = model.new_bool_var(f'rest-present:{pid}:{day}')
        model.add_max_equality(present, variables)
        low, high = min(starts) - 1, max(finishes) + 1
        begin = model.new_int_var(min(starts), high, f'rest-start:{pid}:{day}')
        finish = model.new_int_var(low, max(finishes), f'rest-end:{pid}:{day}')
        model.add_min_equality(begin, [start + (1 - variable) * (high - start)
                                       for start, variable in zip(starts, variables)])
        model.add_max_equality(finish, [end - (1 - variable) * (end - low)
                                       for end, variable in zip(finishes, variables)])
        daily.append((day, date.fromisoformat(day).toordinal(), begin, finish, present, min(starts), max(finishes)))
    for index, (day, ordinal, _begin, finish, present, _earliest, latest) in enumerate(daily):
        for next_day, next_ordinal, begin, _finish, next_present, earliest, _latest in daily[index + 1:]:
            delta = next_ordinal - ordinal
            if delta > 5:
                break
            if day not in current_dates and next_day not in current_dates:
                continue
            conditions = [v for v in (present, next_present) if not isinstance(v, int)]
            if earliest - latest < policy['minInterShiftMinutes']:
                model.add(begin - finish >= policy['minInterShiftMinutes']).only_enforce_if(conditions)
            if delta > 1 and earliest - latest < policy['minWeeklyRestMinutes']:
                for middle in days_between(day, next_day)[1:-1]:
                    resting = 1 if middle in holidays else off.get((pid, middle), int(prior.get(middle, {}).get('kind') in ('OFF', 'HOLIDAY')))
                    if isinstance(resting, int) and not resting:
                        continue
                    enforcement = conditions + ([] if isinstance(resting, int) else [resting])
                    model.add(begin - finish >= policy['minWeeklyRestMinutes']).only_enforce_if(enforcement)


def _civil_rest(model, person, dates, active_days, choices, work, off, prior, shifts, shift_calendar,
                workbook_history=frozenset(), rotation_start=None):
    pid = person["id"]
    current_dates = set(dates) - workbook_history
    affected_civil_dates = set(current_dates)
    weekend_terms = {}
    untimed = has_no_clock(person)
    for day in active_days:
        if untimed and date.fromisoformat(day).weekday() in (5, 6):
            weekend_terms.setdefault(day, []).append(work[pid, day])
        for sid, variable in choices[pid, day].items():
            for occupied in shift_calendar(sid, day)[0]:
                crosses_scope = day in current_dates or occupied in current_dates
                if day in current_dates:
                    affected_civil_dates.add(occupied)
                if occupied != day and crosses_scope and (pid, occupied) in off:
                    model.add(variable + off[pid, occupied] <= 1)
                if occupied != day and crosses_scope and prior.get(occupied, {}).get("kind") in ("OFF", "ABSENCE", "HOLIDAY"):
                    model.add(variable == 0)
                if date.fromisoformat(occupied).weekday() in (5, 6):
                    weekend_terms.setdefault(occupied, []).append(variable)
    for day, assignment in prior.items():
        if assignment["kind"] not in ("WORK", "DUTY"):
            continue
        occupied_days = {day} if assignment["kind"] == "DUTY" else occupied_dates(day, shifts[assignment["shiftId"]])
        for occupied in occupied_days:
            if occupied in current_dates and (pid, occupied) in off:
                model.add(off[pid, occupied] == 0)
            if date.fromisoformat(occupied).weekday() in (5, 6):
                weekend_terms.setdefault(occupied, []).append(1)
    first = (date.fromisoformat(dates[0]) - timedelta(days=21)).isoformat()
    timeline = days_between(first, max([dates[-1], *prior, *affected_civil_dates]))
    sundays = [d for d in timeline if (not rotation_start or d >= rotation_start) and date.fromisoformat(d).weekday() == 6]
    occupied_weekends = {}
    for day in timeline:
        if date.fromisoformat(day).weekday() not in (5, 6):
            continue
        present = model.new_bool_var(f"weekend-occupied:{pid}:{day}")
        terms = weekend_terms.get(day, [])
        if terms:
            model.add_max_equality(present, terms)
        else:
            model.add(present == 0)
        occupied_weekends[day] = present
    for end, day in enumerate(sundays):
        cap = sunday_limit(person, day)
        if end < cap:
            continue
        group = sundays[end - cap:end + 1]
        if not affected_civil_dates.isdisjoint(group):
            model.add(sum(occupied_weekends[d] for d in group) <= cap)
    return occupied_weekends
