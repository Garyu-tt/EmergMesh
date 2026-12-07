import test from 'node:test';
import assert from 'node:assert/strict';
import {checkP0Receipt} from './r19-p0-receipt-binding.mjs';
function runBindingTests(checkP0Receipt) {
 const startUtc="2026-01-01T10:00:00.000Z",endUtc="2026-01-01T11:00:00.000Z";
 function valid(){
  const binding={environmentId:"lab-1",candidateSha:"a".repeat(40),workspaceId:"synthetic-workspace",sessionId:"session-1"};
  const row={...binding,startUtc,endUtc,status:"PASS",source:"authorized-lab",evidenceRef:"opaque-evidence"};
  return {version:1,...binding,startUtc,endUtc,operatorId:"operator-1",reviewerId:"reviewer-2",reviewEvidenceRef:"opaque-review",scopeApprovalRef:"opaque-scope",sipRequired:true,
   gates:{F:{...row},T:{...row},M:{...row,sipStatus:"PASS",sipEvidenceRef:"opaque-sip"},G:{...row},Recovery:{...row}}};
 }
 let count=0;
 function expect(value,want,label){
  const result=checkP0Receipt(value);
  if(result.complete!==want||((result.errors.length===0)!==want))throw Error(label+": "+JSON.stringify(result));
  count++;
 }
 expect(valid(),true,"bound example");
 const optional=valid();optional.sipRequired=false;optional.gates.M.sipStatus="OUT OF SCOPE";optional.gates.M.sipScopeReasonRef="scope-reason";expect(optional,true,"optional SIP");
 for(const gate of ["F","T","M","G","Recovery"]){
  for(const key of ["environmentId","candidateSha","workspaceId","sessionId","evidenceRef","startUtc","endUtc","source","status"]){
   const x=valid();x.gates[gate][key]=key==="evidenceRef"?"":"wrong";expect(x,false,gate+" "+key);
  }
  const missing=valid();delete missing.gates[gate];expect(missing,false,gate+" missing");
  for(const status of ["FAIL","NOT RUN","OUT OF SCOPE"]){const x=valid();x.gates[gate].status=status;expect(x,false,gate+" "+status);}
 }
 const mutations=[
  x=>x.reviewerId=x.operatorId,x=>delete x.reviewEvidenceRef,x=>delete x.scopeApprovalRef,x=>x.sipRequired="false",
  x=>delete x.gates.M.sipEvidenceRef,x=>x.gates.M.sipStatus="OUT OF SCOPE",
  x=>{x.sipRequired=false;x.gates.M.sipStatus="OUT OF SCOPE";},
  x=>x.gates.G.startUtc="2026-01-01T09:59:59.999Z",
  x=>x.gates.Recovery.endUtc="2026-01-01T11:00:00.001Z",
  x=>x.gates.T.endUtc=x.gates.T.startUtc,x=>x.startUtc="2026-02-30T10:00:00.000Z",
  x=>x.candidateSha="a".repeat(39),x=>x.version=2,x=>x.gates.Extra=x.gates.G
 ];
 for(const mutate of mutations){const x=valid();mutate(x);expect(x,false,String(mutate));}
 for(const x of [null,[],{},42])expect(x,false,"malformed");
 return count;
}
test('synthetic receipt bindings and fail-closed statuses',()=>assert.equal(runBindingTests(checkP0Receipt),85));
