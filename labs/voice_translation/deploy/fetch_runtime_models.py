#!/usr/bin/env python3
"""Pinned, resumable Marian/Piper provisioning; no service or audio actions.

All target writes stay under /opt/emergmesh-speech/r02/models.
plan is read-only and can run on a review host. fetch uses only locked public
HTTPS objects. convert is offline and borrows the existing Torch environment
without installing into it. No model is downloaded merely by importing this file.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = Path("/opt/emergmesh-speech/r02/models")
DEFAULT_LOCK = Path(__file__).with_name("runtime-model-lock.json")
DEFAULT_ASR = "/opt/emergmesh-speech/models/models--Systran--faster-whisper-small"
OLD_PYTHON = "/opt/emergmesh-s2st/venv/bin/python"
CT2_PYTHON = "/opt/emergmesh-speech/r02/venv/bin/python"
SCHEMA = "emergmesh.voice.runtime-model-lock.v1"
CHUNK = 1024 * 1024
RESERVE = 256 * 1024 * 1024
M2M100_COMPAT_ID = "m2m100_embed_scale_alias_tf4.53.3_ct2_4.4.0"
M2M100_COMPAT_REPO = "facebook/m2m100_418M"
M2M100_COMPAT_REVISION = "55c2e61bbf05dfb8d7abccdc3fae6fc8512fd636"


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}, ensure_ascii=True), flush=True)


def utc():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(CHUNK), b""):
            value.update(chunk)
    return value.hexdigest()


def safe_path(root, relative):
    pure = PurePosixPath(relative)
    if pure.is_absolute() or not pure.parts or any(p in ("", ".", "..") for p in pure.parts):
        raise ValueError("unsafe relative destination")
    target = root.joinpath(*pure.parts)
    if not target.resolve().is_relative_to(root.resolve()):
        raise ValueError("destination escapes the model directory")
    # Refuse symlink-based redirection, including links to old deployments.
    current = root
    for part in pure.parts:
        current = current / part
        if current.is_symlink():
            raise ValueError("symlink destination is not owned by this bootstrap")
    return target


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp-" + uuid.uuid4().hex)
    try:
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=True, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def load_lock(path):
    raw = path.read_bytes()
    if len(raw) > 256_000:
        raise ValueError("lock file exceeds the metadata budget")
    lock = json.loads(raw)
    if lock.get("schema") != SCHEMA or lock.get("target_root") != str(ROOT):
        raise ValueError("unsupported schema or target model directory")
    expected = {"en:ru", "ru:en", "en:uk", "uk:en", "ru:uk", "uk:ru"}
    if set(lock["mt"]) != expected or set(lock["piper"]) != {"ru", "uk", "en"}:
        raise ValueError("expected six direct Marian pairs and three Piper languages")
    destinations = set()
    for group in ("mt", "piper"):
        for key, asset in lock[group].items():
            repo, revision = asset["repo"], asset["revision"]
            wanted_repo = "Helsinki-NLP/opus-mt-" + key.replace(":", "-") if group == "mt" else "rhasspy/piper-voices"
            if repo != wanted_repo or not re.fullmatch(r"[a-f0-9]{40}", revision):
                raise ValueError("unapproved source repository or unpinned revision")
            if not 3 <= len(asset["files"]) <= 12:
                raise ValueError("unexpected asset file list")
            for item in asset["files"]:
                safe_path(ROOT, item["destination"])
                remote = PurePosixPath(item["path"])
                if remote.is_absolute() or ".." in remote.parts:
                    raise ValueError("unsafe upstream path")
                expected_url = "https://huggingface.co/" + repo + "/resolve/" + revision + "/" + item["path"]
                if item["url"] != expected_url or not re.fullmatch(r"[a-f0-9]{64}", item["sha256"]):
                    raise ValueError("file URL or checksum differs from pinned source")
                if type(item["size"]) is not int or not 0 < item["size"] <= 1_000_000_000:
                    raise ValueError("file size outside the locked budget")
                if item["destination"] in destinations:
                    raise ValueError("duplicate destination")
                destinations.add(item["destination"])
            if group == "mt":
                if asset["source_dir"] != "mt/" + key.replace(":", "-") + "/source":
                    raise ValueError("unexpected Marian source directory")
                if asset["converted_dir"] != "mt/" + key.replace(":", "-") + "/ct2":
                    raise ValueError("unexpected Marian output directory")
    for stage in ("initial", "all"):
        selection = lock["stages"][stage]
        if any(set(selection[group]) - set(lock[group]) for group in ("mt", "piper")):
            raise ValueError("stage selects unknown models")
    return lock, hashlib.sha256(raw).hexdigest()


def selected(lock, stage):
    for group in ("mt", "piper"):
        for key in lock["stages"][stage][group]:
            yield group, key, lock[group][key]


def checked_file(root, item):
    target = safe_path(root, item["destination"])
    return (target.is_file() and target.stat().st_size == item["size"]
            and digest(target) == item["sha256"])


class Deadline:
    def __init__(self, seconds):
        self.end = time.monotonic() + seconds

    def check(self):
        if time.monotonic() >= self.end:
            raise TimeoutError("bootstrap deadline reached; rerun to resume verified files")

    def socket_timeout(self):
        self.check()
        return min(30.0, max(0.1, self.end - time.monotonic()))


class PublicModelRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        target = urllib.parse.urlsplit(new_url)
        host = (target.hostname or "").lower()
        allowed = host == "huggingface.co" or host.endswith((".huggingface.co", ".hf.co"))
        if target.scheme != "https" or not allowed or target.username or target.password:
            raise ValueError("model download redirected outside allowed HTTPS storage")
        return super().redirect_request(request, fp, code, message, headers, new_url)


def download_once(root, item, opener, deadline):
    deadline.check()
    target = safe_path(root, item["destination"])
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if not checked_file(root, item):
            raise ValueError("existing final file differs from lock: " + item["destination"])
        return "verified_existing"
    part = safe_path(root, item["destination"] + ".part")
    offset = part.stat().st_size if part.exists() else 0
    if offset > item["size"]:
        raise ValueError("partial file exceeds expected size; inspect: " + str(part))
    if offset == item["size"]:
        if digest(part) != item["sha256"]:
            raise ValueError("complete partial file has an invalid checksum: " + str(part))
        os.replace(part, target)
        return "verified_partial"
    if shutil.disk_usage(root).free < item["size"] - offset + RESERVE:
        raise OSError("insufficient free disk for locked file and reserve")
    headers = {"User-Agent": "EmergMesh-R02-model-bootstrap/1", "Accept-Encoding": "identity"}
    if offset:
        headers["Range"] = "bytes=" + str(offset) + "-"
    request = urllib.request.Request(item["url"], headers=headers)
    with opener.open(request, timeout=deadline.socket_timeout()) as response:
        code = response.status
        if code == 206:
            value = response.headers.get("Content-Range", "")
            match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", value)
            if (not match or int(match[1]) != offset or int(match[3]) != item["size"]
                    or int(match[2]) != item["size"] - 1):
                raise ValueError("unexpected ranged model response")
            mode = "ab" if offset else "wb"
        elif code == 200:
            # A server ignoring Range must replace the owned partial, never append.
            offset, mode = 0, "wb"
        else:
            raise ValueError("unexpected model response status")
        encoding = response.headers.get("Content-Encoding", "identity")
        if encoding not in ("", "identity"):
            raise ValueError("encoded model response cannot be checked byte-for-byte")
        received = offset
        with part.open(mode) as stream:
            while True:
                deadline.check()
                chunk = response.read(min(CHUNK, item["size"] - received + 1))
                if not chunk:
                    break
                received += len(chunk)
                if received > item["size"]:
                    raise ValueError("model response exceeds the locked byte size")
                stream.write(chunk)
            stream.flush()
            os.fsync(stream.fileno())
    if received != item["size"]:
        raise EOFError("short model response; the owned partial can be resumed")
    if digest(part) != item["sha256"]:
        raise ValueError("model checksum mismatch; final file was not published")
    os.replace(part, target)
    return "downloaded"


def download(root, item, opener, deadline):
    for attempt in range(3):
        try:
            return download_once(root, item, opener, deadline)
        except (urllib.error.URLError, TimeoutError, EOFError) as error:
            if isinstance(error, urllib.error.HTTPError) and error.code not in (408, 429, 500, 502, 503, 504):
                raise
            deadline.check()
            if attempt == 2:
                raise
            emit("download_retry", file=item["destination"], attempt=attempt + 1,
                 error_type=type(error).__name__)
            time.sleep(min(2 ** attempt, max(0, deadline.end - time.monotonic())))


@contextmanager
def installation(root):
    if sys.platform != "linux" or root != ROOT or root.resolve() != ROOT:
        raise ValueError("mutating commands are restricted to the fixed Linux target path")
    root.mkdir(parents=True, exist_ok=True)
    import fcntl
    lock_path = safe_path(root, ".bootstrap.lock")
    with lock_path.open("a") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError("another bootstrap owns the model directory") from None
        yield


def source_fingerprint(asset):
    data = {"repo": asset["repo"], "revision": asset["revision"], "files": asset["files"]}
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def checked_compatibility_report(asset, report):
    requested = asset.get("converter_compatibility")
    if requested is None:
        return None  # Existing Marian receipts and conversion behavior are unchanged.
    if (requested != M2M100_COMPAT_ID or asset["repo"] != M2M100_COMPAT_REPO
            or asset["revision"] != M2M100_COMPAT_REVISION):
        raise ValueError("unsupported converter compatibility request")
    if (not isinstance(report, dict) or report.get("id") != requested
            or report.get("source_repo") != asset["repo"] or report.get("source_revision") != asset["revision"]
            or report.get("scope") != "isolated_loaded_model_instances"
            or report.get("weights_modified") is not False or report.get("forward_replaced") is not False
            or report.get("versions", {}).get("ctranslate2") != "4.4.0"
            or report.get("versions", {}).get("transformers") != "4.53.3"
            or report.get("versions", {}).get("torch") != "2.7.1+cu118"):
        raise ValueError("missing or incompatible converter compatibility evidence")
    aliases = report.get("aliases")
    if (not isinstance(aliases, list) or len(aliases) != 2
            or {item.get("module") for item in aliases} != {"model.encoder", "model.decoder"}
            or any(item.get("value") != 32.0 for item in aliases)):
        raise ValueError("unexpected M2M100 embedding scale compatibility evidence")
    return report


def verified_conversion(root, asset):
    out = safe_path(root, asset["converted_dir"])
    receipt = out / "emergmesh-conversion.json"
    if not out.exists():
        return False
    if not receipt.is_file() or receipt.is_symlink():
        raise ValueError("existing CT2 output lacks a conversion receipt")
    record = json.loads(receipt.read_text())
    if (record.get("source_fingerprint") != source_fingerprint(asset)
            or record.get("quantization") != "int8" or record.get("device") != "cpu"
            or record.get("versions", {}).get("ctranslate2") != "4.4.0"):
        raise ValueError("existing CT2 output belongs to another conversion")
    checked_compatibility_report(asset, record.get("converter_compatibility"))
    entries = record.get("output_files")
    if not isinstance(entries, list) or not any(x.get("path") == "model.bin" for x in entries):
        raise ValueError("conversion receipt has no model output inventory")
    for item in entries:
        path = safe_path(out, item["path"])
        if not path.is_file() or path.stat().st_size != item["size"] or digest(path) != item["sha256"]:
            raise ValueError("converted model integrity check failed")
    return True


CONVERTER_CODE = r"""
import importlib.metadata, importlib.util, json, math, os, pathlib, sys

def apply_m2m100_embed_scale_compat(model, requested, versions, source_repo, source_revision):
    # This function changes only scalar attributes of the loaded child-process
    # instance. No upstream class, package file, weight or forward is patched.
    if requested is None:
        return None
    if requested != "m2m100_embed_scale_alias_tf4.53.3_ct2_4.4.0":
        raise RuntimeError("unknown converter compatibility request")
    if (source_repo != "facebook/m2m100_418M"
            or source_revision != "55c2e61bbf05dfb8d7abccdc3fae6fc8512fd636"
            or versions.get("ctranslate2") != "4.4.0"
            or versions.get("transformers") != "4.53.3"
            or versions.get("torch") != "2.7.1+cu118"):
        raise RuntimeError("M2M100 compatibility source/runtime differs from the reviewed pins")
    config=getattr(model,"config",None)
    if (type(model).__name__ != "M2M100ForConditionalGeneration"
            or getattr(config,"model_type",None) != "m2m_100"
            or getattr(config,"d_model",None) != 1024
            or getattr(config,"scale_embedding",None) is not True):
        raise RuntimeError("M2M100 compatibility model/config differs from the reviewed 418M checkpoint")
    expected_scale=math.sqrt(config.d_model)
    base=getattr(model,"model",None)
    changes=[]
    for name,expected_type in (("encoder","M2M100Encoder"),("decoder","M2M100Decoder")):
        module=getattr(base,name,None)
        embedding=getattr(module,"embed_tokens",None)
        if (type(module).__name__ != expected_type
                or type(embedding).__name__ != "M2M100ScaledWordEmbedding"):
            raise RuntimeError("M2M100 embedding layout differs from the reviewed implementation")
        scale=getattr(embedding,"embed_scale",None)
        if (type(scale) not in (int,float) or not math.isfinite(scale)
                or not math.isclose(scale,expected_scale,rel_tol=1e-12,abs_tol=0.)):
            raise RuntimeError("M2M100 embedding scale differs from its configuration")
        exists=hasattr(module,"embed_scale")
        if exists:
            prior=module.embed_scale
            if (type(prior) not in (int,float) or not math.isfinite(prior)
                    or not math.isclose(prior,scale,rel_tol=1e-12,abs_tol=0.)):
                raise RuntimeError("M2M100 legacy embedding scale conflicts with the native embedding")
        changes.append((module,name,float(scale),exists))
    # Prevalidate both modules before adding either alias.
    for module,name,scale,exists in changes:
        if not exists:
            module.embed_scale=scale
    return {"id":requested,"scope":"isolated_loaded_model_instances",
            "source_repo":source_repo,"source_revision":source_revision,"versions":dict(versions),
            "weights_modified":False,"forward_replaced":False,
            "aliases":[{"module":"model."+name,"source_attribute":"embed_tokens.embed_scale",
                        "compatibility_attribute":"embed_scale","value":scale,"added":not exists}
                       for module,name,scale,exists in changes],
            "primary_sources":[
              "https://raw.githubusercontent.com/OpenNMT/CTranslate2/v4.4.0/python/ctranslate2/converters/transformers.py",
              "https://raw.githubusercontent.com/huggingface/transformers/v4.53.3/src/transformers/models/m2m_100/modeling_m2m_100.py"]}

job=json.loads(pathlib.Path(sys.argv[1]).read_text())
package=pathlib.Path(job["ct2_package"])
spec=importlib.util.spec_from_file_location("ctranslate2",package/"__init__.py",
                                         submodule_search_locations=[str(package)])
module=importlib.util.module_from_spec(spec)
sys.modules["ctranslate2"]=module
spec.loader.exec_module(module)
import ctranslate2, torch, transformers, numpy
versions={"ctranslate2":ctranslate2.__version__,"torch":torch.__version__,
          "transformers":transformers.__version__,"numpy":numpy.__version__,
          "sentencepiece":importlib.metadata.version("sentencepiece"),
          "python":sys.version}
for name,expected in job["expected_versions"].items():
    if versions[name]!=expected: raise RuntimeError("converter version differs: "+name)
if os.environ.get("CUDA_VISIBLE_DEVICES")!="": raise RuntimeError("converter must have no GPU visibility")
torch.set_num_threads(2)
torch.set_num_interop_threads(1)
compatibility_reports=[]
class LocalConverter(ctranslate2.converters.TransformersConverter):
    def load_model(self, model_class, path, **kwargs):
        model=model_class.from_pretrained(path,local_files_only=True,
            trust_remote_code=False,weights_only=True,**kwargs)
        if any(p.device.type!="cpu" for p in model.parameters()):
            raise RuntimeError("conversion model left CPU")
        report=apply_m2m100_embed_scale_compat(model,job.get("converter_compatibility"),versions,
                                              job.get("source_repo"),job.get("source_revision"))
        if report is not None:
            compatibility_reports.append(report)
            print(json.dumps({"event":"converter_compatibility","report":report}),flush=True)
        return model
    def load_tokenizer(self, tokenizer_class, path, **kwargs):
        return tokenizer_class.from_pretrained(path,local_files_only=True,
            trust_remote_code=False,**kwargs)
converter=LocalConverter(job["source"],load_as_float16=False,trust_remote_code=False)
converter.convert(job["output"],quantization="int8")
pathlib.Path(job["output"],"converter-versions.json").write_text(json.dumps(versions,indent=2)+"\n")
if job.get("converter_compatibility") is not None:
    if len(compatibility_reports)!=1:
        raise RuntimeError("expected exactly one reviewed compatibility application")
    pathlib.Path(job["output"],"converter-compatibility.json").write_text(
        json.dumps(compatibility_reports[0],indent=2)+"\n")
"""


def isolated_environment(root):
    environment = dict(os.environ)
    for name in ("PYTHONPATH", "PYTHONHOME", "LD_PRELOAD", "LD_LIBRARY_PATH"):
        environment.pop(name, None)
    work = safe_path(root, ".converter")
    for child in ("cache", "hf", "torch", "tmp"):
        (work / child).mkdir(parents=True, exist_ok=True)
    environment.update(
        PYTHONDONTWRITEBYTECODE="1", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
        HF_HUB_DISABLE_TELEMETRY="1", CUDA_VISIBLE_DEVICES="", OMP_NUM_THREADS="2",
        OPENBLAS_NUM_THREADS="2", HF_HOME=str(work / "hf"),
        TORCH_HOME=str(work / "torch"), XDG_CACHE_HOME=str(work / "cache"),
        TMPDIR=str(work / "tmp"),
    )
    return environment


def ct2_package(python, environment):
    code = "import importlib.util,json,pathlib; s=importlib.util.find_spec('ctranslate2'); print(json.dumps(str(pathlib.Path(s.origin).parent) if s else None))"
    result = subprocess.run([python, "-I", "-B", "-c", code], env=environment,
                            text=True, capture_output=True, timeout=15, check=True)
    path = Path(json.loads(result.stdout)).resolve(strict=True)
    if not path.is_dir() or path.name != "ctranslate2":
        raise ValueError("CT2 runtime package not found")
    return path


def convert(root, lock, stage, converter_python, runtime_python, timeout):
    environment = isolated_environment(root)
    package = ct2_package(runtime_python, environment)
    expected = {key: lock["converter"][key + "_version"] for key in ("ctranslate2", "torch", "transformers")}
    for pair in lock["stages"][stage]["mt"]:
        asset = lock["mt"][pair]
        if not all(checked_file(root, item) for item in asset["files"]):
            raise ValueError("fetch and verify the source model before conversion: " + pair)
        if verified_conversion(root, asset):
            emit("conversion_skipped", pair=pair, reason="source and converted hashes verified")
            continue
        source = safe_path(root, asset["source_dir"])
        output = safe_path(root, asset["converted_dir"])
        temporary = output.with_name("ct2.incomplete-" + uuid.uuid4().hex)
        available = shutil.disk_usage(root).free
        if available < 2 * sum(x["size"] for x in asset["files"]) + RESERVE:
            raise OSError("insufficient disk headroom for conversion")
        meminfo = Path("/proc/meminfo").read_text()
        match = re.search(r"^MemAvailable:\s+(\d+)\s+kB", meminfo, re.M)
        if match and int(match[1]) * 1024 < 1536 * 1024 * 1024:
            raise MemoryError("less than 1.5 GiB MemAvailable; keep the old services intact")
        job = safe_path(root, ".converter/job-" + pair.replace(":", "-") + ".json")
        atomic_json(job, {"source": str(source), "output": str(temporary),
                          "ct2_package": str(package), "expected_versions": expected,
                          "source_repo": asset["repo"], "source_revision": asset["revision"],
                          "converter_compatibility": asset.get("converter_compatibility")})
        log = safe_path(root, ".converter/convert-" + pair.replace(":", "-") + ".log")
        begin = time.monotonic()
        emit("conversion_start", pair=pair, device="cpu", quantization="int8")
        process = None
        try:
            with log.open("ab") as stream:
                process = subprocess.Popen([converter_python, "-I", "-B", "-c", CONVERTER_CODE, str(job)],
                    env=environment, cwd=root, stdout=stream, stderr=subprocess.STDOUT, start_new_session=True)
                result = process.wait(timeout=timeout)
            if result != 0:
                raise RuntimeError("conversion failed; inspect " + str(log))
            if not (temporary / "model.bin").is_file() or not (temporary / "config.json").is_file():
                raise RuntimeError("converter did not produce a complete CT2 model")
            versions = json.loads((temporary / "converter-versions.json").read_text())
            compatibility = None
            if asset.get("converter_compatibility") is not None:
                compatibility = checked_compatibility_report(asset,
                    json.loads((temporary / "converter-compatibility.json").read_text()))
            outputs = []
            for path in sorted(temporary.iterdir()):
                if not path.is_file() or path.is_symlink():
                    raise ValueError("unexpected nested conversion output")
                outputs.append({"path": path.name, "size": path.stat().st_size, "sha256": digest(path)})
            receipt = {"schema": "emergmesh.voice.conversion.v1", "created_at_utc": utc(),
                       "source_repo": asset["repo"], "source_revision": asset["revision"],
                       "source_fingerprint": source_fingerprint(asset), "quantization": "int8",
                       "device": "cpu", "versions": versions, "output_files": outputs,
                       "bootstrap_sha256": digest(Path(__file__)),
                       "translation_quality_verified": False}
            if compatibility is not None:
                receipt["converter_compatibility"] = compatibility
            atomic_json(temporary / "emergmesh-conversion.json", receipt)
            os.rename(temporary, output)  # Final directory is published only on success.
            emit("conversion_complete", pair=pair, elapsed_s=round(time.monotonic() - begin, 3),
                 quality_tested=False)
        finally:
            if process is not None and process.poll() is None:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
            # This invocation owns this unique staging directory, never an old final model.
            if temporary.exists():
                shutil.rmtree(temporary)


def write_profile(root, lock, stage, asr_path):
    asr = Path(asr_path).resolve(strict=True)
    if not all((asr / name).is_file() for name in ("model.bin", "config.json", "tokenizer.json")):
        raise ValueError("the existing ASR model is incomplete")
    mt, voices = {}, {}
    for pair in lock["stages"][stage]["mt"]:
        asset = lock["mt"][pair]
        if not all(checked_file(root, item) for item in asset["files"]):
            raise ValueError("MT source/tokenizer integrity failed: " + pair)
        if not verified_conversion(root, asset):
            raise ValueError("MT conversion is not complete: " + pair)
        mt[pair] = {"model_path": str(safe_path(root, asset["converted_dir"])),
                    "tokenizer_path": str(safe_path(root, asset["source_dir"])),
                    "device": "cpu", "compute_type": "int8", "cpu_threads": 2}
    for lang in lock["stages"][stage]["piper"]:
        asset = lock["piper"][lang]
        if not all(checked_file(root, item) for item in asset["files"]):
            raise ValueError("Piper voice is not fully verified: " + lang)
        voices[lang] = {"backend": "piper", "language": lang,
                       "model_path": str(safe_path(root, "piper/" + lang + "/voice.onnx")),
                       "speaker_id": asset["speaker_id"]}
    value = {"schema": "emergmesh.voice.models.v2",
             "asr": {"backend": "faster-whisper", "model_path": str(asr), "device": "cuda",
                     "device_index": 0, "compute_type": "int8_float32", "beam_size": 1, "cpu_threads": 2},
             "mt": mt, "tts": voices}
    path = safe_path(root, "worker-models." + stage + ".json")
    atomic_json(path, value)
    emit("profile_written", path=str(path), languages=list(voices),
         translation_pairs=list(mt), real_model_acceptance=False)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("plan", "fetch", "convert", "verify", "profile"))
    parser.add_argument("--lock", type=Path, default=DEFAULT_LOCK)
    parser.add_argument("--stage", choices=("initial", "all"), default="initial")
    parser.add_argument("--max-seconds", type=int, default=1800)
    parser.add_argument("--conversion-timeout", type=int, default=600)
    parser.add_argument("--converter-python", default=OLD_PYTHON)
    parser.add_argument("--ct2-python", default=CT2_PYTHON)
    parser.add_argument("--asr-model-path", default=DEFAULT_ASR)
    args = parser.parse_args(argv)
    try:
        if not 30 <= args.max_seconds <= 7200 or not 30 <= args.conversion_timeout <= 1800:
            raise ValueError("deadline outside allowed limits")
        lock, lock_sha = load_lock(args.lock)
        assets = list(selected(lock, args.stage))
        files = [item for _, _, asset in assets for item in asset["files"]]
        if args.command == "plan":
            emit("plan", stage=args.stage, target_root=str(ROOT), model_lock_sha256=lock_sha,
                 downloads=[{"group": g, "id": k, "repo": a["repo"], "revision": a["revision"]}
                            for g, k, a in assets],
                 maximum_download_bytes=sum(x["size"] for x in files), files=len(files),
                 piper_required=lock["piper_runtime"]["minimum_version"],
                 writes_performed=False, weights_downloaded=False)
            return 0
        with installation(ROOT):
            lock_copy = safe_path(ROOT, "locks/" + lock_sha + ".json")
            if not lock_copy.exists():
                atomic_json(lock_copy, lock)
            if args.command == "fetch":
                opener = urllib.request.build_opener(
                    PublicModelRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
                deadline = Deadline(args.max_seconds)
                for item in files:
                    status = download(ROOT, item, opener, deadline)
                    emit("file_ready", file=item["destination"], size=item["size"],
                         sha256=item["sha256"], status=status)
                atomic_json(safe_path(ROOT, "ATTRIBUTION.json"), {
                    "source_lock": str(lock_copy), "maintainer": "EmergMesh",
                    "model_authors_and_licenses": [{"kind": g, "id": k,
                        "repo": a["repo"], "revision": a["revision"],
                        "license": a.get("license", a.get("repository_license")),
                        "dataset_license": a.get("dataset_license"), "card_url": a["card_url"]}
                        for g, k, a in selected(lock, "all")],
                    "modification": "Marian weights are converted to CPU INT8; upstream model cards are preserved.",
                    "engine_license": lock["piper_runtime"]["engine_license"],
                })
            elif args.command == "convert":
                convert(ROOT, lock, args.stage, args.converter_python, args.ct2_python, args.conversion_timeout)
            elif args.command == "verify":
                for item in files:
                    if not checked_file(ROOT, item):
                        raise ValueError("missing or unverified file: " + item["destination"])
                converted = {key: verified_conversion(ROOT, lock["mt"][key])
                             for key in lock["stages"][args.stage]["mt"]}
                emit("verified", files=len(files), conversions=converted, quality_tested=False)
            elif args.command == "profile":
                write_profile(ROOT, lock, args.stage, args.asr_model_path)
        emit("command_complete", command=args.command, stage=args.stage,
             model_lock_sha256=lock_sha, real_model_acceptance=False)
        return 0
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError) as error:
        # Do not log redirect URLs, inherited environment or credentials.
        message = str(error) if not isinstance(error, urllib.error.URLError) else "public model download failed"
        emit("failed", error_type=type(error).__name__, detail=message[:700], real_model_acceptance=False)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

