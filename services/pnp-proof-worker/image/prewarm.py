#!/usr/bin/python3
import errno
import shutil
import subprocess

from runtime import BASE, TOOLCHAIN, clean_env


def move_tree(source, target):
    try:
        source.rename(target)
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
        # OverlayFS can expose lower-layer directories across a rename boundary.
        shutil.copytree(source, target, symlinks=True)
        shutil.rmtree(source)


def main():
    outside = BASE / "lean/PEqualNP/Outside"
    aside = BASE.parent / "prewarm-outside"
    if aside.exists() or aside.is_symlink():
        raise RuntimeError("The prewarm holding path is already occupied.")
    if outside.is_symlink() or (outside.exists() and not outside.is_dir()):
        raise RuntimeError("Expected an ordinary outside source directory.")
    held = outside.is_dir()
    if held:
        move_tree(outside, aside)
    try:
        environment = clean_env()
        environment.update(HOME="/tmp", PEQUALNP_HOME="/tmp/pnp-prewarm-queue", PEQUALNP_REAL_LAKE=str(TOOLCHAIN / "lake"))
        subprocess.run([str(BASE / "tools/bin/lake"), "build", "checklemma", "+Mathlib", "+PEqualNP.Defs"], cwd=BASE / "lean", env=environment, check=True, timeout=7200)
    finally:
        if outside.exists() or outside.is_symlink():
            raise RuntimeError("An outside source directory appeared during trusted image preparation.")
        if held:
            move_tree(aside, outside)
    for suffix in ("lib/lean", "ir"):
        artifact = BASE / f"lean/.lake/build/{suffix}/PEqualNP/Outside"
        if artifact.exists() and any(artifact.rglob("*")):
            raise RuntimeError("Image preparation compiled outside code.")


if __name__ == "__main__":
    main()
