"""Read-only hardware inventory and timestamped, per-device NVIDIA sampling.

No drivers are installed, clocks changed, processes killed, or GPU memory pooled.
Run with ``python -m labs.voice_translation.hardware_probe [--runtime]``.
Runtime imports are optional and isolated in a subprocess with a timeout.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import importlib.metadata
import io
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import threading
import time
from typing import Callable


GPU_FIELDS = (
    "index", "uuid", "pci.bus_id", "name", "driver_version",
    "memory.total", "memory.used", "utilization.gpu",
)
PACKAGES = (
    "faster-whisper", "ctranslate2", "numpy", "scipy", "torch", "torchaudio",
    "onnxruntime", "onnxruntime-gpu", "nvidia-cublas-cu12", "nvidia-cudnn-cu12",
)


def utc_now() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat()


def run_read_only(argv: list[str], timeout: float = 5.0) -> dict:
    """Use a fixed argv without a shell; report absence/failure as unknown."""
    executable = shutil.which(argv[0])
    if not executable:
        return {"available": False, "error": "executable_not_found"}
    try:
        result = subprocess.run(
            [executable, *argv[1:]], capture_output=True, text=True,
            errors="replace", timeout=timeout, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"available": False, "error": type(exc).__name__}
    if len(result.stdout) > 262144 or len(result.stderr) > 65536:
        return {"available": False, "error": "command_output_limit"}
    return {
        "available": result.returncode == 0, "returncode": result.returncode,
        "stdout": result.stdout, "stderr": result.stderr,
    }


def _number(value: str, integer: bool = False):
    try:
        parsed = float(value.strip())
        if not (0 <= parsed < float("inf")):
            return None
        return int(parsed) if integer else parsed
    except ValueError:
        return None


def parse_nvidia_csv(output: str) -> list[dict]:
    """N/A is null, never a zero measurement or an inferred device size."""
    devices = []
    for row in csv.reader(io.StringIO(output), skipinitialspace=True):
        if not row:
            continue
        if len(row) != len(GPU_FIELDS) or len(devices) >= 64:
            raise ValueError("unexpected nvidia-smi CSV shape")
        row = [value.strip() for value in row]
        devices.append({
            "index": _number(row[0], integer=True), "uuid": row[1],
            "pci_bus_id": row[2], "name": row[3], "driver_version": row[4],
            "memory_total_mib": _number(row[5]),
            "memory_used_mib": _number(row[6]),
            "utilization_gpu_percent": _number(row[7]),
        })
    return devices


def sample_nvidia() -> dict:
    started = time.monotonic_ns()
    stamp = utc_now()
    command = run_read_only([
        "nvidia-smi", "--query-gpu=" + ",".join(GPU_FIELDS),
        "--format=csv,noheader,nounits",
    ], timeout=3.0)
    result = {
        "source": "nvidia-smi", "time_utc": stamp,
        "sample_start_monotonic_ns": started,
        "sample_end_monotonic_ns": time.monotonic_ns(),
        "scope": "whole_device_including_other_processes",
        "available": command["available"], "devices": [],
    }
    if command["available"]:
        try:
            result["devices"] = parse_nvidia_csv(command["stdout"])
        except ValueError as exc:
            result.update(available=False, error=str(exc))
    else:
        result["error"] = command.get("error") or command.get("stderr", "")[:1024]
    return result


def package_versions(include_all: bool = False) -> dict:
    versions = {}
    for name in PACKAGES:
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    if include_all:
        # Record transitive versions without importing packages or exposing pip
        # direct-URL credentials/local editable-source paths.
        for distribution in importlib.metadata.distributions():
            name = distribution.metadata.get("Name")
            if name:
                versions[name.lower()] = distribution.version
    return versions


def system_memory() -> dict:
    try:
        result = {}
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, _, value = line.partition(":")
            if key in {"MemTotal", "MemAvailable", "SwapTotal", "SwapFree"}:
                result[key + "_bytes"] = int(value.strip().split()[0]) * 1024
        if result:
            return {"source": "/proc/meminfo", **result}
    except (OSError, ValueError):
        pass
    try:
        total = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
        return {"source": "sysconf", "MemTotal_bytes": total}
    except (AttributeError, OSError, ValueError):
        return {"source": None, "MemTotal_bytes": None}


def pci_display_devices() -> dict:
    root = Path("/sys/bus/pci/devices")
    if not root.is_dir():
        return {"available": False, "source": "sysfs", "devices": []}
    devices = []
    for entry in sorted(root.iterdir()):
        try:
            pci_class = (entry / "class").read_text().strip()
            if int(pci_class, 16) >> 16 != 0x03:
                continue
            devices.append({
                "pci_bus_id": entry.name, "class": pci_class,
                "vendor_id": (entry / "vendor").read_text().strip(),
                "device_id": (entry / "device").read_text().strip(),
                "driver": (entry / "driver").resolve().name
                if (entry / "driver").exists() else None,
            })
        except (OSError, ValueError):
            continue
        if len(devices) >= 64:
            break
    return {"available": True, "source": "sysfs", "devices": devices}


_RUNTIME_CODE = r'''
import json
out = {}
try:
    import torch
    out["torch"] = {
        "version": torch.__version__, "cuda_build": torch.version.cuda,
        "cudnn_version": torch.backends.cudnn.version(),
        "compiled_architectures": torch.cuda.get_arch_list(), "devices": [],
    }
    for i in range(torch.cuda.device_count()):
        p = torch.cuda.get_device_properties(i)
        out["torch"]["devices"].append({
            "runtime_index": i, "name": p.name, "memory_bytes": p.total_memory,
            "compute_capability": list(torch.cuda.get_device_capability(i)),
        })
except Exception as exc:
    out["torch_error"] = type(exc).__name__ + ": " + str(exc)[:2048]
try:
    import ctranslate2
    out["ctranslate2"] = {"version": ctranslate2.__version__, "devices": []}
    for i in range(ctranslate2.get_cuda_device_count()):
        out["ctranslate2"]["devices"].append({
            "runtime_index": i,
            "compute_types": sorted(ctranslate2.get_supported_compute_types("cuda", i)),
        })
except Exception as exc:
    out["ctranslate2_error"] = type(exc).__name__ + ": " + str(exc)[:2048]
print(json.dumps(out))
'''


def runtime_probe() -> dict:
    try:
        result = subprocess.run(
            [sys.executable, "-c", _RUNTIME_CODE], capture_output=True, text=True,
            errors="replace", timeout=20, check=False,
        )
        if result.returncode or len(result.stdout) > 262144:
            return {"available": False, "returncode": result.returncode,
                    "error": result.stderr[:2048]}
        return {"available": True, "details": json.loads(result.stdout),
                "note": "Enumeration only; not a successful model inference test."}
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        return {"available": False, "error": type(exc).__name__}


def probe_hardware(include_runtime: bool = False) -> dict:
    result = {
        "schema": "emergmesh.hardware-probe.v1", "time_utc": utc_now(),
        "monotonic_ns": time.monotonic_ns(),
        "system": {"os": platform.system(), "release": platform.release(),
                   "machine": platform.machine(), "python": platform.python_version(),
                   "logical_cpu_count": os.cpu_count()},
        "memory": system_memory(), "pci": pci_display_devices(),
        "nvidia": sample_nvidia(), "packages": package_versions(),
        "runtime": {"requested": include_runtime},
        "memory_pooling_assumed": False,
        "runtime_index_note": "Runtime indices may be remapped by CUDA_VISIBLE_DEVICES.",
    }
    if include_runtime:
        result["runtime"].update(runtime_probe())
    return result


class GpuSampler:
    """Bounded cadence; the callback receives all devices, not a pooled total."""

    def __init__(self, callback: Callable[[dict], None], interval_s: float = 0.5):
        if not 0.1 <= interval_s <= 10.0:
            raise ValueError("GPU sample interval must be 0.1..10 seconds")
        self.callback = callback
        self.interval_s = interval_s
        self.stop_event = threading.Event()
        self.thread = None
        self.failure = None

    def _run(self):
        while not self.stop_event.is_set():
            try:
                sample = sample_nvidia()
                self.callback(sample)
                if not sample["available"]:
                    return  # Unavailable is unknown, not repeated zero samples.
            except Exception as exc:
                self.failure = type(exc).__name__ + ": " + str(exc)[:256]
                return
            self.stop_event.wait(self.interval_s)

    def __enter__(self):
        self.thread = threading.Thread(target=self._run, name="gpu-sampler", daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop_event.set()
        self.thread.join(timeout=4.0)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime", action="store_true", help="Enumerate installed Torch/CT2 in an isolated process")
    args = parser.parse_args(argv)
    print(json.dumps(probe_hardware(args.runtime), ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
