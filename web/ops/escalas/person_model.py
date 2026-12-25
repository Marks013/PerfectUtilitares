"""Assemble the model of one person from its decisions, labour rules and preferences."""
from dataclasses import dataclass
from datetime import date, timedelta

from consecutive_rests import add_consecutive_rests
from holiday_week import approved_holiday_rest_dates
from labor_constraints import _civil_rest, _historical_weekdays, _rest, _streaks
from person_days import add_person_days
from person_weeks import add_weekly_rules
from policy_reference import effective_weekly_hours
from rest_configuration import add_variable_rest_constraints
from roster_records import _has_reduced_clock, _optional_person_days, has_no_clock
from shift_rules import _preserved_fpre136_work_period, _single_work_period, exceeds_work_block_limit
from weekend_balance import available_weekends


@dataclass
class ScheduleState:
    """The model being built: the branch calendar it reads and the terms each person adds."""

    model: object
    conflicts: object
    absence_weeks: object
    control: object
    data: object
    policy: object
    weeks: object
    dates: object
    shifts: object
    metrics: object
    baseline: object
    workbook_history: object
    optional_workbook_history: object
    current_dates: object
    closed_dates: object
    operational_holidays: object
    additional_holidays: object
    generated_holidays: object
    fixed_weekend: object
    cutover: object
    monthly_period: object
    unconverted_civil_month: object
    mixed_sectors: object
    mixed_long_shifts: object
    beyond_closing: object
    shift_calendar: object
    started: object
    work: object
    off: object
    choices: object
    history: object
    active: object
    preference_terms: object
    stability_terms: object
    people_changed: object
    tie_terms: object
    weekend_totals: object
    mixed_people: object


@dataclass
class PersonContext:
    """What the rules of one person share."""

    person: object
    pid: object
    fixed_reduced_hours: object
    untimed: object
    mixed_days: object
    prior: object
    future: object
    boundary: object
    approved_rest_days: object
    reference_shifts: object
    manual_by_date: object
    confirmed_reduced: object
    person_shift_calendar: object
    optional_days: object


def add_person(state, person):
    """Add one person's decisions, rules and soft terms; return a conflict response, if any."""
    model, conflicts, control, data = state.model, state.conflicts, state.control, state.data
    policy, weeks, dates, shifts = state.policy, state.weeks, state.dates, state.shifts
    metrics, baseline, workbook_history, optional_workbook_history = state.metrics, state.baseline, state.workbook_history, state.optional_workbook_history
    operational_holidays, mixed_sectors, beyond_closing, shift_calendar = state.operational_holidays, state.mixed_sectors, state.beyond_closing, state.shift_calendar
    work, off, choices, history = state.work, state.off, state.choices, state.history
    active, preference_terms, weekend_totals, mixed_people = state.active, state.preference_terms, state.weekend_totals, state.mixed_people
    pid = person["id"]
    fixed_reduced_hours = data.get("generationMode") == "HOURS_ONLY" and _has_reduced_clock(person)
    untimed = has_no_clock(person)
    mixed_days = set()
    if (not untimed and person["sector"] in mixed_sectors and person["weeklyHours"] == 42
            and person.get("simulationDailyMinutes") is None):
        mixed_days = {day for week in weeks
                      if effective_weekly_hours(person, week['endDate']) == 42
                      for day in week['dates']}
    if mixed_days:
        mixed_people.add(pid)
    prior = {a["date"]: a for a in person.get("planningHistory", []) + person["history"]}
    history[pid] = prior
    future_limit = (date.fromisoformat(dates[-1]) + timedelta(days=21)).isoformat()
    future = {a["date"]: a for a in person.get("planningFuture", [])
              if dates[-1] < a["date"] <= future_limit}
    # Published neighboring assignments constrain the boundary, not fairness history.
    boundary = {**prior, **future}
    approved_rest_days = approved_holiday_rest_dates(person,
        (baseline[pid, day] for day in dates if (pid, day) in baseline), operational_holidays, dates[0], dates[-1])
    approved_rest_days = {day for day in approved_rest_days
                          if (baseline.get((pid, day), {}) if day in dates else boundary.get(day, {})).get('kind') == 'HOLIDAY'}
    reference_shifts = person["shiftIds"]
    fixed_import = person.get("fixedImportedShiftId")
    # A duration marker alone is only a simulation hint. Outside simulation
    # it must agree with the person's actual fixed clock.
    confirmed_reduced = (fixed_import in reference_shifts and fixed_import in metrics
                         and metrics[fixed_import][0] == person.get("simulationDailyMinutes"))
    manual_by_date = person.get("manualShiftByDate", {})
    preserved_period = _preserved_fpre136_work_period(person, shifts.get(fixed_import)) if fixed_import in reference_shifts else None

    def person_shift_calendar(sid, day):
        # Cache on admission, not only shift/date: sharing a clock ID does not share provenance.
        preserve_block = preserved_period is not None and (
            sid == fixed_import or manual_by_date.get(day) == sid and _single_work_period(shifts[sid]) == preserved_period)
        return shift_calendar(sid, day, day in mixed_days, preserve_block)

    if fixed_import in reference_shifts:
        reference_shifts = [fixed_import]
    elif data.get("generationMode") == "REST_ONLY":
        durations = set()
        reference_shifts = []
        for sid in person["shiftIds"]:
            duration = metrics[sid][0]
            if sid not in beyond_closing and duration not in durations and not exceeds_work_block_limit(shifts[sid]):
                reference_shifts.append(sid)
                durations.add(duration)
    optional_days = _optional_person_days(data, person, optional_workbook_history, workbook_history, dates)
    active[pid] = [d for d in dates if person["activeFrom"] <= d
                   and (not person.get("activeUntil") or d <= person["activeUntil"])
                   and (d not in optional_days or (pid, d) in baseline)]
    context = PersonContext(
        person=person, pid=pid, fixed_reduced_hours=fixed_reduced_hours, untimed=untimed, mixed_days=mixed_days,
        prior=prior, future=future, boundary=boundary, approved_rest_days=approved_rest_days,
        reference_shifts=reference_shifts, manual_by_date=manual_by_date, confirmed_reduced=confirmed_reduced,
        person_shift_calendar=person_shift_calendar, optional_days=optional_days)
    sunday_holidays = add_person_days(state, context)
    if isinstance(sunday_holidays, dict):
        return sunday_holidays
    weekly = add_weekly_rules(state, context, sunday_holidays)
    add_variable_rest_constraints(model, person, dates, off, baseline, policy, conflicts)
    rest_start = len(model.proto.constraints)
    _streaks(model, person, dates, work, off, boundary, active[pid], policy, baseline=baseline)
    _rest(model, person, dates, active[pid], choices, off, boundary, metrics, policy)
    civil_weekends = _civil_rest(model, person, dates, active[pid], choices, work, off, boundary, shifts,
                                 person_shift_calendar, workbook_history, policy['_workbookRotationStart'])
    conflicts.track_range(model, rest_start, "REST")
    holiday_rests = sunday_holidays | approved_rest_days
    add_consecutive_rests(state, context, holiday_rests, weekly)
    if person["offPattern"] == "PREFER_CONSECUTIVE":
        for day in active[pid]:
            if control is not None:
                control.checkpoint()
            tomorrow = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
            if (pid, tomorrow) in off:
                pair = model.new_bool_var(f"pair:{pid}:{day}")
                model.add_min_equality(pair, [1 if member in holiday_rests else off[pid, member]
                                             for member in (day, tomorrow)])
                preference_terms.append(-pair)
    for weekday in (5, 6):
        weekends = [d for d in active[pid] if date.fromisoformat(d).weekday() == weekday]
        if (weekday == 5 and policy['_restRulesVersion'] >= 2
                and policy['_generationMode'] == 'HOURS_ONLY'):
            weekends = [d for d in weekends if baseline[pid, d]['kind'] != 'OFF']
        historical, known = _historical_weekdays(prior, shifts, dates[0], weekday)
        available = available_weekends(person, weekends, baseline, policy)
        # Explicit unavailable dates are not opportunities or a rotation debt.
        opportunities = len(available) + known if available else 0
        weekend_totals[weekday][pid] = (sum(civil_weekends[d] for d in available) + historical, opportunities)
    return None
