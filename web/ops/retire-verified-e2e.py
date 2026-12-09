"""One-off retirement and read-only reconciliation of the proven 381fa86d E2E run."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

BASE = Path("/home/ubuntu/perfectutilitares-releases")
RUN = BASE / "ci-green-381fa86d.b4b2UvVc"
SOURCE = RUN / "source"
REVISION = "381fa86dd3c0ed209a84bb40d7c83188fa7bd16c"
PREFIX = "perfectutilitares_e2e_general_mx69x7cb_e9e608f3e859c7f4-"
CANDIDATES = {
    "pdf-worker": ("ba92376b69ea14dd5646fbae57dc77f0faba6465e769c7a85f1774b3cf902aac", "exited"),
    "office": ("a9aea12ad932d0506e765924fe76bf3b8557c015b308885fc19b4e16f70a7129", "running"),
    "solver": ("afba14ee53314802f34d2b6d7e491472d5f2b49c99f9ce6ab293ac83ddcb839f", "running"),
}
PERSISTENT_NAMES = {
    "web-app-1", "web-db-1", "web-escalas-solver-1", "web-pdf-worker-1",
    "web-pdf-office-sandbox-1", "nerdlingolab-minio", "automation_hub_n8n",
    "nerdlingolab-app", "nerdlingolab-supplier-automation", "nerdlingolab-postgres",
    "frigate", "frigate-proxy-bridge", "nginx-proxy-manager-app-1",
}
E2E_NAME = re.compile(r"perfectutilitares_e2e_(?:general|nominal)_[a-z0-9]+_[a-f0-9]{16}-(solver|office|pdf-worker)")
PG_NAME = re.compile(r"perfectutilitares-release-pg-([a-f0-9]{16})")


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def command(*args):
    return subprocess.check_output(args, timeout=20, text=True, stderr=subprocess.PIPE)


def inventory(running=False):
    rows = command("docker", "ps", *([] if running else ["-a"]), "--no-trunc",
                   "--format", "{{.ID}} {{.Names}}").splitlines()
    result = {}
    for row in rows:
        cid, name = row.split()
        require(re.fullmatch(r"[a-f0-9]{64}", cid) and name not in result, "invalid Docker inventory")
        result[name] = cid
    return result


def inspect(cid):
    doc, = json.loads(command("docker", "inspect", "--type", "container", cid))
    require(doc["Id"] == cid, "Docker inspect ID changed")
    return doc


def verify_checkout():
    result = RUN / "quality.exit"
    require(SOURCE.resolve(strict=True) == SOURCE, "source changed")
    require(result.is_file() and not result.is_symlink() and result.read_bytes().strip() == b"0",
            "successful terminal receipt missing")
    require(time.time() - result.stat().st_mtime >= 24 * 3600, "run not old enough")
    require(not os.path.lexists(SOURCE / ".git" / "release-quality.json"), "release receipt present")
    require(not list(RUN.glob("deploy-*")), "deployment evidence found in run")
    revision = command("runuser", "-u", "ubuntu", "--", "git", "--no-optional-locks",
                       "-C", str(SOURCE), "rev-parse", "HEAD")
    require(revision.strip() == REVISION, "checkout revision changed")
    for manifest in BASE.glob("*/deploy-*.previous-images.jsonl"):
        require(manifest.stat().st_size <= 512 * 1024, "rollback manifest too large")
        require(str(RUN) not in manifest.read_text(), "run referenced in rollback manifest")
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal() or int(entry.name) == os.getpid():
            continue
        try:
            values = (entry / "cmdline").read_bytes()
            cwd = os.readlink(entry / "cwd")
        except (FileNotFoundError, ProcessLookupError):
            continue
        require(str(RUN).encode() not in values and cwd != str(RUN)
                and not cwd.startswith(str(RUN) + "/"), "run still referenced by process")


def ports(doc):
    return [port for bindings in (doc["HostConfig"]["PortBindings"] or {}).values()
            for port in (bindings or [])]


def disposable(name, doc):
    """Allow normal teardown only for inspected, recognizably isolated test containers."""
    host = doc["HostConfig"]
    labels = doc["Config"]["Labels"] or {}
    if (doc["Name"] != "/" + name or host["Privileged"]
            or host["RestartPolicy"]["Name"] not in ("no", "")):
        return False
    if pg := PG_NAME.fullmatch(name):
        token = pg[1]
        return (labels.get("com.perfectutilitares.release-test") == token
                and host["NetworkMode"] == "perfectutilitares-release-net-" + token
                and not ports(doc)
                and all(mount["Type"] == "tmpfs" for mount in doc["Mounts"]))
    if not (e2e := E2E_NAME.fullmatch(name)):
        return False
    role = e2e[1]
    return (bool(re.fullmatch(r"[a-f0-9]{40}", labels.get("org.opencontainers.image.revision", "")))
            and ((role == "solver" and host["AutoRemove"] and host["NetworkMode"] == "bridge"
                  and all(port["HostIp"] in ("127.0.0.1", "::1") for port in ports(doc)))
                 or (role in ("office", "pdf-worker") and not ports(doc)
                     and host["NetworkMode"] == ("none" if role == "office" else "bridge")))
            and all((mount["Type"] == "volume"
                     and mount["Name"].startswith(name.removesuffix("-" + role) + "-"))
                    or (mount["Type"] == "bind" and Path("/tmp") in Path(mount["Source"]).parents)
                    for mount in doc["Mounts"]))


def protected_inventory(running):
    require(PERSISTENT_NAMES <= running.keys(), "required persistent service not running")
    persistent, transient = {}, {}
    for name, cid in running.items():
        if CANDIDATES.get(name.removeprefix(PREFIX)) == (cid, "running") and name.startswith(PREFIX):
            continue
        if name not in PERSISTENT_NAMES and (E2E_NAME.fullmatch(name) or PG_NAME.fullmatch(name)):
            try:
                if disposable(name, inspect(cid)):
                    transient[name] = cid
                    continue
            except subprocess.CalledProcessError:
                # A helper may finish during inventory; only admit disappearance after
                # inspecting it successfully. An unproven ID remains protected.
                pass
        persistent[name] = cid
    return persistent, transient


def verified(role, cid, status):
    doc = inspect(cid)
    host = doc["HostConfig"]
    require(doc["Name"] == "/" + PREFIX + role and doc["State"]["Status"] == status,
            "target name or status changed")
    require(doc["Config"]["Labels"]["org.opencontainers.image.revision"] == REVISION, "target revision changed")
    require(not host["Privileged"] and host["RestartPolicy"]["Name"] in ("no", ""), "target privileges changed")
    require(all(port["HostIp"] in ("127.0.0.1", "::1") for port in ports(doc)), "target exposes public ports")
    if role in ("office", "pdf-worker"):
        require(not ports(doc), "office or worker exposes ports")
    if role == "office":
        require(host["NetworkMode"] == "none", "office is no longer isolated")
    for mount in doc["Mounts"]:
        if mount["Type"] == "volume":
            require(role in ("office", "pdf-worker") and mount["Name"].startswith(PREFIX.removesuffix("-")),
                    "unexpected named volume")
        else:
            path = Path(mount["Source"])
            require(mount["Type"] == "bind" and (SOURCE in path.parents or Path("/tmp") in path.parents),
                    "unexpected target mount")
    if status == "running":
        pid = doc["State"]["Pid"]
        require(pid > 0, "target process missing")
        require(not command("nsenter", "--target", str(pid), "--net", "ss", "-Htn",
                            "state", "established").strip(), "target has active connections")
    return doc


def verify_targets():
    docs = {role: verified(role, *item) for role, item in CANDIDATES.items()}
    volumes = [{mount["Name"] for mount in docs[role]["Mounts"] if mount["Type"] == "volume"}
               for role in ("office", "pdf-worker")]
    require(len(volumes[0]) == 1 and volumes[0] == volumes[1], "isolated socket volume changed")
    users = set(command("docker", "ps", "-aq", "--no-trunc",
                        "--filter", "volume=" + next(iter(volumes[0]))).split())
    require(users == {docs["office"]["Id"], docs["pdf-worker"]["Id"]}, "unexpected socket volume user")


def absent_targets(current):
    return sum(cid not in current.values() and PREFIX + role not in current
               for role, (cid, _) in CANDIDATES.items())


def free_bytes():
    root = os.statvfs("/")
    return root.f_bavail * root.f_frsize


def run(mode):
    stage = "preflight"
    report = {"mode": mode, "result": "refused", "removed_or_absent": None,
              "stop_completed": 0, "remove_completed": 0,
              "observed_root_free_bytes_delta": None}
    baseline = None
    try:
        if mode != "--reconcile":
            verify_checkout()
        initial = inventory()
        absent = absent_targets(initial)
        report.update(targets=len(CANDIDATES), absent_at_start=absent)
        persistent, transient = protected_inventory(inventory(running=True))
        report.update(protected_at_start=len(persistent), proven_transient_at_start=len(transient))
        if mode == "--reconcile":
            require(absent == len(CANDIDATES), "retirement not complete; reconciliation cannot modify it")
        else:
            require(absent == 0, "target set changed; use read-only reconciliation if all were removed")
            verify_targets()
        if mode == "--apply":
            # Only the apply window gets a disk delta, never a reconciliation of old work.
            baseline = free_bytes()
            for role, (cid, status) in CANDIDATES.items():
                stage = f"recheck:{role}"
                verified(role, cid, status)
                if status == "running":
                    stage = f"stop:{role}"
                    command("docker", "stop", "--time", "8", cid)
                    report["stop_completed"] += 1
                if cid in inventory().values():
                    stage = f"remove:{role}"
                    command("docker", "container", "rm", cid)
                    report["remove_completed"] += 1
        stage = "postcheck:targets"
        report["removed_or_absent"] = absent_targets(inventory())
        require(report["removed_or_absent"] == (0 if mode == "--dry-run" else len(CANDIDATES)),
                "target presence does not match mode")
        stage = "postcheck:persistent"
        running = inventory(running=True)
        lost = sorted(name for name, cid in persistent.items() if running.get(name) != cid)
        report.update(persistent_missing=lost, protected_preserved=len(persistent) - len(lost),
                      proven_transient_ended=sum(running.get(name) != cid for name, cid in transient.items()))
        require(not lost, "protected service changed ID or stopped")
        report["result"] = "ok"
        stage = "complete"
    except (KeyError, OSError, ValueError, subprocess.SubprocessError) as error:
        report["reason"] = str(error) if type(error) is ValueError else type(error).__name__
    finally:
        if report["removed_or_absent"] is None and baseline is not None:
            try:
                report["removed_or_absent"] = absent_targets(inventory())
            except (OSError, ValueError, subprocess.SubprocessError):
                report["target_measurement"] = "unavailable"
        if baseline is not None:
            try:
                report["observed_root_free_bytes_delta"] = free_bytes() - baseline
            except OSError:
                report["disk_measurement"] = "unavailable"
                if report["result"] == "ok":
                    report["result"] = "refused"
                    stage = "postcheck:measurement"
        print(json.dumps({**report, "stage": stage}, sort_keys=True), flush=True)
    return 0 if report["result"] == "ok" else 1


if __name__ == "__main__":
    if sys.argv[1:] not in (["--dry-run"], ["--apply"], ["--reconcile"]):
        raise SystemExit("Specify --dry-run, --apply or --reconcile.")
    raise SystemExit(run(sys.argv[1]))
