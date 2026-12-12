import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateProfileChange} from './r48-managed-profile-intent.mjs';

const scope={version:1,tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const policy={...scope,revision:2,grants:['soundEnabled'],locked:[],languages:['en'],voiceProfiles:['default']};
const snapshot={...scope,revision:5,settings:{soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en',voiceProfile:'default'}};
const request={...scope,policyRevision:2,profileRevision:5,field:'soundEnabled',value:false};
const inputs=[policy,snapshot,request].map(x=>JSON.stringify(x));
for (const [index,needle,prefix] of [
  [0,'"grants":', '"grants":[],'],
  [0,'"locked":', String.raw`"lock\u0065d":["soundEnabled"],`],
  [1,'"tenant":', '"tenant":"other",'],
  [1,'"soundEnabled":', String.raw`"sound\u0045nabled":false,`],
  [2,'"field":', '"field":"microphoneEnabled",'],
  [2,'"value":', String.raw`"v\u0061lue":true,`],
  [2,'"policyRevision":', '"policyRevision":2,'],
]) {
  test(`reject duplicate ${index} ${needle}`,()=>{
    const changed=inputs.slice();
    changed[index]=changed[index].replace(needle,prefix+needle);
    assert.notEqual(changed[index],inputs[index]);
    assert.deepEqual(evaluateProfileChange(...changed),{status:'denied',reason:'invalid'});
    assert.equal(evaluateProfileChange(...inputs).status,'allowed');
  });
}
test('whitespace and escaped unique keys remain usable',()=>{
  const values=[policy,snapshot,request].map(x=>JSON.stringify(x,null,2));
  values[1]=values[1].replace('"soundEnabled"',String.raw`"sound\u0045nabled"`);
  assert.equal(evaluateProfileChange(...values).status,'allowed');
});
