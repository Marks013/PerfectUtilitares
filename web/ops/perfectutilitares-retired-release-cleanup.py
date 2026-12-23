#!/usr/bin/env python3
"""Prune only reproducible artifacts from completed release checkouts."""

import argparse
import json
import math
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from collections import Counter
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass, field
from pathlib import Path


BASE = Path("/home/ubuntu/perfectutilitares-releases")
LOCK = Path("/run/lock/server-operations.lock")
HOUR = 3600
MIN_AGE = 24 * HOUR
APPLY_WINDOW = 50
SHA = re.compile(r"[0-9a-f]{40}")
IMAGE_ID = re.compile(r"sha256:[0-9a-f]{64}")
IMAGE_TAG = re.compile(r"web-(?:pdf-worker|pdf-office-sandbox|escalas-solver)-e2e:([0-9a-f]{40})")
RUN_NAME = re.compile(r"[A-Za-z0-9_.-]+")
CACHE_NAMES = frozenset({"db", "java-db", "fanal"})
NPM_PACKAGE_PATHS = ("web", "web/ops/migrator", "web/ops/pdf-worker")
NEXT_E2E_OUTPUT = re.compile(r"\.next-e2e-(?:general|nominal)-[a-z0-9]+-[0-9a-f]{16}")
NEXT_E2E_DEV_DIRECTORIES = ("build", "cache", "node_modules", "server", "static", "types")
VETO = re.compile(
    r"(?:^|[ /\\])(?:"
    r"(?P<security_scan>trivy(?:\.exe)?)|"
    r"(?P<validation>(?:run-)?quality(?!(?:[.:-][^\s]*?)?\.(?:log|exit|lock|json)(?:\s|$))(?:[.:-][^ ]*)?|"
    r"release-quality\.mjs|run-isolated-e2e\.mjs|qualify(?:-[^\s/\\]+)?\.sh)|"
    r"(?P<image_build>docker-production\.mjs\s+(?:build|deploy(?:-emergency)?)|"
    r"docker(?:-compose|\s+compose)?\s+build|"
    r"docker\s+buildx\s+(?:build|bake)|buildctl\s+build))(?:\s|$)",
    re.IGNORECASE,
)
REVISION_LABEL = "org.opencontainers.image.revision"


class UnsafeInventory(Exception):
    """A guard could not be established; no new mutation is allowed."""


class CommandFailed(UnsafeInventory):
    """An available command returned a nonzero status."""


class DockerInventoryChanged(UnsafeInventory):
    """A fresh Docker listing confirmed that the snapshot is stale."""


@dataclass(frozen=True)
class Release:
    source: Path
    revision: str
    exit_code: int | None
    eligible: bool
    has_receipt: bool


@dataclass(frozen=True)
class Image:
    image_id: str
    revision: str | None
    tags: tuple[str, ...]
    digests: tuple[str, ...] = ()


@dataclass
class Inventory:
    paths: set[Path] = field(default_factory=set)
    mounts: set[Path] = field(default_factory=set)
    image_ids: set[str] = field(default_factory=set)
    revisions: set[str] = field(default_factory=set)
    images: list[Image] = field(default_factory=list)
    blocking_activity: str | None = None
    image_tags: dict[str, str] = field(default_factory=dict)


def run_command(*args, stage, **options):
    try:
        return subprocess.run(
            args, check=True, capture_output=True, text=True, timeout=35,
            errors="surrogateescape", **options,
        ).stdout
    # Never log command output or arguments from the host.
    except subprocess.TimeoutExpired:
        raise UnsafeInventory(f"{stage}: timed out") from None
    except subprocess.CalledProcessError:
        raise CommandFailed(f"{stage}: command failed") from None
    except OSError:
        raise UnsafeInventory(f"{stage}: command unavailable") from None


def exact_directory(path):
    try:
        return stat.S_ISDIR(path.lstat().st_mode) and path.resolve(strict=True) == path
    except (FileNotFoundError, NotADirectoryError, RuntimeError):
        return False


def read_regular(path, maximum):
    """Read bounded metadata only, and never follow its final component."""
    try:
        before = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(before.st_mode) or before.st_size > maximum:
        raise UnsafeInventory("unexpected release metadata file")
    options = os.O_RDONLY
    options |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, options), "rb") as stream:
        after = os.fstat(stream.fileno())
        if not os.path.samestat(before, after):
            raise UnsafeInventory("release metadata changed while reading")
        value = stream.read(maximum + 1)
    if len(value) > maximum:
        raise UnsafeInventory("release metadata exceeds bound")
    return value, after


def git(source, *args):
    options = {}
    if sys.platform == "linux":
        owner = source.lstat()
        git_dir = (source / ".git").lstat()
        if (
            git_dir.st_uid != owner.st_uid or git_dir.st_gid != owner.st_gid
            or owner.st_mode & 0o002 or git_dir.st_mode & 0o002
        ):
            raise UnsafeInventory("release clone ownership or permissions are unsafe")
        options = {
            "user": owner.st_uid, "group": owner.st_gid, "extra_groups": [],
            "env": {"PATH": "/usr/bin:/bin", "LC_ALL": "C",
                    "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
        }
    return run_command(
        "git", "--no-optional-locks", "-c", f"safe.directory={source}",
        "-c", "core.fsmonitor=false", "-C", str(source), *args, stage="release Git metadata", **options,
    )


def repository_revision(source):
    if not exact_directory(source / ".git"):
        return None
    top, git_dir, revision = git(
        source, "rev-parse", "--show-toplevel", "--absolute-git-dir", "HEAD"
    ).splitlines()
    if Path(top) != source or Path(git_dir) != source / ".git" or not SHA.fullmatch(revision):
        raise UnsafeInventory("unexpected release clone identity")
    return revision


def receipt_status(source, now):
    result = read_regular(source / ".git" / "release-quality.json", 128 * 1024)
    if result is None:
        return None, False
    receipt = json.loads(result[0])
    if not isinstance(receipt, dict) or not isinstance(receipt.get("snapshot"), dict):
        raise UnsafeInventory("could not establish receipt status")
    revision = receipt["snapshot"].get("revision")
    completed = receipt.get("completedAt")
    if (
        receipt.get("version") != 1 or receipt.get("status") != "PASSED"
        or not isinstance(revision, str) or not SHA.fullmatch(revision)
        or not isinstance(completed, (int, float)) or not math.isfinite(completed)
        or not 0 < completed / 1000 <= now
    ):
        raise UnsafeInventory("could not establish receipt status")
    return revision, now - completed / 1000 <= MIN_AGE


def run_directories(base):
    if not exact_directory(base):
        raise UnsafeInventory("release root absent or not canonical")
    return [
        run for run in sorted(base.iterdir())
        if RUN_NAME.fullmatch(run.name) and exact_directory(run)
    ]


def is_rollback_image_manifest(name):
    return name == "deploy.previous-images.jsonl" or (
        name.startswith("deploy-") and name.endswith(".previous-images.jsonl")
    )


def inspect_release(run, now):
    source = run / "source"
    if not exact_directory(source) or not (revision := repository_revision(source)):
        return []
    receipt_revision, receipt_current = receipt_status(source, now)
    marker = read_regular(run / "quality.exit", 32)
    status = None
    old = False
    if marker is not None:
        value, info = marker
        value = value.strip()
        if not re.fullmatch(rb"[0-9]{1,3}", value) or not 0 <= int(value) <= 255:
            raise UnsafeInventory("invalid terminal quality marker")
        status = int(value)
        old = now - max(info.st_mtime, info.st_ctime) >= MIN_AGE
    # Do not delete artifacts from any deployed run, even if its
    # active/rollback identity is not exposed by a container anymore.
    deployed = any(
        path.name in {"deploy.exit", "emergency.exit"}
        or (path.name.startswith("deploy-") and path.name.endswith(".exit"))
        or is_rollback_image_manifest(path.name)
        for path in run.iterdir()
    )
    shared = os.name == "posix" and (source.lstat().st_mode | (source / ".git").lstat().st_mode) & 0o022
    releases = [Release(source, revision, status, old and not receipt_current and not deployed and not shared,
                        receipt_revision == revision)]
    if receipt_revision is not None and receipt_revision != revision:
        releases.append(Release(source, receipt_revision, None, False, True))
    return releases


def discover_releases(base, now):
    return [release for run in run_directories(base) for release in inspect_release(run, now)]


def within(path, directory):
    return path == directory or directory in path.parents


def protected_paths(source, inventory):
    run = source.parent
    return any(within(path, run) for path in inventory.paths) or any(
        within(mount, run) or (mount != Path("/") and within(run, mount))
        for mount in inventory.mounts
    )


def next_e2e_compilation_paths(source):
    web = source / "web"
    if not exact_directory(web):
        return
    for output in sorted(web.glob(".next-e2e-*")):
        if not NEXT_E2E_OUTPUT.fullmatch(output.name):
            continue
        dev = output / "dev"
        if not exact_directory(dev):
            continue
        try:
            manifest = (dev / "build-manifest.json").lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(manifest.st_mode) or manifest.st_size == 0:
            continue
        for name in NEXT_E2E_DEV_DIRECTORIES:
            path = dev / name
            if exact_directory(path):
                yield path


def completion_time(release, now):
    run = release.source.parent
    completed = []
    for item in run.iterdir():
        if item.name not in {"quality.exit", "build.exit", "deploy.exit", "emergency.exit"} and not re.fullmatch(r"deploy-[a-z0-9][a-z0-9._-]*\.exit", item.name):
            continue
        marker = read_regular(item, 32)
        if not marker:
            continue
        code, info = marker
        value = code.strip()
        if info.st_mtime <= now and (value == b"0" or (
            item.name == "quality.exit" and release.exit_code is not None
        )):
            completed.append(info.st_mtime)
    if release.has_receipt:
        receipt = read_regular(release.source / ".git" / "release-quality.json", 128 * 1024)
        if receipt and receipt[1].st_mtime <= now:
            completed.append(receipt[1].st_mtime)
    return max(completed, default=0)


def finished_compilation_paths(release, inventory, now):
    source = release.source
    if os.name == "posix" and (source.lstat().st_mode | (source / ".git").lstat().st_mode) & 0o022:
        return []
    candidates = list(next_e2e_compilation_paths(source))
    if not candidates or not (cutoff := completion_time(release, now)):
        return []
    paths = {
        path.relative_to(source).as_posix(): path for path in candidates
        if path.lstat().st_mtime <= cutoff and (path.parent / "build-manifest.json").lstat().st_mtime <= cutoff
        and not any(within(ref, path) or (within(ref, source.parent.parent) and within(path, ref))
                    for ref in inventory.paths)
        and not any(mount != Path("/") and (within(path, mount) or within(mount, path)) for mount in inventory.mounts)
    }
    if not paths:
        return []
    # A live receipt fingerprints tracked and unignored source files alike.
    source_entries = git(source, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *paths).split("\0")
    if source_entries.pop() != "" or any(not any(name == path or name.startswith(path + "/") for path in paths) for name in source_entries):
        raise UnsafeInventory("unexpected Git listing for completed test artifacts")
    return [target for path, target in paths.items() if not any(name == path or name.startswith(path + "/") for name in source_entries)]


def plan_completed_artifacts(releases, inventory, now, retained=None):
    paths = {}
    sources = set()
    for release in releases:
        if release.source in sources:
            continue
        sources.add(release.source)
        for path in finished_compilation_paths(release, inventory, now):
            paths[path] = None
    installs = {release.source / package / "node_modules" for release in releases for package in NPM_PACKAGE_PATHS}
    for path in plan_paths(releases, inventory, retained):
        if path in installs:
            paths[path] = None
    return list(paths)


def path_candidates(source):
    cache_path = "storage/trivy-cache"
    cache = source / cache_path
    caches = []
    specs = []
    if exact_directory(cache):
        children = sorted(cache.iterdir())
        if children and all(path.name in CACHE_NAMES and exact_directory(path) for path in children):
            caches = children
            specs.append(cache_path)
    installs = []
    for package_path in NPM_PACKAGE_PATHS:
        node_path = f"{package_path}/node_modules"
        node = source / node_path
        lock = node.parent / "package-lock.json"
        if not exact_directory(node) or not exact_directory(node.parent):
            continue
        try:
            package = lock.lstat()
            nested = (node / ".package-lock.json").lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(package.st_mode) or not stat.S_ISREG(nested.st_mode) or nested.st_size == 0:
            continue
        lock_path = f"{package_path}/package-lock.json"
        installs.append((node, lock_path, node_path))
        specs.extend((lock_path, node_path))
    compilations = {path.relative_to(source).as_posix(): path for path in next_e2e_compilation_paths(source)}
    specs.extend(compilations)
    if not specs:
        return

    # Read the index once per checkout and once again at each recheck.
    entries = git(source, "ls-files", "-z", "--", *specs).split("\0")
    if entries.pop() != "":
        raise UnsafeInventory("incomplete release Git path listing")
    tracked = {spec: [] for spec in specs}
    for name in entries:
        spec = next((spec for spec in specs if name == spec or name.startswith(spec + "/")), None)
        if spec is None:
            raise UnsafeInventory("unexpected tracked path in release Git listing")
        tracked[spec].append(name)

    if caches and not tracked[cache_path]:
        yield from caches
    for node, lock_path, node_path in installs:
        if tracked[lock_path] == [lock_path] and not tracked[node_path]:
            yield node
    for compilation, path in compilations.items():
        if not tracked[compilation]:
            yield path


def plan_paths(releases, inventory, retained=None):
    if inventory.blocking_activity:
        return []
    targets = []
    reported = set()
    for release in releases:
        if not release.eligible:
            reason = "checkout_protected"
        elif release.revision in inventory.revisions or protected_paths(release.source, inventory):
            reason = "checkout_referenced"
        else:
            paths = list(path_candidates(release.source))
            targets.extend(paths)
            reason = None if paths else "checkout_no_regenerable_paths"
        # A receipt for another revision can add a second record for this source.
        if retained is not None and release.source not in reported:
            if reason is not None:
                retained[reason] += 1
            reported.add(release.source)
    return targets


def plan_images(releases, inventory, retained=None):
    if inventory.blocking_activity:
        return []
    failed = {
        release.revision for release in releases
        if release.eligible and release.exit_code not in (None, 0) and not release.has_receipt
        and not protected_paths(release.source, inventory)
    }
    protected = inventory.revisions | {
        release.revision for release in releases
        if not release.eligible or release.exit_code in (None, 0) or release.has_receipt
        or protected_paths(release.source, inventory)
    }
    targets = []
    eligible = failed - protected
    for image in inventory.images:
        if image.image_id in inventory.image_ids:
            reason = "image_referenced"
        elif image.digests or len(image.tags) != 1:
            reason = "image_alias_or_digest"
        elif not (match := IMAGE_TAG.fullmatch(image.tags[0])) or match[1] != image.revision:
            reason = "image_identity_mismatch"
        elif match[1] not in eligible:
            reason = "image_protected_revision"
        else:
            targets.append((image.tags[0], image.image_id))
            continue
        if retained is not None:
            retained[reason] += 1
    if retained is not None:
        # Container references and ineligible revisions need no image inspect.
        # Count those IDs once using only tags tied to discovered releases.
        inspected_ids = {image.image_id for image in inventory.images}
        known_revisions = {release.revision for release in releases}
        uninspected_ids = {
            image_id for tag, image_id in inventory.image_tags.items()
            if tag.rsplit(":", 1)[1] in known_revisions
        } - inspected_ids
        for image_id in uninspected_ids:
            reason = "image_referenced" if image_id in inventory.image_ids else "image_protected_revision"
            retained[reason] += 1
    return sorted(targets)


def protect_path(value, result):
    if isinstance(value, str) and value.startswith("/"):
        path = Path(value)
        result.add(path)
        result.add(path.resolve())


def collect_processes(inventory, proc=Path("/proc"), *, include_refs=True):
    for entry in proc.iterdir():
        if not entry.name.isdecimal() or int(entry.name) == os.getpid():
            continue
        try:
            command = (entry / "cmdline").read_bytes()
            if match := VETO.search(command.replace(b"\0", b" ").decode(errors="replace")):
                inventory.blocking_activity = match.lastgroup
                return
            if not include_refs:
                continue
            # An interpreter can close its script after loading it, while
            # resolving package imports from that checkout later.
            for argument in os.fsdecode(command).split("\0"):
                if argument.startswith("-") and "=" in argument:
                    argument = argument.partition("=")[2]
                protect_path(argument, inventory.paths)
            for ref in (entry / "cwd", entry / "exe", entry / "root", *(entry / "fd").iterdir()):
                try:
                    protect_path(os.readlink(ref).removesuffix(" (deleted)"), inventory.paths)
                except FileNotFoundError:
                    # The process or one descriptor may have exited since listing.
                    continue
        except (FileNotFoundError, ProcessLookupError):
            continue


def collect_mounts(inventory):
    with Path("/proc/self/mountinfo").open(encoding="utf-8", errors="surrogateescape") as stream:
        for line in stream:
            _, _, _, root, target, _ = line.split(" ", 5)
            for loc in (root, target):
                protect_path(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), loc),
                             inventory.mounts)


def inspected(object_type, ids, template):
    if not ids:
        return []
    result = []
    for index in range(0, len(ids), 100):
        batch = ids[index:index + 100]
        lines = run_command(
            "docker", "inspect", "--type", object_type, "--format", template, *batch,
            stage=f"Docker {object_type} references",
        ).splitlines()
        if len(lines) != len(batch):
            raise UnsafeInventory("Docker returned incomplete inspect results")
        result.extend(json.loads(line) for line in lines)
    return result


def docker_ids(*args):
    raw = run_command("docker", *args, "--no-trunc", "--quiet", stage="Docker container list").splitlines()
    if any(not re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", item) for item in raw):
        raise UnsafeInventory("unexpected Docker object identity")
    return sorted(set(raw))


def docker_e2e_tags(target_tag=None):
    if target_tag is not None and not IMAGE_TAG.fullmatch(target_tag):
        raise UnsafeInventory("invalid E2E tag for recheck")
    tags = {}
    lines = run_command(
        "docker", "image", "ls", "--no-trunc", "--filter",
        f"reference={target_tag or 'web-*-e2e:*'}", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}",
        stage="Docker E2E tag list",
    ).splitlines()
    for line in lines:
        tag, image_id = line.split()
        if not IMAGE_TAG.fullmatch(tag) or (target_tag is not None and tag != target_tag):
            continue
        if not IMAGE_ID.fullmatch(image_id) or tags.get(tag, image_id) != image_id:
            raise UnsafeInventory("unexpected Docker E2E tag identity")
        tags[tag] = image_id
    return tags


def confirm_tag_list(tags, target_tag=None):
    if tags != docker_e2e_tags(target_tag):
        raise DockerInventoryChanged("Docker E2E tags changed during inspection")


def collect_docker(inventory, revisions=None, target_tag=None, *, confirm_tags=True):
    containers = docker_ids("container", "ls", "--all")
    inventory.image_tags = docker_e2e_tags(target_tag)
    container_template = (
        '{"id":{{json .Id}},"image":{{json .Image}},'
        '{{with .Config.Labels}}'
        '"dir":{{json (index . "com.docker.compose.project.working_dir")}},'
        '"files":{{json (index . "com.docker.compose.project.config_files")}},'
        '"rev":{{json (index . "org.opencontainers.image.revision")}},{{end}}'
        '"mounts":[{{range .Mounts}}{{if .Source}}{{json .Source}},{{end}}{{end}}null]}'
    )
    try:
        container_rows = inspected("container", containers, container_template)
    except CommandFailed:
        # An auto-removed container can disappear between listing and inspect.
        if containers != docker_ids("container", "ls", "--all"):
            raise DockerInventoryChanged("Docker containers changed during inspection") from None
        raise
    if sorted(row["id"] for row in container_rows) != containers:
        raise UnsafeInventory("unexpected Docker container ID")
    for row in container_rows:
        if not IMAGE_ID.fullmatch(row["image"]):
            raise UnsafeInventory("unexpected Docker container image ID")
        inventory.image_ids.add(row["image"])
        protect_path(row.get("dir"), inventory.paths)
        for value in (row.get("files") or "").split(","):
            protect_path(value, inventory.paths)
        for value in row["mounts"]:
            protect_path(value, inventory.mounts)
        if isinstance(row.get("rev"), str) and SHA.fullmatch(row["rev"]):
            inventory.revisions.add(row["rev"])
    image_template = (
        '{"id":{{json .Id}},"tags":{{json .RepoTags}},"digests":{{json .RepoDigests}}'
        '{{with .Config.Labels}},"rev":{{json (index . "org.opencontainers.image.revision")}}{{end}}}'
    )
    docker_images = sorted({
        image_id for tag, image_id in inventory.image_tags.items()
        if (revisions is None or tag.rsplit(":", 1)[1] in revisions)
        and (target_tag is None or tag == target_tag)
        and image_id not in inventory.image_ids
    })
    image_rows = inspected("image", docker_images, image_template)
    if sorted(row["id"] for row in image_rows) != docker_images:
        raise UnsafeInventory("unexpected Docker image ID")
    for row in image_rows:
        inventory.images.append(Image(row["id"], row.get("rev"), tuple(row["tags"] or []),
                                      tuple(row["digests"] or [])))
    if containers != docker_ids("container", "ls", "--all"):
        raise DockerInventoryChanged("Docker containers changed during inspection")
    if confirm_tags:
        confirm_tag_list(inventory.image_tags, target_tag)


def collect_rollbacks(base, inventory):
    image_refs = {
        ref: image for image in inventory.images
        for ref in (image.image_id, *image.tags, *image.digests)
    }
    for owner, folder in rollback_directories(base):
        manifests = sorted(
            path for path in folder.iterdir()
            if is_rollback_image_manifest(path.name)
            or path.name in {"previous-containers.txt", "rollback-images.compose.yml"}
        )
        previous_images = {}
        # Resolve stable historical aliases from the captured IDs before
        # reading the Compose override, even if the live tags have moved.
        for path in manifests:
            inventory.paths.add(owner if folder != base else path)
            value = read_regular(path, 512 * 1024)
            if value is None:
                raise UnsafeInventory("rollback manifest changed during inspection")
            if path.name == "previous-containers.txt":
                previous_images = collect_previous_containers(value[0], inventory)
            elif path.name == "rollback-images.compose.yml":
                collect_rollback_compose(value[0], inventory, image_refs, previous_images)
            else:
                collect_rollback_jsonl(value[0], inventory, image_refs)
    inventory.revisions.update(
        image.revision for image in inventory.images
        if image.image_id in inventory.image_ids and isinstance(image.revision, str)
        and SHA.fullmatch(image.revision)
    )
    # A tag is sufficient to protect, but not to authorize removal. This
    # also protects paths when the recheck avoids Docker image inspection.
    inventory.revisions.update(
        tag.rsplit(":", 1)[1] for tag, image_id in inventory.image_tags.items()
        if image_id in inventory.image_ids
    )


def rollback_directories(base):
    yield base, base
    for run in run_directories(base):
        yield run, run
        # Historical deploy receipts live one level below the release root.
        # Do not walk source, storage, arbitrary subtrees or symbolic links.
        for folder in sorted(run.iterdir()):
            if not folder.name.startswith("deploy-") or not RUN_NAME.fullmatch(folder.name):
                continue
            mode = folder.lstat().st_mode
            if stat.S_ISLNK(mode) or (stat.S_ISDIR(mode) and not exact_directory(folder)):
                raise UnsafeInventory("rollback deployment directory is not canonical")
            if stat.S_ISDIR(mode):
                yield run, folder


def protect_rollback_image(token, inventory, image_refs):
    if image := image_refs.get(token):
        inventory.image_ids.add(image.image_id)
        return True
    if image_id := inventory.image_tags.get(token):
        inventory.image_ids.add(image_id)
    if IMAGE_ID.fullmatch(token):
        inventory.image_ids.add(token)
        return True
    if tag := IMAGE_TAG.fullmatch(token):
        inventory.revisions.add(tag[1])
        return True
    return False


def collect_rollback_jsonl(content, inventory, image_refs):
    for line in content.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict):
            raise UnsafeInventory("invalid rollback image record")
        compose = row.get("compose")
        for item in compose if isinstance(compose, list) else [compose]:
            protect_path(item, inventory.paths)
        revision = row.get("revision")
        if isinstance(revision, str) and SHA.fullmatch(revision):
            inventory.revisions.add(revision)
        recognized = False
        for key in ("image", "reference"):
            token = row.get(key)
            if not isinstance(token, str):
                continue
            if key == "image" and re.fullmatch(r"[0-9a-f]{64}", token):
                token = f"sha256:{token}"
            recognized |= protect_rollback_image(token, inventory, image_refs)
        if not recognized:
            raise UnsafeInventory("rollback image reference was not recognized")


def collect_previous_containers(content, inventory):
    # Docker inspect .Name includes a leading slash; Compose service keys do not.
    record = re.compile(
        rb"/?web-([a-z0-9-]+)-1[ \t]+[0-9a-f]{64}[ \t]+(sha256:[0-9a-f]{64})[ \t]+([0-9a-f]{40})"
    )
    images = {}
    for line in content.splitlines():
        match = record.fullmatch(line)
        if match is None or match[1] in images:
            raise UnsafeInventory("unsupported previous-containers rollback manifest")
        images[match[1]] = match[2].decode("ascii")
        inventory.image_ids.add(images[match[1]])
        inventory.revisions.add(match[3].decode("ascii"))
    if not images:
        raise UnsafeInventory("empty previous-containers rollback manifest")
    return images


def collect_rollback_compose(content, inventory, image_refs, previous_images):
    # Only the generated image/pull-policy override is supported. Never
    # evaluate arbitrary YAML, Compose interpolation or project configuration.
    lines = content.splitlines()
    if len(lines) < 4 or lines[0] != b"services:" or (len(lines) - 1) % 3:
        raise UnsafeInventory("unsupported rollback Compose manifest")
    services = set()
    for index in range(1, len(lines), 3):
        service = re.fullmatch(rb"  ([a-z0-9-]+):", lines[index])
        image = re.fullmatch(rb"    image: ([!-~]+)", lines[index + 1])
        if (service is None or service[1] in services or image is None
                or lines[index + 2] != b"    pull_policy: never"):
            raise UnsafeInventory("unsupported rollback Compose manifest")
        services.add(service[1])
        token = image[1].decode("ascii")
        alias = re.fullmatch(rb"web-" + service[1] + rb":rollback-before-[0-9a-f]{7,40}", image[1])
        recognized = protect_rollback_image(token, inventory, image_refs)
        if alias:
            if service[1] not in previous_images:
                raise UnsafeInventory("rollback Compose alias lacks a captured image ID")
        elif not recognized:
            raise UnsafeInventory("rollback Compose image reference was not recognized")


def collect_inventory(base, revisions=None, target_tag=None, *, confirm_tags=True):
    inventory = Inventory()
    collect_processes(inventory)
    if not inventory.blocking_activity:
        collect_mounts(inventory)
        collect_docker(inventory, revisions, target_tag, confirm_tags=confirm_tags)
        collect_rollbacks(base, inventory)
    return inventory


def require_lock(lock_file, fd):
    if lock_file != LOCK or fd != 9 or not hasattr(os, "geteuid") or os.geteuid() != 0:
        raise UnsafeInventory("host cleanup requires the root-owned operational lock on fd 9")
    current = lock_file.lstat()
    inherited = os.fstat(fd)
    if (
        lock_file.resolve(strict=True) != lock_file or current.st_uid != 0
        or not stat.S_ISREG(current.st_mode) or not os.path.samestat(current, inherited)
    ):
        raise UnsafeInventory("lock inode mismatch")
    # Linux exposes fcntl/flock locks held through this open file description.
    # Do not try to acquire the lock here: the wrapper must hold it already.
    with Path(f"/proc/self/fdinfo/{fd}").open(encoding="ascii") as info:
        if not any(re.search(r"^lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s", line) for line in info):
            raise UnsafeInventory("inherited descriptor does not hold the operational lock")


def remove_tree(target, expected):
    if not shutil.rmtree.avoids_symlink_attacks:
        raise UnsafeInventory("secure directory removal is unavailable")
    inventory = Inventory()
    collect_mounts(inventory)
    if any(within(target, mount) or within(mount, target)
           for mount in inventory.mounts - {Path("/")}):
        raise UnsafeInventory("cleanup target is mounted")
    options = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as opened:
        parent = os.open("/", options)
        opened.callback(os.close, parent)
        for name in target.parts[1:-1]:
            parent = os.open(name, options, dir_fd=parent)
            opened.callback(os.close, parent)
        observed = os.stat(target.name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISDIR(observed.st_mode) or not os.path.samestat(expected, observed):
            raise UnsafeInventory("cleanup target changed")
        # A parent directory owned by the release account can change between
        # stat and rmtree. Move into a private directory before deleting.
        name = ".retired-cleanup-" + secrets.token_hex(12)
        os.mkdir(name, mode=0o700, dir_fd=parent)
        holding = os.open(name, options, dir_fd=parent)
        opened.callback(os.close, holding)
        info = os.fstat(holding)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise UnsafeInventory("cleanup holding directory is not private")
        stage = target.parent / name
        os.rename(target.name, "artifact", src_dir_fd=parent, dst_dir_fd=holding)
        try:
            moved = os.stat("artifact", dir_fd=holding, follow_symlinks=False)
            if (not os.path.samestat(expected, moved) or not exact_directory(stage)
                or not os.path.samestat(stage.lstat(), info)):
                raise UnsafeInventory("cleanup target changed while isolating")
            inventory.mounts.clear()
            collect_mounts(inventory)
            if any(within(stage, mount) or within(mount, stage)
                   for mount in inventory.mounts - {Path("/")}):
                raise UnsafeInventory("isolated cleanup target is mounted")
            shutil.rmtree("artifact", dir_fd=holding)
        except (OSError, UnsafeInventory) as error:
            raise UnsafeInventory(f"isolated cleanup requires inspection: {stage}") from error
        os.rmdir(name, dir_fd=parent)


def snapshot(base, target_run=None, target_tag=None, *, retained=None, completed_only=False, skip_images=False):
    if sys.platform == "linux":
        preflight = Inventory()
        collect_processes(preflight, include_refs=False)
        if preflight.blocking_activity:
            return [], [], preflight.blocking_activity
    now = time.time()
    releases = (discover_releases(base, now) if target_run is None
                else inspect_release(target_run, now))
    if completed_only:
        inventory = collect_inventory(base, set(), confirm_tags=False)
        if inventory.blocking_activity:
            return [], [], inventory.blocking_activity
        return plan_completed_artifacts(releases, inventory, now, retained), [], None
    if target_run is not None:
        if not any(release.eligible for release in releases):
            return [], [], None
        inventory = collect_inventory(base, set())
        if inventory.blocking_activity:
            return [], [], inventory.blocking_activity
        return plan_paths(releases, inventory), [], None
    protected = {
        release.revision for release in releases
        if not release.eligible or release.exit_code in (None, 0) or release.has_receipt
    }
    revisions = {release.revision for release in releases} - protected
    inventory = collect_inventory(base, set() if skip_images else revisions, target_tag,
                                  confirm_tags=target_tag is not None)
    if inventory.blocking_activity:
        return [], [], inventory.blocking_activity
    paths = plan_paths(releases, inventory, retained) if target_tag is None else []
    images = [] if skip_images else plan_images(releases, inventory, retained)
    # A full plan with no targets cannot authorize a mutation.
    if target_tag is None and (paths or images):
        confirm_tag_list(inventory.image_tags)
    return paths, images, None


def available_root_bytes():
    try:
        usage = os.statvfs("/")
        return usage.f_bavail * usage.f_frsize
    except (AttributeError, OSError):
        return None


@contextmanager
def hold_quality_lock(target_run):
    """Use the same inode as managed quality launchers without creating it."""
    import fcntl

    marker = target_run / "quality.lock"
    if not exact_directory(target_run):
        yield False
        return
    try:
        fd = os.open(marker, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        yield False
        return
    with ExitStack() as opened:
        opened.callback(os.close, fd)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise UnsafeInventory("invalid release quality lock")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        yield os.path.samestat(info, marker.lstat())


def live_process_blocker(target_run=None):
    inventory = Inventory()
    collect_processes(inventory, include_refs=target_run is not None)
    if inventory.blocking_activity:
        return inventory.blocking_activity
    if target_run is not None and any(path == target_run.parent or within(path, target_run) for path in inventory.paths):
        return "live_reference"
    return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--lock-file", type=Path, required=True)
    parser.add_argument("--lock-fd", type=int, required=True)
    parser.add_argument("--completed-paths-only", action="store_true")
    args = parser.parse_args(argv)
    # The dedicated policy owns the historical E2E image slots.
    managed_images = Path('/usr/local/libexec/perfectutilitares-release-retention/recovery.py').is_file()
    started = time.monotonic()
    deadline = started + APPLY_WINDOW
    result = {
        "mode": "apply" if args.apply else "dry-run",
        "status": "completed" if args.apply else "preview",
        "reason": None,
        "planned_paths": 0,
        "planned_images": 0,
        "removed_paths": 0,
        "removed_images": 0,
        "retained_on_recheck": 0,
        "retained_by_reason": Counter(),
    }
    free_before = None

    def defer(reason):
        if reason in VETO.groupindex:
            result["blocking_activity"] = reason
            reason = "active_work"
        result.update(status="deferred", reason=reason)
        return 0

    def mutation_blocker(target_run=None):
        if time.monotonic() >= deadline:
            return "window_limit"
        # Docker inspection may take seconds; look again just before removal.
        if blocker := live_process_blocker(target_run):
            return blocker
        return "window_limit" if time.monotonic() >= deadline else None

    def read_snapshot(**selection):
        for retrying in (False, True):
            retained = Counter()
            try:
                arguments = selection or {"retained": retained}
                if args.completed_paths_only:
                    arguments["completed_only"] = True
                plan = snapshot(BASE, skip_images=managed_images, **arguments)
            except DockerInventoryChanged:
                if retrying:
                    return [], [], "docker_inventory_changed"
                if args.apply and time.monotonic() >= deadline:
                    return [], [], "window_limit"
            else:
                if not selection:
                    result["retained_by_reason"] = retained
                return plan

    try:
        require_lock(args.lock_file, args.lock_fd)
        if args.apply:
            free_before = available_root_bytes()
        paths, images, activity = read_snapshot()
        if activity:
            return defer(activity)
        result.update(planned_paths=len(paths), planned_images=len(images))
        if args.dry_run:
            for path in paths:
                print(f"retired-release-cleanup: would remove {path}")
            for tag, image_id in images:
                print(f"retired-release-cleanup: would remove {tag} {image_id}")
            return 0
        path_identities = {path: path.lstat() for path in paths}
        for path, expected in path_identities.items():
            if time.monotonic() >= deadline:
                return defer("window_limit")
            require_lock(args.lock_file, args.lock_fd)
            target_run = BASE / path.relative_to(BASE).parts[0]
            with ExitStack() as locks:
                if args.completed_paths_only and not locks.enter_context(hold_quality_lock(target_run)):
                    result["retained_on_recheck"] += 1
                    continue
                current_paths, _, activity = read_snapshot(target_run=target_run)
                if activity:
                    return defer(activity)
                if path not in current_paths:
                    result["retained_on_recheck"] += 1
                    continue
                blocker = mutation_blocker(target_run)
                if blocker == "live_reference":
                    result["retained_on_recheck"] += 1
                    continue
                if blocker:
                    return defer(blocker)
                remove_tree(path, expected)
            result["removed_paths"] += 1
            print(f"retired-release-cleanup: removed {path}")
        for tag, image_id in images:
            if time.monotonic() >= deadline:
                return defer("window_limit")
            require_lock(args.lock_file, args.lock_fd)
            _, current_images, activity = read_snapshot(target_tag=tag)
            if activity:
                return defer(activity)
            if (tag, image_id) not in current_images:
                result["retained_on_recheck"] += 1
                continue
            if blocker := mutation_blocker():
                return defer(blocker)
            run_command("docker", "image", "rm", "--no-prune", image_id, stage="Docker test image removal")
            result["removed_images"] += 1
            print(f"retired-release-cleanup: removed {tag} {image_id}")
    except UnsafeInventory as error:
        result.update(status="refused", reason=str(error))
        print(f"retired-release-cleanup: refused: {error}", file=sys.stderr)
        return 1
    except (OSError, ValueError, TypeError, KeyError, ImportError):
        result.update(status="refused", reason="host inventory/operation incomplete")
        print("retired-release-cleanup: refused: host inventory/operation incomplete", file=sys.stderr)
        return 1
    finally:
        if free_before is not None:
            result["root_free_bytes_before"] = free_before
            if (free_after := available_root_bytes()) is not None:
                result["root_free_bytes_after"] = free_after
                result["root_free_delta_bytes"] = free_after - free_before
        result["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        print(f"retired-release-cleanup: summary {json.dumps(result, sort_keys=True)}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
