"""Experimental utterance finalization, PCM-only, retains R02 ordering and epoch fencing."""
import asyncio
import queue
import numpy as np
from dataclasses import dataclass

@dataclass(frozen=True)
class FlushMarker:
    direction: str
    epoch: int

def make_phrase_endpoint(endpoint, base=None):
    class FinalizingNetwork(endpoint.NetworkClient):
        async def _sender(self, ws, codec):
            configured = {}
            grants, revocations = {}, set()
            deferred = None
            while not ws.closed and not self.endpoint.stop_event.is_set() and not self.force_reconnect.is_set():
                for control in self.endpoint.pending_voice_revocations():
                    key = (control["direction"], control["speaker_id"], control["epoch"])
                    if key not in revocations:
                        await ws.send_json(control)
                        revocations.add(key)
                for name in self.endpoint.routes:
                    control = self.endpoint.configuration(name)
                    if configured.get(name) != control["epoch"]:
                        codec.reset(name, control["epoch"])
                        await ws.send_json(control)
                        configured[name] = control["epoch"]
                    grant = self.endpoint.pending_voice_grant(name, configured[name])
                    if grant is not None and grants.get(name) != grant["grant_id"]:
                        await ws.send_json(grant)
                        grants[name] = grant["grant_id"]
                if deferred is not None:
                    packet, deferred = deferred, None
                else:
                    try:
                        packet = await asyncio.to_thread(self.endpoint.outbound.get, True, 0.05)
                    except queue.Empty:
                        continue
                route = self.endpoint.routes[packet.direction]
                if (packet.epoch == route.session.epoch and route.session.mode == "Translated"
                        and route.session.connected and configured.get(packet.direction) != packet.epoch):
                    deferred = packet
                    continue
                if (packet.epoch == route.session.epoch and configured.get(packet.direction) == packet.epoch
                        and route.session.mode == "Translated" and route.session.connected):
                    if isinstance(packet, FlushMarker):
                        await ws.send_json({"type":"flush","direction":packet.direction,"epoch":packet.epoch})
                        self.endpoint.report("local_phrase_flush",direction=packet.direction)
                        continue
                    for data in codec.encode(packet):
                        if (packet.epoch != route.session.epoch or route.session.mode != "Translated"
                                or not route.session.connected):
                            break
                        await ws.send_bytes(data)
    class FinalizingEndpoint(base or endpoint.Endpoint):
        def __init__(self,*a,**kw):
            super().__init__(*a,**kw)
            if self.config.codec!="pcm_s16le":
                raise ValueError("PCM-only experiment")
            self._phrase={}
            self.network=FinalizingNetwork(self)
        def captured(self,name,samples,captured_at,epoch):
            forward=super().captured(name,samples,captured_at,epoch)
            if not forward:
                self._phrase.pop(name,None)
                return forward
            state=self._phrase.get(name)
            if state is None or state[0]!=epoch:
                state=[epoch,0,0]
                self._phrase[name]=state
            # Require at least 100 ms above a conservative threshold, then
            # 600 ms quiet; send one ordered finalization, not a mode change.
            x=np.asarray(samples,dtype=np.float32)
            rms=float(np.sqrt(np.mean(x*x)))
            if rms>=.005:
                state[1]+=1
                state[2]=0
            elif state[1]>=5:
                state[2]+=1
                if state[2]>=30:
                    try:
                        self.outbound.put_nowait(FlushMarker(name,epoch))
                    except queue.Full:
                        self.report("local_phrase_flush_skipped",direction=name)
                    state[1:]=[0,0]
            else:
                state[1:]=[0,0]
            return forward
    return FinalizingEndpoint
