"""An absence replaces worked days and rest days alike: never more than two extra rests."""
import unittest
from datetime import date, timedelta

from solver import shift_metrics, solve
from test_solver import fixture

START = date(2026, 11, 9)


def day(offset):
    return (START + timedelta(days=offset)).isoformat()


def saved_week(absent=(), work=(), holidays=(), shift="day"):
    """A saved, unlocked grid: stability alone would keep its extra rests."""
    return [{"employeeId": "p0", "date": day(n),
             **({"kind": "ABSENCE", "locked": True} if n in absent
                else {"kind": "HOLIDAY"} if n in holidays
                else {"kind": "WORK", "shiftId": shift} if n in work else {"kind": "OFF"})}
            for n in range(7)]


class AbsenceWeekTests(unittest.TestCase):
    def week(self, data):
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
        return [item for item in result["assignments"] if item["employeeId"] == "p0"]

    def counts(self, entries):
        return {kind: sum(item["kind"] == kind for item in entries) for kind in ("WORK", "OFF", "ABSENCE")}

    def test_absence_inside_a_month_long_plan_is_not_understaffed(self):
        for people, absent in ((1, 1), (2, 1), (3, 1), (3, 2), (8, 3)):
            with self.subTest(people=people, absent=absent):
                data = fixture(42, people=people, weeks=4)
                data["assignments"] = [{"employeeId": "p0", "date": day(1 + n), "kind": "ABSENCE"}
                                       for n in range(absent)]
                entries = [item for item in self.week(data) if day(0) <= item["date"] <= day(6)]
                counts = self.counts(entries)
                self.assertGreaterEqual(counts["WORK"], 5 - absent, counts)
                self.assertLessEqual(counts["OFF"], 2, counts)

    def test_one_absence_leaves_at_most_two_rests_despite_a_saved_short_grid(self):
        data = fixture(42, start_date=day(0))
        data["assignments"] = saved_week(absent=(1,), work=(2, 3))
        counts = self.counts(self.week(data))
        self.assertGreaterEqual(counts["WORK"], 4, counts)
        self.assertLessEqual(counts["WORK"], 5, counts)
        self.assertLessEqual(counts["OFF"], 2, counts)

    def test_longer_absences_reduce_the_work_target_by_the_same_days(self):
        for absent in ((0, 1), (0, 1, 2), (0, 1, 2, 3, 4)):
            with self.subTest(absent=absent):
                data = fixture(42, start_date=day(0))
                data["assignments"] = saved_week(absent=absent)
                counts = self.counts(self.week(data))
                self.assertGreaterEqual(counts["WORK"], 5 - len(absent), counts)
                self.assertLessEqual(counts["OFF"], 2, counts)

    def test_preferred_rest_days_do_not_outrank_the_absence_week_target(self):
        data = fixture(42, start_date=day(0))
        data["employees"][0]["preferredOffDays"] = list(range(7))
        data["assignments"] = [{"employeeId": "p0", "date": day(1), "kind": "ABSENCE", "locked": True}]
        counts = self.counts(self.week(data))
        self.assertGreaterEqual(counts["WORK"], 4, counts)

    def test_locked_rests_keep_the_plan_feasible(self):
        data = fixture(42, start_date=day(0))
        grid = saved_week(absent=(1,), work=(5, 6))
        for item in grid:
            if item["kind"] == "OFF":
                item["locked"] = True
        data["assignments"] = grid
        counts = self.counts(self.week(data))
        self.assertEqual((counts["WORK"], counts["OFF"]), (2, 4), counts)

    def test_shorter_clock_is_not_kept_without_a_reason(self):
        data = fixture(42, start_date=day(0))
        data["shifts"].append({"id": "short", "name": "Curto", "segments": [
            {"start": 480, "end": 660, "kind": "WORK"}, {"start": 660, "end": 720, "kind": "BREAK"},
            {"start": 720, "end": 900, "kind": "WORK"}]})
        data["employees"][0]["shiftIds"] = ["day", "short"]
        data["assignments"] = saved_week(absent=(1,), work=(0, 2, 3, 4), shift="short")
        shifts = {shift["id"]: shift for shift in data["shifts"]}
        entries = self.week(data)
        worked = [shift_metrics(shifts[item["shiftId"]])[0] for item in entries if item["kind"] == "WORK"]
        self.assertGreaterEqual(len(worked), 4)
        self.assertGreaterEqual(sum(worked), 504 * len(worked), worked)
        self.assertLessEqual(sum(worked), 2520, worked)


if __name__ == "__main__":
    unittest.main()
