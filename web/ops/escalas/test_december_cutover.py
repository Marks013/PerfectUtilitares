"""Exercise the December 2026 cutover without production data or outside dates."""
from collections import Counter
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from ortools.sat.python import cp_model

from model_input import ModelInputError, validate_model_input, validate_planning_horizon
from planning_calendar import is_december_cutover, planning_month_period, planning_weeks
from solver import _rest_distribution, solve

DECEMBER = {
    'planningWeekStartsOn': 'SUNDAY', 'visibleMonth': '2026-12',
    'startDate': '2026-12-01', 'endDate': '2026-12-31',
}


def fixture(untimed=False):
    return {
        **DECEMBER, 'branchCode': '07', 'restRulesVersion': 3,
        'generationMode': 'DAYS_AND_HOURS', 'defaultWeeklyHours': 42, 'simulation': True,
        'policy': {
            'weeklyLimit': 44, 'dailyLimitMinutes': 504, 'compensationAuthorized': True,
            'minInterShiftMinutes': 660, 'minWeeklyRestMinutes': 2100, 'minMealMinutes': 60,
            'maxConsecutiveWorkDays': 6, 'closedDates': [], 'holidayDates': [],
            'authorizedHolidayDates': [], 'holidayRestAllowed': False,
        },
        'shifts': [{'id': 'day', 'segments': [
            {'start': 480, 'end': 720, 'kind': 'WORK'},
            {'start': 720, 'end': 780, 'kind': 'BREAK'},
            {'start': 780, 'end': 1044, 'kind': 'WORK'},
        ]}],
        'employees': [{
            'id': 'p0', 'sector': 'Reposição', 'role': 'Repositor',
            'weeklyHours': 42, 'shiftIds': [] if untimed else ['day'],
            'scheduleMode': 'UNTIMED' if untimed else 'TIMED',
            'activeFrom': DECEMBER['startDate'], 'offMode': 'VARIABLE',
            'fixedOffDays': [], 'offPattern': 'ANY', 'maxConsecutiveSundays': 2,
            'sundayRestRule': 'COMMERCE', 'preferredOffDays': [], 'historyKnown': False,
            'history': [],
        }],
        'demands': [], 'assignments': [],
    }


class DecemberCutoverTests(unittest.TestCase):
    def test_fixed_weekend_profile_keeps_four_weekdays_in_december_first_block(self):
        for branch in ('01', '10'):
            with self.subTest(branch=branch):
                data = fixture()
                data['branchCode'] = branch
                data['policy']['planningProfile'] = 'FIXED_WEEKEND_ENTRY_ONLY'
                days = self.get_assignments(data)
                self.assertEqual([days[f'2026-12-0{day}']['kind'] for day in range(1, 6)],
                                 ['WORK', 'WORK', 'WORK', 'WORK', 'OFF'])
                self.assertEqual(days['2026-12-06']['kind'], 'OFF')
                data['assignments'] = [{'employeeId': 'p0', 'date': '2026-12-05', 'kind': 'WORK',
                                        'shiftId': 'day', 'locked': True}]
                result = solve(data)
                self.assertEqual(result['status'], 'INFEASIBLE')
                self.assertIn('dia protegido', result['solverDiagnostics'][0]['message'])

    def test_severe_rest_concentration_is_an_objective_not_a_staffing_floor(self):
        day = '2026-12-23'
        employees = [{'id': f'p{index}', 'sector': 'Caixa', 'role': 'Operador'} for index in range(4)]
        active = {person['id']: [day] for person in employees}
        history = {person['id']: {} for person in employees}
        for enabled, rests, expected in ((False, 3, 13), (True, 2, 6), (True, 3, 34), (True, 4, 97)):
            with self.subTest(enabled=enabled, rests=rests):
                model = cp_model.CpModel()
                off = {(person['id'], day): model.new_bool_var('') for person in employees}
                values = {}
                for index, variable in enumerate(off.values()):
                    value = int(index < rests)
                    model.add(variable == value)
                    values[variable.index] = value
                concentration, _ = _rest_distribution(
                    model, employees, [day], off, active, {}, history, {'closedDates': []},
                    values, prioritize_severe=enabled)
                self.assertEqual(len(concentration), 1)
                solver = cp_model.CpSolver()
                self.assertEqual(solver.solve(model), cp_model.OPTIMAL)
                score = concentration[0]
                self.assertEqual(solver.value(score), expected)
                self.assertEqual(values[score.index], expected)

    def get_assignments(self, data):
        validate_model_input(data)
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result)
        days = {entry['date']: entry for entry in result['assignments']}
        self.assertEqual(days.keys(), {d for week in planning_weeks(data) for d in week['dates']})
        return days

    def test_january_does_not_generate_december_and_counts_known_work(self):
        data = fixture(untimed=True)
        data.update(visibleMonth='2027-01', startDate='2027-01-01', endDate='2027-01-31')
        person = data['employees'][0]
        person.update(activeFrom='2026-12-01', historyKnown=True, history=[
            {'employeeId': 'p0', 'date': f'2026-12-{day}', 'kind': 'DUTY' if day < 31 else 'OFF'}
            for day in range(27, 32)
        ])
        result = self.get_assignments(data)
        self.assertEqual((min(result), max(result), len(result)), ('2027-01-01', '2027-01-31', 31))
        self.assertEqual(result['2027-01-01']['kind'], 'OFF')
        self.assertEqual(result['2027-01-02']['kind'], 'DUTY')

    def test_december_sunday_cutover_and_other_civil_months_allow_partial_edges(self):
        self.assertTrue(is_december_cutover(DECEMBER))
        self.assertEqual(planning_month_period('2026-12', DECEMBER),
                         {'startDate': '2026-12-01', 'endDate': '2026-12-31'})
        self.assertEqual([(week['startDate'], week['endDate']) for week in planning_weeks(DECEMBER)],
                         [('2026-12-01', '2026-12-05'), ('2026-12-06', '2026-12-12'),
                          ('2026-12-13', '2026-12-19'), ('2026-12-20', '2026-12-26'),
                          ('2026-12-27', '2026-12-31')])
        validate_planning_horizon(DECEMBER)
        monday = {**DECEMBER, 'planningWeekStartsOn': 'MONDAY'}
        self.assertFalse(is_december_cutover(monday))
        validate_planning_horizon(monday)
        for override in ({'startDate': '2026-12-02'}, {'endDate': '2026-12-30'}):
            with self.subTest(override=override), self.assertRaises(ModelInputError):
                validate_planning_horizon({**DECEMBER, **override})
        aligned = {**DECEMBER, 'startDate': '2026-12-06', 'endDate': '2026-12-12'}
        self.assertFalse(is_december_cutover(aligned))
        validate_planning_horizon(aligned)

    def test_timed_and_untimed_each_have_two_rests_before_sunday(self):
        for untimed in (False, True):
            with self.subTest(untimed=untimed):
                data = fixture(untimed)
                data['assignments'] = [
                    {'employeeId': 'p0', 'date': '2026-12-06', 'kind': 'OFF', 'locked': True},
                ]
                result = self.get_assignments(data)
                work_kind = 'DUTY' if untimed else 'WORK'
                first, second = planning_weeks(data)[:2]
                for week, work in ((first, 3), (second, 5)):
                    self.assertEqual(Counter(result[d]['kind'] for d in week['dates']),
                                     {work_kind: work, 'OFF': 2})
                self.assertEqual(result['2026-12-05']['kind'], work_kind)
                self.assertTrue(result['2026-12-06']['locked'])
                if not untimed:
                    self.assertEqual({entry.get('shiftId') for entry in result.values()
                                      if entry['kind'] == 'WORK'}, {'day'})

    def test_closed_holiday_does_not_consume_one_of_the_first_rests(self):
        data = fixture()
        holiday = '2026-12-03'
        data['assignments'] = [{'employeeId': 'p0', 'date': day, 'kind': 'OFF', 'locked': True}
                               for day in ('2026-12-02', '2026-12-04')]
        for field in ('closedDates', 'holidayDates', 'paidHolidayDates'):
            data['policy'][field] = [holiday]
        result = self.get_assignments(data)
        self.assertEqual(Counter(result[d]['kind'] for d in planning_weeks(data)[0]['dates']),
                         {'WORK': 2, 'OFF': 2, 'HOLIDAY': 1})

    def test_mixed_long_days_follow_sunday_weeks_at_both_edges(self):
        data = fixture()
        data['mixed42Sectors'] = ['Reposição']
        data['shifts'][0]['segments'][-1]['end'] = 1020
        data['shifts'].append({'id': 'long', 'segments': [
            {'start': 480, 'end': 750, 'kind': 'WORK'},
            {'start': 750, 'end': 930, 'kind': 'BREAK'},
            {'start': 930, 'end': 1200, 'kind': 'WORK'},
        ]})
        data['employees'][0]['shiftIds'].append('long')
        result = self.get_assignments(data)
        first, *middle, last = planning_weeks(data)
        for week in (first, last):
            self.assertLessEqual(sum(result[d].get('shiftId') == 'long' for d in week['dates']), 2)
        for week in middle:
            self.assertEqual(sum(result[d].get('shiftId') == 'long' for d in week['dates']), 2)

    def test_absence_and_conflicting_work_locks_are_never_removed(self):
        data = fixture()
        absent = '2026-12-03'
        data['assignments'] = [{'employeeId': 'p0', 'date': absent, 'kind': 'ABSENCE'}]
        self.assertEqual(self.get_assignments(data)[absent]['kind'], 'ABSENCE')
        data['assignments'] = [
            {'employeeId': 'p0', 'date': day, 'kind': 'WORK', 'shiftId': 'day', 'locked': True}
            for day in ('2026-12-01', '2026-12-02', '2026-12-04')
        ]
        self.assertEqual(solve(data)['status'], 'INFEASIBLE')

    def test_icaraima_keeps_fixed_friday_outside_partial_closing_week(self):
        for untimed in (False, True):
            with self.subTest(untimed=untimed):
                data = fixture(untimed)
                data['branchCode'] = '02'
                data['policy']['closedDates'] = ['2026-12-27']
                data['employees'][0].update(offMode='MIXED', fixedOffDays=[4])
                worked = 'DUTY' if untimed else 'WORK'
                clock = {} if untimed else {'shiftId': 'day'}
                data['assignments'] = [
                    {'employeeId': 'p0', 'date': f'2026-12-{day}', 'kind': worked, 'locked': True, **clock}
                    for day in range(28, 32)
                ]
                result = self.get_assignments(data)
                self.assertEqual(result['2026-12-27']['kind'], 'OFF')
                self.assertEqual(result['2026-12-18']['kind'], 'OFF')
                for saved in data['assignments']:
                    self.assertEqual(result[saved['date']], saved)

    def test_icaraima_closed_sunday_conflicts_with_locked_work(self):
        data = fixture()
        data['branchCode'] = '02'
        data['policy']['closedDates'] = ['2026-12-27']
        data['assignments'] = [{'employeeId': 'p0', 'date': '2026-12-27', 'kind': 'WORK',
                                'shiftId': 'day', 'locked': True}]
        self.assertEqual(solve(data)['status'], 'INFEASIBLE')

    def test_elective_coverage_conflict_retries_once_with_all_demands(self):
        elective = {
            '_restPairTarget': 20,
            '_coverageComparison': {'sectors': [], 'bands': []},
            '_coverageServiceProtection': {'days': [{}], 'bands': [{}]},
        }
        initial = fixture()
        initial['demands'] = [{'date': '2026-12-30', 'sector': 'Reposição',
                               'start': 480, 'end': 540, 'minimum': 1}]
        data = {**initial, **elective}
        control = SimpleNamespace(deadline=127)
        for final_status in ('FEASIBLE', 'INFEASIBLE', 'UNKNOWN'):
            with self.subTest(final_status=final_status):
                with (patch('solver.time.monotonic', side_effect=[100, 103, 112]),
                      patch('solver._solve', side_effect=[
                          {'status': 'INFEASIBLE', 'rejectionStage': 'COVERAGE_CHECK'},
                          {'status': final_status, 'wallTimeSeconds': 9},
                      ]) as engine):
                    response = solve(data, control)
                self.assertEqual(engine.call_count, 2)
                self.assertEqual(engine.call_args_list[0].args, (data, control, 100))
                self.assertEqual(engine.call_args_list[1].args, (initial, control, 103))
                self.assertEqual(response, {'status': final_status, 'wallTimeSeconds': 12,
                                            'coverageReferenceAdvisory': True})
                self.assertEqual(data, {**initial, **elective})

    def test_coverage_retry_does_not_remove_explicit_floors_or_exceed_deadline(self):
        elective = {'_restPairTarget': 20, '_coverageComparison': {},
                    '_coverageServiceProtection': {}}
        for fields, deadline in (
            ({**elective, '_coverageProtection': []}, 127),
            ({**elective}, 115),
            ({'_coverageComparison': {}, '_coverageServiceProtection': {}}, 127),
        ):
            with self.subTest(fields=fields, deadline=deadline):
                first = {'status': 'INFEASIBLE', 'wallTimeSeconds': 3}
                with (patch('solver.time.monotonic', side_effect=[100, 103]),
                      patch('solver._solve', return_value=first) as engine):
                    self.assertEqual(solve({**fixture(), **fields}, SimpleNamespace(deadline=deadline)), first)
                engine.assert_called_once()
