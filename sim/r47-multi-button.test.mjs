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
