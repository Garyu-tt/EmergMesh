function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function denseStrings(values){return Array.isArray(values)&&Array.from(values).every(v=>typeof v==="string"&&v.length>0)}

function validCapacity(c){return c&&["ram","cpu","disk","gpu"].every(k=>Number.isFinite(c[k])&&c[k]>=0)}

function invite(p,id,roles,expires){if(!p.quorum||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!denseStrings(roles)||!Number.isFinite(expires))return false;p.invites.push({id,roles:[...new Set(roles)],expires,used:false});return true}

function join(p,request,now){
 if(!request||typeof request!=="object")return false;
 const t=p.invites.find(i=>i.id===request.invite);
 if(!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||typeof request.id!=="string"||!request.id||typeof request.identity!=="string"||!request.identity||typeof request.domain!=="string"||!request.domain||!validCapacity(request.capacity)||!denseStrings(request.capabilities))return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity:{...request.capacity},capabilities:[...new Set(request.capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,w){
 if(!p.quorum||!w||typeof w.id!=="string"||!w.id||typeof w.role!=="string"||!validCapacity(w.resources)||!denseStrings(w.requires)||(w.allowedDomains!==undefined&&!denseStrings(w.allowedDomains))||p.workloads.some(x=>x.id===w.id))return null;
 const choices=p.nodes.filter(n=>eligible(p,w,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...w,resources:{...w.resources},requires:[...w.requires],...(w.allowedDomains===undefined?{}:{allowedDomains:[...w.allowedDomains]}),node:id,epoch:1});p.revision++;return id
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
 const before=()=>JSON.stringify(p);
 p.quorum=true;
 for(const [name,value] of [["string","domain-1"],["object",{includes:()=>true}],["sparse",Array(1)],["null",null],["numeric",[1]],["empty string",[""]]]){
  const state=before();
  check("invalid allowedDomains "+name,schedule(p,{...w(90),allowedDomains:value})===null&&before()===state);
 }
 for(const [name,value] of [["string","kvm"],["sparse",Array(1)],["numeric",[1]],["empty string",[""]]]){
  const state=before();
  check("invalid requires "+name,schedule(p,{...w(90),requires:value})===null&&before()===state);
 }
 const state=before();
 check("invalid invitation roles rejected",!invite(p,"bad-roles",Array(1),100)&&before()===state);
 check("null join refused",!join(p,null,1)&&before()===state);
 const domains=["domain-1","domain-6"];
 check("scope admits eligible node",schedule(p,{...w(91),allowedDomains:domains})==="node-6");
 domains.splice(0,2,"domain-7");
 check("caller cannot mutate placement scope",p.workloads.find(x=>x.id==="work-91").allowedDomains.join(",")==="domain-1,domain-6");
 const ticket=invite(p,"ticket-90",["compute"],100),joined=req(90);
 const beforeJoin=before();
 check("invalid capability list denied",ticket&&!join(p,{...joined,capabilities:Array(1)},1)&&before()===beforeJoin);
 check("valid retry after denied join",join(p,joined,1));
 const empty=before();
 check("empty domain scope denies all",schedule(p,{...w(92),allowedDomains:[]})===null&&before()===empty);
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
