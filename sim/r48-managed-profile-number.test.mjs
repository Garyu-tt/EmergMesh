import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateProfileChange} from './r48-managed-profile-intent.mjs';

const scope={version:1,tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const policy={...scope,revision:2,grants:['soundEnabled'],locked:[],languages:['en'],voiceProfiles:['default']};
const snapshot={...scope,revision:5,settings:{soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en',voiceProfile:'default'}};
const request={...scope,policyRevision:2,profileRevision:5,field:'soundEnabled',value:false};
const inputs=[policy,snapshot,request].map(JSON.stringify);

for(const [index,key,n] of [[0,'version',1],[1,'version',1],[2,'version',1],[0,'revision',2],[1,'revision',5],[2,'policyRevision',2],[2,'profileRevision',5]]) {
  test(`canonical number in input ${index} ${key}`,()=>{
    assert.equal(evaluateProfileChange(...inputs).status,'allowed');
    for(const raw of [`${n}.00000000000000001`,`${n}.0`,`${n}e0`]) {
      const changed=inputs.slice();
      changed[index]=changed[index].replace(`"${key}":${n}`,`"${key}":${raw}`);
      assert.notEqual(changed[index],inputs[index]);
      assert.deepEqual(evaluateProfileChange(...changed),{status:'denied',reason:'invalid'},raw);
    }
  });
}
test('zero and maximum safe revisions remain usable',()=>{
  for(const revision of [0,Number.MAX_SAFE_INTEGER]) {
    const values=[{...policy,revision},{...snapshot,revision},{...request,policyRevision:revision,profileRevision:revision}];
    assert.equal(evaluateProfileChange(...values.map(JSON.stringify)).status,'allowed');
  }
});
