import assert from 'node:assert/strict';
import test from 'node:test';
import {createProfileView} from './r48-profile-view.mjs';
const scope={tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const settings={soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en-US',voiceProfile:'v1'};
const envelope=(revision=1)=>({version:1,...scope,revision,settings:{...settings}});

test('profile scope, envelope and settings reject proxies before reflection',()=>{
  let traps=0;
  const wrap=value=>new Proxy(value,{getPrototypeOf(target){traps++;return Reflect.getPrototypeOf(target)},get(target,key){traps++;return Reflect.get(target,key)}});
  assert.throws(()=>createProfileView(wrap(scope)),{name:'TypeError',message:'invalid_scope'});
  const view=createProfileView(scope);
  assert.equal(view.apply(envelope()),'applied');
  const before=view.snapshot();
  for(const value of [wrap(envelope(2)),{...envelope(2),settings:wrap(settings)}]) {
    assert.equal(view.apply(value),'invalid');
    assert.equal(view.snapshot(),before);
  }
  assert.equal(traps,0);
  assert.equal(view.apply(envelope(2)),'applied');
});

test('revoked proxies do not throw or restore the profile',()=>{
  const view=createProfileView(scope);
  const revocable=Proxy.revocable(settings,{});
  revocable.revoke();
  assert.equal(view.apply({...envelope(),settings:revocable.proxy}),'invalid');
  assert.equal(view.apply(revocable.proxy),'invalid');
  assert.equal(view.snapshot(),null);
  assert.equal(view.apply(envelope()),'applied');
});

test('a proxy cannot reenter invalidate during validation and restore stale settings',()=>{
  const view=createProfileView(scope);
  assert.equal(view.apply(envelope()),'applied');
  let traps=0;
  const proxy=new Proxy(envelope(2),{getPrototypeOf(target){traps++;view.invalidate();return Reflect.getPrototypeOf(target)}});
  const before=view.snapshot();
  assert.equal(view.apply(proxy),'invalid');
  assert.equal(traps,0);
  assert.equal(view.snapshot(),before);
  view.invalidate();
  assert.equal(view.apply(envelope(3)),'closed');
  assert.equal(view.snapshot(),null);
});
