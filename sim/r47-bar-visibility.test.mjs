import test from 'node:test';
import assert from 'node:assert/strict';
import {initialBarVisibility,barVisible,reduceBarVisibility} from './r47-bar-visibility.mjs';
const start=()=>reduceBarVisibility(initialBarVisibility(),'session-start');
const apply=(s,...events)=>events.reduce(reduceBarVisibility,s);
test('default hidden, edge reveal, atomic hover transfer, then hide',()=>{
 const s=start(); assert.equal(barVisible(s),false);
 const a=apply(s,'pointer-edge'); assert.equal(barVisible(a),true);
 const b=apply(a,'pointer-bar'); assert.equal(barVisible(b),true);
 assert.equal(barVisible(apply(b,'pointer-outside')),false);
 assert.equal(barVisible(s),false); assert.ok(Object.isFrozen(b));
});
test('keyboard focus reveals without pointer and survives pointer leave',()=>{
 const a=apply(start(),'focus-enter'); assert.equal(barVisible(a),true);
 assert.equal(barVisible(apply(a,'pointer-outside')),true);
 assert.equal(barVisible(apply(a,'focus-leave')),false);
});
test('pin persists on blur; unpin follows remaining visibility reasons',()=>{
 const a=apply(start(),'pointer-edge','pin','window-blur'); assert.equal(barVisible(a),true);
 assert.equal(barVisible(apply(a,'unpin')),false);
 assert.equal(barVisible(apply(a,'focus-enter','unpin')),true);
 assert.equal(barVisible(apply(start(),'pin','pointer-bar')),false);
});
test('end discards all transient reasons and late inactive events',()=>{
 const a=apply(start(),'pointer-edge','pointer-bar','focus-enter','pin','session-end');
 for(const e of ['pointer-edge','pointer-bar','focus-enter','pin','window-blur']) assert.equal(reduceBarVisibility(a,e),a);
 assert.deepEqual(a,initialBarVisibility()); assert.deepEqual(apply(a,'session-start'),start());
 for(const e of ['toString',null,{},new String('pin')]) assert.throws(()=>apply(a,e),TypeError);
});
test('duplicate start does not reset the active session',()=>{
 const a=apply(start(),'focus-enter','pin'); assert.equal(apply(a,'session-start'),a);
});
