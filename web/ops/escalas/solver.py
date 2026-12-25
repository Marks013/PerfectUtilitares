"""Bounded production scheduling with separate Sunday rotation and preserved hard rules."""
import time
from datetime import date
from functools import lru_cache

from ortools.sat.python import cp_model

import runtime_settings
from absence_week import AbsenceWeeks
from control import SolveTimedOut
from coverage_comparison import COMPARISON_CONFLICT
from coverage_model import _coverage
from coverage_service_protection import SERVICE_CONFLICT, add_service_protection
from cutover_rest import (_balance_cutover_seed, _cutover_rest_score, _opening_seed_preserves_saved_days,
                          _pin_outside_opening, _preserve_opening_pair_limits)
from diagnostics import ConflictRegistry
from hints import closed_holiday_dates, paid_holiday_dates
from leadership import leadership_objective, leadership_summary
from model_input import (ModelInputError, coverage_advisory_estimate_dates, december_workbook_rotation_start,
                         optional_workbook_history_dates, training_coverage_exclusions, validate_fixed_rest_settings,
                         validate_manual_shifts, validate_planning_horizon, validate_training_coverage_exclusions)
from optimization import ImprovementContext, Snapshot, improve, improve_sector_presence
from person_model import ScheduleState, add_person
from planning_calendar import (is_civil_month_period, is_december_cutover, is_monthly_planning_period,
                               planning_week_starts_on, planning_weeks)
from responses import PROTECTED_COVERAGE_CONFLICT, _contract_conflict, _response
from rest_configuration import effective_rest_input, fixed_weekend_profile
from rest_goals import _clock_profiles, _rest_distribution, _rest_unstaffed_cells, _spacing_priority, _weekend_group_key
from rest_quality import build_rest_quality
from roster_records import (_coverage_month, _optional_person_days, _read_assignments, _workbook_history_dates,
                            days_between, has_no_clock, retained_disabled_records)
from runtime_settings import RANDOM_SEED, REST_PAIR_PROCESS_TIMEOUT_SECONDS, REST_PAIR_SEARCH_SECONDS
from seed_hints import _composed_decision_hints, _feasibility_hints, _seed_hint_state
from seed_repairs import _preserve_daily_timed_presence, _repair_clock_fixes, _rest_repair_groups
from shift_rules import _is_mixed_42_long_shift, admissible, occupied_dates, shift_metrics
from sunday_peak import build_sunday_peaks
from weekend_balance import preserve_sunday_presence, sunday_distribution, weekend_objectives


def solve(data, control=None):
    """Check preservation contracts before allocating or optimizing any days."""
    started = time.monotonic()
    validate_planning_horizon(data)
    training = validate_training_coverage_exclusions(data)
    validate_manual_shifts(data)
    validate_fixed_rest_settings(data)
    data = effective_rest_input(data)
    hours_only = data.get('generationMode') == 'HOURS_ONLY'
    baseline = {(a['employeeId'], a['date']): a for a in data['assignments']}
    if hours_only and len(baseline) != len(data['assignments']):
        return _contract_conflict(started, 'A grade contém dias duplicados. Corrija a grade antes de ajustar horários.')
    dates = days_between(data['startDate'], data['endDate'])
    fixed_weekend = fixed_weekend_profile(data['policy'])
    workbook_history = _workbook_history_dates(data, dates)
    optional_workbook_history = optional_workbook_history_dates(data)
    closed = set(data['policy']['closedDates'])
    holidays = closed_holiday_dates(data['policy'])
    for person in data['employees']:
        if person.get('planningEnabled') is False:
            continue
        optional_days = _optional_person_days(data, person, optional_workbook_history, workbook_history, dates)
        for day in dates:
            if day < person['activeFrom'] or person.get('activeUntil') and day > person['activeUntil']:
                continue
            old = baseline.get((person['id'], day))
            if day in optional_days and old is None:
                continue
            if hours_only and old is None:
                return _contract_conflict(started, 'Apenas horários exige uma grade completa para todas as datas ativas. Complete ou selecione a grade antes de continuar.')
            if hours_only and old['kind'] in ('WORK', 'DUTY'):
                if (old['kind'] == 'DUTY') != has_no_clock(person):
                    return _contract_conflict(started, 'O tipo de dia da grade não combina com o perfil de horário. Revise o perfil sem substituir os dias da grade.')
            protected_kind = old and old['kind'] in ('ABSENCE', 'HOLIDAY')
            if (fixed_weekend and day not in workbook_history and old and (hours_only or old.get('locked'))
                    and not protected_kind and day not in holidays
                    and (old['kind'] == 'OFF') != (day in closed or date.fromisoformat(day).weekday() >= 5)):
                return _contract_conflict(started, 'Há um dia protegido incompatível com as folgas fixas de sábado e domingo. A grade foi preservada.')
    response = _solve(data, control, started)
    # Only the authenticated elective presence pass may retry without the saved
    # reference. Mandatory demand rows and explicit coverage floors stay intact.
    if (response['status'] == 'INFEASIBLE' and '_restPairTarget' in data
            and '_coverageServiceProtection' in data and '_coverageComparison' in data
            and '_coverageProtection' not in data):
        retry_started = time.monotonic()
        process_deadline = started + REST_PAIR_PROCESS_TIMEOUT_SECONDS
        deadline = min(process_deadline, getattr(control, 'deadline', process_deadline))
        if retry_started + runtime_settings.MAX_SECONDS + 1 <= deadline:  # Leave time to return the result.
            elective_fields = {'_restPairTarget', '_coverageComparison', '_coverageServiceProtection'}
            retry = {key: value for key, value in data.items() if key not in elective_fields}
            response = _solve(retry, control, retry_started)
            response['coverageReferenceAdvisory'] = True
            response['wallTimeSeconds'] = round(time.monotonic() - started, 3)
    if training and response['status'] in ('OPTIMAL', 'FEASIBLE'):
        retained = set()
        for item in response['assignments']:
            key = item['employeeId'], item['date']
            if key in training:
                old = training[key]
                if key in retained or item.get('locked') is not True or (
                        item['kind'], item.get('shiftId')) != (old['kind'], old.get('shiftId')):
                    return _contract_conflict(started, 'O cálculo não preservou uma jornada de treinamento protegida.')
                retained.add(key)
        if retained != training.keys():
            return _contract_conflict(started, 'O cálculo não preservou uma jornada de treinamento protegida.')
    if hours_only and response['status'] in ('OPTIMAL', 'FEASIBLE'):
        proposed = {(a['employeeId'], a['date']): a for a in response['assignments']}
        result = []
        for key, old in baseline.items():
            new = proposed.get(key, old)
            if new['kind'] != old['kind'] or old.get('locked') and new.get('shiftId') != old.get('shiftId'):
                return _contract_conflict(started, 'Os horários permitidos conflitam com os dias ou bloqueios da grade. Revise as referências de horário.')
            item = dict(old)
            if old['kind'] == 'WORK' and not old.get('locked'):
                item['shiftId'] = new['shiftId']
            result.append(item)
        if any(key not in baseline for key in proposed):
            return _contract_conflict(started, 'O ajuste de horários tentou criar uma data ausente da grade. Revise a grade de referência.')
        response['assignments'] = result
    return response


def _solve(data, control=None, started=None):
    started = time.monotonic() if started is None else started
    presence_recovery = "_restPairTarget" in data
    budget_seconds = REST_PAIR_SEARCH_SECONDS if presence_recovery else runtime_settings.MAX_SECONDS
    if control is not None:
        control.checkpoint()
    weeks = planning_weeks(data)
    dates = [day for week in weeks for day in week['dates']]
    workbook_history = _workbook_history_dates(data, dates)
    training = training_coverage_exclusions(data)
    current_dates = set(dates) - workbook_history
    optional_workbook_history = optional_workbook_history_dates(data)
    if workbook_history:
        data = {**data, "demands": [demand for demand in data["demands"] if demand["date"] not in workbook_history]}
    cutover = is_december_cutover(data)
    monthly_period = is_monthly_planning_period(data)
    unconverted_civil_month = is_civil_month_period(data) and not data.get('planningCalendarSource')
    employees = sorted((p for p in data["employees"] if p.get("planningEnabled") is not False), key=lambda e: e["id"])
    if not 1 <= len(employees) <= 250:
        raise ModelInputError("employees", "REQUIRED")
    policy = {**data["policy"], "_simulation": data.get("simulation") is True,
              "_visibleMonth": _coverage_month(data),
              "_planningWeekStartsOn": planning_week_starts_on(data),
              "_periodMode": data.get('periodMode'),
              "_restRulesVersion": data.get('restRulesVersion', 1),
              "_generationMode": data.get('generationMode'),
              "_singleRestDec2026Transition": cutover and data["policy"].get("allowSingleRestDec2026Transition") is True,
              "_workbookRotationStart": december_workbook_rotation_start(data),
              "_workbookHistoryDates": workbook_history,
              "_trainingCoverageExclusions": training}
    mixed_sectors = set(data.get("mixed42Sectors", [])) if data["defaultWeeklyHours"] == 42 else set()
    mixed_people = set()
    shifts = {s["id"]: s for s in data["shifts"]}
    metrics = {key: shift_metrics(value) for key, value in shifts.items()}
    mixed_long_shifts = {sid for sid, shift in shifts.items() if _is_mixed_42_long_shift(shift)}
    closing = data.get('storeClosingMinutes')
    beyond_closing = {sid for sid, shift in shifts.items() if any(
        segment['start'] < 0 or segment['end'] > closing for segment in shift['segments'])} if closing is not None else set()
    baseline = {(a["employeeId"], a["date"]): a for a in data["assignments"]}
    closed_dates = set(policy["closedDates"])
    operational_holidays = closed_holiday_dates(policy)
    additional_holidays = operational_holidays - paid_holiday_dates(policy)
    generated_holidays = (operational_holidays - workbook_history
                          if data.get('generationMode') != 'HOURS_ONLY' else frozenset())
    fixed_weekend = fixed_weekend_profile(policy)

    @lru_cache(maxsize=None)
    def shift_calendar(sid, day, mixed_42=False, preserved_fpre136_block=False):
        # Shift legality and calendar closures are shared within a profile.
        # Keep the cache per solve; absence and locked choices stay person-specific.
        shift = shifts[sid]
        if day in workbook_history:
            return occupied_dates(day, shift), False
        if sid in beyond_closing or not admissible(shift, policy, day, mixed_42, preserved_fpre136_block):
            return None
        occupied = occupied_dates(day, shift)
        return occupied, not closed_dates.isdisjoint(occupied)

    model = cp_model.CpModel()
    conflicts = ConflictRegistry()
    absence_weeks = AbsenceWeeks()
    work, off, choices, history, active = {}, {}, {}, {}, {}
    preference_terms, stability_terms, people_changed, tie_terms = [], [], [], []
    weekend_totals = {5: {}, 6: {}}
    state = ScheduleState(
        model=model, conflicts=conflicts, absence_weeks=absence_weeks, control=control, data=data, policy=policy,
        weeks=weeks, dates=dates, shifts=shifts, metrics=metrics, baseline=baseline,
        workbook_history=workbook_history, optional_workbook_history=optional_workbook_history,
        current_dates=current_dates, closed_dates=closed_dates, operational_holidays=operational_holidays,
        additional_holidays=additional_holidays, generated_holidays=generated_holidays,
        fixed_weekend=fixed_weekend, cutover=cutover, monthly_period=monthly_period,
        unconverted_civil_month=unconverted_civil_month, mixed_sectors=mixed_sectors,
        mixed_long_shifts=mixed_long_shifts, beyond_closing=beyond_closing, shift_calendar=shift_calendar,
        started=started, work=work, off=off, choices=choices, history=history, active=active,
        preference_terms=preference_terms, stability_terms=stability_terms, people_changed=people_changed,
        tie_terms=tie_terms, weekend_totals=weekend_totals, mixed_people=mixed_people)
    for person in employees:
        if control is not None:
            control.checkpoint()
        if time.monotonic() - started > runtime_settings.MAX_SECONDS - 1:
            return _response("UNKNOWN", [], started)
        conflict = add_person(state, person)
        if conflict is not None:
            return conflict
    sunday_coverage, sector_coverage, visible_sunday_coverage, visible_sector_coverage, closing_coverage = {}, {}, {}, {}, {}
    daily_coverage, role_coverage = {}, {}
    movement_coverage, priority_coverage, movement_groups = [], {}, {}
    # All date-level staffing objectives receive this view. The original decisions
    # still govern hours, protected assignments, rest and personal work rotation.
    coverage_work = {key: value for key, value in work.items() if key not in training} if training else work
    coverage_off = {key: value for key, value in off.items() if key not in training} if training else off
    coverage_choices = {key: value for key, value in choices.items() if key not in training} if training else choices
    comparison_protected = "_coverageComparison" in data and not presence_recovery
    advisory_dates = coverage_advisory_estimate_dates(data)
    guarded_demands = ([demand for demand in data["demands"]
                        if demand.get("estimated") is not True] if presence_recovery else
                       [demand for demand in data["demands"]
                        if demand.get("estimated") is not True or demand["date"] not in advisory_dates]
                       if advisory_dates else data["demands"])

    def build_estimated_coverage(values=None, scope="ESTIMATED"):
        try:
            return _coverage(model, data, employees, choices, shifts, started, scope, values, sunday_coverage, sector_coverage,
                             visible_sunday_coverage, visible_sector_coverage, closing_coverage,
                             movement_terms=movement_coverage, priority_terms=priority_coverage,
                             movement_groups=movement_groups, daily_terms=daily_coverage, role_terms=role_coverage,
                             control=control)
        except SolveTimedOut:
            if values is None:
                raise
            # Advisory refinement may time out without invalidating the proven incumbent.
            return False

    def register_coverage(family, build):
        first = len(model.proto.constraints)
        outcome = build()
        if outcome is not False and not isinstance(outcome, str):
            conflicts.track_range(model, first, family)
        return outcome

    hard_coverage = register_coverage("COVERAGE", lambda: _coverage(
        model, data, employees, choices, shifts, started, "HARD", control=control))
    service_guard = data.get("_coverageServiceProtection", {})
    service_protected = bool(service_guard.get("days") or service_guard.get("bands"))
    if hard_coverage is not False and not isinstance(hard_coverage, str) and data.get("_coverageProtection"):
        hard_coverage = register_coverage("COVERAGE_SAVED_DAY", lambda: _coverage(
            model, data, employees, choices, shifts, started, "PROTECTED", control=control))
    if hard_coverage is not False and not isinstance(hard_coverage, str) and service_protected:
        hard_coverage = register_coverage("COVERAGE_SERVICE", lambda: add_service_protection(
            model, data, employees, dates, choices, shifts, started + runtime_settings.MAX_SECONDS - 1, control))
    coverage = None
    if hard_coverage is not False and not isinstance(hard_coverage, str) and comparison_protected:
        coverage = register_coverage("COVERAGE_COMPARISON", build_estimated_coverage)
        if coverage is False or isinstance(coverage, str):
            hard_coverage = coverage
    if hard_coverage is False:
        return _response("UNKNOWN", [], started)
    construction_finished = time.monotonic()
    if isinstance(hard_coverage, str):
        response = _response("INFEASIBLE", [], started, hard_coverage)
        response["rejectionStage"] = "COVERAGE_CHECK"
        response["solverDiagnostics"] = [{"family": "COVERAGE", "message": hard_coverage}]
        return response
    # Find a mandatory-feasible incumbent before adding thousands of optional staffing goals.
    # Optional optimization must never consume the only opportunity to return a complete draft.
    if runtime_settings.MAX_SECONDS - (time.monotonic() - started) < 0.1:
        return _response("UNKNOWN", [], started)
    baseline_hints = _feasibility_hints(model, employees, dates, off, work, choices, active, baseline, metrics, policy,
                       deadline=min(started + runtime_settings.MAX_SECONDS - 2, time.monotonic() + 2), control=control,
                       mixed_people=mixed_people,
                       estimated_demands=guarded_demands,
                       initial_assignments=data.get('_initialAssignments'))
    remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
    if remaining < 0.1:
        return _response("UNKNOWN", [], started)
    seed_variables = [model.get_int_var_from_proto_index(index) for index in range(len(model.proto.variables))]
    seed = cp_model.CpSolver()
    seed.parameters.max_time_in_seconds = min(2, remaining)
    seed.parameters.stop_after_first_solution = True
    seed.parameters.num_workers = 1
    seed.parameters.random_seed = RANDOM_SEED
    # Validate the proposed warm start before symmetry reduction can discard it.
    # Fixing is confined to this solver invocation; the model remains unrestricted.
    # A rejected proposal is not evidence that the actual scheduling model is infeasible.
    seed.parameters.fix_variables_to_their_hinted_value = _seed_hint_state(model, off, work, choices) == "COMPLETE"
    seed_status = seed.solve(model) if control is None else control.solve(seed, model)
    if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE) and data.get('_initialAssignments') is not None:
        # A preferred seed is not a saved baseline or evidence of infeasibility.
        # Retry the original comparison roster before an unrestricted repair.
        remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response('UNKNOWN', [], started)
        model.clear_hints()
        baseline_hints = _feasibility_hints(
            model, employees, dates, off, work, choices, active, baseline, metrics, policy,
            deadline=min(started + runtime_settings.MAX_SECONDS - 2, time.monotonic() + 2),
            control=control, mixed_people=mixed_people, estimated_demands=guarded_demands)
        remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response('UNKNOWN', [], started)
        seed.parameters.max_time_in_seconds = min(2, remaining)
        seed.parameters.fix_variables_to_their_hinted_value = _seed_hint_state(model, off, work, choices) == "COMPLETE"
        seed_status = seed.solve(model) if control is None else control.solve(seed, model)
    if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response("UNKNOWN", [], started)
        if baseline_hints:
            model.clear_hints()
            _feasibility_hints(model, employees, dates, off, work, choices, active, baseline, metrics, policy,
                               deadline=min(started + runtime_settings.MAX_SECONDS - 2, time.monotonic() + 2), control=control,
                               prefer_baseline=False, mixed_people=mixed_people, estimated_demands=guarded_demands)
            # Symmetry reduction can discard a complete balanced hint. Verify it
            # as a fixed candidate before allowing an unrestricted replacement.
            remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
            if remaining < 0.1:
                return _response("UNKNOWN", [], started)
            if _seed_hint_state(model, off, work, choices) == "COMPLETE":
                seed.parameters.fix_variables_to_their_hinted_value = True
                seed.parameters.max_time_in_seconds = min(2, remaining)
                seed_status = seed.solve(model) if control is None else control.solve(seed, model)
        if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            remaining = runtime_settings.MAX_SECONDS - (time.monotonic() - started)
            if remaining < 0.1:
                return _response("UNKNOWN", [], started)
            seed.parameters.fix_variables_to_their_hinted_value = False
            seed.parameters.max_time_in_seconds = min(6, remaining)
            seed_status = seed.solve(model) if control is None else control.solve(seed, model)
        if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            response = _response(seed.status_name(seed_status), [], started)
            if seed_status == cp_model.INFEASIBLE:
                response["rejectionStage"] = "SEARCH"
                diagnostics = conflicts.diagnose(model, started + runtime_settings.MAX_SECONDS, control)
                if data.get("_coverageProtection") or service_protected or comparison_protected:
                    message = (COMPARISON_CONFLICT if comparison_protected else
                               SERVICE_CONFLICT if service_protected else PROTECTED_COVERAGE_CONFLICT)
                    if not diagnostics:
                        # The full protected model, not any individual rule, was proven infeasible.
                        diagnostics = [{"family": "COVERAGE", "message": message}]
                response["solverDiagnostics"] = diagnostics
                response["wallTimeSeconds"] = round(time.monotonic() - started, 3)
            return response
    values = {variable.index: seed.value(variable) for variable in seed_variables}
    values = absence_weeks.settle(model, seed_variables, values, started + runtime_settings.MAX_SECONDS - 1, control)
    result = _read_assignments(Snapshot(values), employees, active, baseline, work, choices,
                               generated_holidays) + retained_disabled_records(data)
    feasibility_finished = time.monotonic()
    model.clear_hints()
    for variable in seed_variables:
        model.add_hint(variable, values[variable.index])
    sunday_recovery = _preserve_daily_timed_presence(model, employees, dates, coverage_choices, shifts,
                                                     guarded_demands, values, control) or {}
    cutover_score, cutover_bound = 0, 0
    if cutover and data.get("generationMode") != "HOURS_ONLY":
        first_block = weeks[0]["dates"]
        cutover_score, cutover_bound, rest_days, concentrated = _cutover_rest_score(
            model, employees, first_block, coverage_off, baseline, policy, values)
        preserve_month = (not presence_recovery and concentrated
                          and _opening_seed_preserves_saved_days(result, baseline, rest_days))
        if preserve_month:
            _preserve_opening_pair_limits(model, data, employees, off, baseline, values, rest_days)
        before = values
        if not presence_recovery:
            values = _balance_cutover_seed(model, cutover_score, values, off, work, choices, rest_days,
                                           started + runtime_settings.MAX_SECONDS, control)
        if values is not before:
            result = _read_assignments(Snapshot(values), employees, active, baseline, work, choices,
                                       generated_holidays) + retained_disabled_records(data)
        if preserve_month:
            # Severe opening pile-ups can be repaired independently. A later
            # unrestricted optimization may lose role service elsewhere and
            # force the application to discard the entire repaired proposal.
            _pin_outside_opening(model, values, off, work, choices, rest_days)
        if cutover_bound:
            # Only subsequent refinements are subject to this incumbent bound.
            # Estimated coverage must not undo a stagger already found legal.
            model.add(cutover_score <= Snapshot(values).value(cutover_score))
    if presence_recovery:
        # Keep estimated demand in the input for the application's report,
        # without adding estimator variables to this protected recovery model.
        coverage = []
    elif coverage is None:
        coverage = build_estimated_coverage(values)
    elif isinstance(coverage, list) and advisory_dates:
        # Build only after feasibility: advisory estimates cannot exhaust its search budget.
        advisory = build_estimated_coverage(values, "ADVISORY")
        coverage = coverage + advisory if isinstance(advisory, list) else advisory
    if coverage is False or isinstance(coverage, str):
        finished = time.monotonic()
        response = _response("FEASIBLE", result, started)
        response['optimization'] = {
            'budgetSeconds': budget_seconds, 'phases': [],
            # Coverage is known to be unattempted. Later objectives have not
            # been constructed; do not invent their values or phase results.
            'unattemptedObjectives': ['COVERAGE'],
            'constructionSeconds': round(construction_finished - started, 3),
            'feasibilitySeconds': round(feasibility_finished - construction_finished, 3),
            'refinementSeconds': round(finished - feasibility_finished, 3),
            'stopReason': 'TIME_BUDGET' if coverage is False else 'BOUNDED_REFINEMENT',
        }
        return response
    peak_plan = build_sunday_peaks(model, daily_coverage, policy, values,
                                   visible_month=_coverage_month(data), control=control)
    groups = {}
    week_ends = tuple(week['endDate'] for week in weeks)
    clock_profiles = _clock_profiles(choices, shifts)
    preserve_sunday_presence(model, employees, dates, coverage_work, values, control)
    for person in employees:
        if control is not None:
            control.checkpoint()
        # Comparable opportunities only; absence/new-hire histories are not a debt.
        key = _weekend_group_key(person, dates, clock_profiles, week_ends=week_ends)
        groups.setdefault(key, []).append(person["id"])
    sundays, saturdays = weekend_objectives(model, groups, weekend_totals,
                                            Snapshot(values), values, control)
    date_spreads, sunday_presence, untimed_spreads = sunday_distribution(
        model, groups, employees, dates, coverage_work, baseline, policy, values, control)
    sundays.extend(date_spreads)
    # Unconfirmed staffing estimates are planning goals, never approved minima.
    # Prioritize their person-minute shortages before rotation and preferences.
    untimed_rotation = list(untimed_spreads)
    concentration, rotation = _rest_distribution(model, employees, dates, off, active, baseline, history, policy,
                                                 values, untimed_rotation=untimed_rotation,
                                                 prioritize_severe=cutover and data.get("generationMode") != "HOURS_ONLY")
    rest_quality = build_rest_quality(model, data, employees, off,
                                      values, list(groups.values()))
    # Neighborhood admission must use the same priority as REST_SPACING.
    # Raw pair counts can otherwise select a large below-target sector while
    # leaving a smaller sector's correctable excess fixed outside the search.
    spacing_priority = _spacing_priority(rest_quality)
    sunday_objective = sum(term for terms in sunday_coverage.values() for term in terms)
    closing_objective = sum(term for terms in closing_coverage.values() for term in terms)
    leader_terms, leader_checks = leadership_objective(model, data, employees, dates, coverage_work, values)
    # Preserve the original shortage priority, but do not treat equal estimates
    # with very different operational staffing as equivalent in the first block.
    coverage_objective = sum(coverage) * (cutover_bound + 1) + cutover_score
    goals = [("COVERAGE", coverage_objective), ("SUNDAY_COVERAGE", sunday_objective),
             ("SUNDAY_PEAK", peak_plan.objective),
             ("MOVEMENT_COVERAGE", sum(movement_coverage)),
             ("CLOSING_COVERAGE", closing_objective),
             # Untimed presence/rotation is operational. With unequal Sunday
             # opportunities, freezing the seed's zero spread can force every
             # person to stay OFF. Compare fairness only after this recovery.
             ("UNTIMED_ROTATION", sum(untimed_rotation)),
             ("SUNDAY_BALANCE", sum(sundays)),
             ("REST_SPACING", rest_quality['objective']),
             ("LEADERSHIP", sum(leader_terms)),
             ("SATURDAY_BALANCE", sum(saturdays)),
             ("REST_DISTRIBUTION", sum(concentration)), ("REST_ROTATION", sum(rotation)),
             ("PEOPLE_CHANGED", sum(people_changed)), ("STABILITY", sum(stability_terms)),
             ("PREFERENCES", sum(preference_terms)), ("TIE_BREAK", sum(tie_terms))]
    goals = [(name, objective) for name, objective in goals if not isinstance(objective, int)]
    # Establish a legal incumbent before spending the bounded budget on soft goals.
    # This seed does not lock a staffing objective or relax a mandatory condition.
    # Explicit metadata avoids parsing employee/shift IDs, which may contain colons.
    decisions = {variable.index: key for key, variable in off.items()}
    repair_groups = _rest_repair_groups(employees, dates, coverage_work, baseline, values, policy,
                                       data["demands"], data.get("visibleMonth"),
                                       sector_coverage, sunday_coverage,
                                       priority_sundays=sunday_recovery)
    # Move the existing bounded alternative construction to the global coverage
    # call, where it can use the accepted incumbent after local repairs.
    def coverage_hint_builder(current_values, hint_deadline, hint_control):
        return _composed_decision_hints(
            employees, dates, active, baseline, off, work, choices, metrics,
            policy, current_values, hint_deadline, hint_control, mixed_people)
    def coverage_repair_hint_builder(current_values, hint_deadline, hint_control, movable_people):
        # A sector repair needs its own cross-week calendar before search, not
        # a later all-branch proposal. Keep every nonparticipant at the incumbent.
        return _composed_decision_hints(
            employees, dates, active, baseline, off, work, choices, metrics,
            policy, current_values, hint_deadline, hint_control, mixed_people,
            movable_people=movable_people)
    decisions.update({variable.index: key for key, variable in work.items()})
    decisions.update({variable.index: key for key, options in choices.items()
                      for variable in options.values()})
    context = ImprovementContext(control=control,
                                     # Coverage may leave an equal-but-empty Sunday seed.
                                     # Fairness guards start only at their own later phase.
                                     protected_groups={goals[0][0]: [sum(terms) for terms in sunday_coverage.values()]
                                                       + [sum(terms) for terms in sector_coverage.values()]
                                                       + [sum(terms) for terms in visible_sunday_coverage.values()]
                                                       + [sum(terms) for terms in visible_sector_coverage.values()]
                                                       + [sum(terms) for terms in closing_coverage.values()]
                                                       # Explicit priority-day references stay protected.
                                                       # Ordinary estimates may redistribute between dates;
                                                       # sector/month/Sunday/closing totals above cannot worsen.
                                                       + [sum(terms) for terms in priority_coverage.values()]
                                                       + [sum(terms) for terms in role_coverage.values()],
                                                       # Peak guards start after higher-priority totals,
                                                       # from their accepted incumbent, never the seed.
                                                       'SUNDAY_PEAK': [sum(terms) for terms in peak_plan.peaks.values()],
                                                       'UNTIMED_ROTATION': sunday_presence,
                                                       'SUNDAY_BALANCE': sundays + sunday_presence,
                                                       'SATURDAY_BALANCE': saturdays,
                                                       'REST_SPACING': rest_quality['guards']} if goals else {},
                                     employee_groups=list(groups.values()),
                                     untimed_people={person['id'] for person in employees if has_no_clock(person)},
                                     rest_spacing=spacing_priority,
                                     refinement_reserve_seconds=0.8,
                                     rest_spacing_groups={sector: [p['id'] for p in employees if p['sector'] == sector]
                                                          for sector in {p['sector'] for p in employees}},
                                     coverage_groups={sector: [p['id'] for p in employees if p['sector'] == sector]
                                                      for sector in sector_coverage}, sunday_coverage=sunday_coverage,
                                     sunday_recovery=sunday_recovery,
                                     sunday_peaks=peak_plan.neighborhoods,
                                     sector_coverage=sector_coverage,
                                     closing_coverage=closing_coverage,
                                     movement_coverage=movement_groups,
                                     decision_variables=decisions,
                                     coverage_hint_builder=coverage_hint_builder
                                     if data.get('generationMode') != 'HOURS_ONLY' else None,
                                     coverage_repair_hint_builder=coverage_repair_hint_builder
                                     if data.get('generationMode') != 'HOURS_ONLY' else None,
                                     initial_repair_groups=repair_groups,
                                     repair_clock_fixes=_repair_clock_fixes(choices, metrics, values))
    if presence_recovery:
        unstaffed, context.rest_spacing_groups = _rest_unstaffed_cells(
            model, employees, dates, coverage_off, baseline, closed_dates, values)
        values, phases = improve_sector_presence(model, goals, rest_quality['people'], values,
                                                  started + budget_seconds - 0.2, context, unstaffed, calendar=data)
        proven = False  # This optional search makes no claim about all objectives.
    else:
        values, proven, phases = improve(model, [objective for _, objective in goals], values,
                                         started + budget_seconds, [name for name, _ in goals], context=context)
    # Existing protected disabled records are retained, never allocated or counted as workforce.
    result = _read_assignments(Snapshot(values), employees, active, baseline, work, choices,
                                generated_holidays) + retained_disabled_records(data)
    response = _response("OPTIMAL" if proven else "FEASIBLE", result, started)
    attempted = set()
    for phase in phases:
        if 'searchSkippedReason' in phase:
            continue
        attempted.add(phase['objective'])
        attempted.update(member['objective'] for member in phase.get('members', [])
                         if 'searchSkippedReason' not in member)
    response['optimization'] = {'budgetSeconds': budget_seconds, 'phases': phases,
                                'unattemptedObjectives': [name for name, _ in goals if name not in attempted],
                                'constructionSeconds': round(construction_finished - started, 3),
                                'feasibilitySeconds': round(feasibility_finished - construction_finished, 3),
                                'refinementSeconds': round(time.monotonic() - feasibility_finished, 3),
                                'stopReason': 'OBJECTIVES_PROVEN' if proven else 'TIME_BUDGET'
                                if time.monotonic() >= started + budget_seconds - 0.2 else 'BOUNDED_REFINEMENT'}
    leader_metrics = leadership_summary(leader_checks, Snapshot(values))
    if not peak_plan.ready:
        response['optimization']['unattemptedObjectives'].append('SUNDAY_PEAK')
    if leader_metrics is not None:
        response['optimization']['leadership'] = leader_metrics
    return response
