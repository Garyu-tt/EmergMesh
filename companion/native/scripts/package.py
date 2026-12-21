#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Package native outputs and complete corresponding ExoUI source reproducibly."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

from verify_pe import PEVerificationError, verify_native_pe, verify_release

VERSION = "0.6.0"
ROOT = Path(__file__).resolve().parents[1]
REPOSITORY = ROOT.parent.parent
APP_TEST_NAMES = (
    "EmergMeshCoreTests.exe", "EmergMeshLayoutTests.exe", "EmergMeshPlatformTests.exe",
    "EmergMeshLiveTests.exe", "EmergMeshLiveHttpTests.exe", "EmergMeshTopologyTests.exe",
)
EXOUI_TEST_NAMES = (
    "exoui_widget_tests.exe", "exoui_layout_tests.exe", "exoui_polish_tests.exe",
    "exoui_graph_tests.exe", "exoui_win32_input_tests.exe", "exoui_win32_dialog_tests.exe",
    "exoui_consumer_example.exe",
)
TEST_NAMES = APP_TEST_NAMES + EXOUI_TEST_NAMES
BENCHMARK_NAMES = ("exoui_graph_benchmark.exe",)
SKIP_DIRECTORIES = {"build", "dist", "qa", "data", ".git", "__pycache__", "node_modules", ".venv", ".vs", "CMakeFiles"}
EXOUI_REQUIRED = (
    "CMakeLists.txt", "LICENSE", "THIRD_PARTY.md", "LICENSES/Lucide-1.31.0.txt",
    "include/exoui/widgets.hpp", "include/exoui/win32_host.hpp", "include/exoui/shell.hpp",
    "include/exoui/dialog.hpp", "include/exoui/ecosystem.hpp", "src/widgets.cpp",
    "src/icons.cpp", "src/shell.cpp", "src/win32_host.cpp", "src/dialog_win32.cpp",
    "include/exoui/motion.hpp", "include/exoui/feedback.hpp", "include/exoui/graph.hpp",
    "src/motion.cpp", "src/feedback.cpp", "src/graph.cpp", "tests/polish_tests.cpp",
    "tests/graph_tests.cpp", "tests/win32_input_tests.cpp", "examples/graph_benchmark.cpp",
    "assets/lucide-1.31.0/manifest.json", "tools/generate_icons.py", "cmake/ExoUIConfig.cmake.in",
)


def sha_bytes(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def sha(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def normalized(content: bytes) -> bytes:
    """Git may use CRLF on Windows; license text must otherwise be identical."""
    return content.replace(b"\r\n", b"\n")


def skipped(relative: Path) -> bool:
    return any(part in SKIP_DIRECTORIES or part.startswith(("build-", "build_", "cmake-build-"))
               for part in relative.parts[:-1]) or relative.name in {".git", "CMakeCache.txt"}


def source_files(directory: Path, omit_dependency: bool = False) -> dict[str, bytes]:
    files = {}
    for path in sorted(directory.rglob("*")):
        relative = path.relative_to(directory)
        if skipped(relative):
            continue
        if omit_dependency and relative.parts[:2] == ("dependencies", "exoui"):
            continue
        if path.is_symlink():
            raise ValueError(f"Source packaging refuses a symbolic link: {path}")
        if path.is_file():
            files[relative.as_posix()] = path.read_bytes()
    return files


def tree_manifest(files: dict[str, bytes]) -> tuple[str, dict]:
    records = {name: {"bytes": len(content), "sha256": sha_bytes(content)}
               for name, content in sorted(files.items())}
    canonical = json.dumps(records, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return sha_bytes(canonical), records


def cache_dependency(build: Path) -> Path | None:
    # MSVC places executables in build/Release while its cache stays in build.
    for cache in (build / "CMakeCache.txt", build.parent / "CMakeCache.txt"):
        if not cache.is_file():
            continue
        for line in cache.read_text(encoding="utf-8").splitlines():
            if line.startswith("EXOUI_SOURCE_DIR:") and "=" in line:
                value = line.split("=", 1)[1]
                if value:
                    result = Path(value)
                    return (result if result.is_absolute() else cache.parent / result).resolve()
    return None


def built_binary(build: Path, name: str, shared: bool = False) -> Path:
    """Resolve only known CMake output locations, never an arbitrary recursive hit."""
    candidates = [build / name]
    if shared:
        candidates.append(build / "exoui" / name)
        if build.name in {"Debug", "Release", "RelWithDebInfo", "MinSizeRel"}:
            candidates.append(build.parent / "exoui" / build.name / name)
    found = []
    for path in candidates:
        if path.is_symlink():
            raise ValueError(f"Build output is a symbolic link: {path}")
        if path.is_file():
            found.append(path)
    if not found:
        hint = " Configure EXOUI_BUILD_TESTS=ON and EXOUI_BUILD_EXAMPLES=ON." if shared else ""
        raise ValueError(f"Required build output is missing: {name}.{hint}")
    if len(found) > 1 and len({sha(path) for path in found}) != 1:
        raise ValueError(f"Conflicting build outputs for {name}; remove the stale duplicate or use a clean build directory.")
    return found[0]


def dependency(build: Path, require_lock: bool = False) -> tuple[Path, dict[str, bytes], dict]:
    cached = cache_dependency(build)
    if require_lock and (cached is None or not cached.is_dir()):
        raise ValueError("Release packaging requires an existing EXOUI_SOURCE_DIR from CMakeCache.txt; rebuild with the intended source.")
    override = os.environ.get("EM_EXOUI_SOURCE")
    selected = Path(override).resolve() if override else (cached or ROOT / "dependencies" / "exoui")
    selected = selected.resolve()
    for name in EXOUI_REQUIRED:
        if not (selected / name).is_file():
            raise ValueError(f"Complete ExoUI source is required; missing {selected / name}. "
                             "Set EM_EXOUI_SOURCE or configure EXOUI_SOURCE_DIR.")
    files = source_files(selected)
    tree_hash, records = tree_manifest(files)
    lock_path = ROOT / "EXOUI.lock.json"
    locked_commit = None
    if lock_path.is_file():
        lock = json.loads(lock_path.read_text(encoding="utf-8"))
        if not isinstance(lock, dict):
            raise ValueError("EXOUI.lock.json must be a JSON object.")
        locked_commit = lock.get("commit")
        locked_hash = lock.get("source_tree_sha256")
        if not isinstance(locked_commit, str) or not re.fullmatch(r"[0-9a-f]{40}", locked_commit):
            raise ValueError("EXOUI.lock.json must contain a complete lowercase commit SHA.")
        if not isinstance(locked_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", locked_hash):
            raise ValueError("EXOUI.lock.json must contain a complete lowercase source_tree_sha256.")
        if locked_hash != tree_hash:
            raise ValueError("Selected ExoUI source differs from EXOUI.lock.json; refusing stale or substituted dependency source.")
    elif require_lock:
        raise ValueError("Release packaging requires EXOUI.lock.json with the reviewed commit and source_tree_sha256; unlocked source is only supported by development probes.")
    if override and cached and cached.is_dir() and cached != selected:
        if tree_manifest(source_files(cached))[0] != tree_hash:
            raise ValueError("EM_EXOUI_SOURCE differs from the ExoUI source used by CMake; rebuild with the intended source.")
    git_info = {"repository_head": None, "worktree_modified": None}
    try:
        top = subprocess.check_output(["git", "-C", str(selected), "rev-parse", "--show-toplevel"], stderr=subprocess.DEVNULL, text=True).strip()
        if Path(top).resolve() == selected:
            git_info["repository_head"] = subprocess.check_output(["git", "-C", str(selected), "rev-parse", "HEAD"], text=True).strip()
            git_info["worktree_modified"] = bool(subprocess.check_output(["git", "-C", str(selected), "status", "--porcelain"], text=True).strip())
    except (OSError, subprocess.CalledProcessError):
        pass
    provenance = {
        "repository": "https://github.com/Garyu-tt/ExoUI", **git_info,
        "locked_commit": locked_commit, "lock_present": lock_path.is_file(),
        "head_is_not_a_source_pin_when_modified": True,
        "source_tree_sha256": tree_hash, "files": records,
        "bundled_path": "companion/native/dependencies/exoui",
        "source_selection": "EM_EXOUI_SOURCE" if override else ("CMakeCache:EXOUI_SOURCE_DIR" if cached else "bundled dependency"),
    }
    return selected, files, provenance


def validate_notices(exoui_files: dict[str, bytes]) -> None:
    required = {
        "ExoUI-MIT.txt": "LICENSE",
        "ExoUI-THIRD_PARTY.md": "THIRD_PARTY.md",
        "Lucide-1.31.0.txt": "LICENSES/Lucide-1.31.0.txt",
    }
    bundle = normalized((ROOT / "LICENSES" / "Exoboot-artwork-LICENSES.md").read_bytes())
    for local_name, upstream_name in required.items():
        content = normalized(exoui_files[upstream_name])
        if normalized((ROOT / "LICENSES" / local_name).read_bytes()) != content:
            raise ValueError(f"License notice differs from the selected ExoUI source: {local_name}")
        if content not in bundle:
            raise ValueError(f"Installer resource 104 omits the complete current notice: {local_name}")
    historical = normalized((ROOT / "LICENSES" / "Historical-Exoboot-artwork-LICENSES.md").read_bytes())
    if historical not in bundle:
        raise ValueError("Installer notice bundle omits the preserved historical Exoboot notice.")


def archive(path: Path, files: dict[str, bytes]) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as target:
        for name, content in sorted(files.items()):
            member = PurePosixPath(name)
            if member.is_absolute() or ".." in member.parts or "\\" in name:
                raise ValueError(f"Unsafe archive member: {name}")
            item = zipfile.ZipInfo(name, (2026, 12, 18, 0, 0, 0))
            item.compress_type = zipfile.ZIP_DEFLATED
            item.external_attr = 0o100644 << 16
            target.writestr(item, content)
    with zipfile.ZipFile(path) as check:
        if check.testzip() is not None:
            raise ValueError("Archive CRC failure")


def source_bundle(exoui_files: dict[str, bytes], provenance: dict,
                  excluded_paths: tuple[Path, ...] = ()) -> dict[str, bytes]:
    prefix = PurePosixPath(f"EmergMesh-Companion-{VERSION}")
    source = {}
    for name, content in source_files(ROOT, omit_dependency=True).items():
        original = ROOT / name
        if any(original.is_relative_to(path) for path in excluded_paths):
            continue
        source[str(prefix / "companion" / "native" / name)] = content
    for name, content in exoui_files.items():
        source[str(prefix / "companion" / "native" / "dependencies" / "exoui" / name)] = content
    source[str(prefix / "companion" / "native" / "dependencies" / "ExoUI-SOURCE.json")] = (json.dumps(provenance, indent=2) + "\n").encode("utf-8")
    required_repository_files = ("README.md", ".github/workflows/companion-native.yml", ".github/workflows/companion-r05.yml")
    for name in required_repository_files:
        path = REPOSITORY / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"Required repository source is missing: {name}")
        source[str(prefix / name)] = path.read_bytes()
    # Keep any additional Companion-specific workflows with their source tools.
    for path in sorted((REPOSITORY / ".github" / "workflows").glob("companion-*.yml")):
        if path.is_symlink():
            raise ValueError(f"Source packaging refuses a symbolic link: {path}")
        source[str(prefix / path.relative_to(REPOSITORY).as_posix())] = path.read_bytes()
    gitmodules = REPOSITORY / ".gitmodules"
    if gitmodules.is_symlink():
        raise ValueError(f"Source packaging refuses a symbolic link: {gitmodules}")
    if gitmodules.is_file():
        source[str(prefix / ".gitmodules")] = gitmodules.read_bytes()
    return source


def package(build: Path, out: Path, include_source: bool = True) -> dict:
    application, setup = build / "EmergMeshCompanion.exe", build / "EmergMeshSetup.exe"
    names = (
        application.name,
        f"EmergMesh-Companion-{VERSION}-Windows-x64-Portable.zip",
        f"EmergMesh-Companion-{VERSION}-Setup-x64.exe",
        f"EmergMesh-Companion-{VERSION}-Windows-x64-Tests.zip",
        f"EmergMesh-Companion-{VERSION}-Source.zip",
    )
    if not include_source:
        # Public CI: the complete source carries the private ExoUI tree, so it is
        # never built here; the private pipeline builds the full package.
        names = names[:4]
    metadata_names = ("SHA256SUMS.txt", "build-artifacts.json")
    test_outputs = {name: built_binary(build, name, name in EXOUI_TEST_NAMES) for name in TEST_NAMES}
    benchmark_outputs = {name: built_binary(build, name, True) for name in BENCHMARK_NAMES}
    for path in (application, setup, *test_outputs.values(), *benchmark_outputs.values()):
        if not path.is_file():
            raise ValueError(f"Required build output is missing: {path.name}")
        verify_native_pe(path)
    _, exoui_files, provenance = dependency(build, require_lock=True)
    validate_notices(exoui_files)
    verification = verify_release(setup, application, ROOT)
    if out.exists():
        unexpected = [path.name for path in out.iterdir()
                      if path.name not in names + metadata_names or not path.is_file() or path.is_symlink()]
        if unexpected:
            raise ValueError("Use a dedicated package output directory; unexpected entries: " + ", ".join(unexpected))
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".emergmesh-package-", dir=out.parent) as temporary:
        stage = Path(temporary)
        shutil.copyfile(application, stage / names[0])
        legal = {"NOTICE.md": (ROOT / "NOTICE.md").read_bytes()}
        for path in sorted((ROOT / "LICENSES").glob("*")):
            if path.is_file():
                legal["LICENSES/" + path.name] = path.read_bytes()
        portable = {
            **legal, "EmergMeshCompanion.exe": application.read_bytes(),
            "portable.mode": b"EmergMesh Companion portable profile\n",
            "README.md": (ROOT / "README.md").read_bytes(),
        }
        # Preserve the README's local links in the offline Portable artifact.
        for name in ("docs/install.md", "docs/build.md", "docs/architecture.md",
                     "docs/topology.md", "docs/live-r05.md", "tests/windows-test-bundle.md"):
            portable[name] = (ROOT / name).read_bytes()
        archive(stage / names[1], portable)
        shutil.copyfile(setup, stage / names[2])
        tests = {
            **legal, **{name: path.read_bytes() for name, path in test_outputs.items()},
            **{name: path.read_bytes() for name, path in benchmark_outputs.items()},
            "README.md": (ROOT / "tests" / "windows-test-bundle.md").read_bytes(),
        }
        for name in ("run_native_ui.ps1", "installer_smoke.ps1", "run_live_gateway.ps1", "measure_windows.ps1"):
            tests["tests/" + name] = (ROOT / "tests" / name).read_bytes()
        for name in ("tests/r05_bridge_integration.mjs", "tests/r05_visual_integration.mjs",
                     "labs/r05-readonly-bridge.mjs", "labs/r05-upstream.lock.json"):
            tests[name] = (ROOT / name).read_bytes()
        archive(stage / names[3], tests)
        if include_source:
            archive(stage / names[4], source_bundle(exoui_files, provenance, (stage, out)))
        records = [{"file": name, "bytes": (stage / name).stat().st_size, "sha256": sha(stage / name)}
                   for name in sorted(names)]
        manifest = {
            "version": VERSION, "format": "native Windows PE32+ x86_64", "artifacts": records,
            "embedded_resources": verification,
            "exoui": provenance if include_source else {
                key: provenance[key] for key in ("repository", "locked_commit", "source_tree_sha256")},
            "source_complete_without_private_clone": include_source,
            "isolated_r05_lab_requires_pinned_gateway_checkout": True,
            "test_executables": [{"file": name, "bytes": path.stat().st_size, "sha256": sha(path)}
                                 for name, path in sorted(test_outputs.items())],
            "benchmark_executables": [{"file": name, "bytes": path.stat().st_size, "sha256": sha(path)}
                                      for name, path in sorted(benchmark_outputs.items())],
            "test_bundle_note": "Executable inclusion is not a test result. LiveHttp requires the isolated pinned R05 gateway harness; graph benchmark measures CPU scene construction, not GPU Present.",
        }
        (stage / "SHA256SUMS.txt").write_text("".join(f"{record['sha256']}  {record['file']}\n" for record in records), encoding="utf-8")
        (stage / "build-artifacts.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        out.mkdir(parents=True, exist_ok=True)
        for name in names + metadata_names:
            os.replace(stage / name, out / name)
    return manifest


def main() -> int:
    args = sys.argv[1:]
    include_source = True
    if args[:1] == ["--public"]:
        include_source, args = False, args[1:]
    if len(args) != 2:
        print("Usage: package.py [--public] BUILD_DIRECTORY OUTPUT_DIRECTORY (requires app, installer, test EXEs and complete ExoUI source; --public omits the Source package)", file=sys.stderr)
        return 2
    try:
        result = package(Path(args[0]).resolve(), Path(args[1]).resolve(), include_source)
    except (OSError, ValueError, PEVerificationError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1
    print(json.dumps({
        "version": result["version"], "artifacts": result["artifacts"],
        "exoui_source_tree_sha256": result["exoui"]["source_tree_sha256"],
        "exoui_source_files": len(result["exoui"].get("files", {})),
        "source_complete_without_private_clone": result["source_complete_without_private_clone"],
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
