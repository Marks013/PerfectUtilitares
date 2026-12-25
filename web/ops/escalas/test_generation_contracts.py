"""Generation preservation regressions for the consolidated production runtime run."""
import copy
import unittest
from datetime import date, timedelta
from unittest.mock import patch

from model_input import ModelInputError, validate_model_input
from hints import saturday_rest_forbidden
from planning_calendar import planning_week_start
from solver import days_between, retained_disabled_records, solve
from test_solver import fixture, make_untimed


def complete_baseline(data):
    for person in data['employees']:
        for day in days_between(data['startDate'], data['endDate']):
            kind = 'OFF' if date.fromisoformat(day).weekday() in (5, 6) else 'WORK'
            if kind == 'WORK' and person.get('scheduleMode') == 'UNTIMED':
                kind = 'DUTY'
            item = {'employeeId': person['id'], 'date': day, 'kind': kind}
            if kind == 'WORK':
                item['shiftId'] = 'day'
            data['assignments'].append(item)


class GenerationContractsTests(unittest.TestCase):
    def assert_feasible(self, result):
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result)

    def published_holiday_boundary(self, mode="DAYS_AND_HOURS", *,
                                   start="2027-01-01", end="2027-01-31", week_start="SUNDAY"):
        data = fixture(40, start_date=start)
        data.update(endDate=end, branchCode="11", planningWeekStartsOn=week_start,
                    restRulesVersion=3, generationMode=mode)
        data["policy"].update(validFrom=start, validUntil=end, holidayDates=[start], closedDates=[start],
                              paidHolidayDates=[start] if start[5:] == "01-01" else [])
        first = planning_week_start(start, data)
        last = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
        prior_days = days_between(first, last)
        person = data["employees"][0]
        person["history"] = [a for a in person["history"] if a["date"] < first]
        person["planningHistory"] = [
            {"employeeId": "p0", "date": day, "locked": True,
             **({"kind": "WORK", "shiftId": "day"} if index < len(prior_days) - 3 else {"kind": "OFF"})}
            for index, day in enumerate(prior_days)
        ]
        return data

    def test_month_opening_holiday_accepts_excess_rest_from_published_previous_month(self):
        for mode in ("DAYS_AND_HOURS", "REST_ONLY", "HOURS_ONLY"):
            with self.subTest(mode=mode):
                data = self.published_holiday_boundary(mode)
                if mode == "HOURS_ONLY":
                    complete_baseline(data)
                    january = data["assignments"]
                    january[0].update(kind="HOLIDAY", locked=True)
                    del january[0]["shiftId"]
                    january[1].update(kind="WORK", shiftId="day", locked=True)
                    # Full Sunday-based weeks retain exactly five workdays.
                    # The fixture's remaining Saturday/Sunday rests are permitted
                    # in HOURS_ONLY, which preserves the saved days.
                before = copy.deepcopy(data)
                result = solve(data)
                self.assert_feasible(result)
                kinds = {a["date"]: a["kind"] for a in result["assignments"]}
                self.assertEqual(kinds["2027-01-01"], "HOLIDAY")
                self.assertEqual(kinds["2027-01-02"], "WORK")
                self.assertEqual(sum(kinds[day] == "WORK" for day in days_between("2027-01-03", "2027-01-09")), 5)
                if mode == "HOURS_ONLY":
                    self.assertEqual(result["assignments"], before["assignments"])
                self.assertEqual(data, before)

    def test_civil_month_opening_with_a_monday_week_and_another_holiday(self):
        data = self.published_holiday_boundary(start="2027-10-01", end="2027-10-31", week_start="MONDAY")
        result = solve(data)
        self.assert_feasible(result)
        opening = [a["kind"] for a in result["assignments"] if a["date"] <= "2027-10-03"]
        self.assertEqual(opening, ["HOLIDAY", "WORK", "WORK"])

    def test_month_opening_does_not_replace_an_absence_with_work(self):
        data = self.published_holiday_boundary()
        absence = {"employeeId": "p0", "date": "2027-01-02", "kind": "ABSENCE", "locked": True}
        data["assignments"] = [absence]
        result = solve(data)
        self.assert_feasible(result)
        self.assertIn(absence, result["assignments"])

    def test_opening_boundary_without_a_matching_publication_or_closed_holiday_is_infeasible(self):
        for condition in ("manual-only", "incomplete-publication", "conflicting-work-shift", "open-holiday", "locked-rest"):
            with self.subTest(condition=condition):
                data = self.published_holiday_boundary()
                person = data["employees"][0]
                if condition == "manual-only":
                    person["history"].extend(person.pop("planningHistory"))
                elif condition == "incomplete-publication":
                    person["history"].append(person["planningHistory"].pop())
                elif condition == "conflicting-work-shift":
                    data["shifts"].append({**data["shifts"][0], "id": "other"})
                    person["history"].append({**person["planningHistory"][0], "shiftId": "other"})
                elif condition == "open-holiday":
                    data["policy"].update(closedDates=[], paidHolidayDates=[])
                else:
                    data["assignments"] = [{"employeeId": "p0", "date": "2027-01-02", "kind": "OFF", "locked": True}]
                self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_payroll_opening_boundary_does_not_absorb_excess_rest(self):
        data = self.published_holiday_boundary(start="2027-05-21", end="2027-06-20", week_start="MONDAY")
        data["periodMode"] = "PAYROLL_21_20"
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_only_a_complete_published_boundary_qualifies_for_the_opening_week(self):
        for provenance in ("training-draft", "one-unconfirmed-day", "calendar-source"):
            with self.subTest(provenance=provenance):
                data = self.published_holiday_boundary()
                history = data["employees"][0]["planningHistory"]
                if provenance == "training-draft":
                    for day in history:
                        day.pop("locked")
                elif provenance == "one-unconfirmed-day":
                    history[0]["locked"] = False
                else:
                    data.update(visibleMonth="2027-01", planningCalendarSource={"workspaceId": "source", "revision": 3})
                validate_model_input(data)
                result = solve(data)
                self.assertEqual(result["status"], "INFEASIBLE", result)
                self.assertTrue(any(item["family"] == "DAYS_WORKED" for item in result["solverDiagnostics"]), result)

    def test_saved_holiday_on_an_open_day_does_not_qualify_for_the_opening_week(self):
        data = self.published_holiday_boundary()
        data["policy"].update(closedDates=[], paidHolidayDates=[])
        data["assignments"] = [{"employeeId": "p0", "date": "2027-01-01", "kind": "HOLIDAY", "locked": True}]
        validate_model_input(data)
        result = solve(data)
        self.assertEqual(result["status"], "INFEASIBLE", result)
        self.assertTrue(any(item["family"] == "DAYS_WORKED" for item in result["solverDiagnostics"]), result)

    def test_published_holiday_in_previous_month_can_reduce_the_opening_week(self):
        data = self.published_holiday_boundary()
        data["policy"].update(holidayDates=[], closedDates=[], paidHolidayDates=[])
        holiday = data["employees"][0]["planningHistory"][1]
        holiday["kind"] = "HOLIDAY"
        del holiday["shiftId"]
        validate_model_input(data)
        result = solve(data)
        self.assert_feasible(result)
        opening = [a["kind"] for a in result["assignments"] if a["date"] <= "2027-01-02"]
        self.assertEqual(opening, ["WORK", "WORK"])

    def test_published_approved_holiday_already_uses_a_rest_in_the_opening_week(self):
        data = fixture(40, start_date="2027-06-01")
        data.update(endDate="2027-06-30", planningWeekStartsOn="SUNDAY", generationMode="DAYS_AND_HOURS")
        data["policy"].update(validFrom=data["startDate"], validUntil=data["endDate"])
        person = data["employees"][0]
        person["history"] = [a for a in person["history"] if a["date"] < "2027-05-30"]
        person["planningHistory"] = [
            {"employeeId": "p0", "date": "2027-05-30", "kind": "OFF", "locked": True},
            {"employeeId": "p0", "date": "2027-05-31", "kind": "HOLIDAY", "locked": True,
             "holidayRestApproved": True},
        ]
        before = copy.deepcopy(data)
        result = solve(data)
        self.assert_feasible(result)
        self.assertEqual([a["kind"] for a in result["assignments"] if a["date"] <= "2027-06-05"], ["WORK"] * 5)
        self.assertEqual(data, before)
        # A protected rest beside the approval is the extra rest the verifier accepts; a second one is not.
        data["assignments"] = [{"employeeId": "p0", "date": "2027-06-01", "kind": "OFF", "locked": True}]
        result = solve(data)
        self.assert_feasible(result)
        self.assertEqual([a["kind"] for a in result["assignments"] if a["date"] <= "2027-06-05"], ["OFF"] + ["WORK"] * 4)
        data["assignments"].append({"employeeId": "p0", "date": "2027-06-02", "kind": "OFF", "locked": True})
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_closing_boundary_does_not_absorb_excess_rest_from_next_month(self):
        data = fixture(40, start_date="2027-06-01")
        data.update(endDate="2027-06-30", branchCode="11", planningWeekStartsOn="SUNDAY", restRulesVersion=3)
        data["policy"].update(validFrom=data["startDate"], validUntil=data["endDate"],
                              holidayDates=["2027-06-29"], closedDates=["2027-06-29"])
        data["employees"][0]["planningFuture"] = [
            {"employeeId": "p0", "date": day, "kind": "OFF"}
            for day in days_between("2027-07-01", "2027-07-03")
        ]
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_monthly_split_week_fills_only_the_remainder_on_both_edges(self):
        data = fixture(40, start_date="2027-06-01")
        data.update(endDate="2027-06-30", branchCode="11", planningWeekStartsOn="SUNDAY", restRulesVersion=2)
        data["policy"].update(validFrom=data["startDate"], validUntil=data["endDate"])
        person = data["employees"][0]
        person.update(history=[], planningHistory=[
            {"employeeId": "p0", "date": "2027-05-30", "kind": "OFF"},
            {"employeeId": "p0", "date": "2027-05-31", "kind": "WORK", "shiftId": "day"},
        ], planningFuture=[
            {"employeeId": "p0", "date": "2027-07-01", "kind": "WORK", "shiftId": "day"},
            {"employeeId": "p0", "date": "2027-07-02", "kind": "OFF"},
            {"employeeId": "p0", "date": "2027-07-03", "kind": "WORK", "shiftId": "day"},
        ])
        before = copy.deepcopy(data)
        result = solve(data)
        self.assert_feasible(result)
        assignments = result["assignments"]
        for first, last, expected_work in (("2027-06-01", "2027-06-05", 4), ("2027-06-27", "2027-06-30", 3)):
            kinds = [a["kind"] for a in assignments if first <= a["date"] <= last]
            self.assertEqual(kinds.count("WORK"), expected_work)
            self.assertEqual(kinds.count("OFF"), 1)
        self.assertEqual(data, before)
        data["assignments"] = [{"employeeId": "p0", "date": day, "kind": "OFF", "locked": True}
                               for day in ("2027-06-01", "2027-06-03")]
        self.assertEqual(solve(data)["status"], "INFEASIBLE")
        person["planningHistory"][0]["kind"] = "HOLIDAY"
        result = solve(data)
        self.assert_feasible(result)
        first_week = [a["kind"] for a in result["assignments"] if a["date"] <= "2027-06-05"]
        self.assertEqual(first_week.count("WORK"), 3)
        self.assertEqual(first_week.count("OFF"), 2)

    def test_v2_generates_no_saturday_off_and_keeps_history(self):
        data = fixture(40, weeks=6, start_date='2026-10-26')
        data.update(restRulesVersion=2, visibleMonth='2026-11')
        complete_baseline(data)  # Unlocked OFFs in both padding weeks must be regenerated.
        data['employees'][0]['planningFuture'] = [
            {'employeeId': 'p0', 'date': '2026-12-12', 'kind': 'OFF'}]
        before = copy.deepcopy(data)
        result = solve(data)
        self.assert_feasible(result)
        self.assertFalse(any(a['kind'] == 'OFF' and date.fromisoformat(a['date']).weekday() == 5
                             for a in result['assignments']))
        self.assertEqual(data, before)

    def test_saturday_absence_and_existing_holiday_keep_their_kind(self):
        for kind in ('ABSENCE', 'HOLIDAY'):
            with self.subTest(kind=kind):
                data = fixture(40)
                data['restRulesVersion'] = 2
                data['assignments'] = [{'employeeId': 'p0', 'date': '2026-11-07', 'kind': kind, 'locked': True}]
                result = solve(data)
                self.assert_feasible(result)
                item = next(a for a in result['assignments'] if a['date'] == '2026-11-07')
                self.assertEqual(item['kind'], kind)
                self.assertTrue(item['locked'])

    def test_ordinary_saturday_closure_is_imposed_without_creating_a_paid_holiday(self):
        for mode in ('REST_ONLY', 'DAYS_AND_HOURS'):
            with self.subTest(mode=mode):
                data = fixture(40)
                saturday = '2026-11-07'
                data.update(generationMode=mode, restRulesVersion=3)
                data['policy']['closedDates'] = [saturday]
                result = solve(data)
                self.assert_feasible(result)
                entries = result['assignments']
                self.assertEqual(next(a['kind'] for a in entries if a['date'] == saturday), 'OFF')
                self.assertEqual(sum(a['kind'] == 'WORK' for a in entries), 5)
                self.assertFalse(any(a['kind'] == 'HOLIDAY' for a in entries))

    def test_v3_preserves_fixed_or_locked_saturday_and_fills_the_remaining_week(self):
        for fixed, day in ((True, '2026-11-07'), (False, '2026-11-07'),
                           (False, '2026-10-31'), (False, '2026-12-05')):
            with self.subTest(fixed=fixed, day=day):
                data = fixture(40, weeks=6, start_date='2026-10-26')
                data.update(restRulesVersion=3, visibleMonth='2026-11')
                if fixed:
                    data['employees'][0].update(offMode='MIXED', fixedOffDays=[5])
                else:
                    # Published overlapping days arrive as locked assignments too.
                    data['assignments'] = [{'employeeId': 'p0', 'date': day, 'kind': 'OFF', 'locked': True}]
                before = copy.deepcopy(data)
                result = solve(data)
                self.assert_feasible(result)
                entries = result['assignments']
                expected = {a['date'] for a in entries if date.fromisoformat(a['date']).weekday() == 5} if fixed else {day}
                actual = {a['date'] for a in entries if a['kind'] == 'OFF' and date.fromisoformat(a['date']).weekday() == 5}
                self.assertEqual(actual, expected)
                if not fixed:
                    self.assertIn(before['assignments'][0], entries)
                for week in range(0, len(entries), 7):
                    self.assertEqual(sum(a['kind'] == 'WORK' for a in entries[week:week + 7]), 5)
                    self.assertEqual(sum(a['kind'] == 'OFF' for a in entries[week:week + 7]), 2)
                self.assertEqual(data, before)

    def test_v2_padding_drafts_never_waive_the_rule_while_v1_is_unchanged(self):
        for version in (1, 2):
            for day in ('2026-10-31', '2026-11-07', '2026-12-05'):
                for old in (None, {'kind': 'WORK', 'locked': True}, {'kind': 'OFF'}, {'kind': 'OFF', 'locked': False}):
                    self.assertEqual(saturday_rest_forbidden({'_restRulesVersion': version}, day, old=old), version >= 2)

    def test_locked_saturday_rest_preserves_coverage_using_another_person(self):
        data = fixture(40, people=2)
        data.update(generationMode='REST_ONLY', restRulesVersion=2)
        day = '2026-11-07'
        protected = {'employeeId': 'p0', 'date': day, 'kind': 'OFF', 'locked': True}
        data['assignments'] = [protected, {'employeeId': 'p1', 'date': day, 'kind': 'OFF'}]
        data['demands'] = [{'date': day, 'sector': 'Reposição', 'start': 480, 'end': 540, 'minimum': 1}]
        result = solve(data)
        self.assert_feasible(result)
        self.assertIn(protected, result['assignments'])
        self.assertIn({'employeeId': 'p1', 'date': day, 'kind': 'WORK', 'shiftId': 'day'},
                      result['assignments'])

    def test_hours_only_missing_or_duplicate_baseline_rejected_before_cp(self):
        for variant in ('empty', 'missing', 'duplicate'):
            data = fixture(40)
            data['generationMode'] = 'HOURS_ONLY'
            if variant != 'empty':
                complete_baseline(data)
                if variant == 'missing':
                    data['assignments'].pop()
                else:
                    data['assignments'].append(dict(data['assignments'][0]))
            with patch('solver._solve', side_effect=AssertionError('must reject before CP')):
                result = solve(data)
            self.assertEqual(result['status'], 'INFEASIBLE')
            self.assertTrue(result['solverDiagnostics'])

    def test_hours_only_preserves_all_kinds_dates_metadata_and_disabled_records(self):
        data = fixture(40, people=2)
        make_untimed(data['employees'][1])
        data['generationMode'] = 'HOURS_ONLY'
        complete_baseline(data)
        for item in data['assignments']:
            if item['date'] in ('2026-11-04', '2026-11-05'):
                item['kind'] = 'ABSENCE' if item['date'] == '2026-11-04' else 'HOLIDAY'
                item.pop('shiftId', None)
            item['note'] = 'synthetic-preserved'
        disabled = copy.deepcopy(data['employees'][0])
        disabled.update(id='disabled', planningEnabled=False)
        data['employees'].append(disabled)
        for day, kind in zip(days_between('2026-11-02', '2026-11-06'),
                             ('WORK', 'DUTY', 'OFF', 'ABSENCE', 'HOLIDAY')):
            item = {'employeeId': 'disabled', 'date': day, 'kind': kind,
                    'note': 'synthetic-disabled-preserved'}
            if kind == 'WORK':
                item['shiftId'] = 'day'
            data['assignments'].append(item)
        before = copy.deepcopy(data)
        result = solve(data)
        self.assert_feasible(result)
        self.assertEqual(result['assignments'], data['assignments'])
        self.assertEqual(data, before)

    def test_disabled_retention_is_complete_only_in_hours_mode(self):
        data = fixture(40, people=2)
        data['employees'][1]['planningEnabled'] = False
        originals = []
        for day, kind in zip(days_between('2026-11-02', '2026-11-07'),
                             ('WORK', 'DUTY', 'OFF', 'ABSENCE', 'HOLIDAY', 'OFF')):
            item = {'employeeId': 'p1', 'date': day, 'kind': kind}
            if kind == 'WORK':
                item['shiftId'] = 'day'
            if day == '2026-11-07':
                item['locked'] = True
            originals.append(item)
        data['assignments'] = copy.deepcopy(originals)
        data['assignments'].append({'employeeId': 'p0', 'date': '2026-11-02', 'kind': 'OFF'})
        for mode in ('HOURS_ONLY', 'REST_ONLY', 'DAYS_AND_HOURS', None):
            with self.subTest(mode=mode):
                data['generationMode'] = mode
                retained = retained_disabled_records(data)
                # Excluded people never lose paid holidays, leave or explicit locks.
                expected = originals if mode == 'HOURS_ONLY' else [a for a in originals
                    if a.get('locked') or a['kind'] in ('ABSENCE', 'HOLIDAY')]
                self.assertEqual(retained, expected)
                self.assertEqual(len(retained), len({(a['employeeId'], a['date']) for a in retained}))
                self.assertTrue(all(a is not original for a in retained for original in data['assignments']))

    def test_preserved_disabled_work_does_not_supply_coverage(self):
        data = fixture(40, people=2)
        data['generationMode'] = 'HOURS_ONLY'
        complete_baseline(data)
        data['employees'][1]['planningEnabled'] = False
        data['demands'] = [{'date': '2026-11-02', 'sector': 'Reposição',
                            'start': 480, 'end': 540, 'minimum': 2}]
        before = copy.deepcopy(data)
        result = solve(data)
        self.assertEqual(result['status'], 'INFEASIBLE')
        self.assertEqual(data, before)

    def test_hours_only_changes_only_permitted_unlocked_work_shift(self):
        data = fixture(40)
        data['generationMode'] = 'HOURS_ONLY'
        complete_baseline(data)
        alternate = copy.deepcopy(data['shifts'][0])
        alternate['id'] = 'late'
        for segment in alternate['segments']:
            segment['start'] += 60
            segment['end'] += 60
        data['shifts'].append(alternate)
        data['employees'][0]['shiftIds'].append('late')
        data['assignments'][1]['locked'] = True
        data['demands'] = [{'date': '2026-11-02', 'sector': 'Reposição', 'start': 1020, 'end': 1080, 'minimum': 1}]
        result = solve(data)
        self.assert_feasible(result)
        self.assertEqual(result['assignments'][0]['shiftId'], 'late')
        self.assertEqual(result['assignments'][1], data['assignments'][1])
        self.assertEqual([(a['date'], a['kind']) for a in result['assignments']],
                         [(a['date'], a['kind']) for a in data['assignments']])

    def test_hours_only_v2_keeps_saturday_off_without_changing_baseline(self):
        data = fixture(40)
        data.update(generationMode='HOURS_ONLY', restRulesVersion=2)
        complete_baseline(data)
        before = copy.deepcopy(data)
        result = solve(data)
        self.assert_feasible(result)
        self.assertEqual([(a['date'], a['kind']) for a in result['assignments']],
                         [(a['date'], a['kind']) for a in before['assignments']])
        self.assertEqual(data, before)

    def test_invalid_rest_version_is_rejected_at_service_boundary(self):
        for value in (True, 0, '2', 2.5):
            data = fixture(40)
            data['restRulesVersion'] = value
            with self.assertRaises(ModelInputError):
                validate_model_input(data)


if __name__ == '__main__':
    unittest.main()
