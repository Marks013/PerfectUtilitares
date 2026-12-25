"""Weekly workload of one person, including holidays, absences and period edges."""
from datetime import date, timedelta

from consecutive_rests import _regular_rest
from hints import december_holiday_rest_forbidden, holiday_rest_forbidden, saturday_rest_forbidden
from holiday_week import is_planning_closed_holiday, published_holiday_counts, settled_previous_week
from planning_calendar import planning_week_end, planning_week_start
from policy_reference import effective_weekly_minutes
from rest_configuration import single_rest_december_transition_week
from roster_records import days_between


def _cut_week_rests(state, context, group, neighbors, holidays, holiday_rests):
    """A week the period cuts still has two rests, counting those already known next to it.

    Rests the registration or a saved grid imposes stay: the limit only stops the
    search from adding another one. The part inside the period also takes the
    rests the unplanned days after it cannot hold.
    """
    person, pid, boundary = context.person, context.pid, context.boundary
    baseline, off, policy, closed = state.baseline, state.off, state.policy, state.closed_dates

    def fixed_or_closed(day):
        return day in closed or date.fromisoformat(day).weekday() in person['fixedOffDays']

    def imposed(day):
        old = baseline.get((pid, day), {})
        if old.get('kind') in ('ABSENCE', 'HOLIDAY') or day in holidays:
            return False
        if old.get('kind') == 'OFF' and (old.get('locked') or day in state.workbook_history
                                         or state.data.get('generationMode') == 'HOURS_ONLY'):
            return True
        return day not in state.workbook_history and (
            fixed_or_closed(day) or not context.untimed and not state.choices[pid, day])

    def known(day):
        return day in boundary and _regular_rest(day, boundary[day], context.approved_rest_days)

    def may_rest(day):
        old = baseline.get((pid, day))
        return not (holiday_rest_forbidden(policy, day) or saturday_rest_forbidden(policy, day, person, old)
                    or december_holiday_rest_forbidden(policy, person, day, old)
                    or day in state.workbook_history
                    or old and old.get('locked') and old['kind'] in ('WORK', 'DUTY'))

    employed = [day for day in neighbors
                if person['activeFrom'] <= day <= (person.get('activeUntil') or day)]
    # A closed holiday after the period is neither one of the two rests nor room for one.
    unplanned = [day for day in employed if day > state.dates[-1] and day not in boundary
                 and day not in state.operational_holidays and not is_planning_closed_holiday(day)]
    # A fixed rest or closure after the period is already one of the two.
    used = sum(map(known, employed)) + sum(map(fixed_or_closed, unplanned))
    forced = {day for day in group if imposed(day)}
    rests = forced | (holidays.intersection(group) & holiday_rests)
    lone = 0
    if person['offPattern'] == 'CONSECUTIVE':
        # A rest that cannot move may still need the partner that consecutive rests require.
        for day in rests:
            beside = [(date.fromisoformat(day) + timedelta(days=delta)).isoformat() for delta in (-1, 1)]
            lone += not any(other in rests or known(other) for other in beside)
    free = [day for day in group if day not in forced and day not in holidays
            and baseline.get((pid, day), {}).get('kind') != 'ABSENCE']
    taken = sum(off[pid, day] for day in free)
    state.conflicts.track(state.model.add(taken <= max(0, 2 - len(rests) - used, lone)), "DAYS_WORKED")
    absent = (any(baseline.get((pid, day), {}).get('kind') == 'ABSENCE' for day in group)
              or any(boundary.get(day, {}).get('kind') == 'ABSENCE' for day in employed))
    # A rest can only be called missing in a week employed in full, with every earlier day on record.
    unrecorded = len(group) + len(employed) < 7 or any(day < state.dates[0] and day not in boundary for day in employed)
    # An absence already replaces a rest, fixed rests are all a FIXED registration
    # allows and clock-only runs keep every saved day.
    if unrecorded or absent or person['offMode'] == 'FIXED' or state.data.get('generationMode') == 'HOURS_ONLY':
        return
    room = sum(may_rest(day) and not fixed_or_closed(day) for day in unplanned)
    due = min(2 - len(rests) - used - room, sum(map(may_rest, free)))
    if due > 0:
        state.conflicts.track(state.model.add(taken >= due), "DAYS_WORKED")


def add_weekly_rules(state, context, sunday_holidays):
    """Days worked, rests and hours of each civil week."""
    model, conflicts, absence_weeks, data = state.model, state.conflicts, state.absence_weeks, state.data
    policy, weeks, dates, metrics = state.policy, state.weeks, state.dates, state.metrics
    baseline, workbook_history, closed_dates, operational_holidays = state.baseline, state.workbook_history, state.closed_dates, state.operational_holidays
    generated_holidays, fixed_weekend, cutover, monthly_period = state.generated_holidays, state.fixed_weekend, state.cutover, state.monthly_period
    unconverted_civil_month, mixed_long_shifts, work, off = state.unconverted_civil_month, state.mixed_long_shifts, state.work, state.off
    choices, active = state.choices, state.active
    person, pid, untimed, mixed_days = context.person, context.pid, context.untimed, context.mixed_days
    boundary, approved_rest_days, confirmed_reduced = context.boundary, context.approved_rest_days, context.confirmed_reduced
    single_rest_days, single_rest_exception = (), 0
    extra_rest_holidays = set()  # approvals beyond the two weekly rests may have no neighbour
    for index, week in enumerate(weeks):
        group = [d for d in week['dates'] if d in active[pid]]
        if group and all(day in workbook_history for day in group):
            continue
        weekly_target = effective_weekly_minutes(person, week['endDate'], policy["_simulation"],
                                                 confirmed_reduced=confirmed_reduced)
        absences = [d for d in group if baseline.get((pid, d), {}).get("kind") == "ABSENCE"]
        holidays_in_group = {d for d in group if baseline.get((pid, d), {}).get('kind') == 'HOLIDAY'
                             or d in generated_holidays}
        closed_sundays = len(holidays_in_group & sunday_holidays)
        approved_rests = len((holidays_in_group & approved_rest_days) - sunday_holidays)
        holiday_workday_reduction = len(holidays_in_group) - closed_sundays - approved_rests
        first_cutover_week = cutover and index == 0 and len(group) == len(week['dates'])
        complete_week = len(group) == 7
        boundary_days = []
        if monthly_period and len(week['dates']) < 7 and not (cutover and index == 0):
            first = planning_week_start(week['startDate'], data)
            last = planning_week_end(week['endDate'], data)
            boundary_days = [day for day in days_between(first, last) if day < dates[0] or day > dates[-1]]
        boundary_entries = [boundary[day] for day in boundary_days if day in boundary
                            and person['activeFrom'] <= day <= (person.get('activeUntil') or day)]
        boundary_work = [a for a in boundary_entries if a['kind'] in ('WORK', 'DUTY')]
        complete_boundary = (bool(boundary_days) and len(boundary_entries) == len(boundary_days)
                             and len(group) == len(week['dates']) and not any(d in workbook_history for d in group))
        boundary_rests = 0
        weekly_approved = approved_rest_days.intersection(group)
        if complete_boundary:
            boundary_rests = sum(a['kind'] == 'OFF' for a in boundary_entries)
            absences.extend(a['date'] for a in boundary_entries if a['kind'] == 'ABSENCE')
            sundays, weekdays, approvals = published_holiday_counts(person, boundary_entries)
            closed_sundays += sundays
            holiday_workday_reduction += weekdays
            approved_rests += approvals
            weekly_approved.update(a['date'] for a in boundary_entries if a['date'] in approved_rest_days)
        boundary_minutes = sum(metrics[a['shiftId']][0] for a in boundary_work
                               if a['kind'] == 'WORK' and a.get('shiftId') in metrics)
        if fixed_weekend:
            conflicts.track(model.add(sum(work[pid, d] for d in group) <= 5 - len(boundary_work)), "DAYS_WORKED")
            if (complete_week or complete_boundary) and not absences and weekly_approved:
                conflicts.track(model.add(sum(off[pid, d] for d in group)
                                == max(0, 2 - closed_sundays) - boundary_rests - approved_rests), "DAYS_WORKED")
            unavailable = set(absences) | holidays_in_group | closed_dates
            available_weekdays = [d for d in group if date.fromisoformat(d).weekday() < 5 and d not in unavailable]
            boundary_weekdays = sum(a['kind'] not in ('HOLIDAY', 'ABSENCE') and date.fromisoformat(a['date']).weekday() < 5
                                    for a in boundary_entries) if complete_boundary else 0
            if (complete_week or complete_boundary) and len(available_weekdays) + boundary_weekdays == 5 and not untimed:
                conflicts.track(model.add(sum(metrics[s][0] * v for d in group for s, v in choices[pid, d].items())
                                == weekly_target - boundary_minutes), "WEEKLY_MINUTES")
        elif (complete_week or first_cutover_week or complete_boundary) and not absences:
            extra_rest = 0
            if single_rest_december_transition_week(policy, person, group, holidays_in_group,
                                                     mixed=week['startDate'] in mixed_days):
                # With no unavailable day, WORK and OFF partition the seven days.
                rests = sum(off[pid, day] for day in group)
                conflicts.track(model.add_linear_constraint(rests, 1, 2), "DAYS_WORKED")
                single_rest_days, single_rest_exception = group, 2 - rests
            else:
                work_target = max(0, (3 if first_cutover_week else 5) - holiday_workday_reduction)
                remaining_rests = max(0, 2 - closed_sundays) - boundary_rests
                if (remaining_rests < 0 and holiday_workday_reduction and unconverted_civil_month
                        and not weekly_approved
                        and index == 0 and complete_boundary and all(day < dates[0] for day in boundary_days)):
                    closed_weekday = bool((holidays_in_group & operational_holidays) - sunday_holidays)
                    if settled_previous_week(person, boundary_entries, closed_weekday):
                        work_target += remaining_rests
                        remaining_rests = 0
                rests = remaining_rests - approved_rests
                if complete_boundary and approved_rests and remaining_rests >= 0:
                    # Same allowance as the verifier for a week crossing the period: an approved
                    # holiday may exceed the two rests, only when published or protected rests
                    # leave no other option. It never adds a rest to an open day.
                    protected = sum(day not in holidays_in_group and (
                        day in closed_dates or day not in workbook_history
                        and date.fromisoformat(day).weekday() in person["fixedOffDays"]
                        or (old := baseline.get((pid, day), {})).get("kind") == "OFF"
                        and (old.get("locked") or day in workbook_history)) for day in group)
                    target = max(0, rests, protected)
                    if target <= remaining_rests:
                        extra_rest, rests = target - rests, target
                    if extra_rest:
                        extra_rest_holidays.update(weekly_approved.intersection(group))
                conflicts.track(model.add(sum(work[pid, d] for d in group)
                                == work_target - len(boundary_work) - extra_rest), "DAYS_WORKED")
                # Every approved holiday is already F. Excess approvals or
                # protected OFFs must conflict instead of discarding a rest.
                conflicts.track(model.add(sum(off[pid, d] for d in group) == rests), "DAYS_WORKED")
            if (complete_week or complete_boundary) and not untimed and not holiday_workday_reduction and not extra_rest:
                conflicts.track(model.add(sum(metrics[s][0] * v for d in group for s, v in choices[pid, d].items())
                                == weekly_target - boundary_minutes), "WEEKLY_MINUTES")
        else:
            conflicts.track(model.add(sum(work[pid, d] for d in group) <= 5 - len(boundary_work)), "DAYS_WORKED")
            if len(week['dates']) < 7:
                _cut_week_rests(state, context, group, boundary_days, holidays_in_group - set(absences),
                                sunday_holidays | approved_rest_days)
        if absences and (complete_week or first_cutover_week or complete_boundary):
            absent = set(absences)
            # A holiday covered by the absence reduces the week only once.
            due = ((3 if first_cutover_week else 5) - len(absent) - len(boundary_work)
                   - holiday_workday_reduction + len(holidays_in_group & absent))
            absence_weeks.add(model, [(work[pid, d], [(metrics[s][0], v) for s, v in choices[pid, d].items()])
                                      for d in group], due, 0 if untimed else round(weekly_target / 5))
        if group and week['startDate'] in mixed_days:
            boundary_long = sum(a['kind'] == 'WORK' and a.get('shiftId') in mixed_long_shifts
                                for a in boundary_work)
            conflicts.track(model.add(sum(v for d in group for s, v in choices[pid, d].items()
                                          if s in mixed_long_shifts) <= 2 - boundary_long), "WEEKLY_MINUTES")
            if complete_boundary and not absences and not holiday_workday_reduction:
                conflicts.track(model.add(sum(v for d in group for s, v in choices[pid, d].items()
                                              if s in mixed_long_shifts) == 2 - boundary_long), "WEEKLY_MINUTES")
        if not untimed:
            minutes_limit = min(weekly_target, policy["weeklyLimit"] * 60) - boundary_minutes
            conflicts.track(model.add(sum(metrics[s][0] * v for d in group for s, v in choices[pid, d].items())
                            <= (minutes_limit if complete_boundary else max(0, minutes_limit))), "WEEKLY_MINUTES")
    return single_rest_days, single_rest_exception, extra_rest_holidays
