import unittest

from rest_configuration import branch_closes_on_sunday


class BranchProfileTest(unittest.TestCase):
    def test_saved_scenarios_without_profile_keep_the_code_02_rule(self):
        self.assertTrue(branch_closes_on_sunday({'branchCode': '02'}))
        self.assertTrue(branch_closes_on_sunday({'branchCode': '2'}))
        self.assertFalse(branch_closes_on_sunday({'branchCode': '08'}))

    def test_stamped_profile_wins_over_the_code(self):
        self.assertFalse(branch_closes_on_sunday(
            {'branchCode': '02', 'branchProfile': {'municipality': 'UMUARAMA', 'closesOnSunday': False}}))
        self.assertTrue(branch_closes_on_sunday(
            {'branchCode': '08', 'branchProfile': {'municipality': 'ICARAIMA', 'closesOnSunday': True}}))


if __name__ == '__main__':
    unittest.main()
