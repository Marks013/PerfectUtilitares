"""Training marks still consume work/rest capacity, but never supply the origin's staffing."""
import copy
import time
import unittest
from unittest.mock import patch

from ortools.sat.python import cp_model

import solver
from coverage_service_protection import SERVICE_CONFLICT, add_service_protection
from model_input import ModelInputError, validate_model_input
from test_solver import fixture, make_untimed, weekly_totals


DAY = "2026-11-04"
TOMORROW = "2026-11-05"
P0 = {"employeeId": "p0", "date": DAY}
FIELD = "_trainingCoverageExclusions"
SECTOR = "Reposição"
ROLE = "Repositor"


def input_with_training():
    data = fixture(40)
    data["assignments"] = [{**P0, "kind": "WORK", "shiftId": "day", "locked": True}]
    data[FIELD] = [dict(P0)]
    return data


def demand(day=DAY, start=480, end=540, **fields):
    return {"date": day, "sector": SECTOR, "role": ROLE, "start": start, "end": end, "minimum": 1, **fields}


class TrainingCoverageTests(unittest.TestCase):
    def test_invalid_references_are_rejected_by_boundary_and_direct_solve(self):
        for change, reason in (
            ({FIELD: None}, "EXPECTED_ARRAY"),
            ({FIELD: [{**P0, "registration": "private"}]}, "INVALID_FIELDS"),
            ({FIELD: [{**P0, "employeeId": "private-person"}]}, "UNKNOWN_REFERENCE"),
            ({FIELD: [{**P0, "date": "2026-11-01"}]}, "OUTSIDE_HORIZON"),
            ({FIELD: [P0, P0]}, "DUPLICATE_REFERENCE"),
            ({"assignments": [], "_initialAssignments": input_with_training()["assignments"]}, "LOCKED_WORK_REQUIRED"),
            ({"assignments": [{**P0, "kind": "WORK", "shiftId": "day", "locked": False}]}, "LOCKED_WORK_REQUIRED"),
            ({"assignments": [{**P0, "kind": "OFF", "locked": True}]}, "LOCKED_WORK_REQUIRED"),
            ({"assignments": input_with_training()["assignments"] * 2}, "DUPLICATE_ASSIGNMENT"),
        ):
            for validate in (validate_model_input, solver.solve):
                with self.subTest(reason=reason, validator=validate.__name__):
                    data = {**input_with_training(), **change}
                    with self.assertRaises(ModelInputError) as captured:
                        validate(data)
                    fields = captured.exception.fields
                    self.assertTrue(fields[0]["path"].startswith(FIELD))
                    self.assertEqual(fields[0]["reason"], reason)
                    self.assertNotIn("private", str(fields))

    def test_work_stays_locked_and_in_the_weekly_hours_but_cannot_meet_mandatory_demand(self):
        data = input_with_training()
        validate_model_input(data)
        before = copy.deepcopy(data)
        result = solver.solve(data)
        self.assertIn(result["status"], ("FEASIBLE", "OPTIMAL"), result)
        self.assertIn(data["assignments"][0], result["assignments"])
        self.assertEqual(weekly_totals(data, result), {"2026-11-02": 2400})
        self.assertEqual(data, before)

        data["demands"] = [demand()]
        result = solver.solve(data)
        self.assertEqual(result["status"], "INFEASIBLE", result)
        self.assertEqual(result["rejectionStage"], "COVERAGE_CHECK")
        self.assertEqual(result["assignments"], [])
        data.pop(FIELD)
        self.assertIn(solver.solve(data)["status"], ("FEASIBLE", "OPTIMAL"))

    def test_a_training_sunday_still_counts_for_the_individual_rest_limit(self):
        data = fixture(40, start_date="2026-12-07")
        person = data["employees"][0]
        person.update(sex="F", maxConsecutiveSundays=1, sundayRestRule="PROTECTIVE")
        person["history"][-1].update(kind="WORK", shiftId="day")
        data[FIELD] = [{"employeeId": "p0", "date": "2026-12-13"}]
        data["assignments"] = [{**data[FIELD][0], "kind": "WORK", "shiftId": "day", "locked": True}]
        self.assertEqual(solver.solve(data)["status"], "INFEASIBLE")
        person["history"][-1].update(kind="OFF")
        person["history"][-1].pop("shiftId")
        self.assertIn(solver.solve(data)["status"], ("FEASIBLE", "OPTIMAL"))

    def test_no_midnight_spill_into_hard_soft_or_saved_presence_bands(self):
        data = input_with_training()
        night = {"id": "day", "segments": [{"start": 1320, "end": 1560, "kind": "WORK"}]}
        data["shifts"] = [night]
        shifts = {"day": night}
        band = demand(TOMORROW, 0, 60)
        for excluded in (False, True):
            for scope in ("HARD", "ESTIMATED", "PROTECTED", "SERVICE_DAY", "SERVICE_ROLE"):
                with self.subTest(excluded=excluded, scope=scope):
                    data[FIELD] = [P0] if excluded else []
                    data["demands"] = [{**band, "estimated": scope == "ESTIMATED"}]
                    data["_coverageProtection"] = [band]
                    data["_coverageServiceProtection"] = {
                        "days": [{"date": TOMORROW, "sector": SECTOR}] if scope == "SERVICE_DAY" else [],
                        "bands": [{"scope": "HORIZON", "sector": SECTOR, "role": ROLE,
                                   "start": 0, "end": 60, "minimum": 1}] if scope == "SERVICE_ROLE" else [],
                    }
                    model = cp_model.CpModel()
                    variable = model.new_bool_var("training")
                    model.add(variable == 1)
                    choices = {("p0", DAY): {"day": variable}}
                    if scope.startswith("SERVICE"):
                        result = add_service_protection(
                            model, data, data["employees"], solver.days_between(data["startDate"], data["endDate"]),
                            choices, shifts, time.monotonic() + 2)
                        if excluded:
                            self.assertIn(SERVICE_CONFLICT, result)
                        else:
                            self.assertIs(result, True)
                        continue
                    terms = solver._coverage(model, data, data["employees"], choices, shifts, time.monotonic(), scope)
                    if scope == "ESTIMATED":
                        model.minimize(sum(terms))
                        engine = cp_model.CpSolver()
                        self.assertEqual(engine.solve(model), cp_model.OPTIMAL)
                        self.assertEqual(engine.objective_value, 60 if excluded else 0)
                    elif excluded:
                        self.assertIsInstance(terms, str)
                    else:
                        self.assertEqual(cp_model.CpSolver().solve(model), cp_model.OPTIMAL)

    def test_untimed_training_is_work_but_not_leadership_coverage(self):
        data = input_with_training()
        person = data["employees"][0]
        make_untimed(person)
        person["leadership"] = {"role": "SECTOR", "source": "MANUAL", "sectors": [SECTOR]}
        data["assignments"] = [{**P0, "kind": "DUTY", "locked": True}]
        data["movementPriorities"] = [{"sector": SECTOR, "startDate": DAY, "endDate": DAY, "level": "HIGH"}]
        validate_model_input(data)
        for excluded in (True, False):
            with self.subTest(excluded=excluded):
                data[FIELD] = [P0] if excluded else []
                result = solver.solve(data)
                self.assertIn(result["status"], ("FEASIBLE", "OPTIMAL"), result)
                self.assertIn(data["assignments"][0], result["assignments"])
                count = result["optimization"]["leadership"]["criticalSectorDaysWithoutLeader"]
                self.assertEqual(count, int(excluded))

    def test_advisory_retry_keeps_training_exclusions_and_uses_them_in_the_real_solver(self):
        data = input_with_training()
        data["demands"] = [demand()]
        data.update(_restPairTarget=20, _coverageComparison={"sectors": [], "bands": []},
                    _coverageServiceProtection={"days": [], "bands": []})
        engine = solver._solve
        used = []

        def fail_elective_then_solve(payload, control, started):
            used.append(payload)
            if "_restPairTarget" in payload:
                return {"status": "INFEASIBLE", "rejectionStage": "COVERAGE_CHECK"}
            return engine(payload, control, started)

        with patch("solver._solve", side_effect=fail_elective_then_solve):
            result = solver.solve(data)
        self.assertEqual(len(used), 2)
        self.assertEqual(used[1][FIELD], [P0])
        self.assertTrue(result["coverageReferenceAdvisory"])
        self.assertEqual(result["status"], "INFEASIBLE", result)
        self.assertEqual(result["rejectionStage"], "COVERAGE_CHECK")

    def test_fail_closed_if_a_feasible_engine_result_loses_the_training_mark(self):
        data = input_with_training()
        training = data["assignments"][0]
        baseline = solver.solve(data)
        data.update(generationMode="HOURS_ONLY", assignments=baseline["assignments"])
        self.assertIn(training, solver.solve(data)["assignments"])
        for assignments in ([], [{**training, "locked": False}], [training, training]):
            with patch("solver._solve", return_value={"status": "FEASIBLE", "assignments": assignments}):
                result = solver.solve(data)
            self.assertEqual(result["status"], "INFEASIBLE")
            self.assertEqual(result["rejectionStage"], "INPUT_CHECK")
            self.assertEqual(result["assignments"], [])
