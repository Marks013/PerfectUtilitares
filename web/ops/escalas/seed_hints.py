"""Suggested starting rosters; CP-SAT still verifies every one of them."""
import time

from hints import (balanced_rest_hints, closed_holiday_dates, december_holiday_rest_forbidden, holiday_rest_forbidden,
                   saturday_rest_forbidden)
from optimization import Snapshot
from rest_configuration import repeated_variable_pattern
from roster_records import _read_assignments, has_no_clock
from shift_rules import instant, sunday_limit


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
