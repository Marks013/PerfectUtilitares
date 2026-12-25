"""Regression cases for supermarket model limits, independent of branch identifiers."""
import copy
import unittest
from datetime import date, timedelta
from unittest.mock import patch

from policy_reference import effective_weekly_minutes
from solver import _feasibility_hints, admissible, shift_metrics, solve
from test_solver import fixture


class ModelRuleTests(unittest.TestCase):
    def test_personal_rest_profile_works_on_saturday_without_reimposing_the_old_weekend(self):
        for branch_code, branch_name in (('01', 'Matriz'), ('10', 'Atacado')):
            with self.subTest(branch_code=branch_code):
                data = fixture(42)
                data.update(branchCode=branch_code, branchName=branch_name, restRulesVersion=3)
                # The application sends personal slots, not the historical branch-wide preset.
                data['employees'][0].update(offMode='FIXED', fixedOffDays=[2, 6], fixedRestSlots=[
                    {'enabled': True, 'weekday': 2}, {'enabled': True, 'weekday': 6},
                ])
                before = copy.deepcopy(data)
                result = solve(data)
                self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result)
                self.assertEqual([day['kind'] for day in result['assignments']],
                                 ['WORK', 'WORK', 'OFF', 'WORK', 'WORK', 'WORK', 'OFF'])
                self.assertEqual(data, before)

    def test_fixed_weekend_keeps_saturday_holiday_and_does_not_move_its_rest_to_a_weekday(self):
        data = fixture(40, start_date='2027-12-20')
        data['branchCode'] = '10'
        data['restRulesVersion'] = 3
        data['policy'].update(planningProfile='FIXED_WEEKEND_ENTRY_ONLY', closedDates=['2027-12-25'],
                              holidayDates=['2027-12-25'], paidHolidayDates=['2027-12-25'])
        data['employees'][0]['offPattern'] = 'CONSECUTIVE'
        before = copy.deepcopy(data)
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result)
        self.assertEqual([day['kind'] for day in result['assignments']], ['WORK'] * 5 + ['HOLIDAY', 'OFF'])
        self.assertEqual(data, before)

    def test_fixed_weekend_uses_attendance_without_clocks_and_preserves_protected_absence(self):
        data = fixture(42)
        data['branchCode'] = '01'
        data['restRulesVersion'] = 3
        data['policy']['planningProfile'] = 'FIXED_WEEKEND_ENTRY_ONLY'
        person = data['employees'][0]
        person.update(scheduleMode='UNTIMED', shiftIds=[], history=[])
        data['assignments'] = [{'employeeId': 'p0', 'date': '2026-11-04', 'kind': 'ABSENCE', 'locked': True}]
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result)
        self.assertEqual([day['kind'] for day in result['assignments']],
                         ['DUTY', 'DUTY', 'ABSENCE', 'DUTY', 'DUTY', 'OFF', 'OFF'])
        self.assertTrue(all('shiftId' not in day for day in result['assignments']))
        self.assertIn(data['assignments'][0], result['assignments'])

    def test_42_and_44h_simulation_does_not_fabricate_compensation_authorization(self):
        for hours, daily in ((42, 504), (44, 528)):
            with self.subTest(hours=hours):
                data = fixture(hours)
                data['simulation'] = True
                data['policy']['compensationAuthorized'] = False
                before = copy.deepcopy(data)
                policy = {**data['policy'], '_simulation': data['simulation'] is True}
                shift = data['shifts'][0]
                self.assertEqual(shift_metrics(shift)[0], daily)
                self.assertTrue(admissible(shift, policy, '2026-11-02'))
                self.assertEqual(effective_weekly_minutes(data['employees'][0], '2026-11-08', True), daily * 5)
                self.assertFalse(admissible(shift, {**policy, '_simulation': False}, '2026-11-02'))
                self.assertFalse(policy['compensationAuthorized'])
                self.assertEqual(data, before)

    def test_extended_reference_keeps_daily_cap_and_full_meal_in_simulation(self):
        for hours, daily in ((42, 504), (44, 528)):
            with self.subTest(hours=hours):
                data = fixture(hours)
                policy = {**data['policy'], '_simulation': True,
                          'compensationAuthorized': False, 'allowShortMealSimulation': True}
                shift = data['shifts'][0]
                self.assertFalse(admissible(shift, {**policy, 'dailyLimitMinutes': daily - 1}, '2026-11-02'))
                # A former six-hour continuous reference cannot become 504/528
                # paid minutes without acquiring the full required meal break.
                uninterrupted = {'id': 'expanded', 'segments': [
                    {'start': 480, 'end': 480 + daily, 'kind': 'WORK'}]}
                self.assertFalse(admissible(uninterrupted, policy, '2026-11-02'))
                short_meal = copy.deepcopy(shift)
                short_meal['segments'][1]['end'] -= 1
                short_meal['segments'][2]['start'] -= 1
                short_meal['segments'][2]['end'] -= 1
                self.assertEqual(shift_metrics(short_meal)[0], daily)
                self.assertFalse(admissible(short_meal, policy, '2026-11-02'))
                self.assertTrue(admissible(shift, policy, '2026-11-02'))

    def test_legacy_six_day_cap_cannot_allow_six_across_weeks(self):
        data = fixture(42, weeks=2)
        data["policy"]["maxConsecutiveWorkDays"] = 6
        # Thursday through the following Tuesday: each calendar week could still have five days.
        data["assignments"] = [{"employeeId": "p0", "date": (date(2026, 11, 5) + timedelta(days=offset)).isoformat(),
                                "kind": "WORK", "shiftId": "day", "locked": True} for offset in range(6)]
        before = copy.deepcopy(data)
        self.assertEqual(solve(data)["status"], "INFEASIBLE")
        self.assertEqual(data, before)

    def test_known_previous_month_five_days_force_a_rest_on_first_day(self):
        data = fixture(42, start_date="2026-11-02")
        person = data["employees"][0]
        person["history"] = [{"employeeId": "p0", "date": (date(2026, 10, 28) + timedelta(days=offset)).isoformat(),
                               "kind": "WORK", "shiftId": "day"} for offset in range(5)]
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(result["assignments"][0]["kind"], "OFF")

    def test_partial_workbook_preserves_past_work_and_applies_new_fixed_rest_only_in_scope(self):
        data = fixture(weeks=2)
        first = date.fromisoformat(data["startDate"])
        dates = [(first + timedelta(days=offset)).isoformat() for offset in range(14)]
        data["scheduleWorkbookDates"] = dates[7:]
        data["employees"][0].update(offMode="MIXED", fixedOffDays=[1],
                                    fixedRestSlots=[{"enabled": True, "weekday": 1},
                                                    {"enabled": False, "weekday": None}])
        data["assignments"] = [{"employeeId": "p0", "date": day,
                                **({"kind": "WORK", "shiftId": "day"} if offset < 5 else {"kind": "OFF"})}
                               for offset, day in enumerate(dates[:7])]
        original = copy.deepcopy(data)
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(result["assignments"][:7], original["assignments"])
        self.assertEqual(result["assignments"][8]["kind"], "OFF")
        self.assertEqual(data, original)
        data["assignments"].pop(0)
        missing = solve(data)
        self.assertEqual(missing["status"], "INFEASIBLE")
        self.assertEqual(missing["assignments"], [])

    def test_december_workbook_can_omit_the_prefix_and_keep_an_isolated_absence(self):
        data = fixture(40, start_date="2026-12-01")
        imported = [f"2026-12-{day:02}" for day in range(13, 32)]
        absence = dict(employeeId="p0", date="2026-12-09", kind="ABSENCE", locked=True)
        data.update(branchCode="08", endDate="2026-12-31", planningWeekStartsOn="SUNDAY",
                    scheduleWorkbookDates=imported, scheduleWorkbookLegacyPrefixOmitted=True,
                    assignments=[absence])
        data["employees"][0]["history"] = []
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
        self.assertEqual([row["date"] for row in result["assignments"]], [absence["date"], *imported])
        self.assertEqual(result["assignments"][0], absence)

        clocks_only = solve({**data, "assignments": result["assignments"], "generationMode": "HOURS_ONLY"})
        self.assertIn(clocks_only["status"], ("OPTIMAL", "FEASIBLE"), clocks_only)
        self.assertEqual([row["date"] for row in clocks_only["assignments"]], [absence["date"], *imported])
        later_gap = solve({**data, "scheduleWorkbookDates": imported[1:]})
        self.assertEqual(later_gap["status"], "INFEASIBLE")
        self.assertEqual(later_gap["assignments"], [])

    def test_december_workbook_blocks_historical_overnight_work_on_a_current_absence(self):
        data = fixture(40, start_date="2026-12-01")
        data.update(branchCode="08", endDate="2026-12-31", planningWeekStartsOn="SUNDAY",
                    scheduleWorkbookDates=[f"2026-12-{day:02}" for day in range(13, 32)],
                    scheduleWorkbookLegacyPrefixOmitted=True)
        data["employees"][0].update(history=[], sex="F")
        data["shifts"].append(dict(id="night", name="Noturno histórico",
                                   segments=[dict(start=1200, end=1500, kind="WORK")]))
        night = dict(employeeId="p0", date="2026-12-12", kind="WORK", shiftId="night", locked=True)
        absence = dict(employeeId="p0", date="2026-12-13", kind="ABSENCE", locked=True)
        # A conflict entirely inside the immutable prefix stays historical.
        legacy = solve({**data, "assignments": [
            {**night, "date": "2026-12-10"}, {**absence, "date": "2026-12-11"},
        ]})
        self.assertIn(legacy["status"], ("OPTIMAL", "FEASIBLE"), legacy)
        self.assertEqual(legacy["assignments"][:2], [
            {**night, "date": "2026-12-10"}, {**absence, "date": "2026-12-11"},
        ])

        full = solve({**data, "assignments": [night, absence]})
        self.assertEqual(full["status"], "INFEASIBLE", full)
        after_overlap = [row for row in legacy["assignments"] if row["date"] > absence["date"]]
        hours = solve({**data, "generationMode": "HOURS_ONLY", "assignments": [night, absence, *after_overlap]})
        self.assertEqual(hours["status"], "INFEASIBLE", hours)

    def test_partial_workbook_preserves_historical_and_locked_current_saturday_rests(self):
        data = fixture(start_date="2026-12-01")
        data.update(branchCode="08", endDate="2026-12-31", planningWeekStartsOn="SUNDAY",
                    restRulesVersion=3, generationMode="REST_ONLY")
        data["scheduleWorkbookDates"] = [f"2026-12-{day:02}" for day in range(13, 32)]
        data["employees"][0].update(history=[], offMode="MIXED", fixedOffDays=[1],
                                    fixedRestSlots=[{"enabled": True, "weekday": 1},
                                                    {"enabled": False, "weekday": None}])
        for day in range(1, 13):
            entry = dict(employeeId="p0", date=f"2026-12-{day:02}", kind="OFF")
            if day not in (4, 5, 6, 9):
                entry.update(kind="WORK", shiftId="day")
            if day == 5:
                entry["locked"] = True
            data["assignments"].append(entry)

        original = copy.deepcopy(data)
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
        self.assertEqual(result["assignments"][:12], original["assignments"])
        self.assertEqual(data, original)
        assignments = {row["date"]: row["kind"] for row in result["assignments"]}
        self.assertTrue(all(assignments[day] == "OFF" for day in ("2026-12-15", "2026-12-22", "2026-12-29")))

        reused = []

        def collect_seed_reuse(*args, **kwargs):
            value = _feasibility_hints(*args, **kwargs)
            reused.append(value)
            return value

        saved = {**data, "assignments": result["assignments"]}
        with patch("solver._feasibility_hints", side_effect=collect_seed_reuse):
            recalculated = solve(saved)
        self.assertIn(recalculated["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(recalculated["assignments"][:12], original["assignments"])
        self.assertTrue(reused and reused[0], "A valid saved roster should be reused as the initial seed")

        locked = dict(employeeId="p0", date="2026-12-19", kind="OFF", locked=True)
        unlocked = dict(employeeId="p0", date="2026-12-26", kind="OFF")
        data["assignments"].extend((locked, unlocked))
        adapted = solve(data)
        self.assertIn(adapted["status"], ("OPTIMAL", "FEASIBLE"), adapted)
        self.assertEqual(adapted["assignments"][:12], original["assignments"])
        self.assertIn(locked, adapted["assignments"])
        self.assertIn({**unlocked, "kind": "WORK", "shiftId": "day"}, adapted["assignments"])

    def test_partial_workbook_ignores_old_violations_but_enforces_crossing_work_streak(self):
        data = fixture(weeks=2)
        first = date.fromisoformat(data["startDate"])
        dates = [(first + timedelta(days=offset)).isoformat() for offset in range(14)]
        data["scheduleWorkbookDates"] = dates[7:]
        late = copy.deepcopy(data["shifts"][0])
        late["id"] = "late"
        for segment in late["segments"]:
            segment["start"] += 240
            segment["end"] += 240
        data["shifts"].append(late)
        data["assignments"] = [{"employeeId": "p0", "date": day,
                                **({"kind": "WORK", "shiftId": "late" if index == 0 else "day"}
                                   if index < 6 else {"kind": "OFF"})}
                               for index, day in enumerate(dates[:7])]
        original = copy.deepcopy(data["assignments"])
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(result["assignments"][:7], original)
        data["assignments"][0] = {"employeeId": "p0", "date": dates[0], "kind": "OFF"}
        data["assignments"][6] = {"employeeId": "p0", "date": dates[6], "kind": "WORK", "shiftId": "day"}
        data["assignments"].append({"employeeId": "p0", "date": dates[7],
                                    "kind": "WORK", "shiftId": "day", "locked": True})
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_standard_simulation_accepts_continuous_work_only_through_four_hours_thirty(self):
        policy = fixture(start_date="2026-12-07")["policy"]
        day = "2026-12-07"
        for simulation, duration, expected in (
            (False, 240, True), (False, 270, False), (False, 271, False),
            (True, 240, True), (True, 270, True), (True, 271, False),
        ):
            with self.subTest(simulation=simulation, duration=duration):
                shift = {"id": "short", "name": "Curto", "segments": [{"start": 480, "end": 480 + duration, "kind": "WORK"}]}
                self.assertEqual(admissible(shift, {**policy, "_simulation": simulation}, day), expected)

    def test_four_hour_thirty_simulation_produces_complete_assignments_without_opt_in(self):
        data = fixture(42, start_date="2026-12-07")
        data["simulation"] = True
        data["employees"][0]["simulationDailyMinutes"] = 270
        data["shifts"][0]["segments"] = [{"start": 480, "end": 750, "kind": "WORK"}]
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(sum(entry["kind"] == "WORK" for entry in result["assignments"]), 5)
        self.assertEqual(sum(entry["kind"] == "OFF" for entry in result["assignments"]), 2)

    def test_short_pause_opt_in_is_simulation_only_and_not_a_daily_cap(self):
        policy = fixture()["policy"]
        shift = {"id": "short", "name": "Curto", "segments": [
            {"start": 480, "end": 750, "kind": "WORK"},
            {"start": 750, "end": 760, "kind": "BREAK"},
            {"start": 760, "end": 790, "kind": "WORK"},
        ]}
        self.assertFalse(admissible(shift, policy, "2026-11-02"))
        policy["allowShortMealSimulation"] = True
        self.assertFalse(admissible(shift, policy, "2026-11-02"))
        policy["_simulation"] = True
        self.assertTrue(admissible(shift, policy, "2026-11-02"))
        unsplit = {"id": "unsplit", "name": "Sem intervalo",
                   "segments": [{"start": 480, "end": 780, "kind": "WORK"}]}
        self.assertTrue(admissible(unsplit, policy, "2026-11-02"))
        unsplit["segments"][0]["end"] = 781
        self.assertFalse(admissible(unsplit, policy, "2026-11-02"))
        # Six work hours remain eligible for simulation with two blocks and an unpaid gap.
        shift["segments"] = [{"start": 480, "end": 750, "kind": "WORK"},
                             {"start": 750, "end": 760, "kind": "BREAK"},
                             {"start": 760, "end": 850, "kind": "WORK"}]
        self.assertTrue(admissible(shift, policy, "2026-11-02"))
        shift["segments"][-1]["end"] = 851
        self.assertFalse(admissible(shift, policy, "2026-11-02"))
        policy["allowShortMealSimulation"] = False
        shift["segments"] = [{"start": 480, "end": 720, "kind": "WORK"}]
        self.assertTrue(admissible(shift, policy, "2026-11-02"))

    def test_block_limit_with_real_meal_and_adjacent_paid_segments(self):
        policy = fixture()["policy"]
        for length, allowed in ((300, True), (301, False)):
            with self.subTest(length=length):
                end = 480 + length
                parts = [{"start": 480, "end": 720, "kind": "WORK"},
                         {"start": 720, "end": end, "kind": "PAID_BREAK"},
                         {"start": end, "end": end + 60, "kind": "BREAK"},
                         {"start": end + 60, "end": 1020, "kind": "WORK"}]
                shift = {"id": "split", "name": "Limite do bloco", "segments": parts}
                self.assertEqual(admissible(shift, policy, "2026-11-02"), allowed)

    def test_short_pause_opt_in_produces_real_complete_assignments(self):
        data = fixture(42)
        data["simulation"] = True
        data["employees"][0]["simulationDailyMinutes"] = 300
        data["shifts"][0]["segments"] = [
            {"start": 480, "end": 750, "kind": "WORK"},
            {"start": 750, "end": 760, "kind": "BREAK"},
            {"start": 760, "end": 790, "kind": "WORK"},
        ]
        self.assertEqual(solve(data)["status"], "INFEASIBLE")
        data["policy"]["allowShortMealSimulation"] = True
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertEqual(sum(entry["kind"] == "WORK" for entry in result["assignments"]), 5)
        self.assertEqual(sum(entry["kind"] == "OFF" for entry in result["assignments"]), 2)
        data["assignments"] = [{"employeeId": "p0", "date": data["startDate"], "kind": "ABSENCE"}]
        result = solve(data)
        self.assertEqual(result["assignments"][0]["kind"], "ABSENCE")

    def test_extended_meal_requires_a_specific_current_agreement_outside_simulation(self):
        policy = fixture()['policy']
        shift = {'id': 'split', 'name': 'Split', 'segments': [
            {'start': 480, 'end': 720, 'kind': 'WORK'},
            {'start': 720, 'end': 960, 'kind': 'BREAK'},
            {'start': 960, 'end': 1224, 'kind': 'WORK'}]}
        self.assertFalse(admissible(shift, policy, '2026-11-02'))
        policy['_simulation'] = True
        self.assertTrue(admissible(shift, policy, '2026-11-02'))
        policy['_simulation'] = False
        policy['mealIntervalAgreement'] = {'source': 'Specific agreement', 'reviewed': True,
            'reviewedBy': 'Reviewer', 'validFrom': '2026-11-01', 'validUntil': '2026-11-30',
            'maximumMinutes': 240}
        self.assertTrue(admissible(shift, policy, '2026-11-02'))
        for key, value in [('reviewed', False), ('maximumMinutes', 239),
                           ('validUntil', '2026-11-01'), ('source', ''), ('validFrom', '2026-13-01')]:
            changed = copy.deepcopy(policy)
            changed['mealIntervalAgreement'][key] = value
            self.assertEqual(admissible(shift, changed, '2026-11-02'), key != 'maximumMinutes', (key, value))

    def test_overnight_work_must_not_occupy_an_absence_civil_date(self):
        data = fixture()
        data['simulation'] = True
        data['shifts'].append({'id': 'night', 'name': 'Night', 'segments': [
            {'start': 1200, 'end': 1440, 'kind': 'WORK'},
            {'start': 1440, 'end': 1500, 'kind': 'BREAK'},
            {'start': 1500, 'end': 1764, 'kind': 'WORK'}]})
        data['employees'][0]['shiftIds'].append('night')
        data['assignments'] = [
            {'employeeId': 'p0', 'date': '2026-11-02', 'kind': 'WORK', 'shiftId': 'night', 'locked': True},
            {'employeeId': 'p0', 'date': '2026-11-03', 'kind': 'ABSENCE'}]
        before = copy.deepcopy(data)
        self.assertEqual(solve(data)['status'], 'INFEASIBLE')
        self.assertEqual(data, before)
        data['assignments'] = [data['assignments'][1]]
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'))
        self.assertEqual(next(a for a in result['assignments'] if a['date'] == '2026-11-03')['kind'], 'ABSENCE')
        for entry in result['assignments']:
            if entry['kind'] == 'WORK':
                from solver import occupied_dates
                shift = next(s for s in data['shifts'] if s['id'] == entry['shiftId'])
                self.assertNotIn('2026-11-03', occupied_dates(entry['date'], shift))

    def test_excluded_learner_has_no_allocations_but_keeps_protected_records(self):
        data = fixture(people=2)
        learner = data['employees'][1]
        learner.update(role='AUX. DE SERVIÇOS EM SUPER', planningEnabled=False)
        protected = {'employeeId': learner['id'], 'date': data['startDate'], 'kind': 'ABSENCE'}
        data['assignments'] = [protected]
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'))
        self.assertEqual([a for a in result['assignments'] if a['employeeId'] == learner['id']], [protected])

    def test_absent_week_remains_absent_without_fictitious_rest(self):
        data = fixture(42)
        data["assignments"] = [{"employeeId": "p0", "date": (date(2026, 11, 2) + timedelta(days=offset)).isoformat(),
                                "kind": "ABSENCE"} for offset in range(7)]
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"))
        self.assertTrue(all(entry["kind"] == "ABSENCE" for entry in result["assignments"]))

    def test_a_saved_night_journey_into_a_closed_holiday_is_refused_with_its_dates(self):
        data = fixture(42)
        data["simulation"] = True
        data["policy"].update(holidayDates=["2026-11-02"], closedDates=["2026-11-02"])
        data["shifts"].append({"id": "night", "name": "Noite", "segments": [
            {"start": 1200, "end": 1500, "kind": "WORK"}]})
        eve = data["employees"][0]["history"][-1]
        eve.update(kind="WORK", shiftId="day")
        self.assertIn(solve(data)["status"], ("OPTIMAL", "FEASIBLE"))
        eve["shiftId"] = "night"
        result = solve(data)
        self.assertEqual((result["status"], result["rejectionStage"]), ("INFEASIBLE", "INPUT_CHECK"))
        message = result["solverDiagnostics"][0]["message"]
        for part in ("Matrícula 000", "01/11/2026", "02/11/2026", "loja está fechada"):
            self.assertIn(part, message)

    def test_a_saved_night_journey_into_an_open_holiday_needs_authorization_outside_simulation(self):
        data = fixture(42)
        data["policy"]["holidayDates"] = ["2026-11-02"]
        data["shifts"].append({"id": "night", "name": "Noite", "segments": [
            {"start": 1200, "end": 1500, "kind": "WORK"}]})
        data["employees"][0]["history"][-1].update(kind="WORK", shiftId="night")
        result = solve(data)
        self.assertEqual((result["status"], result.get("rejectionStage")), ("INFEASIBLE", "INPUT_CHECK"))
        self.assertIn("feriado sem autorização", result["solverDiagnostics"][0]["message"])
        data["policy"]["authorizedHolidayDates"] = ["2026-11-02"]
        self.assertNotEqual(solve(data).get("rejectionStage"), "INPUT_CHECK")


if __name__ == "__main__":
    unittest.main()
