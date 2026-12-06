import test from 'node:test';
import assert from 'node:assert/strict';
import {admitHeartbeat} from './heartbeat.mjs';
const sample = Object.freeze({nodeId:'node-a',epoch:'epoch-a',sequence:8,observedMs:950});
const context = Object.freeze({nodeId:'node-a',epoch:'epoch-a',nowMs:1000,maxAgeMs:50,
  last:Object.freeze({sequence:7,observedMs:949})});
for (const [name,patch,expected] of [
  ['exact freshness boundary',{},null],['current time',{observedMs:1000},null],
  ['stale',{observedMs:949},'stale'],['future',{observedMs:1001},'future'],
  ['wrong node',{nodeId:'node-b'},'identity-mismatch'],['wrong epoch',{epoch:'epoch-b'},'identity-mismatch'],
  ['duplicate',{sequence:7},'nonmonotonic'],['older sequence',{sequence:6},'nonmonotonic'],
  ['negative sequence',{sequence:-1},'invalid-sample'],['fractional timestamp',{observedMs:950.5},'invalid-sample'],
  ['unsafe sequence',{sequence:2**53},'invalid-sample'],['string sequence',{sequence:'8'},'invalid-sample'],
  ['empty identity',{nodeId:''},'invalid-sample']]) {
  test(name,()=>{const s={...sample,...patch}; const result=admitHeartbeat(s,context);
    assert.deepEqual(result,expected?{accepted:false,reason:expected}:{accepted:true,next:{sequence:s.sequence,observedMs:s.observedMs}});});
}
test('timestamp must strictly advance even with fresh higher sequence',()=>{
  assert.deepEqual(admitHeartbeat(sample,{...context,last:{sequence:7,observedMs:950}}),{accepted:false,reason:'nonmonotonic'});
});
test('first enrollment and replay after persisting accepted state',()=>{
  const first=admitHeartbeat(sample,{...context,last:null});assert.equal(first.accepted,true);
  assert.deepEqual(admitHeartbeat(sample,{...context,last:first.next}),{accepted:false,reason:'nonmonotonic'});
});
for (const patch of [{last:undefined},{last:{sequence:7,observedMs:1001}},{maxAgeMs:-1},{nowMs:NaN},{epoch:''}]) {
  test('invalid trusted context '+JSON.stringify(patch),()=>assert.deepEqual(admitHeartbeat(sample,{...context,...patch}),{accepted:false,reason:'invalid-context'}));
}
