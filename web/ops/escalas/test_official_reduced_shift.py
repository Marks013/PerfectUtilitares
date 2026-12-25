"""Official reduced FPRE136 clocks keep their marks, not an open 6h work-block cap."""
import copy
import unittest

from policy_reference import effective_weekly_minutes
from solver import days_between, solve
from test_solver import authorize_transition, fixture


def reduced_december(*, short_meal=True):
    data = fixture(42, start_date="2026-12-01")
    data.update(branchName="Matriz", endDate="2026-12-31", visibleMonth="2026-12",
                planningWeekStartsOn="SUNDAY", generationMode="REST_ONLY", simulation=True,
                scheduleWorkbookDates=days_between("2026-12-13", "2026-12-31"),
                scheduleWorkbookLegacyPrefixOmitted=True, storeClosingMinutes=1080, restRulesVersion=3)
    data["policy"].update(planningProfile="FIXED_WEEKEND_ENTRY_ONLY", allowShortMealSimulation=short_meal,
                          holidayDates=["2026-12-25"], closedDates=["2026-12-25"],
                          paidHolidayDates=["2026-12-25"])
    data["shifts"][0]["segments"] = [{"start": 480, "end": 840, "kind": "WORK"}]
    data["employees"][0].update(
        history=[], historyKnown=False, scheduleMode="TIMED",
        simulationDailyMinutes=360, fixedImportedShiftId="day",
        sourceSchedule={"report": "FPRE136", "code": "06", "description": "Reduzido",
                        "weekday": "08:00 - 14:00 / 00:00 - 00:00", "saturday": "00:00-00:00 / 00:00-00:00"})
    return data


class OfficialReducedShiftTests(unittest.TestCase):
    def test_real_schedule_keeps_confirmed_six_hours_and_full_shift_separate(self):
        data = reduced_december()
        data.update(simulation=False, generationMode="DAYS_AND_HOURS")
        authorize_transition(data)
        reduced = data["employees"][0]
        reduced["sourceSchedule"]["weekday"] = "08:00-11:00 / 11:15-14:15"
        data["shifts"][0]["segments"] = [
            {"start": 480, "end": 660, "kind": "WORK"},
            {"start": 660, "end": 675, "kind": "BREAK"},
            {"start": 675, "end": 855, "kind": "WORK"},
        ]
        data["shifts"].append({**copy.deepcopy(fixture(42)["shifts"][0]), "id": "full"})
        reduced["shiftIds"].append("full")
        full = {**reduced, "id": "p1", "registration": "001", "fixedImportedShiftId": "full"}
        full["sourceSchedule"] = {**reduced["sourceSchedule"], "weekday": "08:00-12:00 / 13:00-17:24"}
        data["employees"].append(full)
        saved_absence = {"employeeId": "p0", "date": "2026-12-28", "kind": "ABSENCE", "locked": True}
        data["assignments"] = [saved_absence]
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
        self.assertIn(saved_absence, result["assignments"])
        for person, shift in ((reduced, "day"), (full, "full")):
            worked = [day for day in result["assignments"] if day["kind"] == "WORK"
                      and day["employeeId"] == person["id"]]
            self.assertEqual({day["shiftId"] for day in worked}, {shift})
            self.assertFalse(any(day["date"] < "2026-12-13" for day in worked))
            self.assertEqual(sum("2026-12-13" <= day["date"] <= "2026-12-19" for day in worked), 5)

    def test_does_not_apply_real_reduced_cap_to_missing_or_untimed_clocks(self):
        for mode in ("MISSING", "UNTIMED"):
            with self.subTest(mode=mode):
                person = {"weeklyHours": 42, "simulationDailyMinutes": 360, "scheduleMode": mode}
                self.assertEqual(effective_weekly_minutes(person, "2026-12-19", confirmed_reduced=True), 2520)
                self.assertEqual(effective_weekly_minutes(person, "2026-12-19", True), 1800)

    def test_fixed_weekend_keeps_reduced_official_clock_without_inventing_history(self):
        for marks, start in (("08:00-14:00", 480), ("08:00 - 14:00 / 00:00 - 00:00", 480),
                             ("00:00-00:00 / 13:00-19:00", 780)):
            with self.subTest(marks=marks):
                data = reduced_december()
                data["employees"][0]["sourceSchedule"]["weekday"] = marks
                data["shifts"][0]["segments"][0].update(start=start, end=start + 360)
                data["storeClosingMinutes"] = 1140
                before = copy.deepcopy(data)
                result = solve(data)
                self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
                by_date = {entry["date"]: entry for entry in result["assignments"]}
                self.assertEqual(set(by_date), set(data["scheduleWorkbookDates"]))
                self.assertEqual(sum(item["kind"] == "WORK" for item in by_date.values()), 13)
                self.assertEqual(by_date["2026-12-13"]["kind"], "OFF")
                self.assertEqual(by_date["2026-12-25"]["kind"], "HOLIDAY")
                self.assertEqual({item["shiftId"] for item in by_date.values() if item["kind"] == "WORK"}, {"day"})
                self.assertEqual(data, before)

    def test_explicit_manual_alias_keeps_same_geometry_only(self):
        data = reduced_december()
        data["shifts"].append({**copy.deepcopy(data["shifts"][0]), "id": "saved-manual"})
        person = data["employees"][0]
        person["manualShiftByDate"] = {"2026-12-14": "saved-manual"}
        result = solve(data)
        self.assertIn(result["status"], ("OPTIMAL", "FEASIBLE"), result)
        self.assertEqual(next(day["shiftId"] for day in result["assignments"] if day["date"] == "2026-12-14"),
                         "saved-manual")
        data["shifts"][1]["segments"][0].update(start=540, end=900)
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_missing_or_nonmatching_provenance_does_not_exempt_a_six_hour_clock(self):
        for marks in (None, "09:00-15:00", "08:00-13:60", "18:00-24:00", "08:00-14:00 / 15:00-15:30"):
            with self.subTest(marks=marks):
                data = reduced_december()
                person = data["employees"][0]
                if marks is None:
                    person.pop("sourceSchedule")
                else:
                    person["sourceSchedule"]["weekday"] = marks
                self.assertEqual(solve(data)["status"], "INFEASIBLE")
        for condition in ("other-report", "no-fixed-id", "over-6-hours"):
            with self.subTest(condition=condition):
                data = reduced_december()
                person = data["employees"][0]
                if condition == "other-report":
                    person["sourceSchedule"]["report"] = "MANUAL"
                elif condition == "no-fixed-id":
                    person.pop("fixedImportedShiftId")
                else:
                    person["simulationDailyMinutes"] = 361
                    person["sourceSchedule"]["weekday"] = "08:00-14:01"
                    data["shifts"][0]["segments"][0]["end"] = 841
                self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_cached_permission_does_not_extend_to_another_person_on_same_shift(self):
        data = reduced_december()
        person = {**data["employees"][0], "id": "p1", "registration": "001"}
        person.pop("sourceSchedule")
        data["employees"].append(person)
        self.assertEqual(solve(data)["status"], "INFEASIBLE")

    def test_break_and_closing_limits_remain_in_force(self):
        data = reduced_december(short_meal=False)
        self.assertEqual(solve(data)["status"], "INFEASIBLE")
        data = reduced_december()
        data["storeClosingMinutes"] = 839
        self.assertEqual(solve(data)["status"], "INFEASIBLE")
