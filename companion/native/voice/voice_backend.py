"""Native Companion R02 headless child. No Tk, no implicit capture, no credential export."""
from __future__ import annotations
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import sys
import threading
import time

def emit(*parts):
    print("EMVOICE", *parts, flush=True)

def main(args):
    if len(args) != 4 or any(a not in ("ru", "uk", "en") for a in args):
        raise ValueError("invalid language")
    root = Path.home() / "EmergMeshAudio-R01" / "r02"
    base = root / "private" / "control_ui_20261218"
    # Reuse the deployed and verified R02 configuration, ACL and package.
    spec = importlib.util.spec_from_file_location("r02_native_contract", base / "control_ui_native_20261218.py")
    contract = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(contract)
    contract.platform()
    helper = contract.private_helper()
    manifest = contract.verify_sources(helper)
    profile = contract.profile_checked(helper)
    contract.credential_metadata(helper)
    contract.no_endpoint_owners()
    endpoint, _ = contract.load_runtime(manifest)
    for row in profile["routes"]:
        i = 0 if row["direction"] == "incoming" else 2
        row.update(source_lang=args[i], target_lang=args[i+1],
                   mode="Muted", identity_required=False, speaker_id=None)
    # The existing R02 virtual routes only. Native buffer capacity 160ms,
    # while capture/transport remain 20ms. The deadline is bounded at 6s.
    profile["max_start_age_s"] = 6.0
    class BufferBackend(endpoint.SoundcardBackend):
        def recorder(self, source_id):
            rows = [d for d in self._soundcard().all_microphones(include_loopback=True)
                    if d.id == source_id and d.isloopback and d.channels >= 2]
            if len(rows) != 1:
                raise ValueError("expected unique stereo loopback")
            return rows[0].recorder(samplerate=48000, channels=[0,1], blocksize=7680)
        def player(self, sink_id, rate):
            rows = [d for d in self._soundcard().all_speakers()
                    if d.id == sink_id and d.channels >= 2]
            if len(rows) != 1:
                raise ValueError("expected unique stereo sink")
            return rows[0].player(samplerate=rate, channels=[0,1], blocksize=round(rate*.16))
    key = profile["token_env"]
    token = helper.bounded(contract.AUDIO_TOKEN, 4096).decode("ascii").strip()
    if not re.fullmatch("[A-Za-z0-9_-]{32,256}", token):
        raise ValueError("audio credential invalid")
    os.environ[key] = token
    del token
    runtime = None
    commands = queue.Queue(maxsize=32)
    def reader():
        try:
            for line in sys.stdin:
                line = line.strip()
                if not re.fullmatch(r"SET [01] [01]", line):
                    break
                commands.put(line, timeout=1)
        finally:
            try:
                commands.put(None, timeout=1)
            except queue.Full:
                os._exit(1)
    threading.Thread(target=reader, daemon=True).start()
    try:
        module_path = Path(__file__).resolve().parent / "phrase_finalize.py"
        fspec = importlib.util.spec_from_file_location("emergmesh_phrase_finalize", module_path)
        finalizer = importlib.util.module_from_spec(fspec)
        sys.modules[fspec.name] = finalizer
        fspec.loader.exec_module(finalizer)
        runtime = finalizer.make_phrase_endpoint(endpoint)(
            endpoint.EndpointConfig.from_dict(profile), backend=BufferBackend())
        runtime.start()
        last = None
        while True:
            try:
                cmd = commands.get(timeout=.25)
            except queue.Empty:
                cmd = ""
            if cmd is None:
                break
            if cmd:
                _, incoming, outgoing = cmd.split()
                for name, flag in zip(("incoming", "outgoing"), (incoming, outgoing)):
                    desired = "Translated" if flag == "1" else "Muted"
                    if runtime.routes[name].session.snapshot()["mode"] != desired:
                        runtime.set_mode(name, desired)
            snap = runtime.snapshot()
            state = (snap["network"], snap["routes"]["incoming"]["mode"], snap["routes"]["outgoing"]["mode"])
            if state != last:
                emit("STATE", *state)
                last = state
    finally:
        if runtime is not None:
            for direction in runtime.routes:
                runtime.set_mode(direction, "Muted")
            runtime.stop()
            runtime.join()
        os.environ.pop(key, None)

if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        emit("ERROR")
        sys.exit(1)
