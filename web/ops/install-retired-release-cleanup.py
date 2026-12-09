#!/usr/bin/env python3
"""Integrate the scoped cache cleaner into the existing host maintenance job."""

import argparse
import ast
import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile


ROUTINE = Path("/usr/local/sbin/server-maintenance-cleanup")
LOCK = Path("/run/lock/server-operations.lock")
HELPER = Path("/usr/local/libexec/perfectutilitares-retired-release-cleanup.py")
BACKUPS = Path("/var/backups/perfectutilitares-maintenance")
ANCHOR = b"  cleanup_docker\n  cleanup_journal\n  cleanup_apt\n\n  if ! host_ready; then\n"
INSERT_BEFORE = b"\n  if ! host_ready; then\n"
MARKER = b"# BEGIN PERFECTUTILITARES RETIRED RELEASE CLEANUP"
END = b"# END PERFECTUTILITARES RETIRED RELEASE CLEANUP"
LEGACY_HOOK = b"""  # BEGIN PERFECTUTILITARES RETIRED RELEASE CLEANUP
  local retired_release_mode=--apply
  if [[ "${DRY_RUN}" == 'true' ]]; then
    retired_release_mode=--dry-run
  fi
  /usr/bin/python3 -I -B /usr/local/libexec/perfectutilitares-retired-release-cleanup.py \\
    "${retired_release_mode}" --lock-file "${LOCK_FILE}" --lock-fd 9
  # END PERFECTUTILITARES RETIRED RELEASE CLEANUP
"""
HOOK = LEGACY_HOOK.replace(
    b"  local retired_release_mode=--apply",
    b"  local retired_release_mode=--apply retired_release_rc=0",
).replace(
    b"  /usr/bin/python3",
    b"  if /usr/bin/python3",
).replace(
    b"--lock-fd 9\n",
    b"""--lock-fd 9; then
    :
  else
    retired_release_rc=$?
    warn 'A limpeza dos releases encerrados nao concluiu; validando servicos ativos.'
  fi
""",
)
POST_ANCHOR = b'  verify_running_containers_preserved\n  run_resource_guard\n  show_resource_usage\n\n  disk_after='
POST_GUARD = b"""  # BEGIN PERFECTUTILITARES RETIRED RELEASE RESULT
  if (( retired_release_rc != 0 )); then
    record_status failed retired-release-cleanup "${disk_before}" || warn 'Falha ao registrar erro da manutencao.'
    return "${retired_release_rc}"
  fi
  # END PERFECTUTILITARES RETIRED RELEASE RESULT

"""
POST_INTEGRATED = POST_ANCHOR.replace(b"  disk_after=", POST_GUARD + b"  disk_after=")
RESULT_MARKERS = (b"# BEGIN PERFECTUTILITARES RETIRED RELEASE RESULT", b"# END PERFECTUTILITARES RETIRED RELEASE RESULT")


def render_hook(raw):
    integrated = ANCHOR.replace(INSERT_BEFORE, b"\n" + HOOK + INSERT_BEFORE, 1)
    legacy = ANCHOR.replace(INSERT_BEFORE, b"\n" + LEGACY_HOOK + INSERT_BEFORE, 1)
    markers = tuple(raw.count(marker) for marker in (MARKER, END, *RESULT_MARKERS))
    if (markers == (1, 1, 1, 1) and raw.count(integrated) == raw.count(POST_INTEGRATED) == 1
        and ANCHOR not in raw and POST_ANCHOR not in raw):
        return raw
    if (markers == (1, 1, 0, 0) and raw.count(legacy) == raw.count(POST_ANCHOR) == 1
        and ANCHOR not in raw):
        return raw.replace(legacy, integrated, 1).replace(POST_ANCHOR, POST_INTEGRATED, 1)
    if any(markers):
        raise ValueError("Integracao divergente; revisar sem sobrescrever.")
    if raw.count(ANCHOR) != 1 or raw.count(POST_ANCHOR) != 1:
        raise ValueError("Trecho esperado da rotina nao encontrado ou ambiguo.")
    return raw.replace(ANCHOR, integrated, 1).replace(POST_ANCHOR, POST_INTEGRATED, 1)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def verify_previous_helper(previous, expected):
    if (digest(previous) if previous is not None else None) != expected:
        raise ValueError("SHA-256 do auxiliar instalado diverge; nada instalado.")


def read_regular(path, *, root_owned=False):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or (
            root_owned and (info.st_uid != 0 or info.st_mode & 0o022)
        ):
            raise ValueError(f"Arquivo nao regular ou sem protecao esperada: {path}.")
        return stream.read(), info


def root_directory(path, mode, *, create):
    if create:
        path.mkdir(mode=mode, exist_ok=True)
    if not path.exists() and not path.is_symlink():
        return
    info = path.lstat()
    if path.resolve(strict=True) != path or not stat.S_ISDIR(info.st_mode) or (
        info.st_uid != 0 or info.st_mode & (0o077 if mode == 0o700 else 0o022)
    ):
        raise ValueError(f"Diretorio sem protecao esperada: {path}.")


def atomic_write(path, data, mode, gid):
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchown(stream.fileno(), 0, gid)
            os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def install(args):
    import fcntl

    if os.geteuid() != 0:
        raise ValueError("Execute com sudo para verificar a rotina e a trava oficiais.")
    with os.fdopen(os.open(LOCK, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK), "r+b") as lock:
        info = os.fstat(lock.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError("A trava global nao tem a protecao esperada.")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("Trava global ocupada; nada instalado.") from error
        root_directory(ROUTINE.parent, 0o755, create=False)
        root_directory(HELPER.parent, 0o755, create=False)
        root_directory(BACKUPS, 0o700, create=False)
        raw, routine_info = read_regular(ROUTINE, root_owned=True)
        if digest(raw) != args.expected_sha256:
            raise ValueError("SHA-256 da rotina diverge; nada instalado.")
        candidate = render_hook(raw)
        helper, _ = read_regular(Path(__file__).with_name(HELPER.name))
        if digest(helper) != args.helper_sha256:
            raise ValueError("SHA-256 do auxiliar diverge; nada instalado.")
        ast.parse(helper, filename=HELPER.name)
        subprocess.run(
            ["/usr/bin/bash", "--noprofile", "--norc", "-n"],
            input=candidate,
            check=True,
            env={"PATH": "/usr/bin"},
        )
        try:
            previous_helper, helper_info = read_regular(HELPER, root_owned=True)
        except FileNotFoundError:
            previous_helper, helper_info = None, None
        verify_previous_helper(previous_helper, args.expected_helper_sha256)
        shell_changed = candidate != raw
        if not shell_changed and previous_helper == helper:
            print(f"Integracao ja instalada; rotina SHA-256 {digest(raw)}.")
            return
        if not args.apply:
            print(f"Simulacao: rotina {digest(raw)} -> {digest(candidate)}; auxiliar {digest(helper)}.")
            return

        root_directory(BACKUPS, 0o700, create=True)
        root_directory(HELPER.parent, 0o755, create=True)
        backup = Path(tempfile.mkdtemp(prefix="retired-releases-", dir=BACKUPS))
        atomic_write(backup / ROUTINE.name, raw, stat.S_IMODE(routine_info.st_mode), routine_info.st_gid)
        if previous_helper is not None:
            atomic_write(backup / HELPER.name, previous_helper, stat.S_IMODE(helper_info.st_mode), helper_info.st_gid)
        if previous_helper != helper:
            atomic_write(HELPER, helper, 0o755, 0)
        try:
            if shell_changed:
                atomic_write(ROUTINE, candidate, stat.S_IMODE(routine_info.st_mode), routine_info.st_gid)
        except OSError:
            if helper_info is not None and previous_helper != helper:
                atomic_write(HELPER, previous_helper, stat.S_IMODE(helper_info.st_mode), helper_info.st_gid)
            elif helper_info is None:
                # First installation: only this invocation could have created the new helper.
                HELPER.unlink()
            raise
        print(f"Integracao instalada: {digest(candidate)}; auxiliar {digest(helper)}; retorno {backup}.")


def sha256_arg(value):
    if not re.fullmatch(r"[0-9a-f]{64}", value):
        raise argparse.ArgumentTypeError("Forneca o SHA-256 em hexadecimal minusculo.")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="Simula sem gravar (padrao).")
    mode.add_argument("--apply", action="store_true", help="Instala; nao dispara limpeza.")
    parser.add_argument("--expected-sha256", required=True, type=sha256_arg)
    parser.add_argument("--helper-sha256", required=True, type=sha256_arg)
    parser.add_argument(
        "--expected-helper-sha256", type=sha256_arg,
        help="SHA-256 do auxiliar instalado; omita somente na primeira instalacao.",
    )
    try:
        install(parser.parse_args())
    except (OSError, ValueError, SyntaxError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Instalacao recusada: {error}\n")


if __name__ == "__main__":
    main()
