// Experimental R19 receipt metadata consistency prototype; see docs/r19-p0-session-receipt.md.
// This is NOT an acceptance verdict, a production schema, or proof of evidence.
// Input: decoded synthetic JSON only. A-E bind to candidate/environment;
// F,T,M,G,Recovery and required SIP additionally bind to workspace/session.
// Never use real evidence, inventory or credentials as fixture data.
// Rollback: revert this isolated lab commit. No production imports or live I/O.
export function inspectP0Receipt(receipt) {
  // Synthetic JSON records only. This checks consistency, never authenticity or authorization.
  const gates=["A","B","C","D","E","F","T","M","G","Recovery"];
  const joined=new Set(["F","T","M","G","Recovery"]);
  const problems=[];
  const obj=x=>x!==null&&typeof x==="object"&&!Array.isArray(x);
  const token=x=>typeof x==="string"&&/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(x);
  const candidate=x=>typeof x==="string"&&/^[0-9a-f]{40}$/.test(x);
  if(!obj(receipt)||receipt.version!==1)return {status:"incomplete",problems:["version or record"]};
  for(const field of ["environment","workspace","session","operator","reviewer"])if(!token(receipt[field]))problems.push(field);
  if(!candidate(receipt.candidate))problems.push("candidate");
  if(receipt.operator===receipt.reviewer)problems.push("reviewer must differ from operator");
  if(!Array.isArray(receipt.gates))return {status:"incomplete",problems:[...problems,"gates"]};
  const seen=new Set();
  for(const row of receipt.gates){
    if(!obj(row)||!gates.includes(row.gate)){problems.push("unknown gate");continue;}
    const g=row.gate;
    if(seen.has(g))problems.push(`${g}: duplicate`);
    seen.add(g);
    if(row.status!=="PASS")problems.push(`${g}: not PASS`);
    if(!token(row.evidence))problems.push(`${g}: evidence reference`);
    if(row.candidate!==receipt.candidate||row.environment!==receipt.environment)problems.push(`${g}: candidate/environment mismatch`);
    if(joined.has(g)&&(row.workspace!==receipt.workspace||row.session!==receipt.session))problems.push(`${g}: workspace/session mismatch`);
  }
  for(const g of gates)if(!seen.has(g))problems.push(`${g}: missing`);
  if(!obj(receipt.sip))problems.push("SIP scope");
  else if(receipt.sip.scope==="required"){
    if(receipt.sip.status!=="PASS"||!token(receipt.sip.evidence)||receipt.sip.candidate!==receipt.candidate||receipt.sip.environment!==receipt.environment||receipt.sip.workspace!==receipt.workspace||receipt.sip.session!==receipt.session)problems.push("SIP required evidence");
  }else if(receipt.sip.scope==="optional"){
    if(receipt.sip.status!=="OUT OF SCOPE"||!token(receipt.sip.ownerApproval)||!token(receipt.sip.reason))problems.push("SIP exclusion approval");
  }else problems.push("SIP scope");
  return {status:problems.length?"incomplete":"consistent-metadata-only",problems};
}
