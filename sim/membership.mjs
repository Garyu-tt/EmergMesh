function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function canAdvance(p){return Number.isSafeInteger(p.revision)&&p.revision>=0&&p.revision<Number.MAX_SAFE_INTEGER}

function validCapacity(c){return c&&["ram","cpu","disk","gpu"].every(k=>Number.isFinite(c[k])&&c[k]>=0)}

function invite(p,id,roles,expires){if(!p.quorum||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!Array.isArray(roles)||!roles.every(r=>typeof r==="string")||!Number.isFinite(expires))return false;p.invites.push({id,roles:[...new Set(roles)],expires,used:false});return true}

function join(p,request,now){
 const t=p.invites.find(i=>i.id===request.invite);
 if(!canAdvance(p)||!p.quorum||!t||t.used||!Number.isFinite(now)||now>=t.expires||request.identityVerified!==true||request.compatible!==true||typeof request.id!=="string"||!request.id||typeof request.identity!=="string"||!request.identity||typeof request.domain!=="string"||!request.domain||!validCapacity(request.capacity)||!Array.isArray(request.capabilities)||!request.capabilities.every(c=>typeof c==="string"))return false;
 if(p.nodes.some(n=>n.id===request.id||n.identity===request.identity))return false;
 t.used=true;p.nodes.push({id:request.id,identity:request.identity,domain:request.domain,capacity:{...request.capacity},capabilities:[...new Set(request.capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||!p.quorum||!n||n.state!=="joining"||evidence?.checksPassed!==true||evidence?.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(!w.allowedDomains||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

function schedule(p,w){
 if(!canAdvance(p)||!p.quorum||!w||typeof w.id!=="string"||!w.id||typeof w.role!=="string"||!validCapacity(w.resources)||!Array.isArray(w.requires)||p.workloads.some(x=>x.id===w.id))return null;
 const choices=p.nodes.filter(n=>eligible(p,w,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...w,resources:{...w.resources},requires:[...w.requires],node:id,epoch:1});p.revision++;return id
}

function beginDrain(p,id){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||!p.quorum||!n||n.state!=="ready")return false;n.state="draining";p.revision++;return true}

function move(p,id,target,proof){const w=p.workloads.find(w=>w.id===id),n=p.nodes.find(n=>n.id===target);if(!canAdvance(p)||!p.quorum||!w||!n||w.node===target||!Number.isSafeInteger(w.epoch)||w.epoch<1||w.epoch>=Number.MAX_SAFE_INTEGER||!eligible(p,w,n)||proof?.workload!==id||proof?.source!==w.node||proof?.epoch!==w.epoch||proof?.sourceStopped!==true||proof?.stateVerified!==true)return false;w.node=target;w.epoch++;p.revision++;return true}

function retire(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||!p.quorum||!n||n.state!=="draining"||p.workloads.some(w=>w.node===id)||p.voters.includes(id)||evidence?.lastCopySafe!==true||evidence?.identityRevoked!==true)return false;n.state="retired";n.fresh=false;p.revision++;return true}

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
 for(const epoch of [0,-1,1.5,"1",NaN,Infinity,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1]){
  const copy=JSON.parse(JSON.stringify(p)),entry=copy.workloads.find(x=>x.id==="work-0");
  entry.epoch=epoch;
  const before=JSON.stringify(copy);
  check("invalid or exhausted move epoch "+String(epoch),!move(copy,"work-0","node-1",{...proof,epoch})&&JSON.stringify(copy)===before&&Object.is(entry.epoch,epoch));
 }
 {
  const copy=JSON.parse(JSON.stringify(p)),entry=copy.workloads.find(x=>x.id==="work-0");
  entry.epoch=Number.MAX_SAFE_INTEGER-1;
  check("last safe move advances exactly once",move(copy,"work-0","node-1",{...proof,epoch:entry.epoch})&&entry.epoch===Number.MAX_SAFE_INTEGER&&copy.revision===p.revision+1);
  copy.nodes.find(x=>x.id==="node-0").state="ready";
  const before=JSON.stringify(copy);
  check("exhausted epoch cannot move again",!move(copy,"work-0","node-0",{...proof,source:"node-1",epoch:entry.epoch})&&JSON.stringify(copy)===before);
 }
 check("verified move",move(p,"work-0","node-1",proof));
 check("stale move blocked",!move(p,"work-0","node-5",proof));
 check("last copy gate",!retire(p,"node-0",{lastCopySafe:false,identityRevoked:true}));
 check("safe retire",retire(p,"node-0",{lastCopySafe:true,identityRevoked:true}));
 p.quorum=false;check("quorum loss blocks scheduling",schedule(p,w(5))===null);
 p.quorum=true;for(let i=6;i<22;i++)if(!add(i))throw Error("scale");
 check("arbitrary node count",poolHealth(p).nodes===18);
 // All revision-changing operations must refuse an invalid or exhausted revision.
 {
  const copy=()=>JSON.parse(JSON.stringify(p));
  const actions=[
   [q=>{invite(q,"ticket-99",["compute"],100);return q},q=>join(q,req(99),1)],
   [q=>{invite(q,"ticket-99",["compute"],100);join(q,req(99),1);return q},q=>ready(q,"node-99",{checksPassed:true,identity:"key-99"})],
   [q=>q,q=>schedule(q,w(99))],
   [q=>q,q=>beginDrain(q,"node-1")],
   [q=>q,q=>move(q,"work-0","node-6",{workload:"work-0",source:"node-1",epoch:2,sourceStopped:true,stateVerified:true})],
   [q=>{beginDrain(q,"node-6");return q},q=>retire(q,"node-6",{lastCopySafe:true,identityRevoked:true})]
  ];
  for(const [i,[prepare,act]] of actions.entries()){
   for(const revision of [-1,1.5,"1",NaN,Infinity,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER+1]){
    const q=prepare(copy());q.revision=revision;const before=JSON.stringify(q);
    check("invalid revision "+i+" "+String(revision),!act(q)&&JSON.stringify(q)===before&&Object.is(q.revision,revision));
   }
   const q=prepare(copy());q.revision=Number.MAX_SAFE_INTEGER-1;
   check("last safe revision "+i,!!act(q)&&q.revision===Number.MAX_SAFE_INTEGER);
  }
 }

 // Both counters fence the same move, including at the final representable value.
 {
  const limit=Number.MAX_SAFE_INTEGER;
  for(const revision of [0,limit-1,limit,limit+1])for(const epoch of [1,limit-1,limit,limit+1]){
   const q=JSON.parse(JSON.stringify(p)),entry=q.workloads.find(x=>x.id==="work-0");
   q.revision=revision;entry.epoch=epoch;
   const proof={workload:entry.id,source:entry.node,epoch,sourceStopped:true,stateVerified:true};
   const before=JSON.stringify(q),allowed=revision<limit&&epoch<limit;
   const ok=move(q,entry.id,"node-6",proof);
   check("dual counter fence "+revision+"/"+epoch,ok===allowed&&(allowed?
     q.revision===revision+1&&entry.epoch===epoch+1&&entry.node==="node-6":
     JSON.stringify(q)===before));
  }
 }
 // A previously valid proof cannot authorize a second move, even when the
 // requested destination is ready and the source has been corrected.
 {
  const q=JSON.parse(JSON.stringify(p)),entry=q.workloads.find(x=>x.id==="work-0");
  const first={workload:entry.id,source:entry.node,epoch:entry.epoch,sourceStopped:true,stateVerified:true};
  const rev=q.revision,epoch=entry.epoch;
  check("first relocation advances both counters",move(q,entry.id,"node-6",first)&&q.revision===rev+1&&entry.epoch===epoch+1);
  const before=JSON.stringify(q);
  check("old proof cannot move to another ready destination",!move(q,entry.id,"node-7",first)&&JSON.stringify(q)===before);
  check("corrected source cannot revive stale epoch",!move(q,entry.id,"node-7",{...first,source:entry.node})&&JSON.stringify(q)===before);
  check("fresh epoch cannot revive stale source",!move(q,entry.id,"node-7",{...first,epoch:entry.epoch})&&JSON.stringify(q)===before);
  check("new proof permits second relocation",move(q,entry.id,"node-7",{...first,source:entry.node,epoch:entry.epoch})&&q.revision===rev+2&&entry.epoch===epoch+2);
 }
 // Moving a GPU workload transfers capacity; refusing a move must not.
 {
  const q=createPool();
  for(const id of [30,31,32]){
   check("GPU pool admits ready node "+id,invite(q,"ticket-"+id,["gpu"],100)&&join(q,req(id,"gpu",1),1)
     &&ready(q,"node-"+id,{checksPassed:true,identity:"key-"+id}));
  }
  check("GPU source initially occupied",schedule(q,w(30,"gpu",1))==="node-30");
  check("GPU destination initially occupied",schedule(q,w(31,"gpu",1))==="node-31");
  const entry=q.workloads.find(x=>x.id==="work-30");
  const evidence={workload:entry.id,source:entry.node,epoch:entry.epoch,sourceStopped:true,stateVerified:true};
  const before=JSON.stringify(q),rev=q.revision;
  check("occupied GPU destination leaves entire pool unchanged",
    !move(q,entry.id,"node-31",evidence)&&JSON.stringify(q)===before);
  check("move to free GPU transfers workload and advances counters",
    move(q,entry.id,"node-32",evidence)&&entry.node==="node-32"&&entry.epoch===2&&q.revision===rev+1);
  check("moved workload consumes destination GPU and frees source GPU",schedule(q,w(32,"gpu",1))==="node-30");
  const full=JSON.stringify(q);
  check("all GPUs accounted for after move and placement",
    schedule(q,w(33,"gpu",1))===null&&JSON.stringify(q)===full);
 }
 // Exercise each resource independently at an exact destination capacity boundary.
 for(const resource of ["ram","cpu","disk","gpu"]){
  const q=createPool(),capacity={ram:10,cpu:10,disk:10,gpu:10};
  for(const id of [40,41,42]){
   check("resource pool ready "+resource+"/"+id,invite(q,"ticket-"+id,["compute"],100)&&
     join(q,{...req(id,"compute",10),capacity},1)&&ready(q,"node-"+id,{checksPassed:true,identity:"key-"+id}));
  }
  const load=(id,amount,allowedDomains)=>({...w(id),resources:{ram:0,cpu:0,disk:0,gpu:0,[resource]:amount},allowedDomains});
  check("resource source scheduled "+resource,schedule(q,load(40,6))==="node-40");
  check("over-limit destination setup "+resource,schedule(q,load(41,5,["domain-41"]))==="node-41");
  check("exact-limit destination setup "+resource,schedule(q,load(42,4,["domain-42"]))==="node-42");
  const entry=q.workloads.find(x=>x.id==="work-40"),proof={workload:entry.id,source:entry.node,epoch:entry.epoch,sourceStopped:true,stateVerified:true};
  const before=JSON.stringify(q),revision=q.revision,epoch=entry.epoch;
  check("one unit over capacity refused "+resource,!move(q,entry.id,"node-41",proof)&&JSON.stringify(q)===before);
  check("exact capacity move accepted "+resource,move(q,entry.id,"node-42",proof)&&entry.node==="node-42"&&entry.epoch===epoch+1&&q.revision===revision+1);
  check("resource totals transferred "+resource,used(q,"node-40")[resource]===0&&used(q,"node-41")[resource]===5&&used(q,"node-42")[resource]===10);
  check("released resource can be fully reused "+resource,schedule(q,load(43,10))==="node-40");
  const full=JSON.stringify(q);
  check("full destination cannot admit extra unit "+resource,schedule(q,load(44,1,["domain-42"]))===null&&JSON.stringify(q)===full);
 }
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
