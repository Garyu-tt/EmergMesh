function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function validCapacity(c){return c&&["ram","cpu","disk","gpu"].every(k=>Number.isFinite(c[k])&&c[k]>=0)}

function stringList(value){
 if(!Array.isArray(value))return null;
 const copy=[];for(let i=0;i<value.length;i++){const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!("value" in d)||typeof d.value!=="string")return null;copy.push(d.value)}
 return copy
}

function invite(p,id,roles,expires){if(!p.quorum||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!Number.isFinite(expires))return false;const list=stringList(roles);if(!list)return false;p.invites.push({id,roles:[...new Set(list)],expires,used:false});return true}

function join(p,request,now){
 if(!request||typeof request!=="object"||Array.isArray(request))return false;
 const t=p.invites.find(i=>i.id===request.invite);
 if(!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||typeof request.id!=="string"||!request.id||typeof request.identity!=="string"||!request.identity||typeof request.domain!=="string"||!request.domain||!validCapacity(request.capacity))return false;
 const capabilities=stringList(request.capabilities);if(!capabilities)return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity:{...request.capacity},capabilities:[...new Set(capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,w){
 if(!p.quorum||!w||typeof w.id!=="string"||!w.id||typeof w.role!=="string"||!validCapacity(w.resources)||!Array.isArray(w.requires)||p.workloads.some(x=>x.id===w.id))return null;
 const choices=p.nodes.filter(n=>eligible(p,w,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...w,resources:{...w.resources},requires:[...w.requires],node:id,epoch:1});p.revision++;return id
}

function beginDrain(p,id){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="ready")return false;n.state="draining";p.revision++;return true}

function move(p,id,target,proof){const w=p.workloads.find(w=>w.id===id),n=p.nodes.find(n=>n.id===target);if(!p.quorum||!w||!n||w.node===target||!eligible(p,w,n)||proof?.workload!==id||proof?.source!==w.node||proof?.epoch!==w.epoch||proof?.sourceStopped!==true||proof?.stateVerified!==true)return false;w.node=target;w.epoch++;p.revision++;return true}

function retire(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="draining"||p.workloads.some(w=>w.node===id)||p.voters.includes(id)||evidence?.lastCopySafe!==true||evidence?.identityRevoked!==true)return false;n.state="retired";n.fresh=false;p.revision++;return true}

function poolHealth(p){const ready=p.nodes.filter(n=>n.state==="ready"&&n.fresh);return {nodes:ready.length,failureDomains:new Set(ready.map(n=>n.domain)).size,controlVoters:p.voters.length,quorum:p.quorum,controlRedundancy:p.voters.length>=3&&new Set(ready.filter(n=>p.voters.includes(n.id)&&typeof n.domain==="string"&&n.domain).map(n=>n.domain)).size>=3?"candidate":"not_guaranteed"}}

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
 const h=createPool();h.nodes=[{id:"a",domain:"a",state:"ready",fresh:true},{id:"b",domain:"b",state:"ready",fresh:true},{id:"c",domain:"c",state:"ready",fresh:true}];
 h.voters=["a","b","missing"];check("unknown voter cannot establish independent domain",poolHealth(h).controlRedundancy==="not_guaranteed");
 h.voters=["a","b","c"];check("three fresh ready voter domains are candidate",poolHealth(h).controlRedundancy==="candidate");
 h.nodes[2].fresh=false;check("stale voter cannot establish independent domain",poolHealth(h).controlRedundancy==="not_guaranteed");
 h.nodes[2].fresh=true;h.nodes[2].state="joining";check("joining voter cannot establish independent domain",poolHealth(h).controlRedundancy==="not_guaranteed");
 h.nodes[2].state="ready";h.nodes[2].domain="b";check("shared voter domain cannot establish independent domain",poolHealth(h).controlRedundancy==="not_guaranteed");
 h.nodes[2].domain="";check("empty voter domain cannot establish independent domain",poolHealth(h).controlRedundancy==="not_guaranteed");
 check("malformed join request is refused without mutation",(()=>{const before=JSON.stringify(p);for(const value of [null,undefined,false,0,"",[],{}])if(join(p,value,1)!==false||JSON.stringify(p)!==before)return false;return true})());
 const lists=createPool();let reads=0;
 const inherited=Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:"compute"}));
 const accessor=[0];Object.defineProperty(accessor,"0",{get(){reads++;throw Error("unexpected getter")}});
 const bad=[Array(1),["compute",, "gpu"],inherited,accessor,[undefined],[3],null];
 for(const value of bad){
  const before=JSON.stringify(lists);check("invalid role list refused",invite(lists,"list-ticket",value,100)===false&&JSON.stringify(lists)===before);
 }
 check("dense duplicate roles deduplicated",invite(lists,"ticket-99",["compute","compute"],100)&&lists.invites[0].roles.length===1);
 for(const value of bad){
  const before=JSON.stringify(lists);check("invalid capability list refused",join(lists,{...req(99),capabilities:value},1)===false&&JSON.stringify(lists)===before);
 }
 check("dense capability snapshot deduplicated",join(lists,{...req(99),capabilities:["kvm","kvm"]},1)&&lists.nodes[0].capabilities.length===1);
 check("list getters not invoked",reads===0);
 check("empty roles accepted",invite(lists,"empty",[],100)&&lists.invites[1].roles.length===0);
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
