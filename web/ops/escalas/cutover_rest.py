"""Soft repair of rest pile-ups in the opening block of the December 2026 cutover."""
import time
from datetime import date, timedelta

from ortools.sat.python import cp_model

from hints import closed_holiday_dates, holiday_rest_forbidden, saturday_rest_forbidden
from holiday_week import approved_holiday_rest_dates
from optimization import Snapshot, remember
from rest_quality import mutable_rest, person_records
from roster_records import days_between
from runtime_settings import RANDOM_SEED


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
