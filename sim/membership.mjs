function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

// Snapshot the four authoritative resource dimensions once; inherited or
// accessor-backed values must not pass admission and disappear on copying.
function capacitySnapshot(c){
 if(!c||typeof c!=="object"||Array.isArray(c))return null;
 const result={};
 for(const k of ["ram","cpu","disk","gpu"]){
  const d=Object.getOwnPropertyDescriptor(c,k);
  if(!d?.enumerable||!Object.hasOwn(d,"value")||!Number.isFinite(d.value)||d.value<0)return null;
  result[k]=d.value;
 }
 return result
}

function invite(p,id,roles,expires){if(!p.quorum||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!Array.isArray(roles)||!roles.every(r=>typeof r==="string")||!Number.isFinite(expires))return false;p.invites.push({id,roles:[...new Set(roles)],expires,used:false});return true}

function join(p,request,now){
 const t=p.invites.find(i=>i.id===request.invite),capacity=capacitySnapshot(request.capacity);
 if(!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||typeof request.id!=="string"||!request.id||typeof request.identity!=="string"||!request.identity||typeof request.domain!=="string"||!request.domain||!capacity||!Array.isArray(request.capabilities)||!request.capabilities.every(c=>typeof c==="string"))return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity,capabilities:[...new Set(request.capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,w){
 const resources=capacitySnapshot(w?.resources);
 if(!p.quorum||!w||typeof w.id!=="string"||!w.id||typeof w.role!=="string"||!resources||!Array.isArray(w.requires)||p.workloads.some(x=>x.id===w.id))return null;
 const choices=p.nodes.filter(n=>eligible(p,{...w,resources},n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...w,resources,requires:[...w.requires],node:id,epoch:1});p.revision++;return id
}

function beginDrain(p,id){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="ready")return false;n.state="draining";p.revision++;return true}

function move(p,id,target,proof){const w=p.workloads.find(w=>w.id===id),n=p.nodes.find(n=>n.id===target);if(!p.quorum||!w||!n||w.node===target||!eligible(p,w,n)||proof?.workload!==id||proof?.source!==w.node||proof?.epoch!==w.epoch||proof?.sourceStopped!==true||proof?.stateVerified!==true)return false;w.node=target;w.epoch++;p.revision++;return true}

function retire(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="draining"||p.workloads.some(w=>w.node===id)||p.voters.includes(id)||evidence?.lastCopySafe!==true||evidence?.identityRevoked!==true)return false;n.state="retired";n.fresh=false;p.revision++;return true}

function poolHealth(p){const ready=p.nodes.filter(n=>n.state==="ready"&&n.fresh);return {nodes:ready.length,failureDomains:new Set(ready.map(n=>n.domain)).size,controlVoters:p.voters.length,quorum:p.quorum,controlRedundancy:p.voters.length>=3&&new Set(p.voters.map(id=>p.nodes.find(n=>n.id===id)?.domain)).size>=3?"candidate":"not_guaranteed"}}

function runMembershipTests(){
 const p=createPool(), tests=[];const check=(n,ok)=>{if(!ok)throw Error(n);tests.push(n)};
 const req=(i,role="compute",gpu=0)=>({invite:"ticket-"+i,id:"node-"+i,identity:"key-"+i,domain:"domain-"+i,capacity:{ram:16,cpu:8,disk:100,gpu},capabilities:gpu?["kvm","cuda"]:["kvm"],compatible:true,identityVerified:true});
 const add=(i,role="compute",gpu=0)=>invite(p,"ticket-"+i,[role],100)&&join(p,req(i,role,gpu),1)&&ready(p,"node-"+i,{checksPassed:true,identity:"key-"+i});
 const w=(i,role="compute",gpu=0)=>({id:"work-"+i,role,requires:gpu?["cuda"]:["kvm"],resources:{ram:4,cpu:2,disk:10,gpu}});
 check("single node bootstrap",add(0)&&poolHealth(p).nodes===1);
 check("single node workload",schedule(p,w(0))==="node-0");
 check("single node HA not promised",poolHealth(p).controlRedundancy==="not_guaranteed");
 check("unapproved join denied",!join(p,req(1),1));
 check("second node joins",add(1)&&poolHealth(p).nodes===2);
 check("used invite denied",!join(p,{...req(1),id:"impostor"},1));
 check("new capacity automatically used",schedule(p,w(1))==="node-1");
 check("GPU missing blocks placement",schedule(p,w(2,"gpu",1))===null);
 check("GPU node capability admission",add(2,"gpu",1)&&schedule(p,w(2,"gpu",1))==="node-2");
 check("GPU capacity respected",schedule(p,w(3,"gpu",1))===null);
 check("no automatic voter promotion",p.voters.length===0);
 check("expired invite denied",invite(p,"ticket-3",["compute"],5)&&!join(p,req(3),5));
 check("duplicate identity denied",invite(p,"ticket-4",["compute"],100)&&!join(p,{...req(4),identity:"key-0"},1));
 check("node without readiness not scheduled",invite(p,"ticket-5",["compute"],100)&&join(p,req(5),1)&&p.nodes.find(n=>n.id==="node-5").state==="joining");
 check("drain stops scheduling",beginDrain(p,"node-0")&&schedule(p,w(4))==="node-1");
 check("occupied node cannot retire",!retire(p,"node-0",{lastCopySafe:true,identityRevoked:true}));
 check("move requires proof",!move(p,"work-0","node-1",{}));
 const proof={workload:"work-0",source:"node-0",epoch:1,sourceStopped:true,stateVerified:true};
 check("verified move",move(p,"work-0","node-1",proof));
 check("stale move blocked",!move(p,"work-0","node-5",proof));
 check("last copy gate",!retire(p,"node-0",{lastCopySafe:false,identityRevoked:true}));
 check("safe retire",retire(p,"node-0",{lastCopySafe:true,identityRevoked:true}));
 p.quorum=false;check("quorum loss blocks scheduling",schedule(p,w(5))===null);
 p.quorum=true;for(let i=6;i<22;i++)if(!add(i))throw Error("scale");
 check("arbitrary node count",poolHealth(p).nodes===18);
 // Resource admission must use the same own data values it persists.
 const q=createPool(), cap={ram:16,cpu:8,disk:100,gpu:0};
 const j={...req(30),capacity:cap};
 check("resource fixture ticket",invite(q,j.invite,["compute"],100));
 let reads=0;
 const getter={...cap};Object.defineProperty(getter,"ram",{enumerable:true,get(){reads++;return 16}});
 const hidden={...cap};Object.defineProperty(hidden,"ram",{enumerable:false,value:16});
 const invalid=[Object.create(cap),getter,hidden,{...cap,ram:NaN},{...cap,gpu:-1}];
 for(const [index,capacity] of invalid.entries()){
  const before=JSON.stringify(q);
  check("malformed node capacity "+index,!join(q,{...j,capacity},1)&&JSON.stringify(q)===before);
 }
 check("node capacity accessors never invoked",reads===0);
 check("valid node after refused enrollment",join(q,j,1)&&ready(q,j.id,{checksPassed:true,identity:j.identity}));
 cap.ram=0;check("node capacity snapshot isolated",q.nodes[0].capacity.ram===16);
 const resources={ram:16,cpu:8,disk:100,gpu:0}, job={...w(30),resources};
 for(const [index,bad] of invalid.entries()){
  const before=JSON.stringify(q);
  check("malformed workload resources "+index,schedule(q,{...job,resources:bad})===null&&JSON.stringify(q)===before);
 }
 check("workload resource accessors never invoked",reads===0);
 check("exact capacity admitted",schedule(q,job)===j.id);
 resources.ram=0;check("workload resource snapshot isolated",q.workloads[0].resources.ram===16);
 check("remaining capacity not overcommitted",schedule(q,w(31))===null);
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
