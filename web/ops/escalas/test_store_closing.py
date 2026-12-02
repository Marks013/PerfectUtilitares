"""Configured store closing is enforced on the actual CP-SAT choices."""
import copy
import unittest

from solver import solve
from test_solver import fixture


def closing_case():
    data = fixture(start_date='2026-12-01')
    data.update(branchCode='08', endDate='2026-12-31', planningWeekStartsOn='SUNDAY',
                generationMode='REST_ONLY', storeClosingMinutes=1080)
    person = data['employees'][0]
    person.update(history=[], shiftIds=['late', 'day'])
    early = data['shifts'][0]
    late = {**early, 'id': 'late', 'segments': [
        {**part, 'start': part['start'] + 60, 'end': part['end'] + 60}
        for part in early['segments']]}
    data['shifts'] = [late, early]
    return data


class StoreClosingTests(unittest.TestCase):
    def test_rest_only_uses_the_existing_clock_that_fits_closing_in_either_order(self):
        for ids in (['late', 'day'], ['day', 'late']):
            with self.subTest(ids=ids):
                data = closing_case()
                data['employees'][0]['shiftIds'] = ids
                before = copy.deepcopy(data)
                result = solve(data)
                self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result['status'])
                self.assertEqual({day['shiftId'] for day in result['assignments'] if day['kind'] == 'WORK'}, {'day'})
                self.assertEqual(data, before)

    def test_locked_work_after_closing_is_a_conflict_not_an_automatic_edit(self):
        data = closing_case()
        data['assignments'] = [dict(employeeId='p0', date='2026-12-15', kind='WORK', shiftId='late', locked=True)]
        before = copy.deepcopy(data)
        result = solve(data)
        self.assertEqual(result['status'], 'INFEASIBLE')
        self.assertEqual(result['assignments'], [])
        self.assertEqual(data, before)

    def test_workbook_history_is_not_rewritten_to_the_current_closing(self):
        data = closing_case()
        data['scheduleWorkbookDates'] = [f'2026-12-{day:02}' for day in range(13, 32)]
        for day in range(1, 13):
            entry = dict(employeeId='p0', date=f'2026-12-{day:02}', kind='OFF')
            if day not in (4, 5, 6, 9):
                entry.update(kind='WORK', shiftId='late' if day == 2 else 'day')
            data['assignments'].append(entry)
        result = solve(data)
        self.assertIn(result['status'], ('OPTIMAL', 'FEASIBLE'), result['status'])
        self.assertEqual(result['assignments'][:12], data['assignments'])
        self.assertEqual({day['shiftId'] for day in result['assignments'][12:] if day['kind'] == 'WORK'}, {'day'})


if __name__ == '__main__':
    unittest.main()
