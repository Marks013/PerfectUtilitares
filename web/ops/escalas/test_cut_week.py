"""A week that a month cuts still has two rests (5x2), inside the period and next to it."""
import unittest
from datetime import date, timedelta

from solver import solve
from test_solver import fixture

SOLVED = ("FEASIBLE", "OPTIMAL")


def month(start, end, pattern="CONSECUTIVE", rests=(6, 0), mode="VARIABLE", fixed=()):
    """One person on 40h with Sunday weeks and a published previous three weeks."""
    data = fixture(40, start_date=start)
    data.update(endDate=end, planningWeekStartsOn="SUNDAY", simulation=True,
                generationMode="DAYS_AND_HOURS", restRulesVersion=3)
    person = data["employees"][0]
    person.update(offPattern=pattern, offMode=mode, fixedOffDays=list(fixed))
    published = []
    for entry in person["history"]:
        rest = date.fromisoformat(entry["date"]).weekday() in rests
        published.append({"employeeId": "p0", "date": entry["date"], "locked": True,
                          **({"kind": "OFF"} if rest else {"kind": "WORK", "shiftId": "day"})})
    person["history"] = person["planningHistory"] = published
    return data


def next_month(data, result, start, end):
    person = data["employees"][0]
    published = (person["planningHistory"] + [{**entry, "locked": True} for entry in result["assignments"]])[-42:]
    return {**data, "startDate": start, "endDate": end, "assignments": [],
            "employees": [{**person, "planningHistory": published, "history": published}]}


def rests_between(result, first, last):
    return sum(entry["kind"] == "OFF" for entry in result["assignments"] if first <= entry["date"] <= last)


class CutWeekTests(unittest.TestCase):
    def solved(self, data):
        result = solve(data)
        self.assertIn(result["status"], SOLVED, result)
        return result

    def test_april_2027_does_not_pile_rests_at_its_end_and_may_stays_solvable(self):
        for pattern in ("CONSECUTIVE", "ANY", "PREFER_CONSECUTIVE"):
            with self.subTest(pattern=pattern):
                april = month("2027-04-01", "2027-04-30", pattern)
                result = self.solved(april)
                self.assertLessEqual(rests_between(result, "2027-04-25", "2027-04-30"), 2)
                may = self.solved(next_month(april, result, "2027-05-01", "2027-05-31"))
                self.assertEqual(rests_between(result, "2027-04-25", "2027-04-30")
                                 + rests_between(may, "2027-05-01", "2027-05-01"), 2)

    def test_a_published_rest_after_the_period_counts_as_one_of_the_two(self):
        data = month("2027-04-01", "2027-04-30", "ANY")
        data["employees"][0]["planningFuture"] = [{"employeeId": "p0", "date": "2027-05-01", "kind": "OFF"}]
        self.assertLessEqual(rests_between(self.solved(data), "2027-04-25", "2027-04-30"), 1)

    def test_a_fixed_rest_after_the_period_counts_as_one_of_the_two(self):
        # May 1st 2027 is a Saturday, the fixed rest of this registration.
        data = month("2027-04-01", "2027-04-30", "ANY", rests=(5, 6), mode="MIXED", fixed=(5,))
        self.assertLessEqual(rests_between(self.solved(data), "2027-04-25", "2027-04-30"), 1)

    def test_locked_rests_beyond_the_two_stay_and_nothing_is_added(self):
        data = month("2027-04-01", "2027-04-30", "ANY")
        locked = ("2027-04-26", "2027-04-28", "2027-04-30")
        data["assignments"] = [{"employeeId": "p0", "date": day, "kind": "OFF", "locked": True} for day in locked]
        self.assertEqual(rests_between(self.solved(data), "2027-04-25", "2027-04-30"), 3)

    def test_the_absence_replaces_a_day_and_never_adds_rests(self):
        data = month("2027-04-01", "2027-04-30", "ANY")
        data["assignments"] = [{"employeeId": "p0", "date": "2027-04-29", "kind": "ABSENCE"}]
        self.assertLessEqual(rests_between(self.solved(data), "2027-04-25", "2027-04-30"), 2)

    def test_what_the_days_after_the_period_cannot_hold_is_due_inside_it(self):
        # May 1st 2027 is a Saturday: no new rest there, so April takes both.
        april = month("2027-04-01", "2027-04-30", "PREFER_CONSECUTIVE", rests=(2, 3))
        result = self.solved(april)
        self.assertEqual(rests_between(result, "2027-04-25", "2027-04-30"), 2)
        self.solved(next_month(april, result, "2027-05-01", "2027-05-31"))

    def test_locked_work_and_clock_only_runs_are_not_asked_for_missing_rests(self):
        data = month("2027-04-01", "2027-04-30", "ANY")
        data["assignments"] = [{"employeeId": "p0", "date": f"2027-04-{day}", "kind": "WORK", "shiftId": "day",
                                "locked": True} for day in range(26, 31)]
        self.assertEqual(rests_between(self.solved(data), "2027-04-25", "2027-04-30"), 1)
        saved = month("2027-04-01", "2027-04-30", "ANY")
        result = self.solved(saved)
        saved.update(generationMode="HOURS_ONLY", assignments=[
            dict(entry) if entry["date"] != "2027-04-26" or entry["kind"] != "OFF"
            else {"employeeId": "p0", "date": entry["date"], "kind": "WORK", "shiftId": "day"}
            for entry in result["assignments"]])
        self.solved(saved)

    def test_every_month_turn_of_2027_keeps_two_rests_a_week(self):
        data = month("2027-01-01", "2027-01-31", "ANY")
        result = self.solved(data)
        timeline = {entry["date"]: entry["kind"] for entry in result["assignments"]}
        for number, last in enumerate((28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31), start=2):
            data = next_month(data, result, f"2027-{number:02d}-01", f"2027-{number:02d}-{last}")
            result = self.solved(data)
            timeline.update({entry["date"]: entry["kind"] for entry in result["assignments"]})
        sunday = date(2027, 1, 3)
        while sunday + timedelta(days=6) <= date(2027, 12, 31):
            week = [timeline[(sunday + timedelta(days=offset)).isoformat()] for offset in range(7)]
            self.assertEqual(week.count("OFF"), 2, (sunday.isoformat(), week))
            sunday += timedelta(days=7)


if __name__ == "__main__":
    unittest.main()
