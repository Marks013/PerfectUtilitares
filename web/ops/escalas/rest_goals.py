"""Soft goals about how rests spread across people, sectors and weekdays."""
from datetime import date, timedelta
from unicodedata import normalize

from optimization import RestPresenceCell, remember
from policy_reference import effective_weekly_hours
from roster_records import has_no_clock
from shift_rules import sunday_limit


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
