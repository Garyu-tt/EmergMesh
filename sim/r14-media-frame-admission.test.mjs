import test from 'node:test';
import assert from 'node:assert/strict';
import {admitMicrophoneFrame as admit} from './r14-media-frame-admission.mjs';
const binding={tenant:'t1',session:'s1',endpoint:'mic1',route:'vpn1',generation:3};
const policy=Object.freeze({...binding,allowed:true,consent:true,muted:false,expiresAt:100,maxFrameBytes:1024});
const frame=Object.freeze({...binding,sequence:7,bytes:1024});
const cursor=Object.freeze({...binding,sequence:6});
const denied=(p,c,f,n,reason)=>assert.deepEqual(admit(p,c,f,n),{ok:false,reason});

test('first frame and later ordered frame, including exact payload limit',()=>{
 for(const c of [null,cursor])assert.deepEqual(admit(policy,c,frame,99),{ok:true,cursor:{...binding,sequence:7}});
 assert.deepEqual(admit(policy,cursor,{...frame,sequence:9},99).cursor,{...binding,sequence:9});
});
for(const k of ['tenant','session','endpoint','route','generation'])test('rejects mismatched frame '+k,()=>{
 denied(policy,cursor,{...frame,[k]:k==='generation'?2:'other'},99,'wrong_binding');
});
for(const k of ['tenant','session','endpoint','route','generation'])test('rejects mismatched cursor '+k,()=>{
 denied(policy,{...cursor,[k]:k==='generation'?2:'other'},frame,99,'invalid_cursor');
});
for(const [k,value] of [['allowed',false],['consent',false],['muted',true],['muted',undefined],['consent','true']])test('permission fails closed: '+k+' '+value,()=>{
 denied({...policy,[k]:value},cursor,frame,99,'inactive_permission');
});
test('expiry is exclusive; invalid clocks fail closed',()=>{
 denied(policy,cursor,frame,100,'inactive_permission');
 denied(policy,cursor,frame,101,'inactive_permission');
 for(const now of [-1,NaN,Infinity,1.5,'99'])denied(policy,cursor,frame,now,'invalid_policy');
});
test('duplicate or older sequence never advances the cursor',()=>{
 for(const sequence of [0,5,6])denied(policy,cursor,{...frame,sequence},99,'replayed_or_reordered');
 const accepted=admit(policy,cursor,frame,99);
 denied(policy,accepted.cursor,frame,99,'replayed_or_reordered');
});
test('malformed sequence, bytes, policy limit and cursor fail closed',()=>{
 for(const sequence of [-1,NaN,1.5,Number.MAX_SAFE_INTEGER+1,'7'])denied(policy,cursor,{...frame,sequence},99,'invalid_frame');
 for(const bytes of [0,-1,1025,1.5,Infinity,'1'])denied(policy,cursor,{...frame,bytes},99,'invalid_frame');
 for(const maxFrameBytes of [0,-1,65537,NaN])denied({...policy,maxFrameBytes},cursor,frame,99,'invalid_policy');
 denied(policy,undefined,frame,99,'invalid_cursor');
});
test('reconnect does not reset cursor; new generation needs explicit fresh cursor',()=>{
 const next={...policy,generation:4};
 const first={...frame,generation:4,sequence:0};
 denied(next,cursor,first,99,'invalid_cursor');
 denied(next,null,frame,99,'wrong_binding');
 assert.deepEqual(admit(next,null,first,99).cursor,{...binding,generation:4,sequence:0});
});
