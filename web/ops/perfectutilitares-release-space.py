#!/usr/bin/env python3
"""Check the free space needed for one PerfectUtilitares release phase."""

import argparse
import os
import posixpath
import sys

GIB = 1024 ** 3
FLOOR_BYTES = 30 * GIB
MAX_RESERVE_GIB = ((1 << 64) - 1) // GIB


def bytes_and_gib(size):
    return f"{size} B ({size / GIB:.2f} GiB)"


def filesystem_space(path, expected_device):
    # O_PATH can inspect Docker's directory without requiring read access to it.
    fd = os.open(path, os.O_PATH | os.O_DIRECTORY)
    try:
        device = os.fstat(fd).st_dev
        if device != expected_device:
            raise ValueError(f"unexpected device {device}, expected {expected_device}")
        info = os.fstatvfs(fd)
    finally:
        os.close(fd)

    if info.f_flag & os.ST_RDONLY:
        raise ValueError(f"device {device} is read-only")
    if (info.f_frsize <= 0 or info.f_blocks <= 0
            or not 0 <= info.f_bavail <= info.f_bfree <= info.f_blocks):
        raise ValueError(f"device {device} returned invalid filesystem counters")
    return device, info.f_bavail * info.f_frsize, info.f_blocks * info.f_frsize


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--reserve-gib", type=int, required=True)
    parser.add_argument(
        "--filesystem", nargs=2, action="append", required=True,
        metavar=("PATH", "EXPECTED_DEVICE"),
        help="absolute directory and expected decimal st_dev, repeated for each path",
    )
    args = parser.parse_args(argv)
    if not 0 <= args.reserve_gib <= MAX_RESERVE_GIB:
        parser.error(f"--reserve-gib must be an integer between 0 and {MAX_RESERVE_GIB}")

    targets = {}
    for path, expected_device in args.filesystem:
        if not path.startswith("/") or path.startswith("//") or ".." in path.split("/"):
            parser.error(f"expected an absolute directory without '..', got {path!r}")
        try:
            device = int(expected_device)
        except ValueError:
            parser.error(f"{path!r}: expected a decimal device ID")
        if not expected_device.isascii() or not expected_device.isdecimal():
            parser.error(f"{path!r}: expected a non-negative decimal device ID")
        normalized = posixpath.normpath(path)
        if normalized in targets:
            parser.error(f"duplicate filesystem path {path!r}")
        targets[normalized] = device
    if len(targets) < 2:
        parser.error("provide at least two distinct --filesystem paths")

    reserve = args.reserve_gib * GIB
    required = reserve + FLOOR_BYTES
    minimum = (
        f"reserve={bytes_and_gib(reserve)} "
        f"floor_after_reserve={bytes_and_gib(FLOOR_BYTES)} "
        f"minimum_available={bytes_and_gib(required)}"
    )
    failed = False
    for path, expected_device in targets.items():
        try:
            device, available, total = filesystem_space(path, expected_device)
        except (AttributeError, OSError, ValueError) as error:
            failed = True
            print(
                f"STORAGE_CAPACITY_UNAVAILABLE path={path!r} "
                f"expected_device={expected_device} {minimum} error={error}",
                file=sys.stderr,
            )
            continue

        remaining = available - reserve
        occupied = 100 * (total - remaining) / total
        details = (
            f"path={path!r} device={device} available={bytes_and_gib(available)} "
            f"{minimum} projected_available={bytes_and_gib(remaining)} "
            f"projected_occupancy_info={occupied:.2f}%"
        )
        if available < required:
            failed = True
            print(
                f"STORAGE_CAPACITY_LOW {details} missing={bytes_and_gib(required - available)}",
                file=sys.stderr,
            )
        else:
            print(f"STORAGE_CAPACITY_OK {details}")
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
