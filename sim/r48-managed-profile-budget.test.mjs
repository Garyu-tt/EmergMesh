import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateProfileChange} from './r48-managed-profile-intent.mjs';

const scope={version:1,tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const input=[
  {...scope,revision:2,grants:['soundEnabled'],locked:[],languages:['en'],voiceProfiles:['default']},
  {...scope,revision:5,settings:{soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en',voiceProfile:'default'}},
  {...scope,policyRevision:2,profileRevision:5,field:'soundEnabled',value:false},
].map(x=>JSON.stringify(x));
for (const index of [0,1,2]) {
  test(`document ${index}: 64 KiB boundary and recovery`,()=>{
    const values=input.slice();
    values[index]=values[index].padEnd(65536,' ');
    assert.equal(evaluateProfileChange(...values).status,'allowed');
    values[index]+=' ';
    assert.deepEqual(evaluateProfileChange(...values),{status:'denied',reason:'invalid'});
    assert.equal(evaluateProfileChange(...input).status,'allowed');
  });
}
test('all documents may independently reach their budget',()=>{
  assert.equal(evaluateProfileChange(...input.map(x=>x.padEnd(65536,' '))).status,'allowed');
});
