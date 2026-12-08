import test from 'node:test';
import assert from 'node:assert/strict';
import {checkP0SessionReceipt as check} from './check-p0-session-receipt.mjs';
const expected={candidate:'a'.repeat(40),environment:'lab',workspace:'vm',session:'run',start:'2026-12-08T00:00:00.000Z',end:'2026-12-08T00:01:00.000Z'};
const fields={F:['reservation','nativeWorkspace','scopedIdentity'],T:['beforeConnect','afterReconnect','diagnostics'],M:['microphone','basicAudio'],G:['remoteDesktop','reconnect','lifecycle','networkProfile','audioContinuity'],Recovery:['backup','restore','rollback','independentAccess']};
function fixture(sip=false){return {schemaVersion:1,binding:{...expected},operator:'operator',reviewer:'reviewer',sip:{required:sip,scopeRef:'owner-scope'},rows:Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,{status:'PASS',binding:{...expected},evidence:Object.fromEntries((k==='M'&&sip?[...v,'sip']:v).map(x=>[x,'ref-'+x]))}]))};}
const reject=(r,e=expected)=>{const a=check(r,e,{required:r?.sip?.required??false,scopeRef:'owner-scope'});assert.equal(a.readyForManualReview,false);assert.equal(a.pilotAuthorized,false);};
for(const sip of [false,true])test('complete shape remains manual only, SIP='+sip,()=>assert.deepEqual(check(fixture(sip),expected,{required:sip,scopeRef:'owner-scope'}),{readyForManualReview:true,pilotAuthorized:false}));
for(const row of Object.keys(fields)){
 test('required row '+row,()=>{const r=fixture();delete r.rows[row];reject(r)});
 for(const status of ['FAIL','NOT RUN','OUT OF SCOPE'])test(row+' '+status,()=>{const r=fixture();r.rows[row].status=status;reject(r)});
 for(const k of Object.keys(expected))test(row+' mismatched '+k,()=>{const r=fixture();r.rows[row].binding[k]=k==='candidate'?'b'.repeat(40):k==='start'?'2026-12-07T00:00:00.000Z':k==='end'?'2026-12-09T00:00:00.000Z':'other';reject(r)});
 for(const field of fields[row])test(row+' missing '+field,()=>{const r=fixture();delete r.rows[row].evidence[field];reject(r)});
}
test('SIP required cannot be omitted',()=>{const r=fixture(true);delete r.rows.M.evidence.sip;reject(r)});
test('SIP scope decision required',()=>{const r=fixture();delete r.sip.scopeRef;reject(r)});
test('same reviewer and operator',()=>{const r=fixture();r.reviewer=r.operator;reject(r)});
test('trusted binding cannot come from a different candidate',()=>reject(fixture(),{...expected,candidate:'b'.repeat(40)}));
test('noncanonical time and reversed interval',()=>{reject(fixture(),{...expected,start:'2026-02-30T00:00:00.000Z'});reject(fixture(),{...expected,end:expected.start})});
test('missing trusted binding and malformed receipt',()=>{reject(fixture(),null);reject(null)});
test('submitted SIP downgrade cannot override trusted scope',()=>assert.deepEqual(check(fixture(false),expected,{required:true,scopeRef:'owner-scope'}),{readyForManualReview:false,reason:'sip-scope-mismatch',pilotAuthorized:false}));
for(const sip of [false,true])test('M basic audio does not substitute for G continuity, SIP='+sip,()=>{const r=fixture(sip);delete r.rows.G.evidence.audioContinuity;assert.deepEqual(check(r,expected,{required:sip,scopeRef:'owner-scope'}),{readyForManualReview:false,reason:'missing-evidence-reference:G',pilotAuthorized:false});});

// A reference must be an opaque bounded identifier, never embedded evidence.
for(const sip of [false,true]){
 const scope={required:sip,scopeRef:'owner-scope'};
 for(const [row,items] of Object.entries(fields))for(const field of (row==='M'&&sip?[...items,'sip']:items)){
  test(`invalid evidence references ${row}.${field}, SIP=${sip}`,()=>{
   for(const value of [null,false,0,{},[],'','a'.repeat(129),'a/b','a b','a\n','é']){
    const r=fixture(sip);r.rows[row].evidence[field]=value;
    assert.deepEqual(check(r,expected,scope),{readyForManualReview:false,reason:'missing-evidence-reference:'+row,pilotAuthorized:false});
   }
   const r=fixture(sip);r.rows[row].evidence[field]='a'.repeat(128);
   assert.deepEqual(check(r,expected,scope),{readyForManualReview:true,pilotAuthorized:false});
  });
 }
 test(`trusted SIP scope cannot be replaced by submitted data, SIP=${sip}`,()=>{
  for(const malformed of [null,[],{}, {required:sip}, {required:sip,scopeRef:''}, {required:String(sip),scopeRef:'owner-scope'}, {required:sip,scopeRef:'different'}, {...scope,extra:true}]){
   assert.deepEqual(check(fixture(sip),expected,malformed),{readyForManualReview:false,reason:'sip-scope-mismatch',pilotAuthorized:false});
  }
  assert.deepEqual(check(fixture(sip),expected,scope),{readyForManualReview:true,pilotAuthorized:false});
 });
}

 // Every JSON object has a closed field set. In particular, a submitted
 // authorization-looking property is not part of the manual-review receipt.
for(const sip of [false,true])test('exact JSON object shape at every level, SIP='+sip,()=>{
 const scope={required:sip,scopeRef:'owner-scope'};
 const locations=[
  [[], 'invalid-receipt'],[['binding'],'binding-mismatch'],
  [['sip'],'sip-scope-mismatch'],[['rows'],'required-rows-missing'],
  ...Object.keys(fields).flatMap(row=>[
   [['rows',row],'row-not-pass:'+row],
   [['rows',row,'binding'],'row-binding-mismatch:'+row],
   [['rows',row,'evidence'],'missing-evidence-reference:'+row]
  ])
 ];
 for(const [location,reason] of locations){
  for(const key of ['pilotAuthorized','__proto__','constructor']){
   for(const substitute of [false,true]){
    const r=fixture(sip),target=location.reduce((o,k)=>o[k],r);
    if(substitute)delete target[Object.keys(target)[0]];
    Object.defineProperty(target,key,{value:true,enumerable:true,configurable:true});
    const parsed=JSON.parse(JSON.stringify(r));
    assert.deepEqual(check(parsed,expected,scope),{readyForManualReview:false,reason,pilotAuthorized:false});
   }
  }
 }
 for(const key of ['pilotAuthorized','__proto__','constructor']){
  const binding=JSON.parse(JSON.stringify({...expected,[key]:true}));
  assert.deepEqual(check(fixture(sip),binding,scope),{readyForManualReview:false,reason:'invalid-expected-binding',pilotAuthorized:false});
 }
 assert.deepEqual(check(fixture(sip),expected,scope),{readyForManualReview:true,pilotAuthorized:false});
});
