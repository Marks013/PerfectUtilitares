"""One optional regular rest only in the first mixed week of December 2026."""
from datetime import date
import unittest

from hints import _week_candidates
from model_input import ModelInputError, validate_model_input
from rest_configuration import DECEMBER_2026_SINGLE_REST_WEEK
from solver import solve
from test_december_cutover import fixture


def scenario(enabled=True):
    data = fixture()
    if enabled is not None:
        data['policy']['allowSingleRestDec2026Transition'] = enabled
    data['shifts'].append({'id': 'short', 'segments': [
        {'start': 480, 'end': 690, 'kind': 'WORK'},
        {'start': 690, 'end': 750, 'kind': 'BREAK'},
        {'start': 750, 'end': 960, 'kind': 'WORK'},
    ]})
    data['employees'][0]['shiftIds'].append('short')
    return data


def pin_week(data, first=13, rests=(16,), shift='short', unavailable=None):
    data['assignments'] = []
    for day in range(first, first + 7):
        kind = (unavailable or {}).get(day) or ('OFF' if day in rests else 'WORK')
        entry = {'employeeId': 'p0', 'date': f'2026-12-{day:02d}', 'kind': kind, 'locked': True}
        if kind == 'WORK':
            entry['shiftId'] = shift
        data['assignments'].append(entry)


class DecemberSingleRestTests(unittest.TestCase):
    def assignments(self, data):
        validate_model_input(data)
        result = solve(data)
        self.assertIn(result['status'], ('FEASIBLE', 'OPTIMAL'), result)
        return {entry['date']: entry for entry in result['assignments']}

    def assert_impossible(self, data):
        self.assertEqual(solve(data)['status'], 'INFEASIBLE')

    def test_six_legal_days_only_with_opt_in(self):
        for enabled in (None, False, True):
            with self.subTest(enabled=enabled):
                data = scenario(enabled)
                pin_week(data)
                if not enabled:
                    self.assert_impossible(data)
                    continue
                days = self.assignments(data)
                week = [days[day]['kind'] for day in DECEMBER_2026_SINGLE_REST_WEEK]
                self.assertEqual(week, ['WORK', 'WORK', 'WORK', 'OFF', 'WORK', 'WORK', 'WORK'])
                self.assertEqual(sum(days[day]['kind'] == 'OFF' for day in
                                     (f'2026-12-{i:02d}' for i in range(20, 27))), 2)

    def test_preserves_two_rests_and_only_requires_adjacency_if_there_are_two(self):
        data = scenario()
        data['employees'][0]['offPattern'] = 'CONSECUTIVE'
        pin_week(data)
        self.assertEqual(self.assignments(data)['2026-12-16']['kind'], 'OFF')
        pin_week(data, rests=(15, 16), shift='day')
        days = self.assignments(data)
        self.assertEqual([day for day in DECEMBER_2026_SINGLE_REST_WEEK if days[day]['kind'] == 'OFF'],
                         ['2026-12-15', '2026-12-16'])
        pin_week(data, rests=(14, 16), shift='day')
        self.assert_impossible(data)

    def test_still_rejects_six_full_day_shifts_six_day_streak_and_nearby_week(self):
        for first, rests, shift in ((13, (16,), 'day'), (13, (13,), 'short'), (20, (23,), 'short')):
            with self.subTest(first=first, rests=rests, shift=shift):
                data = scenario()
                pin_week(data, first, rests, shift)
                self.assert_impossible(data)

    def test_absence_and_closed_weekday_do_not_get_a_new_count(self):
        for enabled in (False, True):
            with self.subTest(enabled=enabled):
                data = scenario(enabled)
                pin_week(data, rests=(18,), unavailable={16: 'ABSENCE'})
                days = self.assignments(data)
                self.assertEqual(days['2026-12-16']['kind'], 'ABSENCE')
                self.assertEqual(days['2026-12-18']['kind'], 'OFF')
                data['policy'].update(closedDates=['2026-12-16'], holidayDates=['2026-12-16'],
                                      paidHolidayDates=['2026-12-16'])
                pin_week(data, rests=(18,), unavailable={16: 'HOLIDAY'})
                self.assert_impossible(data)
                data['policy'].update(holidayDates=[], paidHolidayDates=[])
                pin_week(data)
                self.assert_impossible(data)

    def test_only_explicit_untimed_can_use_one_rest_without_a_clock(self):
        for mode, enabled, succeeds in (
                ('MISSING', True, False), ('UNTIMED', False, False), ('UNTIMED', True, True)):
            with self.subTest(mode=mode, enabled=enabled):
                data = scenario(enabled)
                data['employees'][0].update(scheduleMode=mode, shiftIds=[])
                pin_week(data, rests=(16,), unavailable={day: 'DUTY' for day in (13, 14, 15, 17, 18, 19)})
                if not succeeds:
                    self.assert_impossible(data)
                    continue
                days = self.assignments(data)
                self.assertEqual(days['2026-12-16']['kind'], 'OFF')
                for day in DECEMBER_2026_SINGLE_REST_WEEK:
                    self.assertNotIn('shiftId', days[day])
                self.assertEqual(sum(days[day]['kind'] == 'DUTY' for day in DECEMBER_2026_SINGLE_REST_WEEK), 6)

    def test_transition_workbook_excludes_legacy_duty_from_streak_and_sunday_caps(self):
        data = scenario()
        data['employees'][0].update(sex='F', scheduleMode='UNTIMED', shiftIds=[])
        data['scheduleWorkbookDates'] = [f'2026-12-{day:02d}' for day in range(13, 32)]
        data['scheduleWorkbookLegacyPrefixOmitted'] = True
        pin_week(data, rests=(18,), unavailable={day: 'DUTY' for day in (13, 14, 15, 16, 17, 19)})
        legacy = [{'employeeId': 'p0', 'date': f'2026-12-{day:02d}', 'kind': 'DUTY', 'locked': True}
                  for day in (6, 9, 10, 11, 12)]
        data['assignments'].extend(legacy)
        after = self.assignments(data)
        self.assertEqual(after['2026-12-13']['kind'], 'DUTY')
        self.assertEqual(after['2026-12-18']['kind'], 'OFF')
        for entry in legacy:
            self.assertEqual(after[entry['date']]['kind'], 'DUTY')
        data['assignments'].append({'employeeId': 'p0', 'date': '2026-12-20', 'kind': 'DUTY', 'locked': True})
        self.assert_impossible(data)

    def test_preserves_sunday_rotation(self):
        data = scenario()
        data['employees'][0]['sex'] = 'F'
        pin_week(data)
        data['assignments'].append({'employeeId': 'p0', 'date': '2026-12-06', 'kind': 'WORK',
                                    'shiftId': 'day', 'locked': True})
        self.assert_impossible(data)

    def test_hours_only_keeps_a_saved_single_rest_in_place(self):
        data = scenario()
        pin_week(data)
        before = self.assignments(data)
        data.update(generationMode='HOURS_ONLY', assignments=list(before.values()))
        after = self.assignments(data)
        self.assertEqual({day: row['kind'] for day, row in before.items()},
                         {day: row['kind'] for day, row in after.items()})
        data['policy']['allowSingleRestDec2026Transition'] = False
        self.assert_impossible(data)

    def test_validates_type_and_exact_calendar_before_solving(self):
        for enabled, start, end, reason in (
                ('true', '2026-12-01', '2026-12-31', 'EXPECTED_BOOLEAN'),
                (True, '2027-01-01', '2027-01-31', 'INVALID_SCOPE')):
            with self.subTest(enabled=enabled, start=start):
                data = scenario(enabled)
                data.update(startDate=start, endDate=end)
                with self.assertRaises(ModelInputError) as raised:
                    validate_model_input(data)
                self.assertEqual(raised.exception.fields, [
                    {'path': 'policy.allowSingleRestDec2026Transition', 'reason': reason}])

    def test_warm_start_uses_six_day_clock_only_if_it_meets_weekly_target(self):
        data = scenario()
        days = DECEMBER_2026_SINGLE_REST_WEEK
        policy = {**data['policy'], '_singleRestDec2026Transition': True}
        person = data['employees'][0]
        day_numbers = {day: date.fromisoformat(day).weekday() for day in days}
        selected = dict.fromkeys(days, 'day')
        allowed = {('p0', day): ('day', 'short') for day in days}
        metrics = {'day': (504, 480, 1044), 'short': (420, 480, 960)}
        kwargs = dict(known_rests={'2026-12-16'})
        args = (person, days, {}, allowed, metrics, policy, selected, day_numbers, set())
        self.assertEqual([entry['shiftId'] for entry in next(_week_candidates(*args, **kwargs))[1].values()
                          if entry['kind'] == 'WORK'], ['short'] * 6)
        self.assertEqual(list(_week_candidates(*args, **kwargs, mixed=True)), [])
        for key in allowed:
            allowed[key] = ('day',)
        self.assertEqual(list(_week_candidates(*args, **kwargs)), [])
