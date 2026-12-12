import {test} from 'node:test';
import assert from 'node:assert/strict';
import {routeButton} from './r47-pointer-ownership.mjs';

test('capture survives bar visibility changes; duplicate and orphan edges are suppressed',()=>{
 for(const owner of [null,'bar','guest'])for(const event of ['down','up','cancel'])for(const overBar of [false,true]){
  const expected=event==='down'
   ? owner===null ? {owner:overBar?'bar':'guest',target:overBar?'bar':'guest',event:'down'}
     : {owner,target:null,event:null}
   : {owner:null,target:owner,event:owner===null?null:'up'};
  assert.deepEqual(routeButton(owner,event,overBar),expected);
 }
});
test('invalid transition refuses without generating an input action',()=>{
 for(const args of [['bad','down',true],[null,'move',true],[null,'up',1]])
  assert.throws(()=>routeButton(...args),TypeError);
});
