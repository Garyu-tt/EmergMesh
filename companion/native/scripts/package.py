#!/usr/bin/env python3
"""Package native, source, and test deliverables with deterministic ZIP metadata."""
import hashlib
import json
import os
import pathlib
import shutil
import stat
import sys
import tempfile
import zipfile
from verify_pe import (MAX_IMAGE_BYTES, MAX_NOTICE_BYTES, PEVerificationError,
                       verify_native_pe, verify_release)

root = pathlib.Path(__file__).resolve().parents[1]
repository = root.parent.parent
if len(sys.argv) != 3:
    raise SystemExit("Usage: package.py BUILD_DIRECTORY OUTPUT_DIRECTORY (requires app, installer, and all test EXEs)")
build = pathlib.Path(sys.argv[1]).resolve()
output_argument = pathlib.Path(sys.argv[2])
if output_argument.is_symlink():
    raise SystemExit("Use a dedicated package output directory; symlink not allowed")
out = output_argument.resolve()
if root.is_relative_to(build):
    raise SystemExit("Use a dedicated build directory outside the source root or below it")
version = "0.4.0"
application = build / "EmergMeshCompanion.exe"
setup = build / "EmergMeshSetup.exe"
test_names = ("EmergMeshCoreTests.exe", "EmergMeshLayoutTests.exe", "EmergMeshPlatformTests.exe")
artifact_names = (
    application.name,
    f"EmergMesh-Companion-{version}-Windows-x64-Portable.zip",
    f"EmergMesh-Companion-{version}-Setup-x64.exe",
    f"EmergMesh-Companion-{version}-Windows-x64-Tests.zip",
    f"EmergMesh-Companion-{version}-Source.zip",
)
metadata_names = ("SHA256SUMS.txt", "build-artifacts.json")
for path in (application, setup, *(build / name for name in test_names)):
    if not path.is_file():
        raise SystemExit(f"Required build output is missing: {path.name}")
def check_output():
    if out.is_symlink() or (out.exists() and not out.is_dir()):
        raise SystemExit("Use a dedicated package output directory; not a regular directory")
    if out.exists():
        # A valid destination has only the seven known names. Stop at
        # the first mismatch instead of collecting arbitrary directory entries.
        with os.scandir(out) as entries:
            for entry in entries:
                if (entry.name not in artifact_names + metadata_names
                        or not entry.is_file(follow_symlinks=False)):
                    raise SystemExit("Use a dedicated package output directory; unexpected entries: " + repr(entry.name))

check_output()
def output_identity():
    try:
        metadata = out.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISDIR(metadata.st_mode):
        raise SystemExit("package output directory changed since preflight")
    return (metadata.st_dev, metadata.st_ino)

initial_output_identity = output_identity()
# A source distribution must not dereference links into unrelated files.
# Skip the same generated directories as the source archive.
# Source ZIP members are buffered in memory; cap each ordinary source file.
MAX_SOURCE_BYTES = 16 * 1024 * 1024
MAX_SOURCE_TOTAL_BYTES = 64 * 1024 * 1024
MAX_SOURCE_FILES = 10000
excluded_source_dirs = {"build", "dist", "qa", "data", ".git", "__pycache__"}

def source_paths():
    count = 0
    initial = root.lstat()
    pending = [(root, (initial.st_dev, initial.st_ino))]
    while pending:
        directory, identity = pending.pop()
        # Directory entries may change after their parent was enumerated.
        # Reject redirected ancestry before walking even an empty directory.
        if any(item.is_symlink() for item in (directory, *directory.parents)
               if item != repository and item.is_relative_to(repository)):
            raise SystemExit(f"Refusing source symlink: {directory.relative_to(repository)}")
        current = directory.lstat()
        if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != identity:
            raise SystemExit(f"source directory changed: {directory.relative_to(repository)}")
        with os.scandir(directory) as entries:
            for entry in entries:
                path = pathlib.Path(entry.path)
                relative = path.relative_to(root)
                if entry.name in excluded_source_dirs or entry.name.startswith(".emergmesh-package-"):
                    continue
                if path.is_relative_to(out) or (build != root and path.is_relative_to(build)):
                    continue
                if entry.is_symlink():
                    raise SystemExit(f"Refusing source symlink: {relative}")
                count += 1
                if count > MAX_SOURCE_FILES:
                    raise SystemExit("invalid source file count: exceeds source entry budget")
                if entry.is_dir(follow_symlinks=False):
                    metadata = entry.stat(follow_symlinks=False)
                    if not stat.S_ISDIR(metadata.st_mode):
                        raise SystemExit(f"source directory changed: {relative}")
                    pending.append((path, (metadata.st_dev, metadata.st_ino)))
                elif entry.is_file(follow_symlinks=False):
                    yield path
                else:
                    raise SystemExit(f"Refusing non-regular source: {relative}")

# Check before copying legal notices or creating any staged deliverable.
for _ in source_paths():
    pass
def check_source(path):
    name = path.relative_to(repository)
    if any(item.is_symlink() for item in (path, *path.parents)
           if item != repository and item.is_relative_to(repository)):
        raise SystemExit(f"Refusing source symlink: {name}")
    try:
        metadata = path.lstat()
    except FileNotFoundError as error:
        raise SystemExit(f"Required regular source is missing: {name}") from error
    if not stat.S_ISREG(metadata.st_mode):
        raise SystemExit(f"Required regular source is missing: {name}")
    return metadata

def stable_metadata(before, after):
    return (before.st_size, before.st_mtime_ns, before.st_ctime_ns) == (after.st_size, after.st_mtime_ns, after.st_ctime_ns)

def read_source(path):
    # Recheck at consumption, not just at enumeration/preflight. On POSIX,
    # refuse a swapped final symlink or FIFO at open as well.
    metadata = check_source(path)
    try:
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_BINARY", 0)
                     | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    except OSError as error:
        raise SystemExit(f"Cannot open regular source: {path.relative_to(repository)}: {error}") from error
    with os.fdopen(fd, "rb") as stream:
        opened = os.fstat(stream.fileno())
        if not stat.S_ISREG(opened.st_mode):
            raise SystemExit(f"Refusing non-regular source: {path.relative_to(repository)}")
        if (metadata.st_dev, metadata.st_ino) != (opened.st_dev, opened.st_ino):
            raise SystemExit(f"source changed before open: {path.relative_to(repository)}")
        data = stream.read(MAX_SOURCE_BYTES + 1)
        if not stable_metadata(metadata, os.fstat(stream.fileno())):
            raise SystemExit(f"source changed during read: {path.relative_to(repository)}")
        if len(data) > MAX_SOURCE_BYTES:
            raise SystemExit(f"invalid source size: {path.relative_to(repository)} exceeds {MAX_SOURCE_BYTES} bytes")
        return data

for name in ("README.md", ".github/workflows/companion-native.yml"):
    check_source(repository / name)
out.parent.mkdir(parents=True, exist_ok=True)
staging = tempfile.TemporaryDirectory(prefix=".emergmesh-package-", dir=out.parent)
stage = pathlib.Path(staging.name)

# Verify private copies and package those same bytes. A concurrent build
# replacing an input after verification must not change the deliverables.
inputs = stage / "inputs"
inputs.mkdir()
def snapshot(source, destination, limit, *, metadata=None):
    copied = 0
    if metadata is None:
        metadata = source.lstat()
    if not stat.S_ISREG(metadata.st_mode):
        raise SystemExit(f"Refusing non-regular snapshot: {source.name}")
    # Never block on a FIFO swapped in after the initial check; reject links
    # at open on platforms that support O_NOFOLLOW.
    flags = (os.O_RDONLY | getattr(os, "O_BINARY", 0)
             | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0))
    fd = os.open(source, flags)
    with os.fdopen(fd, "rb") as reader:
        opened = os.fstat(reader.fileno())
        if not stat.S_ISREG(opened.st_mode):
            raise SystemExit(f"Refusing non-regular snapshot: {source.name}")
        if (metadata.st_dev, metadata.st_ino) != (opened.st_dev, opened.st_ino):
            raise SystemExit(f"source changed before open: {source.name}")
        with destination.open("wb") as writer:
            while True:
                chunk = reader.read(min(1024 * 1024, limit - copied + 1))
                if not chunk:
                    break
                if copied + len(chunk) > limit:
                    raise SystemExit(f"invalid snapshot size: {source.name} exceeds {limit} bytes")
                writer.write(chunk)
                copied += len(chunk)
        if not stable_metadata(metadata, os.fstat(reader.fileno())):
            raise SystemExit(f"source changed during read: {source.name}")
    if not copied:
        raise SystemExit(f"invalid snapshot size: {source.name} is empty")
    return copied

for path in (application, setup, *(build / name for name in test_names)):
    snapshot(path, inputs / path.name, MAX_IMAGE_BYTES)
application, setup = inputs / application.name, inputs / setup.name
(inputs / "LICENSES").mkdir()
legal_bytes = 0
def snapshot_legal(source, destination):
    global legal_bytes
    # The source enumeration is not a guarantee at consumption time.
    metadata = check_source(source)
    remaining = MAX_SOURCE_TOTAL_BYTES - legal_bytes
    if remaining <= 0:
        raise SystemExit("invalid total source size: exceeds legal snapshot budget")
    # Bound staging and subsequent in-memory legal data before verification.
    try:
        legal_bytes += snapshot(source, destination, min(MAX_NOTICE_BYTES, remaining), metadata=metadata)
    except SystemExit as error:
        if remaining < MAX_NOTICE_BYTES and str(error).startswith("invalid snapshot size:") and "exceeds" in str(error):
            raise SystemExit("invalid total source size: exceeds legal snapshot budget") from error
        raise

snapshot_legal(root / "NOTICE.md", inputs / "NOTICE.md")
for path in root.joinpath("LICENSES").glob("*"):
    if path.is_file():
        snapshot_legal(path, inputs / "LICENSES" / path.name)
try:
    verification = verify_release(setup, application, inputs)
except PEVerificationError as error:
    raise SystemExit(str(error)) from error

def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def pe(path):
    try:
        verify_native_pe(path)
    except PEVerificationError as error:
        raise SystemExit(str(error)) from error

def archive(path, files):
    # Windows extraction treats case variants as aliases. Check directory
    # components too, including a file that collides with a directory.
    entries = {}
    for name in files:
        parts = pathlib.PurePosixPath(name).parts
        for part in parts:
            # Device names remain reserved even with an extension or spaces
            # before that extension, including Windows' superscript aliases.
            stem = part.split(".", 1)[0].rstrip(" ").upper()
            reserved = (stem in {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
                        or (len(stem) == 4 and stem[:3] in {"COM", "LPT"}
                            and stem[3] in "123456789¹²³"))
            if (part.endswith((".", " ")) or reserved
                    or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF or c in '<>:"/\\|?*' for c in part)):
                raise SystemExit(f"invalid Windows archive component: {part!r}")
        for index in range(1, len(parts) + 1):
            prefix = "/".join(parts[:index])
            identity = (prefix, index == len(parts))
            previous = entries.setdefault(prefix.casefold(), identity)
            if previous != identity:
                raise SystemExit(f"case-insensitive archive collision: {previous[0]} / {prefix}")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as target:
        for name, content in sorted(files.items()):
            item = zipfile.ZipInfo(name, (2026, 12, 18, 0, 0, 0))
            item.compress_type = zipfile.ZIP_DEFLATED
            item.external_attr = 0o100644 << 16
            target.writestr(item, content)
    with zipfile.ZipFile(path) as check:
        if check.testzip() is not None:
            raise SystemExit("Archive CRC failure")

pe(application)
shutil.copyfile(application, stage / application.name)
files = {"EmergMeshCompanion.exe": application.read_bytes(), "portable.mode": b"EmergMesh Companion portable profile\n"}
legal = {"NOTICE.md": (inputs / "NOTICE.md").read_bytes()}
for path in inputs.joinpath("LICENSES").glob("*"):
    if path.is_file():
        legal["LICENSES/" + path.name] = path.read_bytes()
files.update(legal)
documentation_bytes = 0
documentation = {}
for path in (root / "README.md", *root.joinpath("docs").glob("*.md")):
    content = read_source(path)
    documentation_bytes += len(content)
    if documentation_bytes > MAX_SOURCE_TOTAL_BYTES:
        raise SystemExit("invalid total source size: exceeds portable documentation budget")
    documentation[path.relative_to(root).as_posix()] = content
files.update(documentation)
archive(stage / artifact_names[1], files)
pe(setup)
shutil.copyfile(setup, stage / artifact_names[2])

tests = dict(legal)
for name in test_names:
    path = inputs / name
    pe(path)
    tests[name] = path.read_bytes()
archive(stage / artifact_names[3], tests)

source = {}
source_bytes = 0

def add_source(name, content):
    global source_bytes
    source_bytes += len(content)
    if source_bytes > MAX_SOURCE_TOTAL_BYTES:
        raise SystemExit("invalid total source size: exceeds source archive budget")
    source[name] = content

source_prefix = pathlib.PurePosixPath(f"EmergMesh-Companion-{version}")
for path in source_paths():
    relative = path.relative_to(root)
    if path.is_relative_to(stage):
        continue
    # Keep the direct legal files identical to the verified installer and
    # binary ZIPs, even if a concurrent build replaces or removes them.
    if (relative == pathlib.Path("NOTICE.md") or relative.parent == pathlib.Path("LICENSES")
            or relative.as_posix() in documentation):
        continue
    add_source(str(source_prefix / "companion" / "native" / relative), read_source(path))
for name, content in (legal | documentation).items():
    add_source(str(source_prefix / "companion" / "native" / name), content)
for name in ("README.md", ".github/workflows/companion-native.yml"):
    path = repository / name
    if not path.is_file():
        raise SystemExit(f"Required repository source is missing: {name}")
    add_source(str(source_prefix / name), read_source(path))
archive(stage / artifact_names[4], source)

manifest = []
for name in sorted(artifact_names):
    path = stage / name
    manifest.append({"file": path.name, "bytes": path.stat().st_size, "sha256": sha(path)})
(stage / "SHA256SUMS.txt").write_text("".join(f"{record['sha256']}  {record['file']}\n" for record in manifest), encoding="utf-8")
(stage / "build-artifacts.json").write_text(json.dumps({"version": version, "format": "native Windows PE32+ x86_64", "artifacts": manifest, "embedded_resources": verification}, indent=2)+"\n", encoding="utf-8")
def check_output_identity():
    # The caller's path may have been redirected via a parent directory
    # alias since staging began. Do not publish to the stale resolved path.
    try:
        unchanged = not output_argument.is_symlink() and output_argument.resolve() == out
    except (OSError, RuntimeError):
        unchanged = False
    if not unchanged:
        raise SystemExit("package output directory changed since preflight")

check_output_identity()
# A pathname alone does not identify a directory. Never publish into a
# replacement directory (even one containing only expected filenames).
check_output()
if output_identity() != initial_output_identity:
    raise SystemExit("package output directory changed since preflight")
if initial_output_identity is None:
    try:
        out.mkdir(parents=True, exist_ok=False)
    except FileExistsError as error:
        raise SystemExit("package output directory changed since preflight") from error
    initial_output_identity = output_identity()
# Revalidate after staging; concurrent changes may invalidate the preflight.
check_output_identity()
check_output()
if initial_output_identity is None or output_identity() != initial_output_identity:
    raise SystemExit("package output directory changed since preflight")
for name in artifact_names + metadata_names:
    # A previous rename does not establish the destination for later ones.
    check_output_identity()
    if output_identity() != initial_output_identity:
        raise SystemExit("package output directory changed since preflight")
    check_output()
    os.replace(stage / name, out / name)
staging.cleanup()
print(json.dumps(manifest, indent=2))
