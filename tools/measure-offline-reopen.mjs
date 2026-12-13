import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {withTimedReopen} from './with-timed-reopen.mjs';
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
 const delivered=events.filter(e=>deliveryState(profile,e.revision)==='delivered');
 const reserved=events.filter(e=>deliveryState(profile,e.revision)==='reserved');
 const fixture=new ControlStore(path,{...fixtureHandlers,initial:{count:0}});
 let fixtureFailed=false,fixturePrimary;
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
 } catch(error) {
  fixtureFailed=true;fixturePrimary=error;
  throw error;
 } finally {
  try {fixture.close();} catch(cleanup) {
   if(fixtureFailed)throw new AggregateError([fixturePrimary,cleanup],'timing fixture population and close failed',{cause:fixturePrimary});
   throw cleanup;
  }
 }
 const databaseBytes=statSync(path).size;
 const times=[];
 for(let sample=0;sample<sampleCount;sample++){
  withTimedReopen(()=>new ControlStore(path,fixtureHandlers),(store,milliseconds)=>{
   assert.deepEqual(store.snapshot(),{revision:count,state:{count}});
   assert.deepEqual(store.pending().map(e=>({...e})),expectedPending);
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
    assert.deepEqual(store.pending().map(e=>({...e})),expectedPending);
    assert.deepEqual(store.snapshot(),{revision:count,state:{count}});
   }
  });
 }
 const sorted=[...times].sort((a,b)=>a-b);
 return {profile,operations:count,unreserved:count-reserved.length-delivered.length,
  reserved:reserved.length,delivered:delivered.length,databaseBytes,milliseconds:times,
  medianMilliseconds:sorted[(sampleCount-1)/2]};
}

if(process.argv.length!==2){
 console.error('Usage: node tools/measure-offline-reopen.mjs (no arguments)');
 process.exitCode=2;
} else {
 const temp=realpathSync(tmpdir());
 const prefix='emergmesh-reopen-timing-';
 const created=mkdtempSync(join(temp,prefix));
 let evidence,primary,failed=false;
 try {
  const directory=realpathSync(created);
  assert.equal(dirname(directory),temp);
  assert.ok(basename(directory).startsWith(prefix));
  assert.equal(directory,created,'timing fixture identity mismatch');
  evidence=profiles.flatMap(profile=>counts.map(count=>measure(directory,profile,count)));
 } catch(error) {
  failed=true;primary=error;
  throw error;
 } finally {
  try {rmSync(created,{recursive:true,force:true});} catch(cleanup) {
   if(failed)throw new AggregateError([primary,cleanup],'timing fixture and cleanup failed',{cause:primary});
   throw cleanup;
  }
 }
 console.log(JSON.stringify({schemaVersion:2,mode:'synthetic-offline',node:process.version,
  platform:process.platform,architecture:process.arch,sampleCount,evidence},null,2));
}
