import assert from 'node:assert/strict';
import test from 'node:test';
import {createProfileView} from './r48-profile-view.mjs';

const scope={tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
const settings={soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en-US',voiceProfile:'v1'};
const envelope=revision=>({version:1,...scope,revision,settings:{...settings}});

// Ordinary records must have enumerable own data properties at every boundary.
// A refused update must not run a getter, clear the projection, or consume a revision.
for(const layer of ['scope','envelope','settings']){
  for(const shape of ['getter','hidden','symbol','inherited']){
    test(`R48 ${layer}: rejects ${shape} without effects`,()=>{
      let reads=0;
      const make=()=>layer==='scope'?{...scope}:layer==='envelope'?envelope(2):{...settings};
      const wrap=value=>layer==='settings'?{...envelope(2),settings:value}:value;
      const keys=shape==='symbol'?[null]:Object.keys(make());
      const view=createProfileView(scope);
      assert.equal(view.apply(envelope(1)),'applied');
      const before=view.snapshot();
      for(const key of keys){
        const record=make();
        if(shape==='getter'){
          const value=record[key];
          Object.defineProperty(record,key,{get(){reads++;return value},enumerable:true});
        }else if(shape==='hidden')Object.defineProperty(record,key,{enumerable:false});
        else if(shape==='symbol')record[Symbol('extra')]=true;
        else{
          const value=record[key];
          delete record[key];
          Object.setPrototypeOf(record,{[key]:value});
        }
        if(layer==='scope')assert.throws(()=>createProfileView(record),{name:'TypeError',message:'invalid_scope'});
        else assert.equal(view.apply(wrap(record)),'invalid');
        assert.equal(view.snapshot(),before);
        assert.equal(reads,0);
      }
      assert.equal(view.apply(envelope(2)),'applied');
      assert.equal(view.apply(envelope(2)),'replay');
      assert.equal(view.snapshot().revision,2);
    });
  }
}
