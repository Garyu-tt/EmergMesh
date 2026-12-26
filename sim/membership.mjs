function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function validIdentifier(value){return typeof value==="string"&&value.trim().length>0}

function capacitySnapshot(c){try{if(!c||typeof c!=="object"||Array.isArray(c))return null;const proto=Object.getPrototypeOf(c);if(proto!==Object.prototype&&proto!==null)return null;const keys=Reflect.ownKeys(c);if(keys.length!==4||!["ram","cpu","disk","gpu"].every(k=>keys.includes(k)))return null;const snapshot={};for(const k of ["ram","cpu","disk","gpu"]){const d=Object.getOwnPropertyDescriptor(c,k);if(!d||!d.enumerable||!Object.hasOwn(d,"value")||!Number.isFinite(d.value)||d.value<0)return null;snapshot[k]=d.value}return snapshot}catch{return null}}
function validCapacity(c){return capacitySnapshot(c)!==null}

function invite(p,id,roles,expires){if(!p.quorum||!validIdentifier(id)||p.invites.some(t=>t.id===id)||!Array.isArray(roles)||!roles.every(validIdentifier)||!Number.isFinite(expires))return false;p.invites.push({id,roles:[...new Set(roles)],expires,used:false});return true}

function join(p,request,now){
 if(!request||typeof request!=="object"||Array.isArray(request))return false;
 const t=p.invites.find(i=>i.id===request.invite),capacity=capacitySnapshot(request.capacity);
 if(!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||!validIdentifier(request.id)||!validIdentifier(request.identity)||!validIdentifier(request.domain)||!capacity||!Array.isArray(request.capabilities)||!request.capabilities.every(validIdentifier))return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity,capabilities:[...new Set(request.capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,w){
 if(!p.quorum||!w||!validIdentifier(w.id)||!validIdentifier(w.role)||!Array.isArray(w.requires)||!w.requires.every(validIdentifier)||p.workloads.some(x=>x.id===w.id))return null;
 const resources=capacitySnapshot(w.resources);if(!resources)return null;
 const safeWorkload={...w,resources};
 const choices=p.nodes.filter(n=>eligible(p,safeWorkload,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...safeWorkload,resources,requires:[...w.requires],node:id,epoch:1});p.revision++;return id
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
 const arrayCapacity=[];Object.assign(arrayCapacity,{ram:16,cpu:8,disk:100,gpu:0});
 const classCapacity=Object.assign(new (class Capacity {})(),{ram:16,cpu:8,disk:100,gpu:0});
 check("array capacity record rejected",invite(p,"ticket-array-capacity",["compute"],100)&&!join(p,{...req(30),invite:"ticket-array-capacity",capacity:arrayCapacity},1));
 check("class capacity record rejected",invite(p,"ticket-class-capacity",["compute"],100)&&!join(p,{...req(31),invite:"ticket-class-capacity",capacity:classCapacity},1));
 check("null-prototype capacity record accepted",invite(p,"ticket-null-proto-capacity",["compute"],100)&&join(p,{...req(32),invite:"ticket-null-proto-capacity",capacity:Object.assign(Object.create(null),{ram:16,cpu:8,disk:100,gpu:0})},1));
 const invalidCapacities=[
  ["negative capacity",{ram:-1,cpu:8,disk:100,gpu:0}],
  ["infinite capacity",{ram:Infinity,cpu:8,disk:100,gpu:0}],
  ["string capacity",{ram:"16",cpu:8,disk:100,gpu:0}],
  ["missing capacity field",{ram:16,cpu:8,disk:100}],
 ];
 for(const [label,capacity] of invalidCapacities){
  const ticket="ticket-"+label.replaceAll(" ","-");
  check(label+" rejected without consuming invite",invite(p,ticket,["compute"],100)&&!join(p,{...req(33),invite:ticket,id:"node-"+ticket,capacity},1)&&p.invites.find(i=>i.id===ticket).used===false);
 }
 let getterCalls=0;const getterCapacity={ram:16,cpu:8,disk:100,gpu:0};Object.defineProperty(getterCapacity,"ram",{enumerable:true,get(){getterCalls++;return 16}});
 check("capacity accessors rejected without evaluation",invite(p,"ticket-accessor-capacity",["compute"],100)&&!join(p,{...req(40),invite:"ticket-accessor-capacity",capacity:getterCapacity},1)&&getterCalls===0&&p.invites.find(i=>i.id==="ticket-accessor-capacity").used===false);
 check("capacity extra keys rejected",invite(p,"ticket-extra-capacity",["compute"],100)&&!join(p,{...req(41),invite:"ticket-extra-capacity",capacity:{ram:16,cpu:8,disk:100,gpu:0,extra:1}},1));
 const hostileCapacity=new Proxy({ram:16,cpu:8,disk:100,gpu:0},{ownKeys(){throw Error("hostile proxy")}});
 check("hostile capacity proxy rejected",invite(p,"ticket-proxy-capacity",["compute"],100)&&!join(p,{...req(42),invite:"ticket-proxy-capacity",capacity:hostileCapacity},1));
 const snapshotPool=createPool(),proxyGetCapacity=new Proxy({ram:16,cpu:8,disk:100,gpu:0},{get(){throw Error("capacity get trap must not run")}});
 check("capacity proxy snapshots descriptors without invoking get",invite(snapshotPool,"ticket-proxy-snapshot",["compute"],100)&&join(snapshotPool,{...req(43),invite:"ticket-proxy-snapshot",id:"node-proxy-snapshot",capacity:proxyGetCapacity},1)&&snapshotPool.nodes[0].capacity.ram===16);
 const resourcePool=createPool();invite(resourcePool,"ticket-resource-proxy",["compute"],100);join(resourcePool,{...req(44),invite:"ticket-resource-proxy",id:"node-resource-proxy"},1);ready(resourcePool,"node-resource-proxy",{checksPassed:true,identity:"key-44"});
 const proxyResources=new Proxy({ram:4,cpu:2,disk:10,gpu:0},{get(){throw Error("resource get trap must not run")}});
 check("workload resources snapshot descriptors without invoking get",schedule(resourcePool,{...w(44),resources:proxyResources})==="node-resource-proxy");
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
 check("empty invite role rejected",!invite(p,"ticket-empty-role",[""],100));
 check("empty capability rejected at join",invite(p,"ticket-empty-capability",["compute"],100)&&!join(p,{...req(23),invite:"ticket-empty-capability",id:"node-empty-capability",capabilities:[""]},1));
 check("empty workload role rejected",schedule(p,{...w(24),role:""})===null);
 check("empty required capability rejected",schedule(p,{...w(25),requires:[""]})===null);
 check("whitespace-only invite role rejected",!invite(p,"ticket-space-role",["   "],100));
 check("whitespace-only join capability rejected",invite(p,"ticket-space-capability",["compute"],100)&&!join(p,{...req(26),invite:"ticket-space-capability",id:"node-space-capability",capabilities:["\t "]},1));
 check("whitespace-only workload role rejected",schedule(p,{...w(27),role:" \t"})===null);
 check("whitespace-only required capability rejected",schedule(p,{...w(28),requires:[" \n"]})===null);
 const guarded=invite(p,"ticket-null-request",["compute"],100);
 check("null join request rejected without consuming invite",guarded&&!join(p,null,1)&&p.invites.find(i=>i.id==="ticket-null-request").used===false);
 check("undefined join request rejected",!join(p,undefined,1));
 check("array join request rejected",!join(p,[],1));
 check("primitive join request rejected",!join(p,"ticket-null-request",1));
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
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
