// Structural consistency only: never authenticates evidence or authorizes a pilot.
export const maxSessionReceiptBytes=65536;
const gates=['F','T','M','G','Recovery'];
const statuses=['PASS','FAIL','NOT RUN'];
const id=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
const sha=value=>typeof value==='string'&&/^[0-9a-f]{40}$/.test(value);
const stamp=value=>typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));

export function checkSessionReceipt(json){
 const errors=[];
 const fail=message=>errors.push(message);
 let receipt;
 if(typeof json!=='string'||json.length>maxSessionReceiptBytes||Buffer.byteLength(json,'utf8')>maxSessionReceiptBytes)return {consistent:false,allRowsReportedPass:false,errors:['invalid receipt input']};
 try{
  receipt=JSON.parse(json);
  if(JSON.stringify(receipt)!==json)return {consistent:false,allRowsReportedPass:false,errors:['receipt must be compact JSON.stringify output']};
 }catch{return {consistent:false,allRowsReportedPass:false,errors:['invalid or excessively nested JSON']}}
 if(!exact(receipt,['schemaVersion','candidate','environment','workspace','session','start','end','authorizationRef','operator','reviewer','rows','sip']))return {consistent:false,allRowsReportedPass:false,errors:['invalid receipt fields']};
 if(receipt.schemaVersion!==1||!sha(receipt.candidate))fail('invalid version or candidate');
 for(const key of ['environment','workspace','session','authorizationRef','operator','reviewer'])if(!id(receipt[key]))fail('invalid '+key);
 if(receipt.operator===receipt.reviewer)fail('operator and reviewer must differ');
 const interval=stamp(receipt.start)&&stamp(receipt.end)&&receipt.start<receipt.end;
 if(!interval)fail('invalid UTC interval');
 const observationTimes=new Map();
 function evidence(row,label){
  if(!exact(row,['ref','candidate','environment','workspace','session','observedAt'])||!id(row.ref)){fail(label+': invalid evidence fields');return;}
  for(const key of ['candidate','environment','workspace','session'])if(row[key]!==receipt[key])fail(label+': mismatched '+key);
  if(!interval||!stamp(row.observedAt)||row.observedAt<receipt.start||row.observedAt>receipt.end)fail(label+': observation outside session');
  // An opaque ref identifies one observation, not several conflicting timestamps.
  if(observationTimes.has(row.ref)&&observationTimes.get(row.ref)!==row.observedAt)fail(label+': conflicting observation time for evidence ref');
  else observationTimes.set(row.ref,row.observedAt);
 }
 if(!exact(receipt.rows,gates))fail('required gates must occur exactly once');
 else for(const gate of gates){
  const row=receipt.rows[gate];
  if(!exact(row,['status','evidence'])||!statuses.includes(row.status)||!Array.isArray(row.evidence)||row.evidence.length>32){fail(gate+': invalid row');continue;}
  if(row.status==='PASS'&&!row.evidence.length)fail(gate+': missing evidence');
  if(row.status==='NOT RUN'&&row.evidence.length)fail(gate+': unexpected evidence');
  for(const item of row.evidence)evidence(item,gate);
 }
 const sip=receipt.sip;
 if(exact(sip,['required','status','evidence'])&&sip.required===true){
  if(!statuses.includes(sip.status)||!Array.isArray(sip.evidence)||sip.evidence.length>32)fail('SIP: invalid row');
  else{if(sip.status==='PASS'&&!sip.evidence.length)fail('SIP: missing evidence');if(sip.status==='NOT RUN'&&sip.evidence.length)fail('SIP: unexpected evidence');for(const item of sip.evidence)evidence(item,'SIP');}
 }else if(!exact(sip,['required','status','scopeApprovalRef'])||sip.required!==false||sip.status!=='OUT OF SCOPE'||!id(sip.scopeApprovalRef))fail('SIP: missing explicit scope decision');
 if(receipt.candidate==='0'.repeat(40) && (
  gates.some(g=>['PASS','FAIL'].includes(receipt.rows?.[g]?.status)) ||
  (sip?.required===true && ['PASS','FAIL'].includes(sip.status))
 ))fail('recorded outcomes require a non-placeholder candidate');
 const consistent=errors.length===0;
 const allRowsReportedPass=consistent&&gates.every(g=>receipt.rows[g].status==='PASS')&&(!sip.required||sip.status==='PASS');
 return {consistent,allRowsReportedPass,errors};
}
