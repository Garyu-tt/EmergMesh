import {inspectP0Receipt} from './p0-receipt-consistency.mjs';
function exercise(inspect) {
 const make=()=>{const r={version:1,candidate:"a".repeat(40),environment:"lab-example",workspace:"ws-example",session:"run-example",operator:"operator-example",reviewer:"reviewer-example"};r.gates=["A","B","C","D","E","F","T","M","G","Recovery"].map(gate=>({gate,status:"PASS",evidence:`synthetic-${gate}`,candidate:r.candidate,environment:r.environment,workspace:r.workspace,session:r.session}));r.sip={scope:"required",status:"PASS",evidence:"synthetic-sip",candidate:r.candidate,environment:r.environment,workspace:r.workspace,session:r.session};return r};
 let count=0;
 function verify(edit,expected){const r=make();edit(r);const actual=inspect(r).status;if(actual!==expected)throw Error(`case ${count}: ${actual}, expected ${expected}`);count++;}
 verify(()=>{},"consistent-metadata-only");
 verify(r=>r.sip={scope:"optional",status:"OUT OF SCOPE",ownerApproval:"synthetic-approval",reason:"no-sip-scope"},"consistent-metadata-only");
 for(let i=0;i<10;i++){
   verify(r=>r.gates.splice(i,1),"incomplete");
   verify(r=>r.gates.push({...r.gates[i]}),"incomplete");
   for(const status of ["FAIL","NOT RUN","OUT OF SCOPE"])verify(r=>r.gates[i].status=status,"incomplete");
   verify(r=>r.gates[i].candidate="b".repeat(40),"incomplete");
   verify(r=>r.gates[i].environment="other-lab","incomplete");
   verify(r=>delete r.gates[i].evidence,"incomplete");
 }
 for(let i=5;i<10;i++){
   verify(r=>r.gates[i].workspace="other-workspace","incomplete");
   verify(r=>r.gates[i].session="other-session","incomplete");
 }
 verify(r=>r.reviewer=r.operator,"incomplete");
 verify(r=>r.candidate="main","incomplete");
 verify(r=>r.sip.status="NOT RUN","incomplete");
 verify(r=>r.sip.session="wrong","incomplete");
 verify(r=>r.sip={scope:"optional",status:"OUT OF SCOPE",reason:"not-approved"},"incomplete");
 verify(r=>r.gates.push({gate:"unknown"}),"incomplete");
 verify(r=>r.gates=null,"incomplete");
 verify(r=>r.version=2,"incomplete");
 return count;
}
console.log('synthetic metadata cases:',exercise(inspectP0Receipt));
