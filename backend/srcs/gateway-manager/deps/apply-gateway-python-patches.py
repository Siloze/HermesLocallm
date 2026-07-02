#!/usr/bin/env python3
"""Apply Locallm patches to the vendored Hermes gateway Python tree.

Run this after hydrating or updating:

    deps/vendor/gateway-python/site-packages/

The script is intentionally idempotent: already-applied unified patches are
skipped, and overlay files are copied every time.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


RUNTIME_DIR = Path(__file__).resolve().parent
PATCH_ROOT = RUNTIME_DIR / "patches" / "gateway-python"
DEFAULT_SITE_PACKAGES = RUNTIME_DIR / "vendor" / "gateway-python" / "site-packages"


def _run(command: list[str], *, cwd: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        cwd=str(cwd),
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        check=False,
    )


def _apply_unified_patches(site_packages: Path) -> None:
    patches_dir = PATCH_ROOT / "patches"
    if not patches_dir.exists():
        return
    for patch_file in sorted(patches_dir.glob("*.patch")):
        check = _run(["git", "apply", "--check", str(patch_file)], cwd=site_packages)
        if check.returncode == 0:
            apply = _run(["git", "apply", str(patch_file)], cwd=site_packages)
            if apply.returncode != 0:
                raise SystemExit(f"Failed to apply {patch_file}:\n{apply.stdout}")
            print(f"applied patch: {patch_file.relative_to(RUNTIME_DIR)}")
            continue

        reverse_check = _run(
            ["git", "apply", "--reverse", "--check", str(patch_file)],
            cwd=site_packages,
        )
        if reverse_check.returncode == 0:
            print(f"already applied: {patch_file.relative_to(RUNTIME_DIR)}")
            continue

        raise SystemExit(
            f"Patch does not apply cleanly: {patch_file}\n"
            f"--check output:\n{check.stdout}\n"
            f"--reverse --check output:\n{reverse_check.stdout}"
        )


def _copy_overlay(site_packages: Path) -> None:
    overlay = PATCH_ROOT / "overlay" / "site-packages"
    if not overlay.exists():
        return
    for source in sorted(item for item in overlay.rglob("*") if item.is_file()):
        if "__pycache__" in source.parts or source.suffix == ".pyc":
            continue
        relative = source.relative_to(overlay)
        target = site_packages / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        print(f"copied overlay: {relative}")


def main(argv: list[str]) -> int:
    site_packages = Path(argv[1]).resolve() if len(argv) > 1 else DEFAULT_SITE_PACKAGES
    if not site_packages.exists():
        raise SystemExit(f"site-packages path does not exist: {site_packages}")
    _apply_unified_patches(site_packages)
    _copy_overlay(site_packages)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
