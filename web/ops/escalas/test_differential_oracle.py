"""The differential's own oracle has to explain every roster it refuses."""
import unittest

from differential_cases import run_seed


class OracleTests(unittest.TestCase):
    def test_a_weekly_load_with_no_shift_on_offer_is_still_named(self):
        # Seed 1709: a one-day week whose manual clock is not admissible, so the exact load
        # is a rule without variables, false by itself.
        rosters = run_seed(1709, real_solve_seconds=0, mutations=10, solutions=2)["rosters"]
        self.assertTrue(rosters)
        self.assertFalse(any(roster["accepted"] for roster in rosters))
        self.assertTrue(any("SEMANA_CARGA_EXATA" in roster["rules"] for roster in rosters))


if __name__ == "__main__":
    unittest.main()
