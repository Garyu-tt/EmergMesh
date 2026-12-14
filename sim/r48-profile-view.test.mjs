import assert from 'node:assert/strict';
import test from 'node:test';
import {createProfileView} from './r48-profile-view.mjs';
function runProfileViewTests(createProfileView, check) {
  const scope={tenant:'t1',subject:'u1',workspace:'w1',session:'external-1'};
  const guestScope={...scope,session:'guest-1'};
  const shared={soundEnabled:true,microphoneEnabled:false,translationEnabled:true,language:'en-US',voiceProfile:'voice-1'};
  const envelope=(scope,revision,settings=shared)=>({version:1,...scope,revision,settings});
  const ext=createProfileView(scope),guest=createProfileView(guestScope);
  check(ext.snapshot()===null&&guest.snapshot()===null,'no implicit profile');
  check(ext.apply(envelope(scope,1))==='applied','external snapshot');
  check(guest.apply(envelope(guestScope,1))==='applied','guest snapshot');
  check(JSON.stringify(ext.snapshot())===JSON.stringify(guest.snapshot()),'same revision and settings');
  const changed={...shared,microphoneEnabled:true,language:'uk-UA'};
  check(ext.apply(envelope(scope,2,changed))==='applied','new revision');
  check(guest.apply(envelope(guestScope,2,changed))==='applied','guest new revision');
  check(JSON.stringify(ext.snapshot())===JSON.stringify(guest.snapshot()),'surfaces converge');
  check(ext.apply(envelope(scope,1))==='stale','old snapshot refused');
  check(ext.apply(envelope(scope,2,{...changed}))==='replay','identical replay');
  const snapshot=ext.snapshot();
  for(const k of Object.keys(scope)) {
    check(ext.apply(envelope({...scope,[k]:'foreign'},3))==='invalid',`wrong ${k}`);
    check(ext.snapshot()===snapshot,'foreign scope leaves projection unchanged');
  }
  for(const revision of [-1,NaN,Infinity,1.5,Number.MAX_SAFE_INTEGER+1,'3']) {
    check(ext.apply(envelope(scope,revision))==='invalid','bad revision');
    check(ext.snapshot()===snapshot,'bad revision leaves projection unchanged');
  }
  for(const extra of ['audioEndpoint','microphoneEndpoint','token','grants']) {
    check(ext.apply(envelope(scope,3,{...shared,[extra]:'local-only'}))==='invalid',`not shared: ${extra}`);
  }
  for(const bad of [{...shared,soundEnabled:1},{...shared,language:''},{...shared,voiceProfile:null}]) {
    check(ext.apply(envelope(scope,3,bad))==='invalid','malformed setting');
  }
  check(Object.isFrozen(snapshot)&&Object.isFrozen(snapshot.settings),'projection immutable');
  changed.language='de-DE';
  check(ext.snapshot().settings.language==='uk-UA','source mutation isolated');
  check(ext.apply(envelope(scope,2,changed))==='conflict'&&ext.snapshot()===null,'same revision conflict clears view');
  check(ext.apply(envelope(scope,3,shared))==='closed','conflict cannot auto-reopen');
  guest.invalidate();
  check(guest.snapshot()===null&&guest.apply(envelope(guestScope,3))==='closed','revocation blocks delayed response');
  const fresh=createProfileView({...guestScope,session:'guest-2'});
  check(fresh.apply(envelope(guestScope,3))==='invalid','old connection response rejected');
  check(fresh.apply(envelope({...guestScope,session:'guest-2'},3))==='applied','new session only');
}
test('R48 synthetic shared profile projections',()=>runProfileViewTests(createProfileView,(ok,label)=>assert.ok(ok,label)));

const revisionScope={tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const revisionSettings={soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en',voiceProfile:'default'};
const revisionEnvelope=(revision,value=revisionSettings)=>({version:1,...revisionScope,revision,settings:value});

test('R48 profile rejects negative zero before initial projection',()=>{
  const view=createProfileView(revisionScope);
  assert.equal(view.apply(revisionEnvelope(-0)),'invalid');
  assert.equal(view.snapshot(),null);
  assert.equal(view.apply(revisionEnvelope(0)),'applied');
  assert.equal(Object.is(view.snapshot().revision,0),true);
});

test('R48 negative zero cannot replay or conflict with a valid zero revision',()=>{
  const view=createProfileView(revisionScope);
  assert.equal(view.apply(revisionEnvelope(0)),'applied');
  const snapshot=view.snapshot();
  for(const value of [revisionSettings,{...revisionSettings,soundEnabled:false}]) {
    assert.equal(view.apply(revisionEnvelope(-0,value)),'invalid');
    assert.equal(view.snapshot(),snapshot);
  }
  assert.equal(view.apply(revisionEnvelope(0)),'replay');
  assert.equal(view.apply(revisionEnvelope(Number.MAX_SAFE_INTEGER)),'applied');
  assert.equal(view.apply(revisionEnvelope(0)),'stale');
});
