// Shape/binding check for a proposed R19 session receipt (#388).
// No evidence is fetched or authenticated; this is NOT a pilot decision.
const required={F:['reservation','nativeWorkspace','scopedIdentity'],T:['beforeConnect','afterReconnect','diagnostics'],M:['microphone','basicAudio'],G:['remoteDesktop','reconnect','lifecycle','networkProfile','audioContinuity'],Recovery:['backup','restore','rollback','independentAccess']};
const keys=(v,w)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===w.length&&w.every(k=>Object.hasOwn(v,k));
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v);
const sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/.test(v);
const instant=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const binding=['candidate','environment','workspace','session','start','end'];
function validBinding(v){return keys(v,binding)&&sha(v.candidate)&&['environment','workspace','session'].every(k=>id(v[k]))&&instant(v.start)&&instant(v.end)&&v.start<v.end;}
// Inputs are parsed JSON data. expected comes from a separately trusted record,
// not from the submitted receipt. Evidence references are opaque identifiers.
export function checkP0SessionReceipt(receipt,expected,expectedSip){
 const blocked=reason=>({readyForManualReview:false,reason,pilotAuthorized:false});
 if(!validBinding(expected))return blocked('invalid-expected-binding');
 if(!keys(receipt,['schemaVersion','binding','operator','reviewer','sip','rows'])||receipt.schemaVersion!==1)return blocked('invalid-receipt');
 if(!validBinding(receipt.binding)||binding.some(k=>receipt.binding[k]!==expected[k]))return blocked('binding-mismatch');
 if(!id(receipt.operator)||!id(receipt.reviewer)||receipt.operator===receipt.reviewer)return blocked('reviewer-not-distinct');
 if(!keys(expectedSip,['required','scopeRef'])||typeof expectedSip.required!=='boolean'||!id(expectedSip.scopeRef)||!keys(receipt.sip,['required','scopeRef'])||receipt.sip.required!==expectedSip.required||receipt.sip.scopeRef!==expectedSip.scopeRef)return blocked('sip-scope-mismatch');
 if(!keys(receipt.rows,Object.keys(required)))return blocked('required-rows-missing');
 for(const [name,items] of Object.entries(required)){
  const row=receipt.rows[name],needed=name==='M'&&receipt.sip.required?[...items,'sip']:items;
  if(!keys(row,['status','binding','evidence'])||row.status!=='PASS')return blocked('row-not-pass:'+name);
  if(!validBinding(row.binding)||binding.some(k=>row.binding[k]!==expected[k]))return blocked('row-binding-mismatch:'+name);
  if(!keys(row.evidence,needed)||!needed.every(k=>id(row.evidence[k])))return blocked('missing-evidence-reference:'+name);
 }
 // A claimed PASS, distinct names and opaque references are NOT proof of
 // execution, authorization, freshness, identity, or independent acceptance.
 return {readyForManualReview:true,pilotAuthorized:false};
}
