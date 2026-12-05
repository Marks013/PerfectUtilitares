"""Production boundary and weekly allocation in the selected civil calendar."""
import copy
import unittest
from datetime import date
from unittest.mock import patch

from model_input import ModelInputError, validate_model_input
from planning_calendar import planning_month_period, planning_week_start, planning_weeks
from rest_quality import rest_pair_summary, visible_month
from solver import shift_metrics, solve
from test_solver import fixture, make_untimed

SUNDAY = {'planningWeekStartsOn': 'SUNDAY'}
CIVIL_MONTH_ENDS = (
    ('2027-01', '2027-01-31', '2027-02-01', '2027-02-02'),
    ('2027-02', '2027-02-28', '2027-03-01', '2027-03-02'),
)


def locked_roster(data, rests, long_days=()):
    """A concrete calendar is the oracle; no optimizer-selected pattern is assumed."""
    holidays = set(data['policy'].get('paidHolidayDates', []))
    data['assignments'] = []
    for person in data['employees']:
        for week in planning_weeks(data):
            for day in week['dates']:
                kind = 'HOLIDAY' if day in holidays else 'OFF' if day in rests else 'WORK'
                if kind == 'WORK' and person.get('scheduleMode') == 'UNTIMED':
                    kind = 'DUTY'
                entry = {'employeeId': person['id'], 'date': day, 'kind': kind, 'locked': True}
                if kind == 'WORK':
                    entry['shiftId'] = 'long' if day in long_days else 'day'
                data['assignments'].append(entry)


class SundayWeekBoundaryTests(unittest.TestCase):
    def test_invalid_metadata_and_wrong_alignment_fail_before_solver_allocation(self):
        for value in (None, False, 0, '', 'SATURDAY', [], {}):
            data = fixture(40)
            data['planningWeekStartsOn'] = value
            for entrypoint in (validate_model_input, solve):
                with self.subTest(value=value, entrypoint=entrypoint.__name__):
                    with patch('solver._solve', side_effect=AssertionError('must reject before CP')):
                        with self.assertRaises(ModelInputError) as error:
                            entrypoint(data)
                    self.assertEqual(error.exception.fields[0]['path'], 'planningWeekStartsOn')
                    self.assertEqual(str(error.exception), 'INVALID_MODEL_INPUT')
        for calendar, start in ((SUNDAY, '2026-11-02'), ({}, '2026-11-01')):
            data = fixture(40, start_date=start)
            data.update(calendar)
            for entrypoint in (validate_model_input, solve):
                with self.subTest(calendar=calendar, entrypoint=entrypoint.__name__):
                    with patch('solver._solve', side_effect=AssertionError('must reject before CP')):
                        with self.assertRaises(ModelInputError) as error:
                            entrypoint(data)
                    self.assertEqual(error.exception.fields[0]['reason'], 'INVALID_HORIZON')

    def test_legacy_and_explicit_monday_inputs_remain_unchanged(self):
        for calendar in ({}, {'planningWeekStartsOn': 'MONDAY'}):
            data = fixture(40)
            data.update(calendar)
            before = copy.deepcopy(data)
            validate_model_input(data)
            self.assertEqual(data, before)
            self.assertEqual(planning_weeks(data)[0]['dates'][-1], '2026-11-08')

    def test_month_inference_uses_selected_calendar_not_monday_padding(self):
        for month in ('2026-12', '2027-01', '2028-02'):
            data = {**planning_month_period(month, SUNDAY), **SUNDAY}
            self.assertEqual(visible_month(data), month)
        self.assertEqual(visible_month(planning_month_period('2026-12')), '2026-12')

    def test_pair_repetitions_follow_the_selected_week_not_the_weekday_number(self):
        data = fixture(40, weeks=2, start_date='2026-11-01')
        data.update(SUNDAY)
        person = data['employees'][0]
        person['history'] = []
        make_untimed(person)
        # Pair endings belong to nonconsecutive Sunday-weeks but consecutive
        # Monday-weeks. This checks reporting, not a valid full roster.
        data['assignments'] = [{'employeeId': 'p0', 'date': day, 'kind': 'OFF'}
                               for day in ('2026-11-06', '2026-11-07', '2026-11-14')]
        person['planningFuture'] = [{'employeeId': 'p0', 'date': '2026-11-15', 'kind': 'OFF'}]
        # End the second pair inside the horizon so it participates in this summary.
        data['endDate'] = '2026-11-15'
        summary = rest_pair_summary(data)
        self.assertEqual(summary['totalPairs'], 2)
        self.assertEqual(summary['weeklyRepetitions'], 0)
        data['planningWeekStartsOn'] = 'MONDAY'
        self.assertEqual(rest_pair_summary(data)['weeklyRepetitions'], 1)


class SundayWeekAllocationTests(unittest.TestCase):
    def test_payroll_period_keeps_both_months_and_enforces_published_boundary(self):
        first, last = '2027-01-21', '2027-02-20'
        data = fixture(40, start_date=first)
        data.update(SUNDAY, endDate=last, periodMode='PAYROLL_21_20',
                    restRulesVersion=3, generationMode='REST_ONLY')
        data['policy'].update(validUntil='2027-12-31', planningProfile='FIXED_WEEKEND_ENTRY_ONLY')
        person = data['employees'][0]
        person.update(offMode='FIXED', fixedOffDays=[5, 6], offPattern='CONSECUTIVE')
        days = [day for week in planning_weeks(data) for day in week['dates']]
        locked_roster(data, {day for day in days if date.fromisoformat(day).weekday() >= 5})
        absence = next(item for item in data['assignments'] if item['date'] == '2027-02-03')
        absence.update(kind='ABSENCE')
        del absence['shiftId']
        validate_model_input(data)
        self.assertIsNone(visible_month(data))
        result = self.assert_preserved(data)
        self.assertEqual([item['date'] for item in result['assignments']], days)
        self.assertEqual(len(days), 31)

        sunday = next(item for item in person['history'] if item['date'] == '2027-01-17')
        sunday.update(kind='WORK', shiftId='day')
        result = solve(data)
        self.assertEqual(result['status'], 'INFEASIBLE')
        self.assertEqual(result['assignments'], [])

    def test_payroll_metadata_is_validated_before_model_allocation(self):
        for fields, path in (
            ({'endDate': '2027-02-21'}, 'endDate'),
            ({'periodMode': 'CALENDAR_MONTH'}, 'periodMode'),
            ({'visibleMonth': '2027-02'}, 'visibleMonth'),
        ):
            data = fixture(40, start_date='2027-01-21')
            data.update(SUNDAY, endDate='2027-02-20', periodMode='PAYROLL_21_20')
            data.update(fields)
            for entrypoint in (validate_model_input, solve):
                with self.subTest(fields=fields, entrypoint=entrypoint.__name__):
                    with patch('solver._solve', side_effect=AssertionError('must reject before CP')):
                        with self.assertRaises(ModelInputError) as error:
                            entrypoint(data)
                    self.assertEqual(error.exception.fields[0]['path'], path)

    def month_end_rest(self, start, last, first_future, next_future, following_kind, closed, week_start):
        data = fixture(42, start_date=start)
        data.update(planningWeekStartsOn=week_start, branchCode='08', endDate=last,
                    restRulesVersion=3, generationMode='REST_ONLY')
        data['policy'].update(validUntil=f'{next_future[:4]}-12-31', closedDates=closed.copy(),
                              holidayDates=closed.copy(), paidHolidayDates=closed.copy())
        person = data['employees'][0]
        make_untimed(person)
        person.update(history=[], offPattern='CONSECUTIVE', planningFuture=[
            {'employeeId': 'p0', 'date': first_future, 'kind': 'OFF'},
            {'employeeId': 'p0', 'date': next_future, 'kind': following_kind},
        ])
        return data

    def assert_preserved(self, data):
        before = copy.deepcopy(data)
        result = solve(data)
        self.assertIn(result['status'], ('FEASIBLE', 'OPTIMAL'), result)
        expected = {(a['employeeId'], a['date']): a for a in data['assignments']}
        actual = {(a['employeeId'], a['date']): a for a in result['assignments']}
        self.assertEqual(actual, expected)
        self.assertEqual(data, before)
        return result

    def test_sunday_is_in_its_new_week_and_cannot_pay_previous_week_rest(self):
        data = fixture(40, weeks=2, start_date='2026-11-01')
        data.update(SUNDAY)
        locked_roster(data, {'2026-11-02', '2026-11-05', '2026-11-08', '2026-11-11'})
        result = self.assert_preserved(data)
        for week in planning_weeks(data):
            entries = [a for a in result['assignments'] if a['date'] in week['dates']]
            self.assertEqual(sum(a['kind'] == 'WORK' for a in entries), 5)
            self.assertEqual(sum(a['kind'] == 'OFF' for a in entries), 2)
        monday_group = [a for a in result['assignments'] if '2026-11-02' <= a['date'] <= '2026-11-08']
        self.assertEqual(sum(a['kind'] == 'OFF' for a in monday_group), 3)
        # Swapping the two Sundays would balance a Monday-week but violate both
        # actual selected weeks (three rests in one and one in the other).
        locked_roster(data, {'2026-11-01', '2026-11-02', '2026-11-05', '2026-11-11'})
        self.assertEqual(solve(data)['status'], 'INFEASIBLE')

    def test_fixed_sunday_can_complete_consecutive_rest_after_last_saturday(self):
        data = fixture(40, start_date='2026-11-01')
        data.update(SUNDAY)
        person = data['employees'][0]
        make_untimed(person)
        person.update(offMode='FIXED', fixedOffDays=[5, 6], offPattern='CONSECUTIVE')
        locked_roster(data, {'2026-11-01', '2026-11-07'})
        result = self.assert_preserved(data)
        self.assertEqual(len(result['assignments']), 7)
        self.assertTrue(all(a['date'] <= '2026-11-07' for a in result['assignments']))
        self.assertFalse(person.get('planningFuture'))

    def test_paid_sunday_holiday_can_complete_a_published_monday_rest(self):
        last = '2033-12-25'
        data = self.month_end_rest('2033-12-19', last, '2033-12-26', '2033-12-27', 'DUTY', [last], 'MONDAY')
        data['employees'][0]['activeFrom'] = last
        before = copy.deepcopy(data)
        validate_model_input(data)
        result = solve(data)
        self.assertIn(result['status'], ('FEASIBLE', 'OPTIMAL'))
        self.assertEqual(len(result['assignments']), 1)
        self.assertEqual(result['assignments'][0]['kind'], 'HOLIDAY')
        self.assertEqual(result['assignments'][0]['date'], last)
        self.assertEqual(data, before)

    def test_paid_weekday_holiday_cannot_complete_a_published_rest(self):
        last, next_future = '2029-12-30', '2030-01-01'
        data = self.month_end_rest('2029-12-24', last, '2029-12-31', next_future, 'HOLIDAY', [next_future], 'MONDAY')
        person = data['employees'][0]
        person['activeFrom'] = last
        data['assignments'] = [{'employeeId': 'p0', 'date': last, 'kind': 'DUTY', 'locked': True}]
        validate_model_input(data)
        result = solve(data)
        self.assertEqual(result['status'], 'INFEASIBLE')
        self.assertEqual(result['assignments'], [])
        # The same Sunday duty is feasible when the Monday rest already
        # has a qualifying partner on Tuesday.
        person['planningFuture'][-1]['kind'] = 'OFF'
        for field in ('closedDates', 'holidayDates', 'paidHolidayDates'):
            data['policy'][field] = []
        self.assert_preserved(data)

    def test_civil_month_boundary_preserves_fixed_mondays_and_published_rest(self):
        for month, last, first_future, next_future in CIVIL_MONTH_ENDS:
            with self.subTest(month=month):
                holidays = ['2027-01-01'] if month == '2027-01' else []
                data = self.month_end_rest(f'{month}-01', last, first_future, next_future, 'DUTY', holidays, 'SUNDAY')
                data['visibleMonth'] = month
                person = data['employees'][0]
                person.update(offMode='MIXED', fixedOffDays=[0], fixedRestSlots=[
                    {'enabled': True, 'weekday': 0}, {'enabled': False, 'weekday': None},
                ])
                before = copy.deepcopy(data)
                result = solve(data)
                self.assertIn(result['status'], ('FEASIBLE', 'OPTIMAL'))
                weeks = planning_weeks(data)
                self.assertEqual([len(week['dates']) for week in weeks],
                                 [2, 7, 7, 7, 7, 1] if month == '2027-01' else [6, 7, 7, 7, 1])
                expected_dates = [day for week in weeks for day in week['dates']]
                self.assertEqual([a['date'] for a in result['assignments']], expected_dates)
                self.assertEqual(result['assignments'][-1]['kind'], 'OFF')
                mondays = [a['kind'] for a in result['assignments'] if date.fromisoformat(a['date']).weekday() == 0]
                self.assertEqual(mondays, ['OFF'] * 4)
                self.assertEqual(data, before)

    def test_untimed_people_use_sunday_weeks_without_fictitious_hours(self):
        data = fixture(40, weeks=2, start_date='2026-11-01')
        data.update(SUNDAY)
        make_untimed(data['employees'][0])
        locked_roster(data, {'2026-11-02', '2026-11-05', '2026-11-08', '2026-11-11'})
        result = self.assert_preserved(data)
        self.assertTrue(all('shiftId' not in entry for entry in result['assignments']))
        self.assertEqual(sum(a['kind'] == 'DUTY' for a in result['assignments']), 10)

    def test_transition_week_uses_its_saturday_ceiling(self):
        data = fixture(44, start_date='2026-12-13', shift_hours=42)
        data.update(SUNDAY)
        locked_roster(data, {'2026-12-15', '2026-12-18'})
        result = self.assert_preserved(data)
        self.assertEqual(sum(shift_metrics(data['shifts'][0])[0] for a in result['assignments']
                             if a['kind'] == 'WORK'), 42 * 60)

    def test_closed_holiday_across_year_is_not_a_regular_rest(self):
        data = fixture(42, start_date='2026-12-27')
        data.update(SUNDAY, restRulesVersion=2)
        for field in ('closedDates', 'holidayDates', 'paidHolidayDates'):
            data['policy'][field] = ['2027-01-01']
        locked_roster(data, {'2026-12-28', '2026-12-30'})
        result = self.assert_preserved(data)
        self.assertEqual(sum(a['kind'] == 'OFF' for a in result['assignments']), 2)
        self.assertEqual(sum(a['kind'] == 'WORK' for a in result['assignments']), 4)
        self.assertEqual(next(a for a in result['assignments'] if a['date'] == '2027-01-01')['kind'], 'HOLIDAY')

    def test_mixed_hours_are_distributed_inside_the_same_sunday_week(self):
        data = fixture(42, start_date='2026-11-29', shift_hours=40)
        data.update(SUNDAY, mixed42Sectors=['Reposição'])
        data['shifts'].append({'id': 'long', 'name': 'Longo', 'segments': [
            {'start': 480, 'end': 750, 'kind': 'WORK'},
            {'start': 750, 'end': 930, 'kind': 'BREAK'},
            {'start': 930, 'end': 1200, 'kind': 'WORK'}]})
        data['employees'][0]['shiftIds'] = ['day', 'long']
        locked_roster(data, {'2026-12-01', '2026-12-04'}, {'2026-11-29', '2026-12-02'})
        result = self.assert_preserved(data)
        shifts = {s['id']: s for s in data['shifts']}
        minutes = [shift_metrics(shifts[a['shiftId']])[0] for a in result['assignments'] if a['kind'] == 'WORK']
        self.assertEqual(sorted(minutes), [480, 480, 480, 540, 540])
        self.assertEqual(sum(minutes), 42 * 60)
        self.assertEqual(planning_week_start('2026-11-29', data), '2026-11-29')
