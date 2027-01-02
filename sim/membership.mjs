function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function validIdentifier(value){return typeof value==="string"&&value.trim().length>0}

function normalizeCapacity(c){
 try{
  if(!c||typeof c!=="object"||Array.isArray(c))return null;
  const proto=Object.getPrototypeOf(c);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(c),capacity={};
  for(const key of ["ram","cpu","disk","gpu"]){
   const descriptor=descriptors[key];
   if(!descriptor||!("value" in descriptor)||!Number.isFinite(descriptor.value)||descriptor.value<0)return null;
   capacity[key]=descriptor.value;
  }
  return capacity;
 }catch{return null}
}

function normalizeStringList(value){
 try{
  if(!Array.isArray(value)||Object.getPrototypeOf(value)!==Array.prototype)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value),length=descriptors.length?.value;
  if(!Number.isSafeInteger(length)||length>64)return null;
  const result=[];
  for(let i=0;i<length;i++){
   const descriptor=descriptors[String(i)];
   if(!descriptor||!("value" in descriptor)||!validIdentifier(descriptor.value))return null;
   result[i]=descriptor.value;
  }
  return result;
 }catch{return null}
}

function normalizeWorkload(value){
 try{
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const allowed=["id","tenant","role","resources","requires","allowedDomains"];
  if(Object.keys(descriptors).some(key=>!allowed.includes(key)))return null;
  const read=key=>descriptors[key]&&("value" in descriptors[key])?descriptors[key].value:undefined;
  const id=read("id"),tenant=descriptors.tenant?read("tenant"):undefined;
  const role=read("role"),resources=normalizeCapacity(read("resources"));
  const requires=normalizeStringList(read("requires"));
  const allowedDomains=descriptors.allowedDomains?normalizeStringList(read("allowedDomains")):undefined;
  if(!validIdentifier(id)||!validIdentifier(role)||!resources||!requires||
     (descriptors.tenant&&!validIdentifier(tenant))||
     (descriptors.allowedDomains&&!allowedDomains))return null;
  return {id,role,resources,requires,...(tenant!==undefined?{tenant}:{}),...(allowedDomains?{allowedDomains}:{})};
 }catch{return null}
}

function invite(p,id,roles,expires){if(!p.quorum||!validIdentifier(id)||p.invites.some(t=>t.id===id)||!Array.isArray(roles)||!roles.every(validIdentifier)||!Number.isFinite(expires))return false;p.invites.push({id,roles:[...new Set(roles)],expires,used:false});return true}

function join(p,request,now){
 if(!request||typeof request!=="object"||Array.isArray(request))return false;
 const t=p.invites.find(i=>i.id===request.invite);
 let capacity;try{capacity=normalizeCapacity(request.capacity)}catch{return false}
 if(!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||!validIdentifier(request.id)||!validIdentifier(request.identity)||!validIdentifier(request.domain)||!capacity||!Array.isArray(request.capabilities)||!request.capabilities.every(validIdentifier))return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity,capabilities:[...new Set(request.capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,input){
 const w=normalizeWorkload(input);
 if(!p.quorum||!w||p.workloads.some(x=>x.id===w.id))return null;
 const choices=p.nodes.filter(n=>eligible(p,w,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...w,node:id,epoch:1});p.revision++;return id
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
 let getterReads=0;const accessorCapacity={cpu:8,disk:100,gpu:0};Object.defineProperty(accessorCapacity,"ram",{enumerable:true,get(){getterReads++;return 16}});
 check("capacity accessors rejected without execution",invite(p,"ticket-accessor-capacity",["compute"],100)&&!join(p,{...req(33),invite:"ticket-accessor-capacity",capacity:accessorCapacity},1)&&getterReads===0&&!p.invites.find(i=>i.id==="ticket-accessor-capacity").used);
 const hostileCapacity=new Proxy({ram:16,cpu:8,disk:100,gpu:0},{getPrototypeOf(){throw Error("hostile prototype trap")}});
 const descriptorTrapCapacity=new Proxy({ram:16,cpu:8,disk:100,gpu:0},{getOwnPropertyDescriptor(target,key){if(key==="ram")throw Error("hostile descriptor trap");return Reflect.getOwnPropertyDescriptor(target,key)}});
 check("throwing capacity proxy rejected without consuming invite",invite(p,"ticket-proxy-capacity",["compute"],100)&&!join(p,{...req(34),invite:"ticket-proxy-capacity",capacity:hostileCapacity},1)&&!p.invites.find(i=>i.id==="ticket-proxy-capacity").used);
 check("throwing capacity descriptor trap rejected without consuming invite",invite(p,"ticket-descriptor-trap",["compute"],100)&&!join(p,{...req(35),invite:"ticket-descriptor-trap",capacity:descriptorTrapCapacity},1)&&!p.invites.find(i=>i.id==="ticket-descriptor-trap").used);
 check("single node bootstrap",add(0)&&poolHealth(p).nodes===1);
 let workloadGetterReads=0;const accessorResources={cpu:2,disk:10,gpu:0};Object.defineProperty(accessorResources,"ram",{enumerable:true,get(){workloadGetterReads++;return 4}});
 check("workload resource accessors rejected without execution",schedule(p,{...w(90),resources:accessorResources})===null&&workloadGetterReads===0);
 const descriptorTrapResources=new Proxy({ram:4,cpu:2,disk:10,gpu:0},{getOwnPropertyDescriptor(target,key){if(key==="ram")throw Error("hostile resource descriptor trap");return Reflect.getOwnPropertyDescriptor(target,key)}});
 const prototypeTrapResources=new Proxy({ram:4,cpu:2,disk:10,gpu:0},{getPrototypeOf(){throw Error("hostile resource prototype trap")}});
 const workloadCount=p.workloads.length,workloadRevision=p.revision;
 check("throwing resource descriptor trap rejected without scheduling",schedule(p,{...w(91),resources:descriptorTrapResources})===null&&p.workloads.length===workloadCount&&p.revision===workloadRevision);
 check("throwing resource prototype trap rejected without scheduling",schedule(p,{...w(92),resources:prototypeTrapResources})===null&&p.workloads.length===workloadCount&&p.revision===workloadRevision);
 let workloadIdReads=0;const accessorWorkload={...w(93)};Object.defineProperty(accessorWorkload,"id",{enumerable:true,get(){workloadIdReads++;return "work-93"}});
 check("workload accessors rejected without execution",schedule(p,accessorWorkload)===null&&workloadIdReads===0&&p.workloads.length===workloadCount&&p.revision===workloadRevision);
 const descriptorTrapWorkload=new Proxy({...w(94)},{getOwnPropertyDescriptor(target,key){if(key==="role")throw Error("hostile workload descriptor trap");return Reflect.getOwnPropertyDescriptor(target,key)}});
 check("throwing workload descriptor trap rejected atomically",schedule(p,descriptorTrapWorkload)===null&&p.workloads.length===workloadCount&&p.revision===workloadRevision);
 const accessorRequires=["kvm"];Object.defineProperty(accessorRequires,"0",{enumerable:true,configurable:true,get(){throw Error("hostile requires getter")}});
 check("required capability accessors rejected without execution",schedule(p,{...w(95),requires:accessorRequires})===null&&p.workloads.length===workloadCount&&p.revision===workloadRevision);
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
