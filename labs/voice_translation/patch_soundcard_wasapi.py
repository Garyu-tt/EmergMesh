"""Hash-guarded SoundCard 0.4.6 render-count fix for the isolated Windows R02 venv.

No device is opened. The package source keeps its original license and differs
by exactly one expression. Never use this helper for R01 or a global install.
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile


PATCH_ID = "soundcard-0.4.6-wasapi-render-count-r02-20261218"
ORIGINAL_SHA256 = "5ab62ea6bd3d3d2ae495241e5e7b9de5cdbd9076d4809ebbadb1ea03f463dde6"
PATCHED_SHA256 = "13c8566dcd76fe8ad09c2ef16992379c7922b7a702d472a1574cf6113065d044"
ORIGINAL_LINE = b"            towrite = self._render_available_frames()\n"
PATCHED_LINE = b"            towrite = min(self._render_available_frames(), len(data))\n"
SOURCE_RELATIVE = Path("Lib/site-packages/soundcard/mediafoundation.py")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def patched_source(source):
    if type(source) is not bytes or sha256(source) != ORIGINAL_SHA256:
        raise ValueError("SoundCard source is not the inspected 0.4.6 file")
    if source.count(ORIGINAL_LINE) != 1:
        raise ValueError("SoundCard render expression is not unique")
    changed = source.replace(ORIGINAL_LINE, PATCHED_LINE)
    if sha256(changed) != PATCHED_SHA256:
        raise ValueError("SoundCard patch did not produce the approved source")
    return changed


def player_method(source):
    """Compile only the inspected method for a fake-buffer contract check.

    Hash checking happens before parsing or execution. This does not import
    SoundCard, initialize COM, enumerate endpoints or open any audio device.
    """
    if sha256(source) not in (ORIGINAL_SHA256, PATCHED_SHA256):
        raise ValueError("unapproved SoundCard source")
    tree = ast.parse(source.decode("utf-8"))
    player = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "_Player")
    method = next(node for node in player.body if isinstance(node, ast.FunctionDef) and node.name == "play")
    return compile(ast.Module(body=[method], type_ignores=[]), "<hash-verified-SoundCard-play>", "exec")


def check_render_contract(source):
    import numpy as np
    import time

    copied, released, result = [], [], []

    class FFI:
        @staticmethod
        def memmove(destination, data, count):
            copied.append(count)
            destination[:count] = data[:count]

    class Player:
        channelmap = [0, 1]

        def _render_available_frames(self):
            return 1440  # more free space than the supplied 20 ms packet

        def _render_buffer(self, frames):
            self.buffer = bytearray(b"\x5a" * (frames * 2 * 4))
            return [self.buffer]

        def _render_release(self, frames):
            released.append(frames)
            result.append(bytes(self.buffer))

    namespace = {"numpy": np, "time": time, "_ffi": FFI()}
    exec(player_method(source), namespace)
    supplied = np.arange(960 * 2, dtype=np.float32).reshape(960, 2) / 5000
    namespace["play"](Player(), supplied)
    exact = (released == [960] and copied == [960 * 2 * 4]
             and b"".join(result) == supplied.tobytes())
    return {"provided_frames": 960, "free_frames_fixture": 1440,
            "copied_frames": [count // 8 for count in copied],
            "released_frames": released, "exact_frame_count_and_bytes": exact,
            "actual_device_opened": False}


def validated_target(venv):
    if os.name != "nt":
        raise RuntimeError("installation helper targets Windows R02 only")
    expected = Path.home() / "EmergMeshAudio-R01" / "r02" / ".venv"
    selected = Path(venv)
    if not selected.is_absolute():
        raise ValueError("venv must be absolute")
    # Refuse path aliases/junctions into the old R01 or global runtime.
    selected = selected.resolve(strict=True)
    if (os.path.normcase(str(selected)) != os.path.normcase(str(expected))
            or selected.name.casefold() != ".venv" or selected.parent.name.casefold() != "r02"
            or Path(sys.prefix).resolve(strict=True) != selected):
        raise ValueError("run using the existing isolated R02 Python only")
    target = (selected / SOURCE_RELATIVE).resolve(strict=True)
    if target != selected / SOURCE_RELATIVE:
        raise ValueError("SoundCard source cannot be an alias outside R02")
    return selected, target


def atomic_write(path, data):
    fd, name = tempfile.mkstemp(prefix=".emergmesh-soundcard-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--venv", type=Path, default=Path(sys.prefix))
    actions = parser.add_mutually_exclusive_group(required=True)
    actions.add_argument("--apply", action="store_true")
    actions.add_argument("--verify", action="store_true")
    args = parser.parse_args(argv)
    venv, target = validated_target(args.venv)
    source = target.read_bytes()
    before = sha256(source)
    if before not in (ORIGINAL_SHA256, PATCHED_SHA256):
        raise ValueError("refusing an unrecognized SoundCard source hash")
    backup_dir = venv.parent / "patch_backups"
    backup = backup_dir / (PATCH_ID + ".original.py")
    if args.apply:
        if before == ORIGINAL_SHA256:
            changed = patched_source(source)
            if not check_render_contract(changed)["exact_frame_count_and_bytes"]:
                raise RuntimeError("prepared patch failed the render contract")
            backup_dir.mkdir(exist_ok=True)
            if backup.exists():
                if sha256(backup.read_bytes()) != ORIGINAL_SHA256:
                    raise ValueError("existing backup has a different hash")
            else:
                with backup.open("xb") as stream:
                    stream.write(source)
                    stream.flush()
                    os.fsync(stream.fileno())
            atomic_write(target, changed)
        elif not backup.is_file() or sha256(backup.read_bytes()) != ORIGINAL_SHA256:
            raise ValueError("patched source has no verified R02 original backup")
    final = target.read_bytes()
    if sha256(final) != PATCHED_SHA256:
        raise RuntimeError("SoundCard patch is not applied")
    contract = check_render_contract(final)
    if not contract["exact_frame_count_and_bytes"]:
        raise RuntimeError("patched SoundCard render contract failed")
    report = {"patch_id": PATCH_ID, "source_relative_to_r02_venv": SOURCE_RELATIVE.as_posix(),
              "original_sha256": ORIGINAL_SHA256, "before_sha256": before,
              "patched_sha256": sha256(final), "actual_device_opened": False,
              "r01_or_global_runtime_modified": False, "contract": contract}
    if args.apply:
        atomic_write(backup_dir / (PATCH_ID + ".json"), (json.dumps(report, indent=2) + "\n").encode())
    print(json.dumps(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
