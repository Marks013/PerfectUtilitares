import argparse
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile


ARCHIVE = "host-files.tar.gz"
INVENTORY = "host-files.json"


def paths_are_separate(paths):
    return all(a != b and a not in b.parents for i, a in enumerate(paths)
               for j, b in enumerate(paths) if i != j)


def read_roots(snapshot):
    roots = json.loads((snapshot / INVENTORY).read_text(encoding="utf-8"))
    if not isinstance(roots, dict) or set(roots) != {"config", "templates", "environment"}:
        raise ValueError("Inventário de arquivos de host incompleto.")
    paths = [PurePosixPath(name) for name in roots.values()]
    if any(not path.is_absolute() or path.anchor != "/" or len(path.parts) < 3
           or ".." in path.parts for path in paths) or not paths_are_separate(paths):
        raise ValueError("Inventário contém destinos de host inválidos.")
    return {kind: PurePosixPath(name) for kind, name in roots.items()}


def archive_filter(member):
    if not (member.isdir() or member.isfile()):
        raise ValueError("O backup só aceita arquivos regulares e diretórios.")
    return member


def create(snapshot, config, environment):
    roots = configured_roots(config, environment)
    if not roots["config"].is_dir() or not roots["templates"].is_dir() or not roots["environment"].is_file():
        raise ValueError("Configuração, modelos Unimed ou arquivo de ambiente não estão disponíveis.")
    (snapshot / INVENTORY).write_text(json.dumps({kind: str(src) for kind, src in roots.items()}) + "\n",
                                       encoding="utf-8")
    read_roots(snapshot)
    with tarfile.open(snapshot / ARCHIVE, "w:gz") as archive:
        for root in roots.values():
            archive.add(root, arcname=str(root).lstrip("/"), filter=archive_filter)
    verify(snapshot)


def verify(snapshot, extract_to=None):
    roots = read_roots(snapshot)
    found = {}
    with tarfile.open(snapshot / ARCHIVE, "r:gz") as archive:
        for member in archive.getmembers():
            archive_filter(member)
            path = PurePosixPath("/" + member.name)
            if (member.name.startswith("/") or ".." in path.parts or path in found
                    or not any(path == root or root in path.parents for root in roots.values())):
                raise ValueError("O arquivo contém entradas duplicadas ou fora do inventário.")
            found[path] = member
        for kind, root in roots.items():
            member = found.get(root)
            if member is None or not (member.isfile() if kind == "environment" else member.isdir()):
                raise ValueError("O arquivo não contém todos os itens esperados.")
        if not any(entry.isfile() and roots["templates"] in path.parents for path, entry in found.items()):
            raise ValueError("O arquivo não contém modelos Unimed.")
        if extract_to is not None:
            archive.extractall(extract_to, members=found.values(), filter="fully_trusted")
    return roots


def copy_item(source, destination):
    mode = source.stat().st_mode
    if stat.S_ISDIR(mode):
        destination.mkdir(mode=0o700)
        for child in source.iterdir():
            copy_item(child, destination / child.name)
    else:
        shutil.copyfile(source, destination)
    info = source.stat()
    os.chown(destination, info.st_uid, info.st_gid)
    shutil.copystat(source, destination)


def journal_path(stage):
    return stage / "host-files-swap.json"


def configured_roots(config, environment):
    result = subprocess.run(
        ["docker", "compose", "config", "--no-env-resolution", "--format", "json", "app"],
        check=True, capture_output=True, text=True,
    )
    volumes = json.loads(result.stdout)["services"]["app"]["volumes"]
    mounts = [mount for mount in volumes if mount["target"] == "/data/unimed-templates"]
    if len(mounts) != 1 or mounts[0]["type"] != "bind" or not Path(mounts[0]["source"]).is_absolute():
        raise ValueError("Não foi possível identificar o armazenamento ativo de modelos Unimed.")
    return {
        "config": config.resolve(),
        "templates": Path(mounts[0]["source"]).resolve(),
        "environment": environment.resolve(),
    }


def apply(snapshot, stage, config, environment):
    roots = read_roots(snapshot)
    if roots != configured_roots(config, environment):
        raise ValueError("O inventário diverge dos destinos ativos deste ambiente.")
    staging = stage / "files"
    staging.mkdir(mode=0o700)
    verify(snapshot, staging)
    journal = []
    journal_path(stage).write_text("[]\n", encoding="utf-8")
    for root in roots.values():
        target = Path(root)
        if target.parent.resolve(strict=True) != target.parent or target.is_symlink():
            raise ValueError("O destino da restauração deve ter pais reais e não pode ser um link.")
        if os.path.ismount(target):
            raise ValueError("O destino da restauração não pode ser um ponto de montagem.")
        swap = Path(tempfile.mkdtemp(prefix=".perfectutilitares-restore-", dir=target.parent))
        source = staging / root.relative_to("/")
        next_path = swap / "restored"
        previous = swap / "previous"
        journal.append({"target": str(target), "swap": str(swap), "existed": target.exists()})
        pending = stage / "host-files-swap.pending"
        pending.write_text(json.dumps(journal) + "\n", encoding="utf-8")
        pending.replace(journal_path(stage))
        copy_item(source, next_path)
        if target.exists():
            target.rename(previous)
        next_path.rename(target)
    shutil.rmtree(staging)


def rollback(stage):
    journal = journal_path(stage)
    if not journal.exists():
        return
    for entry in reversed(json.loads(journal.read_text(encoding="utf-8"))):
        target, swap = Path(entry["target"]), Path(entry["swap"])
        previous = swap / "previous"
        if previous.exists():
            if target.exists():
                target.rename(swap / "failed")
            previous.rename(target)
        elif not entry["existed"] and target.exists() and not (swap / "restored").exists():
            target.rename(swap / "failed")
        shutil.rmtree(swap)
    journal.unlink()
    staging = stage / "files"
    if staging.exists():
        shutil.rmtree(staging)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("create", "verify", "apply", "rollback"))
    parser.add_argument("paths", nargs="+", type=Path)
    args = parser.parse_args()
    actions = {"create": create, "verify": verify, "apply": apply, "rollback": rollback}
    try:
        actions[args.action](*args.paths)
    except (KeyError, OSError, TypeError, ValueError, subprocess.CalledProcessError, tarfile.TarError):
        print("Falha ao validar ou recuperar a configuração e os modelos do backup.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
