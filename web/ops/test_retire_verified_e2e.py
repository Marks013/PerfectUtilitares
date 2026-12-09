import importlib.util
import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("retire_verified_e2e", Path(__file__).with_name("retire-verified-e2e.py"))
cleanup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cleanup)

PERSISTENT = {"production": "a" * 64}
E2E = "perfectutilitares_e2e_general_run_" + "d" * 16 + "-solver"
TRANSIENT = {E2E: "b" * 64}
TARGETS = {cleanup.PREFIX + role: cid for role, (cid, _) in cleanup.CANDIDATES.items()}


def e2e_doc(**host_overrides):
    return {
        "Name": "/" + E2E,
        "Config": {"Labels": {"org.opencontainers.image.revision": "f" * 40}},
        "Mounts": [],
        "HostConfig": {"Privileged": False, "RestartPolicy": {"Name": "no"},
                       "PortBindings": {}, "NetworkMode": "bridge", "AutoRemove": True,
                       **host_overrides},
    }


class RetirementTest(unittest.TestCase):
    def setUp(self):
        for name, mock in {
            "PERSISTENT_NAMES": set(PERSISTENT),
            "inspect": unittest.mock.Mock(return_value=e2e_doc()),
            "verify_checkout": unittest.mock.Mock(),
            "verify_targets": unittest.mock.Mock(),
            "verified": unittest.mock.Mock(),
            "free_bytes": unittest.mock.Mock(side_effect=[100, 125]),
        }.items():
            mocker = patch.object(cleanup, name, mock)
            mocker.start()
            self.addCleanup(mocker.stop)

    def invoke(self, mode, inventories, commands=None):
        output = io.StringIO()
        with (redirect_stdout(output),
              patch.object(cleanup, "inventory", side_effect=inventories),
              patch.object(cleanup, "command", side_effect=commands) as command):
            result = cleanup.run(mode)
        return result, json.loads(output.getvalue()), [item.args for item in command.call_args_list]

    def test_transient_exit_is_allowed_but_no_unrelated_container_is_modified(self):
        code, report, writes = self.invoke("--apply", [
            TARGETS, PERSISTENT | TRANSIENT, TARGETS, {},
            {cleanup.PREFIX + "solver": cleanup.CANDIDATES["solver"][0]},
            {}, PERSISTENT,
        ])
        self.assertEqual(code, 0)
        self.assertEqual(report["protected_preserved"], 1)
        self.assertEqual(report["proven_transient_ended"], 1)
        self.assertEqual(report["observed_root_free_bytes_delta"], 25)
        self.assertEqual(report["removed_or_absent"], 3)
        self.assertEqual(report["stop_completed"], 2)
        self.assertEqual(report["remove_completed"], 2)
        self.assertTrue(all(command[-1] in TARGETS.values() for command in writes))

    def test_persistent_service_replaced_by_same_name_fails_with_disk_measurement(self):
        code, report, _ = self.invoke("--apply", [
            TARGETS, PERSISTENT, {}, {}, {}, {}, {"production": "e" * 64},
        ])
        self.assertEqual(code, 1)
        self.assertEqual(report["persistent_missing"], ["production"])
        self.assertEqual(report["stage"], "postcheck:persistent")
        self.assertEqual(report["observed_root_free_bytes_delta"], 25)

    def test_unknown_or_privileged_helper_is_protected(self):
        cleanup.inspect.return_value = e2e_doc(Privileged=True)
        persistent, transient = cleanup.protected_inventory(PERSISTENT | TRANSIENT)
        self.assertEqual(persistent, PERSISTENT | TRANSIENT)
        self.assertEqual(transient, {})

    def test_partial_failure_reports_stage_and_records_actual_disk_delta(self):
        code, report, _ = self.invoke("--apply", [
            TARGETS, PERSISTENT, TARGETS, {cleanup.PREFIX + "solver": cleanup.CANDIDATES["solver"][0]},
        ], ["", subprocess.TimeoutExpired("docker", 20)])
        self.assertEqual(code, 1)
        self.assertEqual(report["stage"], "stop:office")
        self.assertEqual(report["remove_completed"], 1)
        self.assertEqual(report["removed_or_absent"], 2)
        self.assertEqual(report["observed_root_free_bytes_delta"], 25)

    def test_read_only_reconciliation_does_not_invent_historical_measurement(self):
        code, report, writes = self.invoke("--reconcile", [PERSISTENT] * 4)
        self.assertEqual(code, 0)
        self.assertEqual(report["absent_at_start"], 3)
        self.assertEqual(report["removed_or_absent"], 3)
        self.assertIsNone(report["observed_root_free_bytes_delta"])
        self.assertEqual(writes, [])
        cleanup.verify_checkout.assert_not_called()
        cleanup.free_bytes.assert_not_called()

    def test_reconciliation_refuses_target_name_reuse_and_never_writes(self):
        current = PERSISTENT | {cleanup.PREFIX + "office": "c" * 64}
        code, report, writes = self.invoke("--reconcile", [current, PERSISTENT])
        self.assertEqual(code, 1)
        self.assertEqual(report["absent_at_start"], 2)
        self.assertEqual(writes, [])

    def test_apply_refuses_already_removed_targets_and_never_writes(self):
        code, report, writes = self.invoke("--apply", [PERSISTENT] * 2)
        self.assertEqual(code, 1)
        self.assertEqual(report["stage"], "preflight")
        self.assertEqual(writes, [])
        cleanup.free_bytes.assert_not_called()

    def test_failure_to_measure_does_not_turn_success_green(self):
        cleanup.free_bytes.side_effect = [100, OSError("cannot stat filesystem")]
        code, report, _ = self.invoke("--apply", [TARGETS, PERSISTENT, {}, {}, {}, {}, PERSISTENT])
        self.assertEqual(code, 1)
        self.assertEqual(report["stage"], "postcheck:measurement")
        self.assertEqual(report["disk_measurement"], "unavailable")
        self.assertIsNone(report["observed_root_free_bytes_delta"])


if __name__ == "__main__":
    unittest.main()
