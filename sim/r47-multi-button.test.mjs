import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButtons} from './r47-multi-button.mjs';
function exercise(routeButtons, assert) {
  const values=[null,'bar','guest'];
  let count=0;
  for(let mask=0;mask<243;mask++){
    const owners=Object.freeze(Array.from({length:5},(_,i)=>values[Math.floor(mask/3**i)%3]));
    for(const overBar of [false,true]){
      for(let button=0;button<5;button++)for(const event of ['down','up']){
        const next=[...owners], actions=[];
        if(event==='down'&&owners[button]===null){
          next[button]=overBar?'bar':'guest';
          actions.push({button,target:next[button],event:'down'});
        }else if(event==='up'&&owners[button]!==null){
          actions.push({button,target:owners[button],event:'up'});
          next[button]=null;
        }
        assert.deepEqual(routeButtons(owners,event,button,overBar),{owners:next,actions});count++;
      }
      const actions=owners.flatMap((target,button)=>target===null?[]:[{button,target,event:'up'}]);
      const cancelled=routeButtons(owners,'cancel-all',null,overBar);
      assert.deepEqual(cancelled,{owners:Array(5).fill(null),actions});count++;
      assert.deepEqual(routeButtons(cancelled.owners,'cancel-all',null,overBar),{owners:Array(5).fill(null),actions:[]});count++;
    }
  }
  for(const args of [[Array(5),'down',0,true],[Array(5).fill(null),'down',5,true],[Array(5).fill(null),'cancel-all',0,false],[Array(5).fill(null),'up',1,0]]) {
    assert.throws(()=>routeButtons(...args),TypeError);count++;
  }
  return count;
}
test('all five-button capture states and atomic cancellation',()=>exercise(routeButtons,assert));

test('snapshot uses only five own data slots, not caller array methods',()=>{
  const owners=['guest',null,'bar',null,null];
  owners.slice=()=>Array(5).fill(null);
  owners[Symbol.iterator]=function*(){yield* Array(5).fill(null)};
  const result=routeButtons(owners,'cancel-all',null,false);
  assert.deepEqual(result,{owners:Array(5).fill(null),actions:[
    {button:0,target:'guest',event:'up'}, {button:2,target:'bar',event:'up'}]});
  assert.equal(owners[0],'guest');assert.equal(owners[2],'bar');
});
test('missing, invalid and accessor slots are refused even off the active button',()=>{
  for(let i=0;i<5;i++){
    for(const kind of ['hole','inherited','invalid','accessor']){
      const owners=Array(5).fill(null);
      if(kind==='hole')delete owners[i];
      if(kind==='inherited'){
        delete owners[i];Object.setPrototypeOf(owners,{[i]:null});
      }
      if(kind==='invalid')owners[i]='foreign';
      if(kind==='accessor')Object.defineProperty(owners,i,{get(){throw Error('getter invoked')}});
      if(kind==='hole'||kind==='invalid')owners[Symbol.iterator]=function*(){yield* Array(5).fill(null)};
      assert.throws(()=>routeButtons(owners,'down',(i+1)%5,true),TypeError);
    }
  }
});

test('all transitions ignore throwing caller method and constructor getters',()=>{
  for(const key of ['slice','map','some','constructor',Symbol.iterator]){
    for(const overBar of [false,true]){
      for(let mask=0;mask<243;mask++){
        const values=[null,'bar','guest'];
        const clean=Array.from({length:5},(_,i)=>values[Math.floor(mask/3**i)%3]);
        const owners=clean.slice();
        Object.defineProperty(owners,key,{get(){throw Error('caller hook invoked')}});
        Object.freeze(owners);
        for(let i=0;i<5;i++)for(const event of ['down','up']){
          assert.deepEqual(routeButtons(owners,event,i,overBar),routeButtons(clean,event,i,overBar));
        }
        assert.deepEqual(routeButtons(owners,'cancel-all',null,overBar),routeButtons(clean,'cancel-all',null,overBar));
      }
    }
  }
});
