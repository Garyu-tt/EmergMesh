// R14 synthetic microphone ingress only. Trusted policy and cursor come from
// the same authority; callers serialize decisions and commit only accepted cursors.
// No transport, authentication, timestamps, jitter buffer, or real audio here.
const keys=['tenant','session','endpoint','route'];
const id=v=>typeof v==='string'&&v.length>0&&v.length<=96;
const uint=v=>Number.isSafeInteger(v)&&v>=0;
const binding=v=>v&&keys.every(k=>id(v[k]))&&uint(v.generation);
const matches=(a,b)=>keys.every(k=>a[k]===b[k])&&a.generation===b.generation;
const deny=reason=>({ok:false,reason});

export function admitMicrophoneFrame(policy,cursor,frame,now){
 if(!binding(policy)||!uint(now)||!uint(policy.expiresAt)||
    !uint(policy.maxFrameBytes)||policy.maxFrameBytes<1||policy.maxFrameBytes>65536)
  return deny('invalid_policy');
 if(policy.allowed!==true||policy.consent!==true||policy.muted!==false||now>=policy.expiresAt)
  return deny('inactive_permission');
 if(!binding(frame)||!uint(frame.sequence)||!uint(frame.bytes)||frame.bytes<1||frame.bytes>policy.maxFrameBytes)
  return deny('invalid_frame');
 if(!matches(policy,frame))return deny('wrong_binding');
 // Reset to null only for a fresh, authority-issued generation, never on
 // untrusted reconnect. Strictly increasing sequence trades reordering for safety.
 if(cursor!==null&&(!binding(cursor)||!matches(policy,cursor)||!uint(cursor.sequence)))
  return deny('invalid_cursor');
 if(cursor!==null&&frame.sequence<=cursor.sequence)return deny('replayed_or_reordered');
 return {ok:true,cursor:{tenant:policy.tenant,session:policy.session,endpoint:policy.endpoint,
  route:policy.route,generation:policy.generation,sequence:frame.sequence}};
}
