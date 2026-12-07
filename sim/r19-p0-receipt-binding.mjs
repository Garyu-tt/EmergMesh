// Offline structural checker for the proposed R19 P0 session receipt (#388).
// A complete result is NOT a pilot go/no-go verdict, proof of independent review,
// verification of referenced evidence, or permission to access any real infrastructure.
export function checkP0Receipt(receipt) {
 // Input is parsed JSON. This validates bindings, not signatures, evidence or authorization.
 const errors=[];
 const object=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
 const id=x=>typeof x==="string"&&/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(x);
 const sha=x=>typeof x==="string"&&/^[0-9a-f]{40}$/.test(x);
 const instant=x=>typeof x==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
 const interval=x=>instant(x.startUtc)&&instant(x.endUtc)&&x.startUtc<x.endUtc;
 const gates=["F","T","M","G","Recovery"];
 const keys=["environmentId","candidateSha","workspaceId","sessionId"];
 if(!object(receipt))return {complete:false,errors:["receipt"]};
 if(receipt.version!==1)errors.push("version");
 for(const key of keys)if(!(key==="candidateSha"?sha(receipt[key]):id(receipt[key])))errors.push(key);
 if(!interval(receipt))errors.push("interval");
 if(!id(receipt.operatorId))errors.push("operatorId");
 if(!id(receipt.reviewerId)||receipt.reviewerId===receipt.operatorId)errors.push("reviewerId");
 if(!id(receipt.reviewEvidenceRef))errors.push("reviewEvidenceRef");
 if(!id(receipt.scopeApprovalRef))errors.push("scopeApprovalRef");
 if(typeof receipt.sipRequired!=="boolean")errors.push("sipRequired");
 if(!object(receipt.gates))errors.push("gates");
 else {
  for(const key of Object.keys(receipt.gates))if(!gates.includes(key))errors.push("unexpected gate: "+key);
  for(const gate of gates){
   const row=receipt.gates[gate];
   if(!object(row)){errors.push(gate+": missing");continue;}
   if(row.status!=="PASS")errors.push(gate+": status");
   if(row.source!=="authorized-lab")errors.push(gate+": source");
   for(const key of keys)if(row[key]!==receipt[key])errors.push(gate+": "+key);
   if(!interval(row)||row.startUtc<receipt.startUtc||row.endUtc>receipt.endUtc)errors.push(gate+": interval");
   if(!id(row.evidenceRef))errors.push(gate+": evidenceRef");
   if(gate==="M"){
    if(receipt.sipRequired===true&&(row.sipStatus!=="PASS"||!id(row.sipEvidenceRef)))errors.push("M: SIP evidence");
    if(receipt.sipRequired===false&&(row.sipStatus!=="OUT OF SCOPE"||!id(row.sipScopeReasonRef)))errors.push("M: SIP scope");
   }
  }
 }
 return {complete:errors.length===0,errors};
}
