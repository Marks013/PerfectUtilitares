"""Bounded production scheduling with separate Sunday rotation and preserved hard rules."""
import hashlib
import re
import time
from unicodedata import normalize
from functools import lru_cache
from datetime import date, datetime, time as civil_time, timedelta
from zoneinfo import ZoneInfo

from ortools.sat.python import cp_model

from absence_week import AbsenceWeeks
from control import SolveTimedOut
from coverage_comparison import COMPARISON_CONFLICT, CoverageComparison
from coverage_service_protection import SERVICE_CONFLICT, add_service_protection
from diagnostics import ConflictRegistry
from hints import (balanced_rest_hints, closed_holiday_dates, december_holiday_rest_forbidden,
                   historical_holiday_uses_sunday_rest, holiday_rest_forbidden, paid_holiday_dates,
                   saturday_rest_forbidden)
from holiday_week import approved_holiday_rest_dates, published_holiday_counts, settled_previous_week
from leadership import PRIORITY, leadership_objective, leadership_summary, movement_priority
from model_input import (ModelInputError, coverage_advisory_estimate_dates, december_workbook_rotation_start,
                         optional_workbook_history_dates, training_coverage_exclusions, validate_fixed_rest_settings,
                         validate_manual_shifts, validate_planning_horizon, validate_training_coverage_exclusions)
from rest_configuration import (add_variable_rest_constraints, effective_rest_input, fixed_weekend_profile,
                                repeated_variable_pattern, single_rest_december_transition_week)
from planning_calendar import (is_civil_month_period, is_monthly_planning_period, is_december_cutover, planning_week_end,
                               planning_week_start, planning_week_starts_on, planning_weeks)
from optimization import ImprovementContext, RestPresenceCell, Snapshot, improve, improve_sector_presence, remember
from rest_quality import build_rest_quality, mutable_rest, person_records, visible_month
from policy_reference import (REFERENCE, TRANSITION_40_DATE, TRANSITION_42_DATE, effective_weekly_hours,
                              effective_weekly_minutes, legal_weekly_hours as legal_weekly_hours)
from runtime_settings import (MAX_SECONDS, RANDOM_SEED, REST_PAIR_PROCESS_TIMEOUT_SECONDS,
                              REST_PAIR_SEARCH_SECONDS)
from sunday_peak import build_sunday_peaks
from weekend_balance import available_weekends, preserve_sunday_presence, sunday_distribution, weekend_objectives

ZONE = ZoneInfo("America/Sao_Paulo")
PROTECTED_COVERAGE_CONFLICT = ("Não foi possível preservar as faixas de cobertura da grade salva com as demais regras. "
                               "Confira a equipe e os horários dessas faixas; nenhuma proteção foi removida.")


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


def _clock_profiles(choices, shifts):
    """Actual admissible WORK intervals, without shift names or invented bands."""
    geometry = {sid: tuple((segment['start'], segment['end']) for segment in shift['segments']
                          if segment['kind'] == 'WORK') for sid, shift in shifts.items()}
    people = {}
    for (pid, _day), options in choices.items():
        people.setdefault(pid, set()).update(geometry[sid] for sid in options)
    return {pid: tuple(sorted(profiles)) for pid, profiles in people.items()}


def _weekend_group_key(person, dates, clock_profiles, *, week_ends=None):
    """Compare the same function and admissible clocks, not sector substitutes."""
    untimed = has_no_clock(person)
    week_ends = dates[6::7] if week_ends is None else week_ends
    return (untimed, person['sector'], person['role'], sunday_limit(person, dates[-1]),
            () if untimed else tuple(effective_weekly_hours(person, day) for day in week_ends),
            () if untimed else clock_profiles.get(person['id'], ()))


def _spacing_priority(quality):
    """Use the objective's excess-first score for neighborhood admission too."""
    weight = 1 + sum(len(terms) for terms in quality['people'].values())
    return {pid: [weight * quality['excess'][pid], *terms]
            for pid, terms in quality['people'].items()}


def _cutover_rest_score(model, employees, days, off, baseline, policy, values):
    """Penalize simultaneous rests, without creating a staffing minimum."""
    rest_days = [day for day in days if day not in policy["closedDates"]
                 and not holiday_rest_forbidden(policy, day) and not saturday_rest_forbidden(policy, day)]
    if len(rest_days) < 3:
        return 0, 0, (), False
    groups = {(): []}
    for person in employees:
        pid, sector, role = person["id"], person["sector"], person["role"].strip().upper()
        groups[()].append(pid)
        groups.setdefault((sector,), []).append(pid)
        if role:
            groups.setdefault((sector, role), []).append(pid)
    terms, bound, concentrated = [], 0, False
    for members in dict.fromkeys(tuple(pids) for pids in groups.values()):
        for day in rest_days:
            eligible = [off[pid, day] for pid in members if (pid, day) in off
                        and baseline.get((pid, day), {}).get("kind") not in ("ABSENCE", "HOLIDAY")]
            target = (2 * len(eligible) + len(rest_days) - 1) // len(rest_days)
            cap = len(eligible) - target
            if cap <= 0:
                continue
            excess = model.new_int_var(0, cap, "")
            model.add_max_equality(excess, [0, sum(eligible) - target])
            resting = sum(values[v.index] for v in eligible)
            remember(model, values, excess, max(0, resting - target))
            concentrated |= len(eligible) >= 4 and resting * 3 > len(eligible) * 2
            terms.append(excess)
            bound += cap
    return sum(terms), bound, rest_days, concentrated


def _pin_outside_opening(model, values, off, work, choices, rest_days):
    days = set(rest_days)
    for (pid, day), variable in off.items():
        if day in days:
            continue
        for decision in (variable, work[pid, day], *choices[pid, day].values()):
            domain = model.proto.variables[decision.index].domain
            domain.clear()
            value = values[decision.index]
            domain.extend([value, value])


def _opening_seed_preserves_saved_days(result, baseline, opening):
    days = set(opening)
    for entry in result:
        if entry["date"] in days:
            continue
        old = baseline.get((entry["employeeId"], entry["date"]))
        if not old or (entry["kind"], entry.get("shiftId")) != (old["kind"], old.get("shiftId")):
            return False
    return True


def _rest_unstaffed_cells(model, employees, dates, off, baseline, closed, values):
    """Track where a sector or role's entire available team is on regular rest."""
    def label(value):
        return " ".join(normalize("NFKC", value).split()).upper()

    groups = {}
    for person in employees:
        sector, role = label(person["sector"]), label(person["role"])
        groups.setdefault((sector, None), []).append(person["id"])
        if role:
            groups.setdefault((sector, role), []).append(person["id"])
    cells, indicators = {}, {}
    for (sector, role), members in groups.items():
        for day in dates:
            if day in closed:
                continue
            eligible = [(off[pid, day], baseline[pid, day]["kind"]) for pid in members
                        if (pid, day) in off and baseline.get((pid, day), {}).get("kind") in ("WORK", "DUTY", "OFF")]
            if len(eligible) < 2:
                continue
            signature = tuple(variable.index for variable, _ in eligible)
            if signature not in indicators:
                unstaffed = model.new_bool_var("")
                model.add_min_equality(unstaffed, [variable for variable, _ in eligible])
                remember(model, values, unstaffed, min(values[index] for index in signature))
                indicators[signature] = unstaffed
            # Reuse identical indicators without conflating the sector and the role.
            weight = len(eligible) * (2 if role is None else 1)
            staffed_before = any(kind != "OFF" for _, kind in eligible)
            cells.setdefault(sector, []).append(RestPresenceCell(
                indicators[signature], weight, staffed_before, role, day))
    return cells, {sector: members for (sector, role), members in groups.items() if role is None}


def _preserve_opening_pair_limits(model, data, employees, off, baseline, values, rest_days):
    """A local redistribution must not transfer adjacent rests to another person."""
    movable = set(rest_days)
    start = (date.fromisoformat(rest_days[0]) - timedelta(days=1)).isoformat()
    end = (date.fromisoformat(rest_days[-1]) + timedelta(days=1)).isoformat()
    timeline = days_between(start, end)
    for person in employees:
        if person.get("offMode") != "VARIABLE" or person.get("offPattern") != "ANY":
            continue
        pid = person["id"]
        records = person_records(person, ())
        approved = approved_holiday_rest_dates(person, baseline.values(), closed_holiday_dates(data['policy']),
                                               data['startDate'], data['endDate'])
        for day in timeline:
            if (pid, day) not in off:
                continue
            old = baseline.get((pid, day), {})
            records[day] = old if old.get("kind") in ("ABSENCE", "HOLIDAY") else {
                **old, "kind": "OFF" if values[off[pid, day].index] else "WORK"}
        terms, current = [], 0
        for before, after in zip(timeline, timeline[1:]):
            if after < data["startDate"] or after < person["activeFrom"] or (
                    person.get("activeUntil") and after > person["activeUntil"]):
                continue
            if not any(day in movable and (pid, day) in off
                       and mutable_rest(person, day, data, records) for day in (before, after)):
                continue
            pair = tuple(1 if day in approved and records.get(day, {}).get('kind') == 'HOLIDAY'
                         else off[pid, day] if day in movable and (pid, day) in off
                         else int(records.get(day, {}).get("kind") == "OFF") for day in (before, after))
            if any(isinstance(term, int) and term == 0 for term in pair):
                continue
            selected = [term for term in pair if not isinstance(term, int)]
            present = min(values[term.index] for term in selected)
            current += present
            if len(selected) == 1:
                terms.append(selected[0])
            else:
                both = model.new_bool_var("")
                model.add_min_equality(both, selected)
                remember(model, values, both, present)
                terms.append(both)
        if terms:
            model.add(sum(terms) <= current)


def _balance_cutover_seed(model, score, values, off, work, choices, days, deadline, control):
    """Repair only the first block of a legal seed in the same hard model."""
    incumbent = Snapshot(values).value(score)
    until = min(deadline - 0.7, time.monotonic() + 1.8)
    if incumbent <= 0 or until - time.monotonic() < 0.1:
        return values
    repair = model.clone()
    _pin_outside_opening(repair, values, off, work, choices, days)
    repair.minimize(score)
    remaining = until - time.monotonic()
    if remaining < 0.1:
        return values
    engine = cp_model.CpSolver()
    engine.parameters.max_time_in_seconds = remaining
    engine.parameters.num_workers = 1
    engine.parameters.linearization_level = 0
    engine.parameters.random_seed = RANDOM_SEED
    status = engine.solve(repair) if control is None else control.solve(engine, repair)
    if status not in (cp_model.FEASIBLE, cp_model.OPTIMAL) or engine.value(score) >= incumbent:
        return values
    improved = {index: engine.value(repair.get_int_var_from_proto_index(index)) for index in values}
    model.clear_hints()
    for index, value in improved.items():
        model.add_hint(model.get_int_var_from_proto_index(index), value)
    return improved


@lru_cache(maxsize=16384)
def instant(day, minute):
    value = datetime.combine(date.fromisoformat(day), civil_time(), ZONE)
    return (value + timedelta(minutes=minute)).timestamp() / 60


def shift_metrics(shift):
    segments = shift["segments"]
    paid = [s for s in segments if s["kind"] != "BREAK"]
    return (sum(s["end"] - s["start"] for s in paid), paid[0]["start"], paid[-1]["end"])


def occupied_dates(day, shift):
    occupied = set()
    for segment in shift["segments"]:
        if segment["kind"] != "BREAK":
            for offset in range(segment["start"] // 1440, (segment["end"] - 1) // 1440 + 1):
                occupied.add((date.fromisoformat(day) + timedelta(days=offset)).isoformat())
    return occupied


def sunday_limit(person, day="2026-12-13"):
    if person.get("allowTwoConsecutiveSundays") is True:
        return 2
    if day >= "2026-12-13":
        if person.get("sex") == "M":
            return 2
        if person.get("sex") == "F":
            return 1
    protected = 2 if person.get("sundayRestRule") == "COMMERCE" else 1
    return min(person["maxConsecutiveSundays"], protected)


def maximum_meal_minutes(policy, day):
    document = policy.get('mealIntervalAgreement')
    maximum = document.get('maximumMinutes') if isinstance(document, dict) else None
    minimum = REFERENCE["mealMinutes"]["standardMaximum"]
    ceiling = REFERENCE["mealMinutes"]["extendedMaximum"]
    return maximum if type(maximum) is int and minimum < maximum <= ceiling else minimum


def _is_mixed_42_long_shift(shift):
    segments = shift["segments"]
    if len(segments) != 3:
        return False
    first, meal, second = segments
    return (first["kind"] == second["kind"] == "WORK" and meal["kind"] == "BREAK"
            and first["end"] - first["start"] == second["end"] - second["start"] == 270
            and meal["end"] - meal["start"] == 180
            and first["end"] == meal["start"] and meal["end"] == second["start"])


def exceeds_work_block_limit(shift):
    block_start = block_end = None
    for segment in shift["segments"]:
        if segment["kind"] == "BREAK":
            continue
        if block_end is None or segment["start"] > block_end:
            block_start = segment["start"]
        block_end = segment["end"]
        if block_end - block_start > REFERENCE["workBlockMaximumMinutes"]:
            return True
    return False


def _single_work_period(shift):
    segments = shift["segments"] if shift else ()
    if len(segments) == 1 and segments[0]["kind"] == "WORK":
        return segments[0]["start"], segments[0]["end"]
    return None


_FPRE136_CLOCK_PAIR = re.compile(
    r"((?:[01][0-9]|2[0-3]):[0-5][0-9])\s*-\s*((?:[01][0-9]|2[0-3]):[0-5][0-9])")


def _preserved_fpre136_work_period(person, fixed_shift):
    """A prepared reduced clock may keep its exact official one-period marks."""
    source = person.get("sourceSchedule")
    if (not _has_reduced_clock(person) or not isinstance(source, dict) or source.get("report") != "FPRE136"
            or not isinstance(source.get("weekday"), str)):
        return None
    pairs = [_FPRE136_CLOCK_PAIR.fullmatch(part.strip()) for part in source["weekday"].split("/")]
    if len(pairs) > 2 or any(pair is None for pair in pairs):
        return None
    periods = [pair.groups() for pair in pairs if pair.groups() != ("00:00", "00:00")]
    if len(periods) != 1:
        return None
    start, end = (int(clock[:2]) * 60 + int(clock[3:]) for clock in periods[0])
    duration = end - start
    if (REFERENCE["workBlockMaximumMinutes"] < duration == person["simulationDailyMinutes"]
            and _single_work_period(fixed_shift) == (start, end)):
        return start, end
    return None


def admissible(shift, policy, day, mixed_42=False, preserved_fpre136_block=False):
    if not preserved_fpre136_block and exceeds_work_block_limit(shift):
        return False
    paid, _start, _end = shift_metrics(shift)
    stage = "second" if day >= TRANSITION_40_DATE else "first" if day >= TRANSITION_42_DATE else "before"
    ceiling = REFERENCE["dailyMinutes"][stage]
    # Only the exact, explicitly selected mixed turn gets this exception.
    long_turn = False
    if mixed_42 and day < TRANSITION_40_DATE:
        long_turn = paid == 540 and _is_mixed_42_long_shift(shift)
        if paid != 480 and not long_turn:
            return False
    if not long_turn and paid > min(policy["dailyLimitMinutes"], ceiling):
        return False
    # The regime's standard day (8h24 with 42h) needs no authorization; only what goes beyond it does.
    ordinary = 480 if stage == "before" else ceiling
    if paid > ordinary and not policy["compensationAuthorized"] and not policy.get("_simulation"):
        return False
    first, last = shift["segments"][0]["start"], shift["segments"][-1]["end"]
    meals = [s["end"] - s["start"] for s in shift["segments"]
             if s["kind"] == "BREAK" and s["start"] > first and s["end"] < last]
    if paid > 360 and max(meals, default=0) > maximum_meal_minutes(policy, day) and not policy.get('_simulation') and not long_turn:
        return False
    short_pause_flex = policy.get("_simulation") and (
        paid <= REFERENCE["mealMinutes"]["shortContinuousSimulationMaximum"]
        or policy.get("allowShortMealSimulation") is True
    )
    required = policy["minMealMinutes"] if paid > 360 else (15 if paid > 240 and not short_pause_flex else 0)
    return required == 0 or max(meals, default=0) >= required


def untimed_admissible(policy, day):
    # Presence-only planning does not certify documentary approval.
    return True


def has_no_clock(person):
    # Missing imported clocks do not establish exemption from working-time control.
    return person.get("scheduleMode") in ("UNTIMED", "MISSING")


def retained_disabled_records(data):
    retained = {p['id'] for p in data['employees'] if p.get('planningEnabled') is False}
    preserve_all = data.get('generationMode') == 'HOURS_ONLY'
    return [dict(a) for a in data['assignments'] if a['employeeId'] in retained
            and (preserve_all or a.get('locked') or a['kind'] in ('ABSENCE', 'HOLIDAY'))]


def _contract_conflict(started, message):
    response = _response('INFEASIBLE', [], started)
    response['rejectionStage'] = 'INPUT_CHECK'
    response['solverDiagnostics'] = [{'family': 'BLOCKS', 'message': message}]
    return response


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
        if retry_started + MAX_SECONDS + 1 <= deadline:  # Leave time to return the result.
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
    budget_seconds = REST_PAIR_SEARCH_SECONDS if presence_recovery else MAX_SECONDS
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
    for person in employees:
        if control is not None:
            control.checkpoint()
        if time.monotonic() - started > MAX_SECONDS - 1:
            return _response("UNKNOWN", [], started)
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
        changed = []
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
        sunday_holidays = set()
        for day in active[pid]:
            if control is not None:
                control.checkpoint()
            key, old = (pid, day), baseline.get((pid, day))
            historical = day in workbook_history
            if historical and old is None:
                return _contract_conflict(started, "Há dias fora do período da planilha sem registro na grade anterior.")
            absent = old is not None and old["kind"] == "ABSENCE"
            holiday = (old is not None and old['kind'] == 'HOLIDAY' or day in generated_holidays) and not absent
            if holiday and day not in additional_holidays and date.fromisoformat(day).weekday() == 6:
                sunday_holidays.add(day)
            off[key] = model.new_bool_var(f"o:{pid}:{day}")
            work[key] = model.new_bool_var(f"w:{pid}:{day}")
            current = {}
            closed = day in closed_dates
            manual = manual_by_date.get(day) if not historical else None
            # Restrict actual model choices before hours, rest, coverage and hints.
            # A dated preference does not force WORK or create a lock.
            allowed = ([old["shiftId"]] if old["kind"] == "WORK" else []) if historical or fixed_reduced_hours else (
                [manual] if manual is not None else reference_shifts)
            if (not historical and manual is None and old and old.get("locked") and old["kind"] == "WORK"
                    and old.get("shiftId") in shifts and old["shiftId"] not in allowed):
                # An existing explicit lock authorizes only its own local shift/day,
                # including targets outside the normal base. It never widens other days.
                allowed = [*allowed, old["shiftId"]]
            for sid in ([] if untimed else allowed):
                calendar = person_shift_calendar(sid, day)
                if calendar is None:
                    # An inadmissible dated target leaves no WORK option. Do not
                    # substitute a normal shift or reject legitimate non-work;
                    # mandatory work/coverage will expose a real model conflict.
                    continue
                occupied, overlaps_closure = calendar
                current[sid] = model.new_bool_var(f"s:{pid}:{day}:{sid}")
                if day in optional_workbook_history:
                    # A preserved shift can still occupy a protected civil day
                    # in the new roster after midnight.
                    unavailable = any(d in current_dates and (
                        baseline.get((pid, d), {}).get("kind") in ("ABSENCE", "HOLIDAY")
                        or d in generated_holidays)
                        for d in occupied)
                else:
                    unavailable = not historical and (closed or overlaps_closure or any(
                        baseline.get((pid, d), {}).get("kind") == "ABSENCE" for d in occupied))
                if unavailable:
                    conflicts.track(model.add(current[sid] == 0), "AVAILABILITY")
            choices[key] = current
            if untimed:
                if not historical and (closed or not untimed_admissible(policy, day)):
                    conflicts.track(model.add(work[key] == 0), "AVAILABILITY")
            else:
                conflicts.track(model.add(work[key] == sum(current.values())), "AVAILABILITY")
            conflicts.track(model.add(work[key] + off[key] == (0 if absent or holiday else 1)), "AVAILABILITY")
            weekday = date.fromisoformat(day).weekday()
            if not historical and saturday_rest_forbidden(policy, day, person, old):
                conflicts.track(model.add(off[key] == 0), 'BLOCKS')
            if data.get('generationMode') == 'HOURS_ONLY':
                conflicts.track(model.add(off[key] == int(old['kind'] == 'OFF')), 'BLOCKS')
                conflicts.track(model.add(work[key] == int(old['kind'] in ('WORK', 'DUTY'))), 'BLOCKS')
            if fixed_weekend and not historical and not absent and not holiday:
                conflicts.track(model.add(off[key] == int(weekday >= 5 or closed)), "BLOCKS")
            elif not historical and weekday in person["fixedOffDays"] and not absent and not holiday:
                conflicts.track(model.add(off[key] == 1), "BLOCKS")
            if not historical and holiday_rest_forbidden(policy, day):
                conflicts.track(model.add(off[key] == 0), "AVAILABILITY")
            if not historical and december_holiday_rest_forbidden(policy, person, day, old):
                conflicts.track(model.add(off[key] == 0), "REST")
            if old and (historical or old.get("locked")) and not absent:
                lock_start = len(model.proto.constraints)
                if old["kind"] == "HOLIDAY" and holiday:
                    pass
                elif old["kind"] == "OFF":
                    model.add(off[key] == 1)
                elif old["kind"] == "DUTY" and untimed:
                    model.add(work[key] == 1)
                elif old.get("shiftId") in current:
                    model.add(current[old["shiftId"]] == 1)
                else:
                    model.add(work[key] == 2)  # explicitly infeasible, never replace a locked shift
                conflicts.track_range(model, lock_start, "BLOCKS")
            if old and not absent:
                same = (int(holiday) if old["kind"] == "HOLIDAY" else off[key] if old["kind"] == "OFF" else work[key]
                        if old["kind"] == "DUTY" and untimed else current.get(old.get("shiftId"), 0))
                changed.append(1 - same)
                stability_terms.append(1 - same)
            if weekday in person["preferredOffDays"]:
                preference_terms.append(work[key])
            rank = int(hashlib.sha256(f"{pid}:{day}".encode()).hexdigest()[:6], 16) % 97
            tie_terms.append(rank * off[key])
        if changed:
            changed_person = model.new_bool_var(f"changed:{pid}")
            for term in changed:
                model.add(changed_person >= term)
            people_changed.append(changed_person)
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
        add_variable_rest_constraints(model, person, dates, off, baseline, policy, conflicts)
        rest_start = len(model.proto.constraints)
        _streaks(model, person, dates, work, off, boundary, active[pid], policy, baseline=baseline)
        _rest(model, person, dates, active[pid], choices, off, boundary, metrics, policy)
        civil_weekends = _civil_rest(model, person, dates, active[pid], choices, work, off, boundary, shifts,
                                     person_shift_calendar, workbook_history, policy['_workbookRotationStart'])
        conflicts.track_range(model, rest_start, "REST")
        holiday_rests = sunday_holidays | approved_rest_days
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
            model, data, employees, dates, choices, shifts, started + MAX_SECONDS - 1, control))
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
    if MAX_SECONDS - (time.monotonic() - started) < 0.1:
        return _response("UNKNOWN", [], started)
    baseline_hints = _feasibility_hints(model, employees, dates, off, work, choices, active, baseline, metrics, policy,
                       deadline=min(started + MAX_SECONDS - 2, time.monotonic() + 2), control=control,
                       mixed_people=mixed_people,
                       estimated_demands=guarded_demands,
                       initial_assignments=data.get('_initialAssignments'))
    remaining = MAX_SECONDS - (time.monotonic() - started)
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
        remaining = MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response('UNKNOWN', [], started)
        model.clear_hints()
        baseline_hints = _feasibility_hints(
            model, employees, dates, off, work, choices, active, baseline, metrics, policy,
            deadline=min(started + MAX_SECONDS - 2, time.monotonic() + 2),
            control=control, mixed_people=mixed_people, estimated_demands=guarded_demands)
        remaining = MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response('UNKNOWN', [], started)
        seed.parameters.max_time_in_seconds = min(2, remaining)
        seed.parameters.fix_variables_to_their_hinted_value = _seed_hint_state(model, off, work, choices) == "COMPLETE"
        seed_status = seed.solve(model) if control is None else control.solve(seed, model)
    if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        remaining = MAX_SECONDS - (time.monotonic() - started)
        if remaining < 0.1:
            return _response("UNKNOWN", [], started)
        if baseline_hints:
            model.clear_hints()
            _feasibility_hints(model, employees, dates, off, work, choices, active, baseline, metrics, policy,
                               deadline=min(started + MAX_SECONDS - 2, time.monotonic() + 2), control=control,
                               prefer_baseline=False, mixed_people=mixed_people, estimated_demands=guarded_demands)
            # Symmetry reduction can discard a complete balanced hint. Verify it
            # as a fixed candidate before allowing an unrestricted replacement.
            remaining = MAX_SECONDS - (time.monotonic() - started)
            if remaining < 0.1:
                return _response("UNKNOWN", [], started)
            if _seed_hint_state(model, off, work, choices) == "COMPLETE":
                seed.parameters.fix_variables_to_their_hinted_value = True
                seed.parameters.max_time_in_seconds = min(2, remaining)
                seed_status = seed.solve(model) if control is None else control.solve(seed, model)
        if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            remaining = MAX_SECONDS - (time.monotonic() - started)
            if remaining < 0.1:
                return _response("UNKNOWN", [], started)
            seed.parameters.fix_variables_to_their_hinted_value = False
            seed.parameters.max_time_in_seconds = min(6, remaining)
            seed_status = seed.solve(model) if control is None else control.solve(seed, model)
        if seed_status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            response = _response(seed.status_name(seed_status), [], started)
            if seed_status == cp_model.INFEASIBLE:
                response["rejectionStage"] = "SEARCH"
                diagnostics = conflicts.diagnose(model, started + MAX_SECONDS, control)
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
    values = absence_weeks.settle(model, seed_variables, values, started + MAX_SECONDS - 1, control)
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
                                           started + MAX_SECONDS, control)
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


def _composed_decision_hints(employees, dates, active, baseline, off, work, choices,
                             metrics, policy, values, deadline, control=None,
                             mixed_people=frozenset(), *, movable_people=None):
    """Suggest complete decisions from the current seed; never certify feasibility."""
    def checkpoint():
        if control is not None:
            control.checkpoint()
        return time.monotonic() < deadline

    if not checkpoint():
        return None
    if movable_people is not None:
        employees = [person for person in employees if person['id'] in movable_people]
        if not employees or {person['id'] for person in employees} != set(movable_people):
            return None
    current = {(entry['employeeId'], entry['date']): entry for entry in
               _read_assignments(Snapshot(values), employees, active, baseline, work, choices,
                                 closed_holiday_dates(policy) - set(policy.get('_workbookHistoryDates', ())))}
    if not checkpoint():
        return None
    # A reference per duration is insufficient: the heuristic may prefer a
    # different duration. Keep the actual current WORK reference on each day.
    # OFF -> WORK needs one unambiguous reference from this person's incumbent;
    # mixed or missing references decline the whole optional batch.
    hint_choices = {}
    for person in employees:
        if not checkpoint():
            return None
        pid = person['id']
        references = {current[pid, day]['shiftId'] for day in active[pid]
                      if current[pid, day]['kind'] == 'WORK'}
        for day in active[pid]:
            key = pid, day
            entry, allowed = current[key], choices[key]
            if has_no_clock(person) or entry['kind'] in ('ABSENCE', 'HOLIDAY'):
                hint_choices[key] = {}
                continue
            if entry['kind'] == 'WORK':
                reference = entry['shiftId']
            elif entry['kind'] == 'OFF' and len(references) == 1:
                reference = next(iter(references))
            else:
                return None
            if reference not in allowed:
                return None
            hint_choices[key] = {reference: allowed[reference]}
    if not checkpoint():
        return None
    proposals = balanced_rest_hints(
        employees, dates, active, current, hint_choices, metrics, policy, instant, sunday_limit,
        deadline=deadline, control=control, mixed_people=mixed_people, calendar_portfolio=True)
    # A deadline may return complete people but an incomplete cohort. Offer only
    # a complete global batch; partial opportunities retain the original hints.
    if not checkpoint() or any(set(proposals.get(person['id'], {})) != set(active[person['id']])
                               for person in employees):
        return None
    # Include only decisions, never stale auxiliary hints from changed rests.
    # Frozen nonparticipants remain exactly at their current feasible values.
    decisions = {variable.index: values[variable.index]
                 for mapping in (off, work) for variable in mapping.values()}
    decisions.update({variable.index: values[variable.index]
                      for options in choices.values() for variable in options.values()})
    for person in employees:
        pid = person['id']
        if not checkpoint():
            return None
        for day in active[pid]:
            key, entry = (pid, day), proposals[pid][day]
            decisions[off[key].index] = int(entry['kind'] == 'OFF')
            decisions[work[key].index] = int(entry['kind'] in ('WORK', 'DUTY'))
            for sid, variable in choices[key].items():
                decisions[variable.index] = int(entry['kind'] == 'WORK'
                                                and sid == entry.get('shiftId'))
    return decisions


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


def _initial_hint_baseline(entries, employees, active, baseline, choices):
    """Bound an optional complete seed; it cannot redefine absences or locks."""
    if not isinstance(entries, list) or not entries or len(entries) > 10500:
        return None
    people = {person['id']: person for person in employees}
    required = {(pid, day) for pid in people for day in active[pid]}
    candidate, seen = {}, set()
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get('employeeId'), str) or not isinstance(entry.get('date'), str):
            return None
        key = entry['employeeId'], entry['date']
        if key in seen:
            return None
        seen.add(key)
        if key not in required:
            # Unchanged protected disabled records are retained by the real
            # baseline; foreign people/dates never become solver decisions.
            if baseline.get(key) != entry:
                return None
            continue
        old, kind = baseline.get(key, {}), entry.get('kind')
        if kind not in ('WORK', 'DUTY', 'OFF', 'ABSENCE', 'HOLIDAY'):
            return None
        if (kind == 'ABSENCE') != (old.get('kind') == 'ABSENCE'):
            return None
        if old.get('locked') and (kind != old['kind'] or
                kind == 'WORK' and entry.get('shiftId') != old.get('shiftId')):
            return None
        person = people[key[0]]
        if kind == 'WORK' and (has_no_clock(person) or not isinstance(entry.get('shiftId'), str)
                               or entry['shiftId'] not in choices[key]):
            return None
        if kind == 'DUTY' and not has_no_clock(person):
            return None
        candidate[key] = entry
    return candidate if set(candidate) == required else None


def _seed_hint_state(model, off, work, choices):
    """Only a fully hinted decision roster is a fixed seed, never an empty hint."""
    required = {variable.index for variable in [*off.values(), *work.values(),
                *(variable for options in choices.values() for variable in options.values())]}
    hinted = required.intersection(model.proto.solution_hint.vars)
    if not hinted:
        return "NONE"
    return "COMPLETE" if hinted == required else "PARTIAL"


def _empty_estimated_seed_sectors(employees, active, source, policy, demands):
    """An empty suggested sector may try a balanced seed, never a hard minimum."""
    groups = {}
    for person in employees:
        groups.setdefault(person["sector"], []).append(person["id"])
    active_days = {pid: set(days) for pid, days in active.items()}
    training = policy.get("_trainingCoverageExclusions", ())
    targets = {(d["sector"], d["date"]) for d in demands
               if d.get("estimated") is True and d["minimum"] > 0
               and d["date"] not in policy["closedDates"]}
    empty = set()
    for sector, day in targets:
        available = [pid for pid in groups.get(sector, []) if day in active_days[pid] and (pid, day) not in training
                     and source.get((pid, day), {}).get("kind") != "ABSENCE"]
        if len(available) >= 2 and all(source.get((pid, day), {}).get("kind") == "OFF" for pid in available):
            empty.add(sector)
    return empty


def _feasibility_hints(model, employees, dates, off, work, choices, active, baseline, metrics, policy,
                       deadline=None, control=None, prefer_baseline=True, mixed_people=frozenset(),
                       initial_assignments=None, estimated_demands=()):
    """Hint a preferred seed, saved sectors or a rebuilt saved rest pattern.

    Return whether any reference decisions were reused, including a preferred
    initial roster, so a rejected candidate can retry without them. This is not
    proof that the roster is feasible or that its estimated coverage is good.
    CP-SAT verifies the complete candidate; optimization can then repair an
    empty sector without discarding a valid fallback.
    """
    hours_only = policy.get('_generationMode') == 'HOURS_ONLY'
    if hours_only and not prefer_baseline:
        return False  # Retry without hints rather than redistribute preserved days.
    holidays = (set() if hours_only else
                closed_holiday_dates(policy) - set(policy.get('_workbookHistoryDates', ())))
    source = (_initial_hint_baseline(initial_assignments, employees, active, baseline, choices)
              if prefer_baseline and not hours_only else None)
    source = source if source is not None else baseline
    empty_sectors = set() if hours_only else _empty_estimated_seed_sectors(employees, active, source, policy, estimated_demands)
    repeating_sectors = {person['sector'] for person in employees
                         if repeated_variable_pattern(person, dates,
                             {day: source[person['id'], day] for day in active[person['id']]
                              if (person['id'], day) in source}, baseline, policy)}
    sectors = {}
    for person in employees:
        sectors.setdefault(person['sector'], []).append(person)
    # An empty estimated day is not evidence against an otherwise exact seed.
    # The fixed-hint pass still proves legality, then coverage repairs retain
    # the known staffed days instead of rebuilding an entire usable sector.
    workbook_history = policy.get('_workbookHistoryDates', ())
    def usable_seed_day(person, day):
        key = person['id'], day
        prior, old = baseline.get(key, {}), source.get(key)
        if old is None:
            return False
        kind = old['kind']
        if day in workbook_history:
            # Match the immutable record, not the rules for new decisions.
            if kind != prior.get('kind') or old.get('shiftId') != prior.get('shiftId'):
                return False
        else:
            holiday = day in holidays or prior.get('kind') == 'HOLIDAY'
            if kind != 'ABSENCE' and holiday != (kind == 'HOLIDAY'):
                return False
            if kind in ('WORK', 'DUTY') and day in policy['closedDates']:
                return False
            if kind == 'OFF' and (holiday_rest_forbidden(policy, day)
                    or december_holiday_rest_forbidden(policy, person, day, prior)
                     or saturday_rest_forbidden(policy, day, person, prior)):
                return False
        return (kind in ('OFF', 'ABSENCE', 'HOLIDAY')
                or kind == 'DUTY' and has_no_clock(person)
                or kind == 'WORK' and not has_no_clock(person) and old.get('shiftId') in choices[key])

    comparable = {sector for sector, members in sectors.items()
                  if prefer_baseline and sector not in repeating_sectors and all(
        usable_seed_day(person, day)
        for person in members for day in active[person['id']])}
    # Never repair the saved draft while declaring it the comparison baseline.
    # The fixed-hint CP-SAT pass checks this exact candidate against current rules.
    # If it fails, the unrestricted fallback remains free to repair the schedule.
    remaining = [person for person in employees if person['sector'] not in comparable]
    rest_candidates = [person for person in remaining
                       if prefer_baseline and not hours_only and person['sector'] not in empty_sectors | repeating_sectors
                       and any(baseline.get((person['id'], day), {}).get('kind') == 'OFF'
                               for day in active[person['id']])]
    proposals = (balanced_rest_hints(rest_candidates, dates, active, baseline, choices, metrics, policy,
                                    instant, sunday_limit, deadline=deadline, control=control,
                                    mixed_people=mixed_people, preserve_rest_pattern=True)
                 if rest_candidates else {})
    # A clock-adaptation candidate is verified by the same fixed-hint pass.
    # On rejection, prefer_baseline=False must also release its saved OFF pattern.
    reused_rests = bool(proposals)
    remaining = [person for person in remaining if person['id'] not in proposals]
    if remaining and not hours_only:
        proposals.update(balanced_rest_hints(
            remaining, dates, active, baseline, choices, metrics, policy, instant, sunday_limit,
            deadline=deadline, control=control, mixed_people=mixed_people,
            preserve_work_people={person['id'] for person in remaining
                                  if person['sector'] not in empty_sectors}))
    for person in employees:
        if person['sector'] in comparable:
            pid = person['id']
            proposals[pid] = {day: source[pid, day] for day in active[pid]}
    for person in employees:
        pid = person["id"]
        for day, entry in proposals.get(pid, {}).items():
            key = pid, day
            is_work = entry["kind"] in ("WORK", "DUTY")
            model.add_hint(off[key], int(entry["kind"] == "OFF"))
            model.add_hint(work[key], int(is_work))
            for sid, variable in choices[key].items():
                model.add_hint(variable, int(is_work and sid == entry.get("shiftId")))
    return bool(comparable) or reused_rests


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


def _severe_rest_penalty_lines(rests, eligible):
    deviation = 7 * rests - 2 * eligible
    first_severe_count = (3 * eligible + 3) // 4
    severe = deviation + 21 * (rests - first_severe_count + 1)
    # Another steeper segment makes leaving nobody present worse than a near-empty cell.
    all_off = severe + 35 * (rests - eligible + 1)
    return -deviation, deviation, severe, all_off


def _rest_distribution(model, employees, dates, off, active, baseline, history, policy, values=None,
                       untimed_rotation=None, prioritize_severe=False):
    """Soft daily presence and rotation goals; never invent a staffing minimum."""
    sectors, concentration, rotation = {}, [], []
    leadership = []
    for person in employees:
        sectors.setdefault(("sector", person["sector"]), []).append(person["id"])
        # Job labels guide soft operational balance, never legal classification or qualifications.
        role = person["role"].strip().upper()
        if role:
            sectors.setdefault(("role", person["sector"], role), []).append(person["id"])
        if role.startswith("ENC.") or "ENCARREGAD" in role or "GERENTE" in role:
            leadership.append(person["id"])
    if len(leadership) > 1:
        sectors[("leadership",)] = leadership
    # A homogeneous sector and its only role are the same group, not twice the weight.
    unique_groups = {tuple(sorted(members)): members for members in sectors.values()}
    excluded_kinds = ("ABSENCE", "HOLIDAY") if prioritize_severe else ("ABSENCE",)
    training = policy.get("_trainingCoverageExclusions", ())
    for sector_index, members in enumerate(unique_groups.values()):
        if len(members) < 2:
            continue
        for day in dates:
            if day in policy["closedDates"]:
                continue
            eligible = [pid for pid in members if (pid, day) in off and (pid, day) not in training
                        and baseline.get((pid, day), {}).get("kind") not in excluded_kinds]
            if len(eligible) < 2:
                continue
            # Two rests per seven opportunities. Absolute deviation reduces sector
            # pile-ups without treating an estimate as a mandatory operating level.
            count = len(eligible)
            rests = sum(off[pid, day] for pid in eligible)
            severe = prioritize_severe and count >= 3
            bound = max(_severe_rest_penalty_lines(count, count)) if severe else 7 * count
            deviation = model.new_int_var(0, bound, f"sector-rest:{sector_index}:{day}")
            if severe:
                # Keep this an objective only; no weekly rest or staffing restriction is added.
                model.add_max_equality(deviation, _severe_rest_penalty_lines(rests, count))
            else:
                model.add_abs_equality(deviation, 7 * rests - 2 * count)
            concentration.append(deviation)
            if values is not None:
                rest_count = sum(values[off[pid, day].index] for pid in eligible)
                score = max(_severe_rest_penalty_lines(rest_count, count)) if severe else abs(7 * rest_count - 2 * count)
                remember(model, values, deviation, score)
    first = (date.fromisoformat(dates[0]) - timedelta(days=21)).isoformat()
    for person in employees:
        pid = person["id"]
        for weekday in range(7):
            available = [day for day in active[pid] if date.fromisoformat(day).weekday() == weekday
                         and baseline.get((pid, day), {}).get("kind") != "ABSENCE"]
            known = [entry for day, entry in history[pid].items() if first <= day < dates[0]
                     and date.fromisoformat(day).weekday() == weekday and entry["kind"] in ("WORK", "DUTY", "OFF")]
            opportunities = len(available) + len(known)
            if not opportunities:
                continue
            rests = sum(off[pid, day] for day in available) + sum(entry["kind"] == "OFF" for entry in known)
            deviation = model.new_int_var(0, 7 * opportunities, f"weekday-rest:{pid}:{weekday}")
            model.add_abs_equality(deviation, 7 * rests - 2 * opportunities)
            rotation.append(deviation)
            convex = None
            if untimed_rotation is not None and has_no_clock(person):
                # L1 is linear beyond the target: e.g. counts (4,2,2) and (3,3,2)
                # can tie. Squared deviation makes repeated weekday rests increasingly costly.
                convex = model.new_int_var(0, (7 * opportunities) ** 2, f'untimed-rotation:{pid}:{weekday}')
                model.add_multiplication_equality(convex, [deviation, deviation])
                untimed_rotation.append(convex)
            if values is not None:
                rests_value = sum(values[off[pid, day].index] for day in available) + sum(entry["kind"] == "OFF" for entry in known)
                deviation_value = abs(7 * rests_value - 2 * opportunities)
                remember(model, values, deviation, deviation_value)
                if convex is not None:
                    remember(model, values, convex, deviation_value ** 2)
    return concentration, rotation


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
        return time.monotonic() - started > MAX_SECONDS - 1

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


def _response(status, assignments, started, message=None):
    messages = {
        "OPTIMAL": "Proposta calculada; objetivos configurados concluídos. Confira a validação independente.",
        "FEASIBLE": "Proposta viável encontrada no prazo; melhor distribuição não comprovada.",
        "INFEASIBLE": "Não existe combinação com os turnos, folgas, bloqueios e cobertura informados. Revise os conflitos.",
        "UNKNOWN": "Prazo encerrado sem proposta. Isso não comprova impossibilidade.",
        "MODEL_INVALID": "O modelo não pôde ser processado. Revise os dados e tente novamente.",
    }
    return {"status": status, "assignments": assignments,
            "message": message or messages.get(status, messages["MODEL_INVALID"]),
            "wallTimeSeconds": round(time.monotonic() - started, 3)}
