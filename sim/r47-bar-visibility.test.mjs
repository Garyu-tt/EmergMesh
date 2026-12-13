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

test('every reachable bar state obeys the local event contract',()=>{
 const hidden={active:false,pinned:false,focused:false,pointer:'outside'};
 const events=['session-start','session-end','pointer-edge','pointer-bar','pointer-outside',
  'focus-enter','focus-leave','pin','unpin','window-blur'];
 const states=[initialBarVisibility()];
 for(const pinned of [false,true])for(const focused of [false,true])for(const pointer of ['outside','edge','bar']){
  const history=['session-start','pointer-edge'];
  if(pinned)history.push('pin');
  if(focused)history.push('focus-enter');
  history.push('pointer-'+pointer);
  const state=apply(initialBarVisibility(),...history);
  assert.deepEqual(state,{active:true,pinned,focused,pointer});
  states.push(state);
 }
 const visible=s=>s.active && [s.pinned,s.focused,s.pointer==='edge',s.pointer==='bar'].includes(true);
 let checked=0;
 for(const before of states)for(const event of events){
  const snapshot={...before};
  const expected={...before};
  if(event==='session-end')Object.assign(expected,hidden);
  else if(event==='session-start')expected.active=true;
  else if(before.active){
   switch(event){
    case 'pointer-edge': expected.pointer='edge'; break;
    case 'pointer-bar': if(visible(before))expected.pointer='bar'; break;
    case 'pointer-outside': expected.pointer='outside'; break;
    case 'focus-enter': expected.focused=true; break;
    case 'focus-leave': expected.focused=false; break;
    case 'pin': if(visible(before))expected.pinned=true; break;
    case 'unpin': expected.pinned=false; break;
    case 'window-blur': expected.pointer='outside'; expected.focused=false; break;
   }
  }
  const after=reduceBarVisibility(before,event);
  assert.deepEqual(after,expected,JSON.stringify({before,event}));
  assert.equal(barVisible(after),visible(expected));
  assert.deepEqual(before,snapshot);
  assert.ok(Object.isFrozen(after));
  checked++;
 }
 assert.equal(checked,130);
});
