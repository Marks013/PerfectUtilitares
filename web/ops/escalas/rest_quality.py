"""Monthly rest quality; reported facts remain distinct from adjustable decisions."""
from datetime import date, timedelta
from holiday_week import approved_holiday_rest_dates, closed_holiday_dates
from optimization import remember
from planning_calendar import planning_month_period, planning_week_start

TARGET_MONTHLY_PAIRS = 2

def calendar_days(first, last):
    start, end = date.fromisoformat(first), date.fromisoformat(last)
    return [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]

def visible_month(data):
    if data.get('periodMode') == 'PAYROLL_21_20':
        return None  # Every date of the 21–20 horizon is visible.
    if data.get('visibleMonth'):
        return data['visibleMonth']
    if not data.get('startDate') or not data.get('endDate'):
        return None
    first, last = date.fromisoformat(data['startDate']), date.fromisoformat(data['endDate'])
    if last < first:
        return None
    middle = first + timedelta(days=((last - first).days + 1) // 2)
    month = middle.strftime('%Y-%m')
    try:
        period = planning_month_period(month, data)
    except ValueError:
        return None
    if data['startDate'] == period['startDate'] and data['endDate'] == period['endDate']:
        return month
    return None

def visible_day_checker(data):
    month = visible_month(data)
    if month:
        prefix = month + '-'
        return lambda day: day.startswith(prefix)
    first, last = data['startDate'], data['endDate']
    return lambda day: first <= day <= last

def mutable_rest(person, day, data, records):
    old = records.get(day, {})
    return (person.get('offMode') == 'VARIABLE' and person.get('offPattern') == 'ANY'
        and data['startDate'] <= day <= data['endDate']
        and person['activeFrom'] <= day and (not person.get('activeUntil') or day <= person['activeUntil'])
        and not old.get('locked') and old.get('kind') not in ('ABSENCE', 'HOLIDAY')
        and day not in data['policy']['closedDates']
        and date.fromisoformat(day).weekday() not in person['fixedOffDays'])

def assignment_index(assignments):
    index = {}
    for item in assignments:
        index.setdefault(item['employeeId'], []).append(item)
    return index

def person_records(person, assignments):
    records = {item['date']: item for item in person.get('planningHistory', []) + person['history']
               + person.get('planningFuture', [])}
    records.update({item['date']: item for item in assignments if item['employeeId'] == person['id']})
    return records

def rest_pair_summary(data, assignments=None):
    assignments = data['assignments'] if assignments is None else assignments
    indexed = assignment_index(assignments)
    in_visible = visible_day_checker(data)
    summary = {'targetMonthlyPairs': TARGET_MONTHLY_PAIRS, 'totalPairs': 0, 'imposedPairs': 0,
               'adjustablePairs': 0, 'correctableExcess': 0, 'peopleAboveTarget': 0,
               'concentration': 0, 'weeklyRepetitions': 0, 'people': []}
    for person in data['employees']:
        if person.get('planningEnabled') is False:
            continue
        records = person_records(person, indexed.get(person['id'], []))
        approved = approved_holiday_rest_dates(person, data['assignments'], closed_holiday_dates(data['policy']),
                                               data['startDate'], data['endDate'])
        def regular_rest(day):
            kind = records.get(day, {}).get('kind')
            return kind == 'OFF' or kind == 'HOLIDAY' and day in approved
        total, imposed, weeks = 0, 0, set()
        for after, record in records.items():
            if not regular_rest(after) or not in_visible(after):
                continue
            if after < person['activeFrom'] or person.get('activeUntil') and after > person['activeUntil']:
                continue
            before = (date.fromisoformat(after) - timedelta(days=1)).isoformat()
            if not regular_rest(before):
                continue
            total += 1
            if not any(mutable_rest(person, day, data, records) for day in (before, after)):
                imposed += 1
            else:
                weeks.add(date.fromisoformat(planning_week_start(after, data)))
        adjustable = total - imposed
        excess = max(0, total - TARGET_MONTHLY_PAIRS) - max(0, imposed - TARGET_MONTHLY_PAIRS)
        repetitions = sum(week + timedelta(days=7) in weeks for week in weeks)
        detail = {'employeeId': person['id'], 'totalPairs': total, 'imposedPairs': imposed,
                  'adjustablePairs': adjustable, 'correctableExcess': excess, 'weeklyRepetitions': repetitions}
        summary['people'].append(detail)
        for key in ('totalPairs', 'imposedPairs', 'adjustablePairs', 'correctableExcess', 'weeklyRepetitions'):
            summary[key] += detail[key]
        summary['peopleAboveTarget'] += int(excess > 0)
        summary['concentration'] += adjustable * (adjustable - 1) // 2
    return summary

def build_rest_quality(model, data, employees, off, values, groups):
    """Keep monthly excess and group totals, without freezing every person's pairs."""
    indexed = assignment_index(data['assignments'])
    in_visible = visible_day_checker(data)
    first = (date.fromisoformat(data['startDate']) - timedelta(days=1)).isoformat()
    last = (date.fromisoformat(data['endDate']) + timedelta(days=1)).isoformat()
    timeline = calendar_days(first, last)
    pairs = [(before, after, in_visible(after)) for before, after in zip(timeline, timeline[1:])]
    by_person, excess, horizon, outside = {}, {}, {}, {}
    for person in employees:
        if person.get('offMode') != 'VARIABLE' or person.get('offPattern') != 'ANY':
            continue
        pid = person['id']
        records = person_records(person, indexed.get(pid, []))
        approved = approved_holiday_rest_dates(person, data['assignments'], closed_holiday_dates(data['policy']),
                                               data['startDate'], data['endDate'])
        monthly, forced, adjustable = [], [], []
        full, padding = [], {}
        for before, after, visible in pairs:
            if after < person['activeFrom'] or person.get('activeUntil') and after > person['activeUntil']:
                continue
            if (pid, before) not in off and (pid, after) not in off:
                continue
            members = [1 if day in approved and records.get(day, {}).get('kind') == 'HOLIDAY'
                       else off.get((pid, day), int(records.get(day, {}).get('kind') == 'OFF'))
                       for day in (before, after)]
            pair = model.new_bool_var(f'rest-pair:{pid}:{before}')
            model.add_min_equality(pair, members)
            initial = min(values[item.index] if not isinstance(item, int) else item for item in members)
            remember(model, values, pair, initial)
            mutable = any(mutable_rest(person, day, data, records) for day in (before, after))
            if mutable:
                full.append(pair)
                if not visible:
                    padding.setdefault(after[:7], []).append(pair)
            if visible:
                monthly.append(pair)
                if mutable:
                    adjustable.append(pair)
                else:
                    forced.append(pair)
        by_person[pid], horizon[pid], outside[pid] = adjustable, full, padding
        forced_value = sum(values[term.index] for term in forced)
        variable = model.new_int_var(0, len(monthly), f'rest-excess:{pid}')
        model.add_max_equality(variable, [0, sum(monthly) - max(TARGET_MONTHLY_PAIRS, forced_value)])
        remember(model, values, variable,
                 max(0, sum(values[term.index] for term in monthly) - max(TARGET_MONTHLY_PAIRS, forced_value)))
        excess[pid] = variable
    guard = list(excess.values())
    guard.extend(sum(terms) for months in outside.values() for terms in months.values())
    for members in groups:
        for collection in (by_person, horizon):
            terms = [term for pid in members for term in collection.get(pid, [])]
            if terms:
                guard.append(sum(terms))
    count = sum(len(terms) for terms in by_person.values())
    # One corrected excess dominates every possible monthly pair reduction.
    objective = (count + 1) * sum(excess.values()) + sum(term for terms in by_person.values() for term in terms)
    return {'objective': objective, 'people': by_person, 'excess': excess, 'guards': guard}
