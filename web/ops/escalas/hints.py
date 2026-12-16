"""Deterministic warm-start proposals. CP-SAT still verifies every mandatory rule."""
import hashlib
import time
from functools import lru_cache
from datetime import date, timedelta
from itertools import combinations
from policy_reference import effective_weekly_minutes
from holiday_week import (approved_holiday_rest_dates, closed_holiday_dates,
                          historical_holiday_uses_sunday_rest, paid_holiday_dates)
from rest_quality import visible_month
from rest_configuration import (DECEMBER_2026_SINGLE_REST_WEEK, fixed_weekend_profile,
                                repeated_variable_pattern, single_rest_december_transition_week)
from planning_calendar import is_monthly_planning_period, planning_weeks


def _calendar_blocks(dates, policy):
    calendar = {'startDate': dates[0], 'endDate': dates[-1],
                'planningWeekStartsOn': policy.get('_planningWeekStartsOn', 'MONDAY')} if dates else {}
    if calendar and policy.get('_periodMode'):
        calendar['periodMode'] = policy['_periodMode']
    if calendar and is_monthly_planning_period(calendar):
        return [week['dates'] for week in planning_weeks(calendar)]
    return [dates[index:index + 7] for index in range(0, len(dates), 7)]


def _additional_holiday(policy, day):
    return (day in policy["closedDates"] and day in policy["holidayDates"]
            and day[5:] not in ("01-01", "05-01", "12-25"))


def holiday_rest_forbidden(policy, day):
    """Sunday takes precedence over the ordinary open-holiday rest restriction."""
    weekday = date.fromisoformat(day).weekday()
    return (day in policy.get("holidayDates", []) and weekday != 6
            and not (fixed_weekend_profile(policy) and (weekday == 5 or day in policy.get("closedDates", [])))
            and (not policy.get("holidayRestAllowed", False)
                 or policy.get("normativeProfile") == "SINDECOMU_SUPERMARKETS_2026_2027"))


@lru_cache(maxsize=1024)
def _december_holiday_neighbor(day, holidays):
    if day[5:7] != '12':
        return False
    if day[5:] in ('12-24', '12-26', '12-31'):
        return True
    current = date.fromisoformat(day)
    return any((current + timedelta(days=delta)).isoformat() in holidays for delta in (-1, 1))


def december_holiday_rest_forbidden(policy, person, day, old=None):
    if not _december_holiday_neighbor(day, tuple(policy.get('holidayDates', ()))):
        return False
    current = date.fromisoformat(day)
    if day in policy['closedDates'] or current.weekday() in person['fixedOffDays']:
        return False
    following = (current + timedelta(days=1)).isoformat()
    if current.weekday() == 5 and person['offPattern'] == 'CONSECUTIVE' and following in paid_holiday_dates(policy):
        return False
    return not (old and old['kind'] == 'OFF' and (old.get('locked') or policy.get('_generationMode') == 'HOURS_ONLY'))


def saturday_rest_forbidden(policy, day, person=None, old=None):
    """Forbid newly chosen Saturday rests, not a person's imposed rest."""
    if (fixed_weekend_profile(policy) or policy.get('_restRulesVersion', 1) < 2
            or date.fromisoformat(day).weekday() != 5 or day in policy.get('closedDates', ())):
        return False
    if person is not None and 5 in person['fixedOffDays']:
        return False
    return not (old and old['kind'] == 'OFF'
                and (old.get('locked') is True or policy.get('_generationMode') == 'HOURS_ONLY'))


def _mixed_week_variants(entries, choices, metrics, baseline, pid, require_two=True):
    """Choose allowed long days without changing rests, absences or locked clocks."""
    working = [day for day, entry in entries.items() if entry["kind"] == "WORK"]
    candidates = [day for day in working if any(metrics[sid][0] == 540 for sid in choices[pid, day])]
    if not candidates:
        yield entries
        return
    counts = (2,) if require_two else range(min(2, len(working)) + 1)
    variants = (days for count in counts for days in combinations(candidates, count))
    for long_days in variants:
        long_days, proposal = set(long_days), {day: dict(entry) for day, entry in entries.items()}
        for day in working:
            duration = 540 if day in long_days else 480
            old = baseline.get((pid, day), {})
            matching = [sid for sid in choices[pid, day] if metrics[sid][0] == duration]
            if old.get("locked"):
                matching = [sid for sid in matching if sid == old.get("shiftId")]
            if not matching:
                break
            proposal[day]["shiftId"] = min(matching, key=lambda sid: (sid != old.get("shiftId"), sid))
        else:
            yield proposal


def _spacing_rank(person, entries, prior, baseline, policy):
    """Prefer fewer adjustable pairs without mistaking an imposed rest for a choice."""
    if not entries or person['offMode'] != 'VARIABLE' or person['offPattern'] != 'ANY':
        return 0, 0
    known = {**prior, **entries}
    approved = approved_holiday_rest_dates(person, baseline.values(), closed_holiday_dates(policy),
                                           policy.get('_horizonStart', min(entries)), policy.get('_horizonEnd', max(entries)))
    def regular_rest(day):
        kind = known.get(day, {}).get('kind')
        return kind == 'OFF' or kind == 'HOLIDAY' and day in approved
    pairs, imposed = 0, 0
    for after, entry in known.items():
        before = (date.fromisoformat(after) - timedelta(days=1)).isoformat()
        if before not in entries and after not in entries:
            continue
        if policy.get('_visibleMonth') and not after.startswith(policy['_visibleMonth'] + '-'):
            continue
        if after < person['activeFrom'] or person.get('activeUntil') and after > person['activeUntil']:
            continue
        if not regular_rest(after) or not regular_rest(before):
            continue
        pairs += 1
        adjustable = any(day in entries and not baseline.get((person['id'], day), {}).get('locked')
                         and day not in policy['closedDates']
                         and date.fromisoformat(day).weekday() not in person['fixedOffDays']
                         for day in (before, after))
        imposed += int(not adjustable)
    return max(0, pairs - 2) - max(0, imposed - 2), pairs - imposed


def _protected_calendar_slots(pid, days, baseline, closed_holidays):
    """Recipient-owned protected types, shared by week construction and masks."""
    slots = []
    for day in days:
        kind = baseline.get((pid, day), {}).get('kind')
        if kind == 'ABSENCE':
            slots.append((day, 'ABSENCE'))
        elif kind == 'HOLIDAY' or day in closed_holidays:
            slots.append((day, 'HOLIDAY'))
    return tuple(slots)


def _week_candidates(person, group, baseline, choices, metrics, policy, selected,
                     weekdays, closed_holidays, preserve_rest_pattern=False,
                     mixed=False, known_rests=None, cutover_first=False):
    """Build or validate a weekly mask using the same recipient rules."""
    pid = person['id']
    fixed = set(person['fixedOffDays'])
    fixed_weekend = fixed_weekend_profile(policy)
    workbook_history = policy.get('_workbookHistoryDates', set())
    protected = dict(_protected_calendar_slots(pid, group, baseline, closed_holidays))
    absent = {day for day, kind in protected.items() if kind == 'ABSENCE'}
    holidays = {day for day, kind in protected.items() if kind == 'HOLIDAY'}
    # Classify preserved history by its calendar too; the supplied set only
    # contains dates eligible for new HOLIDAY markers.
    closed_sundays = sum(weekdays[day] == 6 and not _additional_holiday(policy, day) for day in holidays)
    approved_holidays = {day for day in holidays if day in closed_holidays
                         and baseline.get((pid, day), {}).get("holidayRestApproved") is True}
    approved_days = {day for day in approved_holidays if weekdays[day] != 6 or _additional_holiday(policy, day)}
    approved_rests = len(approved_days)
    holiday_workday_reduction = len(holidays) - closed_sundays - approved_rests
    forced = {day for day in group if day not in absent | holidays and (
        weekdays[day] in fixed or day in policy['closedDates']
        or baseline.get((pid, day), {}).get('locked') and baseline[pid, day]['kind'] == 'OFF')}
    forbidden = {day for day in group if day in absent | holidays
        or baseline.get((pid, day), {}).get('locked') and baseline[pid, day]['kind'] in ('WORK', 'DUTY')
        or holiday_rest_forbidden(policy, day)
        or december_holiday_rest_forbidden(policy, person, day, baseline.get((pid, day)))
        or saturday_rest_forbidden(policy, day, person, baseline.get((pid, day)))}
    if preserve_rest_pattern:
        saved_rests = {day for day in group if baseline.get((pid, day), {}).get('kind') == 'OFF'}
        forced.update(saved_rests)
        forbidden.update(set(group) - saved_rests)
    if fixed_weekend:
        forced = {day for day in group if day not in absent | holidays and (
            baseline.get((pid, day), {}).get('kind') == 'OFF' if day in workbook_history
            else weekdays[day] >= 5 or day in policy['closedDates'])}
        forbidden.update(set(group) - forced)
        forbidden.difference_update(forced & workbook_history)
        holiday_workday_reduction = sum(weekdays[day] < 5 and day not in approved_days
                                        and (day in holidays or day in policy['closedDates']) for day in group)
    complete = len(group) == 7 and not absent
    rest_target = max(0, 2 - closed_sundays) - approved_rests
    single_rest = single_rest_december_transition_week(policy, person, group, absent | holidays, mixed=mixed)
    untimed = person.get('scheduleMode') in ('UNTIMED', 'MISSING')
    six_day_clocks = {}
    if single_rest and not untimed:
        six_day_target = effective_weekly_minutes(person, group[-1], policy.get('_simulation', False))
        for day in group:
            old = baseline.get((pid, day), {})
            six_day_clocks[day] = old.get('shiftId') if old.get('locked') else min(
                choices[pid, day], key=lambda sid: (abs(6 * metrics[sid][0] - six_day_target), sid != selected[day], sid),
                default=None)
    if fixed_weekend:
        sizes = (len(forced),)
    elif single_rest:
        sizes = (2, 1)
    else:
        sizes = (rest_target,) if complete or (cutover_first and not absent) else range(min(rest_target, len(group)), -1, -1)
    masks = (known_rests,) if known_rests is not None else (
        pair for size in sizes if size >= 0 for pair in combinations([d for d in group if d not in forbidden], size))
    for mask in masks:
        rests = set(mask)
        work_days = len(group) - len(absent) - len(holidays) - len(rests)
        six_days = single_rest and len(rests) == 1
        if (not rests <= set(group) or len(rests) not in sizes or not forced <= rests
                or rests & forbidden or work_days > (6 if six_days else 5)
                or fixed_weekend and complete and approved_holidays and len(rests) != rest_target
                or not fixed_weekend and not six_days and complete
                and work_days != max(0, 5 - holiday_workday_reduction)):
            continue
        entries = {day: {'kind': 'ABSENCE' if day in absent else 'HOLIDAY' if day in holidays
                    else 'OFF' if day in rests else 'DUTY' if untimed else 'WORK'} for day in group}
        valid = True
        for day, entry in entries.items():
            old = baseline.get((pid, day), {})
            if entry['kind'] == 'WORK':
                sid = six_day_clocks[day] if six_days else selected[day]
                if sid not in choices[pid, day]:
                    valid = False
                    break
                entry['shiftId'] = sid
            if old.get('locked') and (entry['kind'] != old['kind']
                    or entry['kind'] == 'WORK' and entry['shiftId'] != old.get('shiftId')):
                valid = False
                break
        if not valid:
            continue
        if six_days and not untimed and (
                sum(metrics[entry['shiftId']][0] for entry in entries.values() if entry['kind'] == 'WORK') != six_day_target
                or six_day_target > policy['weeklyLimit'] * 60):
            # This is only a warm start. CP-SAT can try other legal clock combinations.
            continue
        if mixed:
            for variant in _mixed_week_variants(entries, choices, metrics, baseline, pid,
                                                 require_two=complete and not holiday_workday_reduction):
                yield rests, variant
        else:
            yield rests, entries


def _rematerialize_calendar(person, dates, active_days, mask, baseline, choices, metrics,
                            policy, selected, prior, instant, sunday_limit, *,
                            preserve_rest_pattern=False, deadline=None, control=None,
                            protected_slots=()):
    """Rebuild ordinary bits and explicit protected slots from recipient rules."""
    active_set = set(active_days)
    ordered = tuple(day for day in dates if day in active_set)
    closed = closed_holiday_dates(policy) - set(policy.get('_workbookHistoryDates', ()))
    actual_slots = _protected_calendar_slots(person['id'], ordered, baseline, closed)
    if protected_slots != actual_slots:
        return None
    protected = dict(actual_slots)
    if len(mask) != len(ordered) or any(
            bit is not None if day in protected else type(bit) is not bool
            for day, bit in zip(ordered, mask)):
        return None
    weekdays = {day: date.fromisoformat(day).weekday() for day in dates}
    rests = {day for day, bit in zip(ordered, mask) if bit is True}
    entries = {}
    weeks = _calendar_blocks(dates, policy)
    for week in weeks:
        if control is not None:
            control.checkpoint()
        if deadline is not None and time.monotonic() >= deadline:
            return None
        group = [day for day in week if day in active_days]
        if not group:
            continue
        candidate = next(_week_candidates(person, group, baseline, choices, metrics, policy,
                         selected, weekdays, closed, preserve_rest_pattern,
                         known_rests=rests.intersection(group),
                         cutover_first=len(weeks[0]) == 5 and week == weeks[0] and len(group) == 5
                         and dates[0] == '2026-12-01' and dates[-1] == '2026-12-31'), None)
        if candidate is None:
            return None
        # A protected marker is never interpreted as WORK or regular OFF.
        # Types come from the recipient's shared weekly constructor only.
        if any(entry['kind'] != protected[day] if day in protected
               else entry['kind'] not in ('WORK', 'DUTY', 'OFF')
               for day, entry in candidate[1].items()):
            return None
        entries.update(candidate[1])
    if set(entries) != set(active_days) or not entries:
        return None
    return entries if _compatible(person, entries, prior, metrics, policy, instant,
                                   sunday_limit, True, baseline=baseline) else None


def balanced_rest_hints(employees, dates, active, baseline, choices, metrics, policy, instant, sunday_limit,
                        deadline=None, control=None, mixed_people=frozenset(),
                        preserve_rest_pattern=False, preserve_work_people=frozenset(),
                        calendar_portfolio=False, portfolio_stats=None):
    """Balance opportunities before the bounded optimizer adds optional staffing goals.

    These are variable hints only. No target is converted into a staffing constraint,
    and no missing history is fabricated. Unsupported alternatives are left to CP-SAT.
    """
    if not employees or not dates or policy.get('_generationMode') == 'HOURS_ONLY':
        return {}  # Day redistribution is not an hours-only seed operation.
    if control is not None:
        control.checkpoint()
    if deadline is not None and time.monotonic() >= deadline:
        return {}  # Do not spend an expired search allocation on preparation.
    policy = {**policy, '_horizonStart': dates[0], '_horizonEnd': dates[-1]}
    # Cache pure civil instants only, never recipient results, scores or beams.
    if calendar_portfolio:
        instant = lru_cache(maxsize=4096)(instant)
    portfolio = []  # At most four (bucket, binary mask) pairs, local to this call.
    def count(name, amount=1):
        if portfolio_stats is not None:
            portfolio_stats[name] = portfolio_stats.get(name, 0) + amount
    closed_holidays = closed_holiday_dates(policy) - set(policy.get('_workbookHistoryDates', ()))
    groups = {}
    leadership = []
    for person in employees:
        pid, role = person["id"], person["role"].strip().upper()
        groups.setdefault(("sector", person["sector"]), []).append(pid)
        if role:
            groups.setdefault(("role", person["sector"], role), []).append(pid)
        if role.startswith("ENC.") or "ENCARREGAD" in role or "GERENTE" in role:
            leadership.append(pid)
    if len(leadership) > 1:
        groups[("leadership",)] = leadership
    unique = list(dict.fromkeys(tuple(sorted(members)) for members in groups.values()))
    memberships = {person["id"]: [] for person in employees}
    for index, members in enumerate(unique):
        if len(members) > 1:
            for pid in members:
                memberships[pid].append(index)
    # A person on leave is not an available alternative to the remaining team.
    # Score rest concentration against actual daily exposure, not nominal staff.
    active_sets = {person["id"]: set(active.get(person["id"], ())) for person in employees}
    group_sizes = {}
    for index, members in enumerate(unique):
        if control is not None:
            control.checkpoint()
        if deadline is not None and time.monotonic() >= deadline:
            return {}
        if len(members) > 1:
            for day in dates:
                group_sizes[index, day] = sum(day in active_sets[pid]
                    and baseline.get((pid, day), {}).get("kind") != "ABSENCE" for pid in members)
    counts, result = {}, {}
    weekdays = {day: date.fromisoformat(day).weekday() for day in dates}
    if '_visibleMonth' not in policy:
        policy = {**policy, '_visibleMonth': visible_month({'startDate': dates[0], 'endDate': dates[-1],
                  'planningWeekStartsOn': policy.get('_planningWeekStartsOn', 'MONDAY'),
                  **({'periodMode': policy['_periodMode']} if policy.get('_periodMode') else {})})}
    history_cutoff = (date.fromisoformat(dates[0]) - timedelta(days=21)).isoformat()
    for person in sorted(employees, key=lambda item: hashlib.sha256(item["id"].encode()).digest()):
        if control is not None:
            control.checkpoint()
        if deadline is not None and time.monotonic() >= deadline:
            return result
        pid = person["id"]
        available = active_sets[pid]
        if not available:
            continue  # No decision calendar for a person outside this horizon.
        prior = {entry["date"]: entry for entry in person.get("planningHistory", []) + person["history"] + person.get("planningFuture", [])}
        fixed = set(person["fixedOffDays"])
        # Select one coherent reference; the model can choose another admissible shift.
        target = min(person["weeklyHours"] * 60, person.get("simulationDailyMinutes", 600) * 5) / 5
        tie_scores = {}
        selected = {}
        for day in available:
            old = baseline.get((pid, day), {})
            allowed = choices[pid, day]
            selected[day] = old.get("shiftId") if old.get("locked") else min(allowed, key=lambda sid: (
                abs(metrics[sid][0] - target), sid != old.get('shiftId'), sid), default=None)
        saved_work = {day for day in available if pid in preserve_work_people
                      and baseline.get((pid, day), {}).get('kind') in ('WORK', 'DUTY')}
        sunday_costs = {}

        def candidate_rank(item):
            # Saved presence is a soft migration preference, never a lock or
            # proof of v2 feasibility. Keep useful Sundays ahead of aesthetics.
            lost = [day for day in saved_work if day in item[1]
                    and item[1][day]['kind'] not in ('WORK', 'DUTY')]
            signature = tuple(day for day, entry in item[1].items()
                              if weekdays[day] == 6 and entry['kind'] == 'OFF')
            if signature not in sunday_costs:
                sunday_costs[signature] = sum(
                    (2 * counts.get((index, day), 0) + 1) / max(1, group_sizes[index, day])
                    for day in signature for index in memberships[pid])
            return (sum(weekdays[day] == 6 for day in lost), len(lost),
                    sunday_costs[signature],
                    *_spacing_rank(person, item[1], prior, baseline, policy), item[0])

        history_rests = [0] * 7
        for day, entry in prior.items():
            if history_cutoff <= day < dates[0] and entry["kind"] == "OFF":
                history_rests[date.fromisoformat(day).weekday()] += 1
        def extend_candidate(score, previous, weekday_rests, rests, entries):
            combined = {**previous, **entries}
            total = score
            new_weekdays = weekday_rests.copy()
            for day in rests:
                weekday = weekdays[day]
                # Sunday rotation can synchronize otherwise identical teams.
                # Prefer staggered sector rests; this remains only a hint.
                importance = 3 if weekday == 6 else 1
                for index in memberships[pid]:
                    capacity, resting = group_sizes[index, day], counts.get((index, day), 0)
                    total += importance * (2 * resting + 1) / max(1, capacity)
                    # A stronger soft cost for the last available rest prevents
                    # moving an avoidable empty sector from Sunday to a weekday.
                    if capacity >= 2 and resting + 1 >= capacity:
                        total += 7
                total += 0.15 * (2 * new_weekdays[weekday] + 1)
                new_weekdays[weekday] += 1
                if weekday in person["preferredOffDays"]:
                    total -= 0.1
                if day not in tie_scores:
                    tie_scores[day] = (int(hashlib.sha256(f"{pid}:{day}".encode()).hexdigest()[:6], 16) % 97) / 9700
                total += tie_scores[day]
            if person["offPattern"] == "PREFER_CONSECUTIVE" and any((date.fromisoformat(day) + timedelta(days=1)).isoformat() in rests for day in rests):
                total -= 0.1
            return total, combined, new_weekdays

        ordered_active = tuple(day for day in dates if day in available)
        protected_slots = _protected_calendar_slots(pid, ordered_active, baseline, closed_holidays)
        bucket = (tuple(dates), ordered_active, protected_slots)
        beam = []
        signatures = {frozenset(day for day, bit in zip(saved_bucket[1], mask)
                                if bit and weekdays[day] == 6)
                      for saved_bucket, mask in portfolio if saved_bucket == bucket}
        independent = {signature for signature in signatures
                       if not any(other < signature for other in signatures)}
        # Two nested signatures provide no real Sunday choice: positive rest
        # costs always prefer their subset. Obtain another real beam trajectory
        # under current counts before reusing such a synchronized portfolio.
        matching_masks = [mask for saved_bucket, mask in portfolio if saved_bucket == bucket]
        # Different Sundays alone do not make a useful portfolio: all masks may
        # still put the whole sector OFF on the same weekday. Rebuild under the
        # current rest counts until every shared optional rest has an alternative.
        shared_optional_rest = any(
            all(mask[index] is True for mask in matching_masks)
            and not (preserve_rest_pattern or weekdays[day] in fixed
                     or day in policy['closedDates']
                     or baseline.get((pid, day), {}).get('locked'))
            for index, day in enumerate(ordered_active)) if matching_masks else True
        if (calendar_portfolio and pid not in mixed_people and len(independent) >= 2
                and not shared_optional_rest):
            for saved_bucket, mask in portfolio:
                if saved_bucket != bucket:
                    continue
                if control is not None:
                    control.checkpoint()
                if deadline is not None and time.monotonic() >= deadline:
                    return result
                count('candidateValidations')
                entries = _rematerialize_calendar(
                    person, dates, available, mask, baseline, choices, metrics, policy,
                    selected, prior, instant, sunday_limit,
                    preserve_rest_pattern=preserve_rest_pattern, deadline=deadline, control=control,
                    protected_slots=bucket[2])
                if entries is None:
                    continue
                count('candidatesValid')
                item = (0.0, {}, history_rests)
                for week in _calendar_blocks(dates, policy):
                    group = {day: entries[day] for day in week if day in entries}
                    rests = {day for day, entry in group.items() if entry['kind'] == 'OFF'}
                    item = extend_candidate(*item, rests, group)
                beam.append(item)
            if beam:
                count('portfolioPeople')
        if not beam:
            count('beamPeople')
            # Check each selected week against preceding work and Sunday rotation.
            beam = [(0.0, {}, history_rests)]
            weeks = _calendar_blocks(dates, policy)
            for week in weeks:
                if control is not None:
                    control.checkpoint()
                if deadline is not None and time.monotonic() >= deadline:
                    return result
                group = [day for day in week if day in available]
                if not group:
                    continue
                candidates = list(_week_candidates(
                    person, group, baseline, choices, metrics, policy, selected, weekdays,
                    closed_holidays, preserve_rest_pattern, pid in mixed_people,
                    cutover_first=len(weeks[0]) == 5 and week == weeks[0] and len(group) == 5
                    and dates[0] == '2026-12-01' and dates[-1] == '2026-12-31'))
                next_beam = []
                # Final means this recipient's last active week, not the store's
                # last calendar week. Do not borrow an unknown future rest.
                final_week = group[-1] == ordered_active[-1]
                for score, previous, weekday_rests in beam:
                    for rests, entries in candidates:
                        next_beam.append(extend_candidate(score, previous, weekday_rests, rests, entries))
                if not next_beam:
                    beam = []
                    break
                next_beam.sort(key=candidate_rank)
                # Keep two distinct Sunday trajectories, each with two weekday variants.
                # A greedy first week can force the same rest parity on the sector.
                # Repeated clock variants do not consume the weekday-spacing slots.
                beam = []
                signatures = {}
                for candidate in next_beam:
                    if control is not None:
                        control.checkpoint()
                    if deadline is not None and time.monotonic() >= deadline:
                        return result
                    signature = tuple(day for day, entry in candidate[1].items()
                                      if weekdays[day] == 6 and entry['kind'] == 'OFF')
                    rests = tuple(day for day, entry in candidate[1].items() if entry['kind'] == 'OFF')
                    variants = signatures.get(signature, set())
                    if (signature not in signatures and len(signatures) >= 2
                            or len(variants) >= 2 or rests in variants):
                        continue
                    if _compatible(person, candidate[1], prior, metrics, policy, instant, sunday_limit, final_week,
                                   baseline=baseline, mixed=pid in mixed_people):
                        beam.append(candidate)
                        variants.add(rests)
                        signatures[signature] = variants
                        if len(beam) == 4:
                            break
                if not beam:
                    break
            if not beam:
                continue  # Incomplete information or a difficult alternative remains CP-SAT's task.
        # Every final candidate has already passed _compatible(final=True) in
        # its own final active week, or during recipient rematerialization.
        # Keep the completeness check without repeating the expensive timeline.
        beam = [item for item in beam if set(item[1]) == available]
        if not beam:
            continue
        if calendar_portfolio:
            # Keep distinct Sunday trajectories ahead of duplicate weekday variants.
            masks = []
            for candidate in beam:
                entries = candidate[1]
                protected = dict(bucket[2])
                if set(entries) != available or any(
                        entry['kind'] != protected[day] if day in protected
                        else entry['kind'] not in ('WORK', 'DUTY', 'OFF')
                        for day, entry in entries.items()):
                    continue
                mask = tuple(None if day in protected else entries[day]['kind'] == 'OFF'
                             for day in bucket[1])
                signature = tuple(day for day, bit in zip(bucket[1], mask) if bit and weekdays[day] == 6)
                masks.append((signature, mask))
            pool = list(portfolio)
            pool.extend((bucket, mask) for _, mask in masks if (bucket, mask) not in pool)
            by_signature = {}
            for saved_bucket, mask in pool:
                signature = frozenset(day for day, bit in zip(saved_bucket[1], mask)
                                      if bit and weekdays[day] == 6)
                by_signature.setdefault((saved_bucket, signature), []).append((saved_bucket, mask))
            all_keys = tuple(by_signature)
            keys = sorted(all_keys, key=lambda key: any(other[0] == key[0] and other[1] < key[1]
                                                       for other in all_keys))
            portfolio, exposed = [], set()
            # Keep Sunday alternatives, then maximize WORK/OFF alternatives on
            # every date. Appending new masks behind old variants would retain
            # their common weekday rests forever, defeating the refresh above.
            for _ in range(4):
                for key in keys:
                    candidates = [item for item in by_signature[key] if item not in portfolio]
                    if candidates and len(portfolio) < 4:
                        selected_mask = max(candidates, key=lambda item: sum(
                            (item[0], index, bit) not in exposed
                            for index, bit in enumerate(item[1]) if bit is not None))
                        portfolio.append(selected_mask)
                        exposed.update((selected_mask[0], index, bit)
                            for index, bit in enumerate(selected_mask[1]) if bit is not None)
            if portfolio_stats is not None:
                portfolio_stats['masksMax'] = max(portfolio_stats.get('masksMax', 0), len(portfolio))
        _, entries, _ = min(beam, key=candidate_rank)
        if control is not None:
            control.checkpoint()
        if deadline is not None and time.monotonic() >= deadline:
            return result  # Never publish a partial or late person calendar.
        result[pid] = entries
        for day, entry in entries.items():
            if entry["kind"] == "OFF":
                for index in memberships[pid]:
                    counts[index, day] = counts.get((index, day), 0) + 1
    return result


def _compatible(person, proposed, prior, metrics, policy, instant, sunday_limit, final, baseline=None, mixed=False):
    if not proposed:
        return False
    if final and repeated_variable_pattern(person, list(proposed), proposed, baseline or {}, policy):
        return False
    known = {**prior, **proposed}
    first, last = min(proposed), max(proposed)
    approved = approved_holiday_rest_dates(person, (baseline or {}).values(), closed_holiday_dates(policy),
                                           policy.get('_horizonStart', first), policy.get('_horizonEnd', last))
    editable = set(proposed) - set(policy.get("_workbookHistoryDates", ()))
    affected_civil_dates = set(editable)
    lower = (date.fromisoformat(first) - timedelta(days=21)).isoformat()
    upper = max([last, *(day for day in prior if day > last)])
    timeline = [(date.fromisoformat(lower) + timedelta(days=offset)).isoformat() for offset in range((date.fromisoformat(upper) - date.fromisoformat(lower)).days + 1)]
    rotation_start = policy.get('_workbookRotationStart')
    rotation_days = [day for day in timeline if not rotation_start or day >= rotation_start]
    working = lambda day: known.get(day, {}).get("kind") in ("WORK", "DUTY")
    def regular_rest(day):
        kind = known.get(day, {}).get("kind")
        sunday = (date.fromisoformat(day).weekday() == 6 and not _additional_holiday(policy, day)
                  if first <= day <= last else historical_holiday_uses_sunday_rest(day))
        return kind == "OFF" or kind == "HOLIDAY" and (day in approved or sunday)
    single_rest_day = None
    if policy.get('_singleRestDec2026Transition') is True and person['offPattern'] == 'CONSECUTIVE':
        transition = [day for day in DECEMBER_2026_SINGLE_REST_WEEK if day in proposed]
        unavailable = {day for day in transition if proposed[day]['kind'] in ('ABSENCE', 'HOLIDAY')}
        if single_rest_december_transition_week(policy, person, transition, unavailable, mixed=mixed):
            rests = [day for day in transition if proposed[day]['kind'] == 'OFF']
            if len(rests) == 1:
                single_rest_day = rests[0]
    maximum = min(5, policy["maxConsecutiveWorkDays"])
    if person['offMode'] == 'VARIABLE':
        baseline = baseline or {}
        for index in range(2, len(rotation_days)):
            window = rotation_days[index - 2:index + 1]
            if not all(known.get(day, {}).get('kind') == 'OFF'
                       or known.get(day, {}).get('kind') == 'HOLIDAY' and day in approved for day in window):
                continue
            mutable = any(day in editable and day not in policy['closedDates']
                          and baseline.get((person['id'], day), {}).get('kind') not in ('ABSENCE', 'HOLIDAY')
                          and not baseline.get((person['id'], day), {}).get('locked')
                          and date.fromisoformat(day).weekday() not in person['fixedOffDays']
                          for day in window)
            if mutable:
                return False
    streak = 0
    for index, day in enumerate(rotation_days):
        streak = streak + 1 if working(day) else 0
        if streak > maximum and any(value in editable for value in rotation_days[index - maximum:index + 1]):
            return False
    timed = []
    occupied = set()
    for day, entry in known.items():
        if not lower <= day <= upper:
            continue
        if entry["kind"] == "DUTY":
            occupied.add(day)
        elif entry["kind"] == "WORK":
            sid = entry.get("shiftId")
            if sid not in metrics:
                return False
            _, start, end = metrics[sid]
            timed.append((day, start, end))
            # A continuous paid span is conservative for overnight civil rest hints.
            for offset in range(start // 1440, (end - 1) // 1440 + 1):
                civil = (date.fromisoformat(day) + timedelta(days=offset)).isoformat()
                if civil != day and (day in editable or civil in editable) and known.get(civil, {}).get("kind") in ("OFF", "ABSENCE", "HOLIDAY"):
                    return False
                occupied.add(civil)
                if day in editable:
                    affected_civil_dates.add(civil)
        if day in editable and entry["kind"] in ("WORK", "DUTY"):
            if day in policy["closedDates"] or day in policy["holidayDates"] and day not in policy["authorizedHolidayDates"] and not policy["_simulation"]:
                return False
        if day in editable and entry["kind"] == "OFF" and holiday_rest_forbidden(policy, day):
            return False
        if (day in editable and entry['kind'] == 'OFF'
                and (saturday_rest_forbidden(policy, day, person, (baseline or {}).get((person['id'], day)))
                     or december_holiday_rest_forbidden(policy, person, day, (baseline or {}).get((person['id'], day))))):
            return False
        if (not fixed_weekend_profile(policy) and day in editable and regular_rest(day)
                and person["offPattern"] == "CONSECUTIVE" and day != single_rest_day):
            adjacent = [(date.fromisoformat(day) + timedelta(days=delta)).isoformat() for delta in (-1, 1)]
            if not any(regular_rest(other) for other in adjacent):
                # The last day's possible pair is checked once the next week is selected.
                if day != last or final:
                    return False
    sundays = sorted(day for day in set(rotation_days) | affected_civil_dates
                     if (not rotation_start or day >= rotation_start) and date.fromisoformat(day).weekday() == 6)
    for index, day in enumerate(sundays):
        cap = sunday_limit(person, day)
        if index < cap:
            continue
        group = sundays[index - cap:index + 1]
        if not affected_civil_dates.isdisjoint(group) and sum(day in occupied for day in group) > cap:
            return False
    timed.sort()
    for index, (day, start, end) in enumerate(timed):
        for next_day, next_start, _ in timed[index + 1:]:
            delta = (date.fromisoformat(next_day) - date.fromisoformat(day)).days
            if delta > 5:
                break
            if delta == 0 or not (day in editable or next_day in editable):
                continue
            gap = instant(next_day, next_start) - instant(day, end)
            if gap < policy["minInterShiftMinutes"]:
                return False
            if delta > 1 and gap < policy["minWeeklyRestMinutes"]:
                if any(known.get((date.fromisoformat(day) + timedelta(days=offset)).isoformat(), {}).get("kind") in ("OFF", "HOLIDAY") for offset in range(1, delta)):
                    return False
    return True
