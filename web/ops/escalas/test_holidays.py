"""Operational holidays are closure states, never fictitious work or ordinary rests."""
import copy
import time
import unittest
from unittest.mock import patch
import runtime_settings
import shift_rules
import solver
from hints import balanced_rest_hints, closed_holiday_dates, paid_holiday_dates
from test_solver import fixture


def holiday_data(day="2026-12-25", start="2026-12-21", closed=True, hours=42):
    data = fixture(hours, start_date=start)
    data["simulation"] = True
    data["generationMode"] = "DAYS_AND_HOURS"
    data["policy"]["holidayDates"] = [day]
    data["policy"]["authorizedHolidayDates"] = [day]
    data["policy"]["closedDates"] = [day] if closed else []
    data["policy"]["paidHolidayDates"] = [day] if closed else []
    return data


class HolidayTests(unittest.TestCase):
    def models(self):
        return (solver,)

    def feasible(self, module, data):
        with patch.object(runtime_settings, "MAX_SECONDS", 2):
            result = module.solve(data)
        self.assertIn(result["status"], ("FEASIBLE", "OPTIMAL"), result)
        return result["assignments"]

    def test_individual_approval_allows_five_workdays_without_opening_christmas(self):
        data = holiday_data()
        data["assignments"] = [
            {"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
             "locked": True, "holidayRestApproved": True},
            *[{"employeeId": "p0", "date": f"2026-12-{day}", "kind": "WORK",
               "shiftId": data["shifts"][0]["id"], "locked": True} for day in (21, 22, 23, 24, 26)],
        ]
        entries = self.feasible(solver, data)
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 5)
        self.assertEqual(next(a for a in entries if a["date"] == "2026-12-25")["kind"], "HOLIDAY")
        del data["assignments"][0]["holidayRestApproved"]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_approved_holiday_always_consumes_one_rest_without_locked_workdays(self):
        data = holiday_data()
        data["assignments"] = [{"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        before = copy.deepcopy(data)
        entries = self.feasible(solver, data)
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 5)
        self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 1)
        self.assertEqual(next(a for a in entries if a["date"] == "2026-12-25"),
                         {"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY", "locked": True})
        self.assertEqual(data, before)

    def test_approved_holiday_cannot_be_ignored_to_keep_two_protected_rests(self):
        data = holiday_data()
        data["assignments"] = [
            {"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
             "locked": True, "holidayRestApproved": True},
            *[{"employeeId": "p0", "date": f"2026-12-{day}", "kind": "OFF", "locked": True}
              for day in (22, 27)],
        ]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")
        del data["assignments"][0]["holidayRestApproved"]
        entries = self.feasible(solver, data)
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 4)
        self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 2)

    def test_three_approved_holidays_conflict_instead_of_capping_their_count(self):
        data = holiday_data()
        days = ["2026-12-21", "2026-12-23", "2026-12-25"]
        data["policy"].update(holidayDates=days, closedDates=days, paidHolidayDates=[days[-1]])
        data["assignments"] = [{"employeeId": "p0", "date": day, "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True} for day in days]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_approved_holiday_completes_a_required_consecutive_rest_pair(self):
        data = holiday_data()
        data["employees"][0]["offPattern"] = "CONSECUTIVE"
        data["assignments"] = [
            {"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
             "locked": True, "holidayRestApproved": True},
            {"employeeId": "p0", "date": "2026-12-24", "kind": "OFF", "locked": True},
        ]
        entries = self.feasible(solver, data)
        self.assertEqual([a["date"] for a in entries if a["kind"] == "OFF"], ["2026-12-24"])
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 5)

    def test_approved_holiday_does_not_waive_full_weekly_hours(self):
        data = holiday_data()
        data["shifts"] = fixture(42, shift_hours=40)["shifts"]
        data["assignments"] = [{"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_fixed_weekend_ignores_an_approved_weekday_holiday(self):
        """The weekend is already rest: Friday stays closed and Saturday approval keeps working."""
        for day, start, work in (("2026-12-25", "2026-12-21", 4), ("2027-12-25", "2027-12-20", 5)):
            with self.subTest(day=day):
                data = holiday_data(day, start, hours=40)
                data["policy"]["planningProfile"] = "FIXED_WEEKEND_ENTRY_ONLY"
                data["assignments"] = [{"employeeId": "p0", "date": day, "kind": "HOLIDAY",
                                        "locked": True, "holidayRestApproved": True}]
                entries = self.feasible(solver, data)
                self.assertEqual(sum(a["kind"] == "WORK" for a in entries), work)
                self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 6 - work)

    def test_fixed_weekend_ignores_a_published_weekday_approval_at_the_month_boundary(self):
        data = self.january_crossing_week(())
        data["policy"]["planningProfile"] = "FIXED_WEEKEND_ENTRY_ONLY"
        person = data["employees"][0]
        for entry in person["planningHistory"]:
            if entry["date"] == "2026-12-27":
                entry.pop("shiftId"); entry["kind"] = "OFF"
            if entry["date"] == "2026-12-31":
                entry.pop("shiftId"); entry.update(kind="HOLIDAY", holidayRestApproved=True)
        entries = self.feasible(solver, data)
        self.assertEqual(self.kinds(entries, "2027-01-01", "2027-01-02"), ["HOLIDAY", "OFF"])

    def test_approval_on_official_sunday_does_not_count_the_same_rest_twice(self):
        data = holiday_data("2023-01-01", "2022-12-26")
        data["assignments"] = [{"employeeId": "p0", "date": "2023-01-01", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        entries = self.feasible(solver, data)
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 5)
        self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 1)

    def test_fixed_weekend_counts_approved_sunday_when_another_day_is_closed(self):
        data = holiday_data("2023-01-01", "2022-12-26")
        data["policy"]["planningProfile"] = "FIXED_WEEKEND_ENTRY_ONLY"
        data["policy"]["closedDates"].append("2022-12-27")
        data["assignments"] = [{"employeeId": "p0", "date": "2023-01-01", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")
        del data["assignments"][0]["holidayRestApproved"]
        self.feasible(solver, data)

    def test_balanced_hint_keeps_the_approved_rest_in_its_weekly_mask(self):
        data = holiday_data()
        data["assignments"] = [{"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        dates = solver.days_between(data["startDate"], data["endDate"])
        baseline = {(a["employeeId"], a["date"]): a for a in data["assignments"]}
        choices = {("p0", day): {"day": 1} for day in dates}
        metrics = {s["id"]: solver.shift_metrics(s) for s in data["shifts"]}
        proposals = balanced_rest_hints(data["employees"], dates, {"p0": dates}, baseline, choices,
            metrics, {**data["policy"], "_simulation": True}, shift_rules.instant, shift_rules.sunday_limit)
        self.assertIn("p0", proposals)
        self.assertEqual(sum(a["kind"] == "WORK" for a in proposals["p0"].values()), 5)
        self.assertEqual(sum(a["kind"] == "OFF" for a in proposals["p0"].values()), 1)

    def test_open_sunday_holiday_can_be_a_regular_rest_even_under_cct(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data("2026-11-15", "2026-11-09", closed=False)
                data["policy"]["normativeProfile"] = "SINDECOMU_SUPERMARKETS_2026_2027"
                data["assignments"] = [{"employeeId": "p0", "date": "2026-11-15", "kind": "OFF", "locked": True}]
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == "2026-11-15")["kind"], "OFF")

    def test_open_weekday_holiday_still_forbids_an_ordinary_rest(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data("2026-11-20", "2026-11-16", closed=False)
                data["assignments"] = [{"employeeId": "p0", "date": "2026-11-20", "kind": "OFF", "locked": True}]
                self.assertEqual(module.solve(data)["status"], "INFEASIBLE")

    def test_christmas_is_a_separate_holiday_with_four_workdays_and_two_rests(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data(); before = copy.deepcopy(data)
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == "2026-12-25")["kind"], "HOLIDAY")
                self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 4)
                self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 2)
                self.assertFalse(any(a["kind"] == "ABSENCE" for a in entries))
                shifts = {s["id"]: s for s in data["shifts"]}
                self.assertEqual(sum(solver.shift_metrics(shifts[a["shiftId"]])[0] for a in entries if a["kind"] == "WORK"), 2016)
                self.assertEqual(data, before)

    def test_additional_closures_do_not_consume_ordinary_rest_or_credit_work(self):
        for day in ("2026-11-20", "2026-11-22"):
            for untimed in (False, True):
                with self.subTest(day=day, untimed=untimed):
                    data = holiday_data(day, "2026-11-16")
                    data["policy"].update(paidHolidayDates=[], authorizedHolidayDates=[])
                    if untimed:
                        data["employees"][0].update(scheduleMode="UNTIMED", shiftIds=[])
                    before = copy.deepcopy(data)
                    entries = self.feasible(solver, data)
                    self.assertEqual(next(a for a in entries if a["date"] == day),
                                     {"employeeId": "p0", "date": day, "kind": "HOLIDAY"})
                    self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 2)
                    self.assertEqual(sum(a["kind"] == ("DUTY" if untimed else "WORK") for a in entries), 4)
                    self.assertEqual(data, before)

    def test_additional_closure_keeps_actual_absence_but_rejects_locked_work(self):
        day = "2026-11-20"
        data = holiday_data(day, "2026-11-16")
        data["policy"].update(paidHolidayDates=[], authorizedHolidayDates=[])
        absent = {"employeeId": "p0", "date": day, "kind": "ABSENCE", "locked": True}
        data["assignments"] = [absent]
        self.assertIn(absent, self.feasible(solver, data))
        data["assignments"] = [{**absent, "kind": "WORK", "shiftId": "day"}]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_additional_closure_does_not_generate_estimated_shortage_or_ignore_confirmed_demand(self):
        day = "2026-11-20"
        data = holiday_data(day, "2026-11-16")
        data["policy"].update(paidHolidayDates=[], authorizedHolidayDates=[])
        demand = {"sector": "Reposição", "date": day, "start": 480, "end": 720, "minimum": 1}
        data["demands"] = [{**demand, "estimated": True}]
        self.assertEqual(solver._coverage(solver.cp_model.CpModel(), data, [], {}, {}, time.monotonic()), [])
        data["demands"] = [demand]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_additional_sunday_rest_already_saved_is_unchanged_in_hours_only(self):
        start, closed = "2026-11-16", "2026-11-22"
        data = holiday_data(closed, start)
        data.update(generationMode="HOURS_ONLY")
        data["policy"].update(paidHolidayDates=[], authorizedHolidayDates=[])
        for day in solver.days_between(start, closed):
            kind = "OFF" if day in (start, closed) else "WORK"
            entry = {"employeeId": "p0", "date": day, "kind": kind, "locked": day == closed}
            if kind == "WORK":
                entry["shiftId"] = "day"
            data["assignments"].append(entry)
        self.assertIn(data["assignments"][-1], self.feasible(solver, data))

    def test_history_sunday_holiday_only_completes_rest_pair_on_official_dates(self):
        for start, end, expected in (("2026-06-01", "2026-06-06", False),
                                     ("2023-01-02", "2023-01-07", True)):
            with self.subTest(start=start):
                data = fixture(42, start_date=start)
                data.update(simulation=True, generationMode="DAYS_AND_HOURS")
                person = data["employees"][0]
                person.update(offPattern="CONSECUTIVE", activeUntil=end)
                person["history"][-1]["kind"] = "HOLIDAY"
                for day in solver.days_between(start, end):
                    entry = {"employeeId": "p0", "date": day, "kind": "OFF" if day == start else "WORK",
                             "locked": True}
                    if day != start:
                        entry["shiftId"] = "day"
                    data["assignments"].append(entry)
                if expected:
                    self.assertEqual(self.feasible(solver, data), data["assignments"])
                else:
                    self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_december_holiday_neighbors_keep_work_and_move_unlocked_rest(self):
        for start, holiday, protected_days in (
            ('2026-12-21', '2026-12-25', ('2026-12-24', '2026-12-26')),
            ('2026-12-28', '2027-01-01', ('2026-12-31',)),
        ):
            with self.subTest(holiday=holiday):
                data = holiday_data(holiday, start)
                data['assignments'] = [{'employeeId': 'p0', 'date': day, 'kind': 'OFF'} for day in protected_days]
                entries = self.feasible(solver, data)
                self.assertTrue(all(entry['kind'] == 'WORK' for entry in entries if entry['date'] in protected_days))
                self.assertEqual(sum(entry['kind'] == 'OFF' for entry in entries), 2)

    def test_december_holiday_neighbor_keeps_protected_rest(self):
        for protection in ('locked', 'fixed', 'closed'):
            with self.subTest(protection=protection):
                data = holiday_data()
                day = {'employeeId': 'p0', 'date': '2026-12-24', 'kind': 'OFF'}
                if protection == 'locked':
                    data['assignments'] = [{**day, 'locked': True}]
                elif protection == 'fixed':
                    data['employees'][0]['fixedOffDays'] = [3]
                else:
                    data['policy']['closedDates'].append(day['date'])
                entries = self.feasible(solver, data)
                self.assertEqual(next(a['kind'] for a in entries if a['date'] == day['date']), 'OFF')

    def test_closed_sunday_counts_as_one_of_the_two_regular_rests(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data("2023-01-01", "2022-12-26")
                entries = self.feasible(module, data)
                self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 5)
                self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 1)
                self.assertEqual(next(a for a in entries if a["date"] == "2023-01-01")["kind"], "HOLIDAY")

    def test_real_absence_on_closed_holiday_is_preserved(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data()
                absent = {"employeeId": "p0", "date": "2026-12-25", "kind": "ABSENCE", "locked": True}
                data["assignments"] = [absent]
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == absent["date"]), absent)
                self.assertLessEqual(sum(a["kind"] == "WORK" for a in entries), 5)

    def test_locked_work_or_ordinary_rest_on_closed_holiday_reports_conflict(self):
        for module in self.models():
            for kind in ("WORK", "OFF"):
                with self.subTest(model=module.__name__, kind=kind):
                    data = holiday_data()
                    item = {"employeeId": "p0", "date": "2026-12-25", "kind": kind, "locked": True}
                    if kind == "WORK":
                        item["shiftId"] = "day"
                    data["assignments"] = [item]
                    self.assertEqual(module.solve(data)["status"], "INFEASIBLE")

    def test_locked_holiday_is_retained_without_creating_presence(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data()
                item = {"employeeId": "p0", "date": "2026-12-25", "kind": "HOLIDAY", "locked": True}
                data["assignments"] = [item]
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == item["date"]), item)

    def test_closed_holiday_cannot_satisfy_positive_mandatory_staffing(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data()
                data["demands"] = [{"sector": "Reposição", "date": "2026-12-25", "start": 480, "end": 720, "minimum": 1}]
                self.assertEqual(module.solve(data)["status"], "INFEASIBLE")
                data["demands"][0].update(estimated=True, minimum=0)
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == "2026-12-25")["kind"], "HOLIDAY")

    def test_untimed_people_also_have_a_holiday_not_a_duty_or_ordinary_rest(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data(); data["employees"][0].update(scheduleMode="UNTIMED", shiftIds=[])
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == "2026-12-25")["kind"], "HOLIDAY")
                self.assertEqual(sum(a["kind"] == "DUTY" for a in entries), 4)

    def test_fixed_imported_clock_is_preserved_through_the_holiday_week(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data(); later = copy.deepcopy(data["shifts"][0]); later["id"] = "later"
                for segment in later["segments"]:
                    segment["start"] += 60; segment["end"] += 60
                data["shifts"].append(later)
                data["employees"][0].update(shiftIds=["later", "day"], fixedImportedShiftId="day")
                entries = self.feasible(module, data)
                self.assertTrue(all(a["shiftId"] == "day" for a in entries if a["kind"] == "WORK"))

    def test_sunday_closure_can_complete_a_consecutive_rest_pair(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data("2023-01-01", "2022-12-26")
                data["employees"][0]["offPattern"] = "CONSECUTIVE"
                entries = self.feasible(module, data)
                self.assertEqual(next(a for a in entries if a["date"] == "2022-12-31")["kind"], "OFF")
                self.assertEqual(next(a for a in entries if a["date"] == "2023-01-01")["kind"], "HOLIDAY")

    def test_weekday_closure_does_not_join_separated_regular_rests(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data()
                # Python/calendar contract: Monday=0, Thursday=3, Saturday=5.
                data["employees"][0].update(offPattern="CONSECUTIVE", offMode="FIXED", fixedOffDays=[3, 5])
                self.assertEqual(module.solve(data)["status"], "INFEASIBLE")

    def test_estimated_closed_holiday_has_no_shortage_objective_even_in_a_stale_input(self):
        for module in self.models():
            with self.subTest(model=module.__name__):
                data = holiday_data()
                data["demands"] = [{"date": "2026-12-25", "sector": "Reposição", "start": 480, "end": 720, "minimum": 2, "estimated": True}]
                result = module._coverage(module.cp_model.CpModel(), data, [], {}, {}, time.monotonic())
                self.assertEqual(result, [])

    def test_mixed_week_with_a_closed_weekday_never_compensates_to_five_workdays(self):
        data = holiday_data()
        data["mixed42Sectors"] = ["Reposição"]
        data["shifts"][0]["segments"][-1]["end"] = 1020
        data["shifts"].append({"id": "long", "name": "Nove horas", "segments": [
            {"start": 480, "end": 750, "kind": "WORK"}, {"start": 750, "end": 930, "kind": "BREAK"},
            {"start": 930, "end": 1200, "kind": "WORK"}]})
        data["employees"][0]["shiftIds"].append("long")
        entries = self.feasible(solver, data)
        self.assertEqual(sum(a["kind"] == "WORK" for a in entries), 4)
        self.assertLessEqual(sum(a.get("shiftId") == "long" for a in entries), 2)
        self.assertEqual(sum(a["kind"] == "OFF" for a in entries), 2)

    def test_invalid_or_unclosed_dates_do_not_become_paid_holidays(self):
        policy = {"paidHolidayDates": ["2026-02-30", "2026-12-25", "2026-11-20"],
                  "closedDates": ["2026-02-30", "2026-12-25"], "holidayDates": ["2026-02-30", "2026-12-25", "2026-11-20"]}
        self.assertEqual(paid_holiday_dates(policy), {"2026-12-25"})

    def test_operational_holidays_exclude_ordinary_closures_and_unclosed_holidays(self):
        policy = {"paidHolidayDates": ["2026-12-25", "2026-11-20"],
                  "closedDates": ["2026-02-30", "2026-11-20", "2026-12-24", "2026-12-25"],
                  "holidayDates": ["2026-02-30", "2026-11-20", "2026-12-25", "2027-01-01"]}
        self.assertEqual(closed_holiday_dates(policy), {"2026-11-20", "2026-12-25"})
        self.assertEqual(paid_holiday_dates(policy), {"2026-12-25"})
        policy["paidHolidayDates"] = []
        self.assertEqual(closed_holiday_dates(policy), {"2026-11-20"})
        self.assertEqual(paid_holiday_dates(policy), set())

    def january_crossing_week(self, published_rests):
        """Sunday week 27/12/2026 to 02/01/2027, published up to 31/12."""
        data = holiday_data("2027-01-01", "2027-01-01")
        data.update(endDate="2027-01-31", planningWeekStartsOn="SUNDAY")
        person = data["employees"][0]
        published = [{"employeeId": "p0", "date": f"2026-12-{day}", "locked": True,
                      **({"kind": "OFF"} if day in published_rests else {"kind": "WORK", "shiftId": "day"})}
                     for day in range(27, 32)]
        person["planningHistory"] = published
        person["history"] = [a for a in person["history"] if a["date"] < "2026-12-27"] + published
        data["assignments"] = [{"employeeId": "p0", "date": "2027-01-01", "kind": "HOLIDAY",
                                "locked": True, "holidayRestApproved": True}]
        return data

    def kinds(self, entries, *days):
        by_date = {a["date"]: a["kind"] for a in entries}
        return [by_date[day] for day in days]

    def test_approved_holiday_is_an_extra_rest_in_a_week_that_crosses_months(self):
        entries = self.feasible(solver, self.january_crossing_week((27, 28)))
        self.assertEqual(self.kinds(entries, "2027-01-01", "2027-01-02"), ["HOLIDAY", "WORK"])

    def test_extra_approved_rest_may_stay_alone_for_consecutive_rests(self):
        data = self.january_crossing_week((27, 28))
        data["employees"][0]["offPattern"] = "CONSECUTIVE"
        # The published February rest only lets the last Sunday of the month have its pair.
        data["employees"][0]["planningFuture"] = [{"employeeId": "p0", "date": "2027-02-01", "kind": "OFF"}]
        entries = self.feasible(solver, data)
        self.assertEqual(self.kinds(entries, "2027-01-01", "2027-01-02"), ["HOLIDAY", "WORK"])

    def test_extra_approved_rest_also_accepts_a_protected_rest_beside_it(self):
        data = self.january_crossing_week((27,))
        data["assignments"].append({"employeeId": "p0", "date": "2027-01-02", "kind": "OFF", "locked": True})
        entries = self.feasible(solver, data)
        self.assertEqual(self.kinds(entries, "2027-01-01", "2027-01-02"), ["HOLIDAY", "OFF"])

    def test_extra_rest_is_never_granted_without_an_approval_or_beyond_it(self):
        unapproved = self.january_crossing_week((27, 28))
        del unapproved["assignments"][0]["holidayRestApproved"]
        unapproved["assignments"].append({"employeeId": "p0", "date": "2027-01-02", "kind": "OFF", "locked": True})
        excess = self.january_crossing_week((27, 28))
        excess["assignments"].append({"employeeId": "p0", "date": "2027-01-02", "kind": "OFF", "locked": True})
        for data in (self.january_crossing_week((27, 28, 29)), unapproved, excess):
            self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")

    def test_holiday_weeks_skip_the_ordinary_five_day_hint(self):
        data = holiday_data()
        self.assertEqual(balanced_rest_hints([], [], {}, {}, {}, {}, data["policy"], None, None), {})


if __name__ == "__main__":
    unittest.main()
