"""Focused safety tests for the host's retired-release maintenance step."""

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch


def load_script(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


cleaner = load_script("retired_cleanup", "perfectutilitares-retired-release-cleanup.py")
installer = load_script("retired_cleanup_installer", "install-retired-release-cleanup.py")
REVISION = "a" * 40
OTHER_REVISION = "b" * 40
IMAGE_ID = "sha256:" + "1" * 64
MANAGED_RECOVERY = Path("/usr/local/libexec/perfectutilitares-release-retention/recovery.py")
TAG = f"web-pdf-worker-e2e:{REVISION}"


def summary(text):
    prefix = "retired-release-cleanup: summary "
    return json.loads(next(line[len(prefix):] for line in text.splitlines() if line.startswith(prefix)))


class CleanerTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(dir=os.environ.get("PERFECTUTILITARES_TEST_TMP"))
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name).resolve()
        self.base = self.root / "releases"
        self.run = self.base / "failed-quality"
        self.source = self.run / "source"
        self.git_dir = self.source / ".git"
        self.git_dir.mkdir(parents=True)
        if os.name == "posix":
            self.source.chmod(0o755)
            self.git_dir.chmod(0o755)
        self.status = self.run / "quality.exit"
        self.status.write_text("1\n", encoding="ascii")
        self.now = time.time() + cleaner.MIN_AGE + 60
        self.cache = self.source / "storage" / "trivy-cache"
        self.database = self.cache / "db"
        self.database.mkdir(parents=True)
        self.node = self.source / "web" / "node_modules"
        self.node.mkdir(parents=True)
        (self.node.parent / "package-lock.json").write_text("{}", encoding="ascii")
        (self.node / ".package-lock.json").write_text("{}", encoding="ascii")
        git_identity = patch.object(cleaner, "repository_revision", return_value=REVISION)
        self.addCleanup(git_identity.stop)
        git_identity.start()
        self.tracked = {
            "storage/trivy-cache": "",
            "web/node_modules": "web/package-lock.json\x00",
        }
        tracked_files = patch.object(
            cleaner, "git", side_effect=lambda _source, *args: "".join(self.tracked.get(path, "") for path in args[args.index("--") + 1:])
        )
        self.addCleanup(tracked_files.stop)
        self.git = tracked_files.start()
        # The host running the tests may have the retention policy installed.
        self.retention_installed = False
        is_file = Path.is_file
        policy = patch.object(
            Path, "is_file", autospec=True,
            side_effect=lambda path: self.retention_installed if path == MANAGED_RECOVERY else is_file(path),
        )
        self.addCleanup(policy.stop)
        policy.start()

    def releases(self, now=None):
        return cleaner.discover_releases(self.base, self.now if now is None else now)

    def image_inventory(self, **kwargs):
        kwargs.setdefault("images", [cleaner.Image(IMAGE_ID, REVISION, (TAG,))])
        return cleaner.Inventory(**kwargs)

    def planned_paths(self, inventory=None):
        return cleaner.plan_paths(self.releases(), inventory or cleaner.Inventory())

    def next_e2e_dev(self, name=".next-e2e-general-mxdu5nb2-fb20de20f1a965b2"):
        dev = self.source / "web" / name / "dev"
        dev.mkdir(parents=True)
        (dev / "build-manifest.json").write_text('{"pages": {}}', encoding="ascii")
        return dev

    def test_old_completed_failure_selects_only_regenerable_files_and_exact_test_tag(self):
        (self.source / "storage" / "uploads").mkdir()
        (self.run / "quality.log").write_text("synthetic", encoding="ascii")
        self.assertEqual(set(self.planned_paths()), {self.database, self.node})
        self.assertEqual(
            cleaner.plan_images(self.releases(), self.image_inventory()), [(TAG, IMAGE_ID)]
        )

    def test_operational_dependencies_require_lockfiles_in_retired_unreferenced_releases(self):
        migrator = self.source / "web/ops/migrator/node_modules"
        worker = self.source / "web/ops/pdf-worker/node_modules"
        unrelated = self.source / "web/ops/other/node_modules"
        for node in (migrator, worker, unrelated):
            node.mkdir(parents=True)
            (node.parent / "package-lock.json").write_text("{}", encoding="ascii")
            (node / ".package-lock.json").write_text("{}", encoding="ascii")
            key = node.relative_to(self.source).as_posix()
            lock = (node.parent / "package-lock.json").relative_to(self.source).as_posix()
            self.tracked[key] = f"{lock}\0"
        (worker / ".package-lock.json").unlink()

        self.assertEqual(set(self.planned_paths()), {self.database, self.node, migrator})
        self.assertEqual(self.planned_paths(self.image_inventory(paths={worker})), [])
        (worker / ".package-lock.json").write_text("{}", encoding="ascii")
        self.git.reset_mock()
        self.assertEqual(set(self.planned_paths()), {self.database, self.node, migrator, worker})
        self.git.assert_called_once_with(
            self.source, "ls-files", "-z", "--", "storage/trivy-cache",
            "web/package-lock.json", "web/node_modules",
            "web/ops/migrator/package-lock.json", "web/ops/migrator/node_modules",
            "web/ops/pdf-worker/package-lock.json", "web/ops/pdf-worker/node_modules",
        )

        self.tracked["web/ops/pdf-worker/node_modules"] += "web/ops/pdf-worker/node_modules/kept\0"
        self.assertEqual(set(self.planned_paths()), {self.database, self.node, migrator})

    def test_batches_paths_without_permitting_tracked_caches_or_duplicate_lock_entries(self):
        self.tracked["storage/trivy-cache"] = "storage/trivy-cache/db/tracked\0"
        self.tracked["web/node_modules"] *= 2
        self.assertEqual(self.planned_paths(), [])

    def test_old_e2e_compilations_are_eligible_without_the_diagnostic_files(self):
        dev = self.next_e2e_dev()
        output = {dev / name for name in ("build", "cache", "node_modules", "server", "static", "types")}
        for path in output:
            path.mkdir()
            (path / "generated.js").write_text("// generated", encoding="ascii")
        nominal = self.next_e2e_dev(".next-e2e-nominal-mxdu5nb2-fb20de20f1a965b2")
        (nominal / "server").mkdir()
        for relative in ("logs", "artifacts", "unrecognized"):
            (dev / relative).mkdir()
        for name in ("trace", "trace-build", "routes-manifest.json"):
            (dev / name).write_text("diagnostic", encoding="ascii")
        (dev.parent / "trace").write_text("diagnostic", encoding="ascii")

        self.assertEqual(set(self.planned_paths()), {self.database, self.node, nominal / "server"} | output)
        self.assertEqual(self.planned_paths(self.image_inventory(mounts={dev / "build"})), [])

    def test_tracked_next_e2e_compilation_is_preserved_independently(self):
        dev = self.next_e2e_dev()
        server = dev / "server"
        cache = dev / "cache"
        server.mkdir()
        cache.mkdir()
        key = server.relative_to(self.source).as_posix()
        self.tracked[key] = f"{key}/tracked.js\0"

        self.assertEqual(set(self.planned_paths()), {self.database, self.node, cache})

    def test_fresh_receipt_reclaims_only_completed_test_build_parts(self):
        dev = self.next_e2e_dev()
        disposable = dev / "node_modules"
        disposable.mkdir()
        trace = dev / "trace"
        trace.write_text("preserve diagnostic evidence", encoding="ascii")
        latest = time.time()
        (self.git_dir / "release-quality.json").write_text(json.dumps({
            "version": 1, "status": "PASSED", "completedAt": int(latest * 1000),
            "snapshot": {"revision": REVISION},
        }), encoding="ascii")
        now = time.time() + 1
        result = cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now)
        self.assertEqual(result, [disposable])
        for reference in (self.source, self.source / "web", self.run, disposable):
            with self.subTest(reference=reference):
                inventory = cleaner.Inventory(paths={reference})
                self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), inventory, now), [])
        self.assertTrue(self.node.is_dir())
        self.assertTrue(trace.is_file())
        artifact = disposable.relative_to(self.source).as_posix()
        self.tracked[artifact] = artifact + "/unexpected-source.js\0"
        self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now), [])

    def test_expired_run_does_not_bypass_compilation_rules_for_nested_dependencies(self):
        disposable = self.next_e2e_dev() / "node_modules"
        disposable.mkdir()
        now = time.time() + 1
        with patch.object(cleaner, "plan_paths", return_value=[self.node, disposable]):
            self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now), [self.node])

    @unittest.skipUnless(sys.platform == "linux", "Linux flock required")
    def test_completed_cleanup_requires_the_exact_available_quality_lock(self):
        import fcntl

        with cleaner.hold_quality_lock(self.run) as held:
            self.assertFalse(held)
        marker = self.run / "quality.lock"
        with marker.open("x+") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            with cleaner.hold_quality_lock(self.run) as held:
                self.assertFalse(held)
            fcntl.flock(stream, fcntl.LOCK_UN)
            with cleaner.hold_quality_lock(self.run) as held:
                self.assertTrue(held)
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker.unlink()
        marker.symlink_to(self.status)
        with self.assertRaises(OSError):
            with cleaner.hold_quality_lock(self.run):
                self.fail("a symbolic link cannot become the quality lock")

    def test_finished_rebuild_excludes_newer_test_artifacts_and_live_mounts(self):
        self.status.unlink()
        dev = self.next_e2e_dev()
        cache = dev / "cache"
        cache.mkdir()
        marker = self.run / "build.exit"
        marker.write_text("0\n", encoding="ascii")
        now = time.time() + 2
        self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now), [cache])
        inventory = cleaner.Inventory(mounts={dev})
        self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), inventory, now), [])
        os.utime(dev / "build-manifest.json", (now, now))
        self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now), [])

    def test_failed_rebuild_or_receipt_from_other_revision_cannot_trigger_cleanup(self):
        self.status.unlink()
        dev = self.next_e2e_dev()
        (dev / "cache").mkdir()
        (self.run / "build.exit").write_text("1\n", encoding="ascii")
        (self.git_dir / "release-quality.json").write_text(json.dumps({
            "version": 1, "status": "PASSED", "completedAt": int(time.time() * 1000),
            "snapshot": {"revision": "f" * 40},
        }), encoding="ascii")
        now = time.time() + 1
        self.assertEqual(cleaner.plan_completed_artifacts(self.releases(now), cleaner.Inventory(), now), [])

    def test_completed_mode_does_not_scan_images_or_delete_shared_scanner_cache(self):
        with (
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner.time, "time", return_value=self.now),
            patch.object(cleaner, "collect_inventory", return_value=self.image_inventory()) as inventory,
            patch.object(cleaner, "plan_images") as images,
        ):
            self.assertEqual(cleaner.snapshot(self.base, completed_only=True), ([self.node], [], None))
        inventory.assert_called_once_with(self.base, set(), confirm_tags=False)
        images.assert_not_called()

    def test_next_e2e_ignores_unknown_roots_and_invalid_output_layouts(self):
        for name in (".next", ".next-e2e-custom-mxdu5nb2-fb20de20f1a965b2", ".next-e2e-nominal-mxdu5nb2-invalid"):
            dev = self.next_e2e_dev(name)
            (dev / "server").mkdir()
        flat = self.source / "web" / ".next-e2e-general-mxdu5nb2-0000000000000000"
        (flat / "server").mkdir(parents=True)
        (flat / "build-manifest.json").write_text('{"pages": {}}', encoding="ascii")
        invalid = self.next_e2e_dev(".next-e2e-nominal-mxdu5nb2-1111111111111111")
        (invalid / "server").mkdir()
        (invalid / "build-manifest.json").unlink()
        (invalid / "build-manifest.json").mkdir()
        unknown = self.next_e2e_dev()
        (unknown / "logs").mkdir()
        (unknown / "build").write_text("unexpected layout", encoding="ascii")

        self.assertEqual(set(self.planned_paths()), {self.database, self.node})

    def test_invalid_git_path_listing_refuses_checkout_inventory(self):
        for response in ("web/package-lock.json", "outside-expected-paths\0"):
            with self.subTest(response=response):
                self.tracked["web/node_modules"] = response
                with self.assertRaises(cleaner.UnsafeInventory):
                    self.planned_paths()

    def test_path_recheck_skips_docker_when_checkout_becomes_ineligible(self):
        self.status.unlink()
        with (
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner, "collect_inventory") as inventory,
        ):
            self.assertEqual(cleaner.snapshot(self.base, target_run=self.run), ([], [], None))
        inventory.assert_not_called()

    def test_eligible_path_recheck_honors_fresh_protection_without_planning_images(self):
        with (
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner.time, "time", return_value=self.now),
            patch.object(cleaner, "collect_inventory", return_value=self.image_inventory(
                revisions={REVISION},
            )) as inventory,
            patch.object(cleaner, "plan_images") as images,
        ):
            self.assertEqual(cleaner.snapshot(self.base, target_run=self.run), ([], [], None))
        inventory.assert_called_once_with(self.base, set())
        images.assert_not_called()

    def test_installed_retention_policy_keeps_every_e2e_image(self):
        inventory = self.image_inventory()
        with (
            patch.object(cleaner, "collect_inventory", return_value=inventory) as collected,
            patch.object(cleaner, "plan_images") as images,
            patch.object(cleaner, "confirm_tag_list"),
            patch.object(cleaner.sys, "platform", "test"),
            patch.object(cleaner.time, "time", return_value=self.now),
        ):
            paths, planned, activity = cleaner.snapshot(self.base, retained=cleaner.Counter(), skip_images=True)
        self.assertEqual((planned, activity), ([], None))
        self.assertIn(self.node, paths)
        self.assertEqual(collected.call_args.args[1], set())
        images.assert_not_called()

    def test_main_skips_images_only_when_retention_policy_is_installed(self):
        for installed in (False, True):
            with self.subTest(installed=installed):
                self.retention_installed = installed
                with (
                    patch.object(cleaner, "require_lock"),
                    patch.object(cleaner, "snapshot", return_value=([], [], None)) as snapshot,
                    contextlib.redirect_stdout(io.StringIO()) as output,
                ):
                    self.assertEqual(cleaner.main(["--dry-run", "--lock-file", "unused", "--lock-fd", "9"]), 0)
                self.assertEqual(snapshot.call_args.kwargs["skip_images"], installed)
                self.assertEqual(summary(output.getvalue())["status"], "preview")

    def test_quality_result_files_are_not_active_validation(self):
        for name in ("quality.log", "quality.exit", "quality.lock", "quality.json", "run-quality.final.log"):
            with self.subTest(name=name):
                self.assertIsNone(cleaner.VETO.search(f"/usr/bin/tail -f /releases/run/{name}"))
        for command in ("npm run quality", "npm run quality:code", "node run-quality.mjs", "bash quality.sh"):
            with self.subTest(command=command):
                self.assertEqual(cleaner.VETO.search(command).lastgroup, "validation")

    def test_recent_or_missing_result_protects_entire_run(self):
        self.assertEqual(cleaner.plan_paths(self.releases(time.time()), cleaner.Inventory()), [])
        self.status.unlink()
        self.assertEqual(self.planned_paths(), [])
        self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [])

    def test_terminal_deploy_marker_protects_an_otherwise_eligible_release(self):
        self.assertEqual(set(self.planned_paths()), {self.database, self.node})
        self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [(TAG, IMAGE_ID)])

        marker = self.run / "deploy.exit"
        for exit_code in (0, 1):
            with self.subTest(exit_code=exit_code):
                marker.write_text(f"{exit_code}\n", encoding="ascii")
                self.assertEqual(self.planned_paths(), [])
                self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [])

    def test_fresh_receipt_protects_entire_run(self):
        (self.git_dir / "release-quality.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "status": "PASSED",
                    "completedAt": int((self.now - 60) * 1000),
                    "snapshot": {"revision": REVISION},
                }
            ),
            encoding="ascii",
        )
        self.assertEqual(self.planned_paths(), [])
        self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [])

    def test_active_process_or_mount_protects_paths_and_images(self):
        for references in (
            {"blocking_activity": "validation"},
            {"paths": {self.source / "web" / "quality.log"}},
            {"mounts": {self.database}},
        ):
            with self.subTest(references=references):
                inventory = self.image_inventory(**references)
                self.assertEqual(self.planned_paths(inventory), [])
                self.assertEqual(cleaner.plan_images(self.releases(), inventory), [])

    def test_rollbacks_protect_the_run_and_referenced_image(self):
        manifest = self.base / "deploy-app.previous-images.jsonl"
        manifest.write_text(json.dumps({"image": IMAGE_ID}) + "\n", encoding="ascii")
        inventory = self.image_inventory()
        cleaner.collect_rollbacks(self.base, inventory)
        self.assertIn(IMAGE_ID, inventory.image_ids)
        self.assertEqual(self.planned_paths(inventory), [])
        self.assertEqual(cleaner.plan_images(self.releases(), inventory), [])

    def test_nested_rollback_protects_owning_release_and_cross_release_image(self):
        owner = self.base / "historical-release"
        deployment = owner / "deploy-com-comprovante.fixture"
        deployment.mkdir(parents=True)
        (deployment / "deploy-app.previous-images.jsonl").write_text(
            json.dumps({"reference": TAG}) + "\n", encoding="ascii"
        )
        # A manual recheck can filter Docker inspection to just the target tag.
        inventory = self.image_inventory(images=[], image_tags={TAG: IMAGE_ID})
        cleaner.collect_rollbacks(self.base, inventory)
        self.assertIn(owner, inventory.paths)
        self.assertIn(IMAGE_ID, inventory.image_ids)
        self.assertIn(REVISION, inventory.revisions)
        self.assertEqual(self.planned_paths(inventory), [])

    def test_unqualified_rollback_manifest_protects_owner_and_references(self):
        self.assertEqual(set(self.planned_paths()), {self.database, self.node})
        compose = "/home/ubuntu/perfectutilitares-releases/previous/source/compose.yml"
        manifest = self.run / "deploy.previous-images.jsonl"
        manifest.write_text(json.dumps({"reference": TAG, "compose": [compose]}) + "\n", encoding="ascii")

        self.assertEqual(self.planned_paths(), [])
        inventory = self.image_inventory(images=[], image_tags={TAG: IMAGE_ID})
        cleaner.collect_rollbacks(self.base, inventory)
        self.assertIn(self.run, inventory.paths)
        self.assertIn(Path(compose), inventory.paths)
        self.assertIn(IMAGE_ID, inventory.image_ids)
        self.assertIn(REVISION, inventory.revisions)

    def test_rollback_discovery_does_not_enter_source_or_unrelated_directories(self):
        for directory in (self.source / "deploy-fixture", self.run / "notes" / "deploy-fixture"):
            directory.mkdir(parents=True)
            (directory / "previous-containers.txt").write_text("not a manifest\n", encoding="ascii")
        inventory = self.image_inventory()
        cleaner.collect_rollbacks(self.base, inventory)
        self.assertEqual(set(self.planned_paths(inventory)), {self.database, self.node})
        self.assertEqual(cleaner.plan_images(self.releases(), inventory), [(TAG, IMAGE_ID)])

    def test_legacy_rollback_preserves_captured_image_even_if_alias_has_moved(self):
        deployment = self.run / "deploy-com-comprovante.fixture"
        deployment.mkdir()
        service = "pdf-worker"
        moved_image = "sha256:" + "2" * 64
        alias = f"web-{service}:rollback-before-abcdef012345"
        previous = deployment / "previous-containers.txt"
        (deployment / "rollback-images.compose.yml").write_text(
            f"services:\n  {service}:\n    image: {alias}\n    pull_policy: never\n", encoding="ascii"
        )
        for prefix, images, expected in (
            ("/", [], {IMAGE_ID}),
            ("", [cleaner.Image(moved_image, REVISION, (TAG, alias))], {IMAGE_ID, moved_image}),
        ):
            with self.subTest(prefix=prefix, images=images):
                previous.write_text(
                    f"{prefix}web-{service}-1 {'c' * 64} {IMAGE_ID} {OTHER_REVISION}\n", encoding="ascii"
                )
                inventory = self.image_inventory(images=images)
                cleaner.collect_rollbacks(self.base, inventory)
                self.assertEqual(inventory.image_ids, expected)
                self.assertIn(OTHER_REVISION, inventory.revisions)
                self.assertEqual(self.planned_paths(inventory), [])
                self.assertEqual(cleaner.plan_images(self.releases(), inventory), [])

    def test_previous_containers_refuses_duplicate_name_and_unexpected_prefix(self):
        deployment = self.run / "deploy-com-comprovante.fixture"
        deployment.mkdir()
        previous = deployment / "previous-containers.txt"
        record = f"web-app-1 {'c' * 64} {IMAGE_ID} {OTHER_REVISION}\n"
        for content in (record + "/" + record, "//" + record):
            with self.subTest(content=content):
                previous.write_text(content, encoding="ascii")
                with self.assertRaisesRegex(cleaner.UnsafeInventory, "unsupported previous-containers"):
                    cleaner.collect_rollbacks(self.base, self.image_inventory())

    def test_legacy_rollback_refuses_unpaired_alias(self):
        deployment = self.run / "deploy-com-comprovante.fixture"
        deployment.mkdir()
        (deployment / "rollback-images.compose.yml").write_text(
            "services:\n  app:\n    image: web-app:rollback-before-abcdef0\n    pull_policy: never\n",
            encoding="ascii",
        )
        with self.assertRaisesRegex(cleaner.UnsafeInventory, "lacks a captured image ID"):
            cleaner.collect_rollbacks(self.base, self.image_inventory())

    def test_legacy_rollback_refuses_unsupported_metadata_without_logging_its_content(self):
        deployment = self.run / "deploy-com-comprovante.fixture"
        deployment.mkdir()
        compose = deployment / "rollback-images.compose.yml"
        compose.write_text(
            "services:\n  app:\n    image: ${PRIVATE_VALUE}\n    pull_policy: never\n", encoding="ascii"
        )
        with self.assertRaisesRegex(cleaner.UnsafeInventory, "^rollback Compose image reference was not recognized$"):
            cleaner.collect_rollbacks(self.base, self.image_inventory())
        previous = deployment / "previous-containers.txt"
        previous.write_text("unsupported data\n", encoding="ascii")
        with self.assertRaisesRegex(cleaner.UnsafeInventory, "^unsupported previous-containers rollback manifest$"):
            cleaner.collect_rollbacks(self.base, self.image_inventory())

    def test_rollback_refuses_a_symlinked_deploy_directory(self):
        other = self.root / "outside-releases"
        other.mkdir()
        try:
            (self.run / "deploy-linked").symlink_to(other, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"symlink unavailable: {error.strerror}")
        with self.assertRaisesRegex(cleaner.UnsafeInventory, "not canonical"):
            cleaner.collect_rollbacks(self.base, self.image_inventory())

    def test_image_referenced_by_container_is_not_selected(self):
        inventory = self.image_inventory(image_ids={IMAGE_ID})
        self.assertEqual(cleaner.plan_images(self.releases(), inventory), [])

    def test_image_with_alias_digest_or_revision_mismatch_is_not_selected(self):
        cases = (
            cleaner.Image(IMAGE_ID, REVISION, (TAG, "web-app:rollback")),
            cleaner.Image(IMAGE_ID, REVISION, (TAG,), (f"web-app@{IMAGE_ID}",)),
            cleaner.Image(IMAGE_ID, OTHER_REVISION, (TAG,)),
        )
        for image in cases:
            with self.subTest(image=image):
                inventory = self.image_inventory(images=[image])
                self.assertEqual(cleaner.plan_images(self.releases(), inventory), [])

    def test_success_does_not_mark_test_image_as_failed(self):
        self.status.write_text("0\n", encoding="ascii")
        self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [])

    def test_conflicting_success_keeps_image_of_same_revision(self):
        releases = self.releases() + [
            cleaner.Release(self.base / "passed-quality" / "source", REVISION, 0, True, True)
        ]
        self.assertEqual(cleaner.plan_images(releases, self.image_inventory()), [])

    def test_unknown_cache_contents_and_tracked_modules_are_not_deleted(self):
        (self.cache / "custom").mkdir()
        self.tracked["web/node_modules"] += "web/node_modules/kept\x00"
        self.assertEqual(self.planned_paths(), [])

    def test_cache_symlink_is_not_a_cleanup_target(self):
        outside = self.root / "valuable"
        outside.mkdir()
        link = self.cache / "fanal"
        try:
            link.symlink_to(outside, target_is_directory=True)
        except OSError as error:
            self.skipTest(f"Directory symlinks unavailable: {error}")
        self.assertEqual(self.planned_paths(), [self.node])
        self.assertTrue(outside.is_dir())

    def test_dry_run_reports_potential_targets_without_touching_them(self):
        out = io.StringIO()
        before = self.database.stat().st_ino
        with (
            patch.object(cleaner, "BASE", self.base),
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner, "collect_inventory", return_value=self.image_inventory()),
            patch.object(cleaner.time, "time", return_value=self.now),
            patch.object(cleaner, "available_root_bytes") as measure,
            patch.object(cleaner, "docker_e2e_tags", return_value={}) as tags,
            patch.object(cleaner, "run_command") as command,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(
                cleaner.main(["--dry-run", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]),
                0,
            )
            command.assert_not_called()
            measure.assert_not_called()
            tags.assert_called_once_with(None)
        self.assertIn(str(self.database), out.getvalue())
        self.assertIn(TAG, out.getvalue())
        self.assertEqual(self.database.stat().st_ino, before)
        self.assertTrue(self.node.is_dir())
        result = summary(out.getvalue())
        self.assertEqual((result["status"], result["planned_paths"], result["planned_images"]), ("preview", 2, 1))
        self.assertEqual(result["retained_by_reason"], {})
        self.assertFalse(any(key.startswith("root_free_") for key in result))

    def test_dry_run_explains_checkout_and_image_retention_in_aggregate(self):
        out = io.StringIO()
        releases = self.releases()
        protected = self.base / "protected-quality" / "source"
        protected.mkdir(parents=True)
        alias_id = "sha256:" + "2" * 64
        protected_id = "sha256:" + "3" * 64
        alias_tag = f"web-pdf-office-sandbox-e2e:{REVISION}"
        unrelated_id = "sha256:" + "4" * 64
        inventory = self.image_inventory(
            paths={self.database},
            image_ids={IMAGE_ID},
            image_tags={
                TAG: IMAGE_ID,
                f"web-escalas-solver-e2e:{REVISION}": IMAGE_ID,
                alias_tag: alias_id,
                f"web-escalas-solver-e2e:{OTHER_REVISION}": protected_id,
                f"web-pdf-worker-e2e:{'c' * 40}": unrelated_id,
            },
            images=[cleaner.Image(alias_id, REVISION, (alias_tag, "web-app:rollback"))],
        )
        releases += [
            cleaner.Release(protected, OTHER_REVISION, 0, False, True),
            cleaner.Release(protected, "d" * 40, None, False, True),
        ]
        with (
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner, "discover_releases", return_value=releases),
            patch.object(cleaner, "collect_inventory", return_value=inventory),
            patch.object(cleaner, "docker_e2e_tags") as tags,
            patch.object(cleaner, "run_command") as command,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--dry-run", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
            command.assert_not_called()
            tags.assert_not_called()
        result = summary(out.getvalue())
        self.assertEqual((result["planned_paths"], result["planned_images"]), (0, 0))
        self.assertEqual(result["retained_by_reason"], {
            "checkout_protected": 1,
            "checkout_referenced": 1,
            "image_alias_or_digest": 1,
            "image_protected_revision": 1,
            "image_referenced": 1,
        })
        self.assertNotIn(str(protected), out.getvalue())
        self.assertNotIn(IMAGE_ID, out.getvalue())
        self.assertNotIn("web-app:rollback", out.getvalue())

    def test_empty_full_plan_lists_tags_once_and_still_checks_container_ids(self):
        self.status.unlink()
        with (
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner, "collect_mounts"),
            patch.object(cleaner, "docker_ids", return_value=[]) as containers,
            patch.object(cleaner, "docker_e2e_tags", return_value={TAG: IMAGE_ID}) as tags,
        ):
            self.assertEqual(cleaner.snapshot(self.base), ([], [], None))
        self.assertEqual(containers.call_count, 2)
        tags.assert_called_once_with(None)

    def test_apply_defers_repeated_tag_changes_before_any_removal(self):
        other_id = "sha256:" + "2" * 64
        for only_paths in (True, False):
            with self.subTest(only_paths=only_paths):
                if only_paths:
                    tag = f"web-pdf-worker-e2e:{OTHER_REVISION}"
                    image_rows = []
                else:
                    self.tracked["storage/trivy-cache"] = "storage/trivy-cache/db/tracked\0"
                    self.tracked["web/node_modules"] += "web/node_modules/tracked\0"
                    tag = TAG
                    image_rows = [{"id": IMAGE_ID, "tags": [tag], "digests": [], "rev": REVISION}]
                out = io.StringIO()
                with (
                    patch.object(cleaner, "BASE", self.base),
                    patch.object(cleaner, "require_lock"),
                    patch.object(cleaner.time, "time", return_value=self.now),
                    patch.object(cleaner, "collect_processes"),
                    patch.object(cleaner, "collect_mounts"),
                    patch.object(cleaner, "docker_ids", return_value=[]),
                    patch.object(cleaner, "docker_e2e_tags", side_effect=[{tag: IMAGE_ID}, {tag: other_id}] * 2) as tags,
                    patch.object(cleaner, "inspected", side_effect=[[], image_rows] * 2),
                    patch.object(cleaner, "remove_tree") as remove,
                    patch.object(cleaner, "run_command") as command,
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(out),
                ):
                    self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
                self.assertEqual(tags.call_count, 4)
                remove.assert_not_called()
                command.assert_not_called()
                result = summary(out.getvalue())
                self.assertEqual((result["status"], result["reason"]), ("deferred", "docker_inventory_changed"))
                self.assertEqual(result["retained_by_reason"], {})

    def test_snapshot_retry_uses_only_fresh_plan_and_retention_counts(self):
        out = io.StringIO()
        counters = []

        def read_plan(_base, *, retained, skip_images):
            counters.append(retained)
            if len(counters) == 1:
                retained["stale"] = 1
                raise cleaner.DockerInventoryChanged("tag changed")
            retained["current"] = 2
            return [self.node], [], None

        with (
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "snapshot", side_effect=read_plan),
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--dry-run", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
        self.assertEqual(len(counters), 2)
        self.assertIsNot(counters[0], counters[1])
        self.assertEqual(summary(out.getvalue())["retained_by_reason"], {"current": 2})
        self.assertIn(str(self.node), out.getvalue())
        self.assertNotIn(str(self.database), out.getvalue())

    def test_apply_reports_taken_and_retained_targets_and_observed_space(self):
        out = io.StringIO()
        with (
            patch.object(cleaner, "BASE", self.base),
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "available_root_bytes", side_effect=[100, 250]),
            patch.object(cleaner, "live_process_blocker", return_value=None),
            patch.object(cleaner, "snapshot", side_effect=[
                ([self.database, self.node], [(TAG, IMAGE_ID)], False),
                ([self.database], [], False),
                ([], [], False),
                ([], [(TAG, IMAGE_ID)], False),
            ]),
            patch.object(cleaner, "remove_tree") as remove,
            patch.object(cleaner, "run_command") as command,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
        self.assertEqual(remove.call_args.args[0], self.database)
        command.assert_called_once_with("docker", "image", "rm", "--no-prune", IMAGE_ID, stage="Docker test image removal")
        result = summary(out.getvalue())
        self.assertEqual((result["removed_paths"], result["removed_images"], result["retained_on_recheck"]), (1, 1, 1))
        self.assertEqual(result["root_free_bytes_before"], 100)
        self.assertEqual(result["root_free_bytes_after"], 250)
        self.assertEqual(result["root_free_delta_bytes"], 150)

    def test_apply_reports_signed_loss_and_omits_unavailable_space_measurements(self):
        for readings, expected in (
            ([250, 100], {"root_free_bytes_before": 250, "root_free_bytes_after": 100, "root_free_delta_bytes": -150}),
            ([100, None], {"root_free_bytes_before": 100}),
            ([None], {}),
        ):
            with self.subTest(readings=readings), contextlib.redirect_stdout(io.StringIO()) as out:
                with (
                    patch.object(cleaner, "require_lock"),
                    patch.object(cleaner, "available_root_bytes", side_effect=readings) as measure,
                    patch.object(cleaner, "snapshot", return_value=([], [], None)),
                ):
                    self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
                    self.assertEqual(measure.call_count, len(readings))
                self.assertEqual({key: value for key, value in summary(out.getvalue()).items()
                                  if key.startswith("root_free_")}, expected)

    def test_dry_run_reports_blocking_activity_without_exposing_process_arguments(self):
        proc = self.root / "proc"
        pid = proc / str(os.getpid() + 1)
        pid.mkdir(parents=True)
        collect = cleaner.collect_processes
        cases = (
            ("/usr/bin/npm\0run\0quality", "validation"),
            ("/usr/bin/node\0/app/run-isolated-e2e.mjs", "validation"),
            ("/bin/bash\0/home/ubuntu/perfectutilitares-releases/active/qualify.sh", "validation"),
            ("/bin/bash\0/home/ubuntu/perfectutilitares-releases/active/qualify-stage.sh", "validation"),
            ("/usr/bin/docker\0compose\0build", "image_build"),
            ("/usr/bin/docker\0buildx\0bake", "image_build"),
            ("/usr/bin/buildctl\0build", "image_build"),
            ("/usr/local/bin/trivy\0image", "security_scan"),
        )
        for command, activity in cases:
            with self.subTest(activity=activity, command=command):
                (pid / "cmdline").write_bytes(f"{command}\0--example=private-argument\0".encode())
                out = io.StringIO()
                with (
                    patch.object(cleaner.sys, "platform", "linux"),
                    patch.object(cleaner, "require_lock"),
                    patch.object(cleaner, "collect_processes", side_effect=lambda inventory, **options:
                                 collect(inventory, proc, **options)),
                    patch.object(cleaner, "discover_releases") as discover,
                    patch.object(cleaner, "run_command") as run,
                    contextlib.redirect_stdout(out),
                ):
                    self.assertEqual(cleaner.main(["--dry-run", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
                    discover.assert_not_called()
                    run.assert_not_called()
                result = summary(out.getvalue())
                self.assertEqual((result["status"], result["reason"]), ("deferred", "active_work"))
                self.assertEqual(result["blocking_activity"], activity)
                self.assertEqual((result["removed_paths"], result["removed_images"]), (0, 0))
                self.assertNotIn("private-argument", out.getvalue())

    def test_similar_non_launcher_names_do_not_block_cleanup(self):
        for name in ("qualify.sh.disabled", "requalify.sh", "qualify-.sh", "qualify-directory/helper.sh"):
            with self.subTest(name=name):
                self.assertIsNone(cleaner.VETO.search(f"/bin/bash /example/{name} --dry-run"))

    def test_apply_defers_if_work_starts_after_the_recheck(self):
        out = io.StringIO()
        proc = self.root / "proc"
        pid = proc / str(os.getpid() + 1)
        pid.mkdir(parents=True)
        (pid / "cmdline").write_bytes(b"/bin/bash\0/home/ubuntu/perfectutilitares-releases/active/qualify.sh\0private-argument\0")
        collect = cleaner.collect_processes
        with (
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "available_root_bytes", return_value=None),
            patch.object(cleaner, "collect_processes", side_effect=lambda inventory, **options:
                         collect(inventory, proc, **options)),
            patch.object(cleaner, "snapshot", return_value=([], [(TAG, IMAGE_ID)], False)),
            patch.object(cleaner, "run_command") as command,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
            command.assert_not_called()
        result = summary(out.getvalue())
        self.assertEqual((result["status"], result["reason"], result["removed_images"]), ("deferred", "active_work", 0))
        self.assertEqual(result["blocking_activity"], "validation")
        self.assertNotIn("private-argument", out.getvalue())

    def test_process_arguments_protect_a_checkout_even_from_outside_it(self):
        proc = self.root / "proc"
        pid = proc / str(os.getpid() + 1)
        (pid / "fd").mkdir(parents=True)
        script = "/home/ubuntu/perfectutilitares-releases/finished/source/file.mjs"
        config = "/home/ubuntu/perfectutilitares-releases/another/source/config.json"
        (pid / "cmdline").write_bytes(f"/usr/bin/node\0{script}\0--config={config}\0".encode())
        with patch.object(cleaner.os, "readlink", side_effect=FileNotFoundError):
            inventory = cleaner.Inventory()
            cleaner.collect_processes(inventory, proc)
        self.assertIsNone(inventory.blocking_activity)
        self.assertIn(Path(script), inventory.paths)
        self.assertIn(Path(config), inventory.paths)

    def test_apply_retains_a_checkout_referenced_after_the_full_inventory(self):
        out = io.StringIO()
        with (
            patch.object(cleaner, "BASE", self.base),
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "available_root_bytes", return_value=None),
            patch.object(cleaner, "snapshot", return_value=([self.database], [], False)),
            patch.object(cleaner, "collect_processes", side_effect=lambda inventory, **_:
                         inventory.paths.add(self.source / "script.mjs")),
            patch.object(cleaner, "remove_tree") as remove,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
        remove.assert_not_called()
        result = summary(out.getvalue())
        self.assertEqual((result["status"], result["retained_on_recheck"], result["removed_paths"]), ("completed", 1, 0))

    @unittest.skipUnless(os.name == "posix", "POSIX permissions")
    def test_group_writable_clone_protects_paths_and_images(self):
        self.source.chmod(0o775)
        self.assertEqual(self.planned_paths(), [])
        self.assertEqual(cleaner.plan_images(self.releases(), self.image_inventory()), [])

    @unittest.skipUnless(sys.platform == "linux", "Linux directory descriptors")
    def test_isolation_refuses_to_delete_a_replacement_directory(self):
        original = self.database.stat()
        replacement = self.cache / "replacement"
        replacement.mkdir()
        (replacement / "keep").touch()
        rename = os.rename

        def substitute(source, target, *, src_dir_fd, dst_dir_fd):
            rename(self.database, self.cache / "original")
            rename(replacement, self.database)
            rename(source, target, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

        with patch.object(cleaner.os, "rename", side_effect=substitute):
            with self.assertRaisesRegex(cleaner.UnsafeInventory, "isolated cleanup requires inspection"):
                cleaner.remove_tree(self.database, original)
        self.assertTrue((self.cache / "original").is_dir())
        self.assertEqual(len(list(self.cache.glob(".retired-cleanup-*/artifact/keep"))), 1)

    def test_apply_defers_when_inventory_uses_the_whole_window(self):
        out = io.StringIO()
        with (
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "available_root_bytes", return_value=None),
            patch.object(cleaner, "snapshot", return_value=([], [(TAG, IMAGE_ID)], False)) as snapshot,
            patch.object(cleaner.time, "monotonic", side_effect=[0, cleaner.APPLY_WINDOW, cleaner.APPLY_WINDOW]),
            patch.object(cleaner, "run_command") as command,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
            snapshot.assert_called_once()
            command.assert_not_called()
        self.assertEqual(summary(out.getvalue())["reason"], "window_limit")

    def test_apply_does_not_retry_a_changed_inventory_after_the_window(self):
        out = io.StringIO()
        with (
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "available_root_bytes", return_value=None),
            patch.object(cleaner, "snapshot", side_effect=cleaner.DockerInventoryChanged) as snapshot,
            patch.object(cleaner.time, "monotonic", side_effect=[0, cleaner.APPLY_WINDOW, cleaner.APPLY_WINDOW]),
            patch.object(cleaner, "remove_tree") as remove,
            contextlib.redirect_stdout(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 0)
        snapshot.assert_called_once()
        remove.assert_not_called()
        self.assertEqual(summary(out.getvalue())["reason"], "window_limit")

    def test_apply_refuses_permanent_inspect_failure_without_retrying_snapshot(self):
        out = io.StringIO()
        container_id = "a" * 64
        with (
            patch.object(cleaner, "BASE", self.base),
            patch.object(cleaner, "require_lock"),
            patch.object(cleaner, "collect_processes"),
            patch.object(cleaner, "collect_mounts"),
            patch.object(cleaner, "docker_ids", return_value=[container_id]) as ids,
            patch.object(cleaner, "docker_e2e_tags", return_value={}),
            patch.object(cleaner, "inspected", side_effect=cleaner.CommandFailed("container inspect failed")) as inspect,
            patch.object(cleaner, "remove_tree") as remove,
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(out),
        ):
            self.assertEqual(cleaner.main(["--apply", "--lock-file", str(cleaner.LOCK), "--lock-fd", "9"]), 1)
        inspect.assert_called_once()
        self.assertEqual(ids.call_count, 2)
        remove.assert_not_called()
        result = summary(out.getvalue())
        self.assertEqual((result["status"], result["reason"]), ("refused", "container inspect failed"))


class DockerInventoryTests(unittest.TestCase):
    def test_container_inspect_failure_requires_a_changed_id_list_for_retry(self):
        container_id = "a" * 64
        for current, error_type in (([], cleaner.DockerInventoryChanged), ([container_id], cleaner.CommandFailed)):
            with (
                self.subTest(current=current),
                patch.object(cleaner, "docker_ids", side_effect=[[container_id], current]) as ids,
                patch.object(cleaner, "docker_e2e_tags", return_value={}),
                patch.object(cleaner, "inspected", side_effect=cleaner.CommandFailed("container inspect failed")),
            ):
                with self.assertRaises(error_type) as error:
                    cleaner.collect_docker(cleaner.Inventory())
                self.assertIs(type(error.exception), error_type)
                self.assertEqual(ids.call_count, 2)

    def test_inventory_inspects_only_test_images_of_the_selected_revision(self):
        other_id = "sha256:" + "2" * 64
        tags = {TAG: IMAGE_ID, f"web-pdf-worker-e2e:{OTHER_REVISION}": other_id}
        record = {"id": IMAGE_ID, "tags": [TAG], "digests": [], "rev": REVISION}
        inventory = cleaner.Inventory()
        with (
            patch.object(cleaner, "docker_e2e_tags", return_value=tags) as tag_list,
            patch.object(cleaner, "docker_ids", return_value=[]),
            patch.object(cleaner, "inspected", side_effect=[[], [record]]) as inspect,
        ):
            cleaner.collect_docker(inventory, {REVISION})
            self.assertEqual(inspect.call_args.args[:2], ("image", [IMAGE_ID]))
            self.assertEqual(tag_list.call_count, 2)
        self.assertEqual(inventory.images, [cleaner.Image(IMAGE_ID, REVISION, (TAG,))])

    def test_tag_list_never_promotes_a_non_test_image_or_ambiguous_id(self):
        other_id = "sha256:" + "2" * 64
        with patch.object(cleaner, "run_command", return_value=f"prod:main {other_id}\n{TAG} {IMAGE_ID}\n"):
            self.assertEqual(cleaner.docker_e2e_tags(), {TAG: IMAGE_ID})
        with patch.object(cleaner, "run_command", return_value=f"{TAG} {IMAGE_ID}\n{TAG} {other_id}\n"):
            with self.assertRaises(cleaner.UnsafeInventory):
                cleaner.docker_e2e_tags()

    def test_image_recheck_filters_by_the_exact_tag(self):
        other = f"web-pdf-worker-e2e:{OTHER_REVISION}"
        with patch.object(cleaner, "run_command", return_value=f"{other} {IMAGE_ID}\n{TAG} {IMAGE_ID}\n") as cmd:
            self.assertEqual(cleaner.docker_e2e_tags(TAG), {TAG: IMAGE_ID})
            self.assertIn(f"reference={TAG}", cmd.call_args.args)

    def test_command_errors_show_the_step_without_leaking_output_or_args(self):
        for error, phrase in (
            (subprocess.TimeoutExpired(["private-args"], 1, stderr="private-output"), "timed out"),
            (subprocess.CalledProcessError(1, ["private-args"], stderr="private-output"), "command failed"),
        ):
            with self.subTest(phrase=phrase), patch.object(cleaner.subprocess, "run", side_effect=error):
                with self.assertRaises(cleaner.UnsafeInventory) as caught:
                    cleaner.run_command("docker", "private-args", stage="Docker E2E tag list")
                self.assertEqual(str(caught.exception), f"Docker E2E tag list: {phrase}")


class InstallerTests(unittest.TestCase):
    def test_upgrade_requires_matching_installed_helper_hash(self):
        previous = b"known helper"
        installer.verify_previous_helper(None, None)
        installer.verify_previous_helper(previous, installer.digest(previous))
        for installed, expected in ((previous, None), (None, installer.digest(previous)), (b"changed", installer.digest(previous))):
            with self.subTest(installed=installed, expected=expected):
                with self.assertRaises(ValueError):
                    installer.verify_previous_helper(installed, expected)

    def test_insertion_is_idempotent_and_does_not_rewrite_surrounding_code(self):
        before = b"main() {\n  capture_running_containers\n"
        after = b"    exit 1\n  fi\n" + installer.POST_ANCHOR + b"0\n}\n"
        baseline = before + installer.ANCHOR + after
        candidate = installer.render_hook(baseline)
        self.assertEqual(candidate.replace(b"\n" + installer.HOOK, b"", 1).replace(installer.POST_GUARD, b"", 1), baseline)
        self.assertLess(candidate.index(b"cleanup_apt"), candidate.index(installer.MARKER))
        self.assertLess(candidate.index(installer.END), candidate.index(b"if ! host_ready"))
        self.assertLess(candidate.index(b"verify_running_containers_preserved"), candidate.index(b"return \"${retired_release_rc}\""))
        self.assertEqual(installer.render_hook(candidate), candidate)

    def test_upgrade_accepts_only_the_known_legacy_hook(self):
        naive = installer.ANCHOR + b"  fi\n" + installer.POST_ANCHOR + b"0\n"
        legacy = naive.replace(installer.INSERT_BEFORE, b"\n" + installer.LEGACY_HOOK + installer.INSERT_BEFORE, 1)
        self.assertEqual(installer.render_hook(legacy), installer.render_hook(naive))
        with self.assertRaises(ValueError):
            installer.render_hook(legacy.replace(b"--lock-fd 9", b"--lock-fd 8"))

    def test_missing_duplicated_or_modified_anchor_is_not_guessed(self):
        for baseline in (
            b"  unknown_maintenance\n",
            installer.ANCHOR * 2,
            installer.MARKER + b"\n  modified_hook\n" + installer.ANCHOR,
            installer.ANCHOR + installer.POST_ANCHOR * 2,
        ):
            with self.subTest(baseline=baseline):
                with self.assertRaises(ValueError):
                    installer.render_hook(baseline)


if __name__ == "__main__":
    unittest.main()
