import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {ControlStore} from '../core/store.mjs';

const counts = [0,128,1024];
const sampleCount = 5;
const actor = {id:'timing-operator',tenant:'synthetic'};
const fixtureHandlers = {
 authorize:(subject,request)=>subject.id===actor.id&&subject.tenant===actor.tenant&&request.kind==='lab.increment',
 transition:state=>{
  state.count++;
  return {ok:true,count:state.count};
 }
};

function measure(directory,count){
 const path=join(directory,'sample-'+count+'.sqlite');
 const fixture=new ControlStore(path,{...fixtureHandlers,initial:{count:0}});
 try {
  for(let revision=0;revision<count;revision++){
   const result=fixture.execute(actor,{id:'op-'+revision,kind:'lab.increment',expectedRevision:revision,args:{}});
   assert.equal(result.ok,true);
   assert.equal(result.revision,revision+1);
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
   assert.ok(Number.isFinite(milliseconds)&&milliseconds>=0);
   times.push(milliseconds);
  } finally {
   store.close();
  }
 }
 const sorted=[...times].sort((a,b)=>a-b);
 return {operations:count,databaseBytes,milliseconds:times,medianMilliseconds:sorted[(sampleCount-1)/2]};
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
  evidence=counts.map(count=>measure(directory,count));
 } finally {
  rmSync(directory,{recursive:true,force:true});
 }
 console.log(JSON.stringify({schemaVersion:1,mode:'synthetic-offline',node:process.version,
  platform:process.platform,architecture:process.arch,sampleCount,evidence},null,2));
}
