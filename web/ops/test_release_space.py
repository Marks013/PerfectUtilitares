import importlib.util
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location(
    "release_space", Path(__file__).with_name("perfectutilitares-release-space.py"),
)
space = importlib.util.module_from_spec(spec)
spec.loader.exec_module(space)


class ReleaseSpaceTest(unittest.TestCase):
    def setUp(self):
        for name, value in {"O_PATH": 1, "O_DIRECTORY": 2, "ST_RDONLY": 4}.items():
            mocker = patch.object(space.os, name, value, create=True)
            mocker.start()
            self.addCleanup(mocker.stop)
        for name, options in {
            "open": {"side_effect": [101, 102]},
            "fstat": {"side_effect": [SimpleNamespace(st_dev=15), SimpleNamespace(st_dev=16)]},
            "fstatvfs": {"create": True},
            "close": {},
        }.items():
            mocker = patch.object(space.os, name, **options)
            setattr(self, name, mocker.start())
            self.addCleanup(mocker.stop)

    @staticmethod
    def counts(available, *, fragment_size=1, blocks=250 * space.GIB, **overrides):
        assert available % fragment_size == blocks % fragment_size == 0
        return SimpleNamespace(**{
            "f_flag": 0,
            "f_frsize": fragment_size,
            "f_blocks": blocks // fragment_size,
            "f_bfree": available // fragment_size,
            "f_bavail": available // fragment_size,
            **overrides,
        })

    @staticmethod
    def invoke(reserve="12", targets=("--filesystem", "/", "15", "--filesystem", "/tmp", "16")):
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                result = space.main(["--reserve-gib", reserve, *targets])
            except SystemExit as error:
                result = error.code
        return result, stdout.getvalue(), stderr.getvalue()

    def test_exact_floor_passes_even_with_projected_occupancy_above_eighty_percent(self):
        capacity = self.counts(42 * space.GIB, fragment_size=4096)
        self.fstatvfs.side_effect = [capacity, capacity]
        result, stdout, stderr = self.invoke()
        self.assertEqual(result, 0)
        self.assertEqual(stderr, "")
        self.assertEqual(stdout.count("STORAGE_CAPACITY_OK"), 2)
        self.assertIn("projected_occupancy_info=88.00%", stdout)
        self.assertIn("projected_available=32212254720 B (30.00 GiB)", stdout)
        self.assertEqual(self.fstatvfs.call_args_list, [call(101), call(102)])
        self.assertEqual(self.close.call_args_list, [call(101), call(102)])

    def test_one_byte_short_on_second_filesystem_fails_even_if_free_includes_reserved_blocks(self):
        self.fstatvfs.side_effect = [
            self.counts(100 * space.GIB),
            self.counts(42 * space.GIB - 1, f_bfree=60 * space.GIB),
        ]
        result, stdout, stderr = self.invoke()
        self.assertEqual(result, 1)
        self.assertIn("STORAGE_CAPACITY_OK path='/' device=15", stdout)
        self.assertIn("STORAGE_CAPACITY_LOW path='/tmp' device=16", stderr)
        self.assertIn("minimum_available=45097156608 B (42.00 GiB)", stderr)
        self.assertIn("missing=1 B (0.00 GiB)", stderr)

    def test_very_large_counters_use_integer_arithmetic_for_the_decision(self):
        self.fstatvfs.side_effect = [
            self.counts(30 * space.GIB, blocks=2**64 - 1),
            self.counts(30 * space.GIB - 1, blocks=2**64 - 1),
        ]
        result, stdout, stderr = self.invoke("0")
        self.assertEqual(result, 1)
        self.assertIn("projected_occupancy_info=100.00%", stdout)
        self.assertIn("missing=1 B", stderr)

    def test_wrong_device_and_missing_directory_fail_closed(self):
        self.open.side_effect = [101, FileNotFoundError("directory missing")]
        self.fstat.side_effect = [SimpleNamespace(st_dev=21)]
        result, stdout, stderr = self.invoke()
        self.assertEqual(result, 1)
        self.assertEqual(stdout, "")
        self.assertIn("path='/' expected_device=15", stderr)
        self.assertIn("unexpected device 21, expected 15", stderr)
        self.assertIn("path='/tmp' expected_device=16", stderr)
        self.assertIn("directory missing", stderr)
        self.assertIn("minimum_available=45097156608 B", stderr)
        self.fstatvfs.assert_not_called()
        self.close.assert_called_once_with(101)

    def test_read_only_filesystem_and_invalid_counters_fail_closed(self):
        self.fstatvfs.side_effect = [
            self.counts(100 * space.GIB, f_flag=space.os.ST_RDONLY),
            self.counts(100 * space.GIB, f_frsize=0),
        ]
        result, _, stderr = self.invoke()
        self.assertEqual(result, 1)
        self.assertIn("device 15 is read-only", stderr)
        self.assertIn("device 16 returned invalid filesystem counters", stderr)

    def test_statvfs_error_fails_closed_and_closes_open_directories(self):
        self.fstatvfs.side_effect = [OSError("measurement failed"), self.counts(100 * space.GIB)]
        result, stdout, stderr = self.invoke()
        self.assertEqual(result, 1)
        self.assertIn("measurement failed", stderr)
        self.assertIn("STORAGE_CAPACITY_OK path='/tmp'", stdout)
        self.assertEqual(self.close.call_args_list, [call(101), call(102)])

    def test_invalid_arguments_are_rejected_before_disk_access(self):
        targets = ("--filesystem", "/", "15", "--filesystem", "/tmp", "16")
        for reserve, paths in [
            ("-1", targets),
            ("0.5", targets),
            (str(space.MAX_RESERVE_GIB + 1), targets),
            ("0", ("--filesystem", "/", "15")),
            ("0", (*targets, "--filesystem", "/tmp/.", "16")),
            ("0", (*targets, "--filesystem", "/tmp/../var", "16")),
            ("0", (*targets, "--filesystem", "relative-path", "16")),
            ("0", (*targets, "--filesystem", "/var", "-3")),
        ]:
            with self.subTest(reserve=reserve, paths=paths):
                result, _, _ = self.invoke(reserve, paths)
                self.assertEqual(result, 2)
        self.open.assert_not_called()


if __name__ == "__main__":
    unittest.main()
