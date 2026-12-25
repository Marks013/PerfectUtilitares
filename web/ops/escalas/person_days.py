"""Decision variables and date rules of one person."""
import hashlib
from datetime import date

from hints import december_holiday_rest_forbidden, holiday_rest_forbidden, saturday_rest_forbidden
from responses import _contract_conflict
from shift_rules import occupied_dates, untimed_admissible


def _saved_journey_on_blocked_date(state, context):
    """A journey saved before the period that runs into a date without work: no roster of this period can undo it."""
    policy = state.policy
    holidays = (set() if policy["_simulation"]
                else set(policy["holidayDates"]) - set(policy.get("authorizedHolidayDates", ())))
    blocked = (state.closed_dates | holidays) & state.current_dates
    for day, entry in sorted(context.prior.items()):
        if day >= state.dates[0] or entry["kind"] != "WORK" or entry.get("shiftId") not in state.shifts:
            continue
        invaded = sorted(occupied_dates(day, state.shifts[entry["shiftId"]]) & blocked)
        if invaded:
            started, reached = (date.fromisoformat(value).strftime("%d/%m/%Y") for value in (day, invaded[0]))
            reason = ("data em que a loja está fechada" if invaded[0] in state.closed_dates
                      else "feriado sem autorização de trabalho")
            return (f"Matrícula {context.person.get('registration', context.pid)}: a jornada salva de {started} "
                    f"avança sobre {reached}, {reason}. Ajuste o horário desse dia antes de gerar.")
    return None


def add_person_days(state, context):
    """Daily decisions and date rules; a dict is a contract conflict, else Sunday holidays."""
    model, conflicts, control, data = state.model, state.conflicts, state.control, state.data
    policy, shifts, baseline, workbook_history = state.policy, state.shifts, state.baseline, state.workbook_history
    optional_workbook_history, current_dates, closed_dates, additional_holidays = state.optional_workbook_history, state.current_dates, state.closed_dates, state.additional_holidays
    generated_holidays, fixed_weekend, work, off = state.generated_holidays, state.fixed_weekend, state.work, state.off
    choices, active, preference_terms, stability_terms = state.choices, state.active, state.preference_terms, state.stability_terms
    people_changed, tie_terms = state.people_changed, state.tie_terms
    person, pid, fixed_reduced_hours, untimed = context.person, context.pid, context.fixed_reduced_hours, context.untimed
    reference_shifts, manual_by_date, person_shift_calendar = context.reference_shifts, context.manual_by_date, context.person_shift_calendar
    changed = []
    sunday_holidays = set()
    overrun = _saved_journey_on_blocked_date(state, context)
    if overrun:
        return _contract_conflict(state.started, overrun)
    for day in active[pid]:
        if control is not None:
            control.checkpoint()
        key, old = (pid, day), baseline.get((pid, day))
        historical = day in workbook_history
        if historical and old is None:
            return _contract_conflict(state.started, "Há dias fora do período da planilha sem registro na grade anterior.")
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
    return sunday_holidays
