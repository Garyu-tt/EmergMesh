import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {ControlStore} from '../core/store.mjs';

const counts = [0,128,1024];
const profiles = ['pending-only','mixed-receipts'];
const sampleCount = 5;
const actor = {id:'timing-operator',tenant:'synthetic'};
const consumer = 'timing-consumer';
const kind = 'lab.increment';
const digestFor = id=>createHash('sha256').update('synthetic-timing:'+id).digest('hex');
const fixtureHandlers = {
 authorize:(subject,request)=>subject.id===actor.id&&subject.tenant===actor.tenant&&request.kind===kind,
 transition:state=>{
  state.count++;
  return {ok:true,count:state.count};
 },
 verifyReceipt:e=>e.tenant===actor.tenant&&e.kind===kind&&e.consumer===consumer&&e.digest===digestFor(e.id)
};
const eventFor = revision=>({id:'op-'+(revision-1),tenant:actor.tenant,kind,revision});
const deliveryState = (profile,revision)=>profile==='pending-only'?'unreserved':
 ['delivered','unreserved','reserved'][revision%3];

function measure(directory,profile,count){
 const path=join(directory,profile+'-'+count+'.sqlite');
 const events=Array.from({length:count},(_,i)=>eventFor(i+1));
 const expectedPending=events.filter(e=>deliveryState(profile,e.revision)!=='delivered');
 const unreserved=events.filter(e=>deliveryState(profile,e.revision)==='unreserved');
 const delivered=events.filter(e=>deliveryState(profile,e.revision)==='delivered');
 const reserved=events.filter(e=>deliveryState(profile,e.revision)==='reserved');
 const fixture=new ControlStore(path,{...fixtureHandlers,initial:{count:0}});
 try {
  for(const event of events){
   const result=fixture.execute(actor,{id:event.id,kind,expectedRevision:event.revision-1,args:{}});
   assert.equal(result.ok,true);
   assert.equal(result.revision,event.revision);
  }
  for(const event of [...reserved,...delivered]){
   assert.deepEqual(fixture.reserveDelivery(event,consumer),{ok:true,state:'reserved'});
  }
  for(const event of delivered){
   assert.deepEqual(fixture.finishDelivery(event,consumer,digestFor(event.id)),{ok:true,replayed:false});
  }
 } finally {
  fixture.close();
 }
 const databaseBytes=statSync(path).size;
 const times=[];
 for(let sample=0;sample<sampleCount;sample++){
  const start=performance.now();
  const store=new ControlStore(path,fixtureHandlers);
  const milliseconds=performance.now()-start;
  try {
   assert.deepEqual(store.snapshot(),{revision:count,state:{count}});
   assert.deepEqual(store.pending().map(e=>({...e})),expectedPending);
   assert.ok(Number.isFinite(milliseconds)&&milliseconds>=0);
   times.push(milliseconds);
   // Verify retained reservations and completed receipts after the final timed
   // constructor. These public API checks must not create a new delivery.
   if(sample===sampleCount-1){
    for(const event of reserved){
     assert.deepEqual(store.reserveDelivery(event,consumer),{ok:true,state:'reconcile'});
    }
    for(const event of delivered){
     assert.deepEqual(store.finishDelivery(event,consumer,digestFor(event.id)),{ok:true,replayed:true});
    }
    // Only after all measurements, claim each supposedly unreserved event in
    // this disposable fixture. A pre-existing claim would return reconcile.
    for(const event of unreserved){
     assert.deepEqual(store.reserveDelivery(event,consumer),{ok:true,state:'reserved'});
     assert.deepEqual(store.reserveDelivery(event,consumer),{ok:true,state:'reconcile'});
    }
    assert.deepEqual(store.pending().map(e=>({...e})),expectedPending);
    assert.deepEqual(store.snapshot(),{revision:count,state:{count}});
   }
  } finally {
   store.close();
  }
 }
 const sorted=[...times].sort((a,b)=>a-b);
 return {profile,operations:count,unreserved:unreserved.length,
  reserved:reserved.length,delivered:delivered.length,databaseBytes,milliseconds:times,
  medianMilliseconds:sorted[(sampleCount-1)/2]};
}

if(process.argv.length!==2){
 console.error('Usage: node tools/measure-offline-reopen.mjs (no arguments)');
 process.exitCode=2;
} else {
 const temp=realpathSync(tmpdir());
 const prefix='emergmesh-reopen-timing-';
 const directory=realpathSync(mkdtempSync(join(temp,prefix)));
 assert.equal(dirname(directory),temp);
 assert.ok(basename(directory).startsWith(prefix));
 let evidence;
 try {
  evidence=profiles.flatMap(profile=>counts.map(count=>measure(directory,profile,count)));
 } finally {
  rmSync(directory,{recursive:true,force:true});
 }
 console.log(JSON.stringify({schemaVersion:2,mode:'synthetic-offline',node:process.version,
  platform:process.platform,architecture:process.arch,sampleCount,evidence},null,2));
}
