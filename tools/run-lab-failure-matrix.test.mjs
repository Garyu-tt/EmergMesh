import test from 'node:test';
import assert from 'node:assert/strict';
import {runAcceptance} from './run-lab-checks.mjs';

const names=['architecture','architecture regressions','simulation','storage and gateway',
 'operator walkthrough','standalone recovery','candidate evidence'];
const budgets=[60000,60000,60000,120000,60000,60000,60000];
const failures=[
 ['timeout',{status:null,signal:'SIGKILL',error:Object.assign(Error('elapsed'),{code:'ETIMEDOUT'})},1,'elapsed'],
 ['launch',{status:null,error:Object.assign(Error('unavailable'),{code:'ENOENT'})},1,'unavailable'],
 ['signal',{status:null,signal:'SIGTERM'},1,'SIGTERM'],
 ['exit',{status:7},7,'exit 7'],
];
for(const [index,name] of names.entries()) for(const [kind,failure,code,detail] of failures){
 test(`${name}: ${kind} stops exactly at the failing gate`,()=>{
  const logs=[],errors=[],reports=[],seenBudgets=[];
  let ticks=0;
  const result=runAcceptance({
   runStage:(_args,budget)=>{
    seenBudgets.push(budget);
    return seenBudgets.length===index+1?failure:{status:0};
   },
   now:()=>++ticks*3,
   log:s=>logs.push(s),error:s=>errors.push(s),report:r=>reports.push(r),
  });
  assert.equal(result,code);
  assert.deepEqual(seenBudgets,budgets.slice(0,index+1));
  assert.equal(ticks,2*(index+1));
  assert.deepEqual(errors,[`FAILED: ${name} (${detail})`]);
  assert.deepEqual(logs.slice(1),names.slice(0,index+1).map(n=>'Checking '+n));
  assert.equal(reports.length,1);
  assert.deepEqual(reports[0],{schemaVersion:1,mode:'synthetic-offline',node:process.version,exitCode:code,
   stages:names.map((n,i)=>({name:n,status:i<index?'pass':i===index?'fail':'not_run',timeoutMs:budgets[i],
    ...(i<=index?{durationMs:3}:{}),...(i===index?{failureKind:kind}:{})}))});
 });
}
