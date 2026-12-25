"""Mandatory consecutive rests across the edge of a period that cuts a civil week."""
import unittest
from datetime import date, timedelta

from solver import solve
from test_solver import fixture


def january(published_rests=(29, 30)):
    """Sunday weeks, published up to 31/12/2026, no holiday; January ends on Sunday 31/01."""
    data = fixture(42, start_date="2027-01-01")
    data.update(endDate="2027-01-31", planningWeekStartsOn="SUNDAY", simulation=True,
                generationMode="DAYS_AND_HOURS")
    person = data["employees"][0]
    person["offPattern"] = "CONSECUTIVE"
    published = [{"employeeId": "p0", "date": f"2026-12-{day}", "locked": True,
                  **({"kind": "OFF"} if day in published_rests else {"kind": "WORK", "shiftId": "day"})}
                 for day in range(27, 32)]
    person["planningHistory"] = published
    person["history"] = [a for a in person["history"] if a["date"] < "2026-12-27"] + published
    return data


def following_month(data, result, start, end):
    """The same branch planning the next month after publishing `result`."""
    person = data["employees"][0]
    published = person["planningHistory"] + [{**entry, "locked": True} for entry in result["assignments"]]
    published = published[-42:]
    return {**data, "startDate": start, "endDate": end, "assignments": [],
            "employees": [{**person, "planningHistory": published, "history": published}]}


class ConsecutiveBoundaryTests(unittest.TestCase):
    def solved(self, data):
        result = solve(data)
        self.assertIn(result["status"], ("FEASIBLE", "OPTIMAL"), result)
        return {entry["date"]: entry["kind"] for entry in result["assignments"]}, result

    def assert_rules(self, data, kinds):
        history = {entry["date"]: entry["kind"] for entry in data["employees"][0]["planningHistory"]}
        timeline = {**history, **kinds}
        streak = 0
        for day in sorted(timeline):
            streak = streak + 1 if timeline[day] == "WORK" else 0
            self.assertLessEqual(streak, 5, day)
        sunday = date.fromisoformat(data["startDate"])
        sunday -= timedelta(days=(sunday.weekday() + 1) % 7)
        while (sunday + timedelta(days=6)).isoformat() <= data["endDate"]:
            week = [(sunday + timedelta(days=offset)).isoformat() for offset in range(7)]
            self.assertEqual(sum(timeline[day] == "OFF" for day in week), 2, week)
            sunday += timedelta(days=7)
        for day in kinds:
            if kinds[day] != "OFF" or day == data["endDate"]:
                continue
            beside = [(date.fromisoformat(day) + timedelta(days=delta)).isoformat() for delta in (-1, 1)]
            self.assertIn("OFF", [timeline.get(other) for other in beside], day)

    def test_month_ending_on_a_cut_week_lets_its_last_rest_pair_with_the_next_day(self):
        for rests in ((29, 30), (28, 29), (28, 30), (30, 31), (27, 28)):
            with self.subTest(rests=rests):
                data = january(rests)
                kinds, _ = self.solved(data)
                self.assert_rules(data, kinds)
                self.assertEqual((kinds["2027-01-30"], kinds["2027-01-31"]), ("WORK", "OFF"))

    def test_next_months_complete_the_pair_and_stay_solvable(self):
        data = january()
        kinds, result = self.solved(data)
        self.assertEqual(kinds["2027-01-31"], "OFF")
        for start, end in (("2027-02-01", "2027-02-28"), ("2027-03-01", "2027-03-31")):
            data = following_month(data, result, start, end)
            eve = data["employees"][0]["planningHistory"][-1]
            kinds, result = self.solved(data)
            self.assert_rules(data, kinds)
            if eve["kind"] == "OFF":
                self.assertEqual(kinds[start], "OFF")

    def test_published_lone_rest_requires_the_first_day_of_the_cut_week(self):
        data = january()
        _, result = self.solved(data)
        february = following_month(data, result, "2027-02-01", "2027-02-28")
        february["assignments"] = [{"employeeId": "p0", "date": "2027-02-01", "kind": "WORK",
                                    "shiftId": "day", "locked": True}]
        self.assertEqual(solve(february)["status"], "INFEASIBLE")

    def test_rest_stays_unavailable_when_the_next_day_cannot_complete_the_pair(self):
        published_work = january()
        published_work["employees"][0]["planningFuture"] = [
            {"employeeId": "p0", "date": "2027-02-01", "kind": "WORK", "shiftId": "day"}]
        second_rest = january()
        second_rest["employees"][0]["planningFuture"] = [{"employeeId": "p0", "date": "2027-02-04", "kind": "OFF"}]
        open_holiday = january()
        open_holiday["policy"]["holidayDates"] = ["2027-02-01"]
        dismissed = january()
        dismissed["employees"][0]["activeUntil"] = "2027-01-31"
        closed_day = january()
        closed_day["policy"]["closedDates"] = ["2027-02-03"]
        for data in (published_work, second_rest, open_holiday, dismissed, closed_day):
            self.assertEqual(solve(data)["status"], "INFEASIBLE")


if __name__ == "__main__":
    unittest.main()
