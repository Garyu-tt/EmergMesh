function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function canAdvance(p){return Number.isSafeInteger(p.revision)&&p.revision>=0&&p.revision<Number.MAX_SAFE_INTEGER}

// Snapshot the four authoritative resource fields before validation and use.
function capacitySnapshot(c){
 if(!c||typeof c!=="object"||Array.isArray(c))return null;
 const copy={};
 for(const k of ["ram","cpu","disk","gpu"]){
  const d=Object.getOwnPropertyDescriptor(c,k);
  if(!d||!Object.hasOwn(d,"value")||!Number.isFinite(d.value)||d.value<0)return null;
  copy[k]=d.value;
 }
 return copy;
}

function invite(p,id,roles,expires){if(p.quorum!==true||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!Number.isFinite(expires))return false;const roleData=placementStrings(roles);if(!roleData)return false;p.invites.push({id,roles:[...new Set(roleData)],expires,used:false});return true}

// Admission uses a single own-data envelope; never execute request accessors.
function join(p,request,now){
 if(!request||typeof request!=="object"||Array.isArray(request))return false;
 const data={};
 for(const key of ["invite","identityVerified","compatible","id","identity","domain","capacity","capabilities"]){
  const field=Object.getOwnPropertyDescriptor(request,key);
  if(!field||!Object.hasOwn(field,"value"))return false;
  data[key]=field.value;
 }
 const t=p.invites.find(i=>i.id===data.invite);
 if(!canAdvance(p)||p.quorum!==true||!t||t.used||!Number.isFinite(now)||now>=t.expires||data.identityVerified!==true||data.compatible!==true||typeof data.id!=="string"||!data.id||typeof data.identity!=="string"||!data.identity||typeof data.domain!=="string"||!data.domain)return false;
 const capacity=capacitySnapshot(data.capacity),capabilityData=placementStrings(data.capabilities);
 if(!capacity||!capabilityData||p.nodes.some(n=>n.id===data.id||n.identity===data.identity))return false;
 t.used=true;p.nodes.push({id:data.id,identity:data.identity,domain:data.domain,capacity,capabilities:[...new Set(capabilityData)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||p.quorum!==true||!n||n.state!=="joining"||!ownProofMatches(evidence,{checksPassed:true,identity:n.identity}))return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(w.allowedDomains===undefined||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

// Copy indexed own data before checking placement; caller array methods and
// iterators cannot change the constraints used for eligibility or migration.
function placementStrings(values){
 if(!Array.isArray(values))return null;
 const copy=[];
 for(let i=0;i<values.length;i++){
  const field=Object.getOwnPropertyDescriptor(values,String(i));
  if(!field||!Object.hasOwn(field,"value")||typeof field.value!=="string"||!field.value)return null;
  copy.push(field.value);
 }
 return copy;
}

function schedule(p,w){
 if(!canAdvance(p)||p.quorum!==true||!w||typeof w.id!=="string"||!w.id||typeof w.role!=="string"||p.workloads.some(x=>x.id===w.id))return null;
 const resources=capacitySnapshot(w.resources);
 if(!resources)return null;
 const requires=placementStrings(w.requires),scope=w.allowedDomains;
 const allowedDomains=scope===undefined?undefined:placementStrings(scope);
 if(!requires||allowedDomains===null)return null;
 const candidate={...w,resources,requires,allowedDomains};
 const choices=p.nodes.filter(n=>eligible(p,candidate,n)).map(n=>({n,load:used(p,n.id).ram/Math.max(1,n.capacity.ram)})).sort((a,b)=>a.load-b.load||a.n.id.localeCompare(b.n.id));
 if(!choices.length)return null;
 const id=choices[0].n.id;p.workloads.push({...candidate,node:id,epoch:1});p.revision++;return id
}

function beginDrain(p,id){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||p.quorum!==true||!n||n.state!=="ready")return false;n.state="draining";p.revision++;return true}

// Lifecycle and relocation proofs must contain their own data fields, never inherited
// confirmations or accessor-produced values.
function ownProofMatches(proof,expected){
 if(!proof||typeof proof!=="object"||Array.isArray(proof))return false;
 for(const [key,value] of Object.entries(expected)){
  const field=Object.getOwnPropertyDescriptor(proof,key);
  if(!field||!Object.hasOwn(field,"value")||field.value!==value)return false;
 }
 return true;
}

function move(p,id,target,proof){const w=p.workloads.find(w=>w.id===id),n=p.nodes.find(n=>n.id===target);if(!canAdvance(p)||p.quorum!==true||!w||!n||w.node===target||!Number.isSafeInteger(w.epoch)||w.epoch<1||w.epoch>=Number.MAX_SAFE_INTEGER||!eligible(p,w,n)||!ownProofMatches(proof,{workload:id,source:w.node,epoch:w.epoch,sourceStopped:true,stateVerified:true}))return false;w.node=target;w.epoch++;p.revision++;return true}

function retire(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||p.quorum!==true||!n||n.state!=="draining"||p.workloads.some(w=>w.node===id)||p.voters.includes(id)||!ownProofMatches(evidence,{lastCopySafe:true,identityRevoked:true}))return false;n.state="retired";n.fresh=false;p.revision++;return true}

function poolHealth(p){const ready=p.nodes.filter(n=>n.state==="ready"&&n.fresh);const voterIds=new Set(p.voters);const readyVoterDomains=new Set(ready.filter(n=>voterIds.has(n.id)).map(n=>n.domain));return {nodes:ready.length,failureDomains:new Set(ready.map(n=>n.domain)).size,controlVoters:p.voters.length,quorum:p.quorum===true,controlRedundancy:p.quorum===true&&readyVoterDomains.size>=3?"candidate":"not_guaranteed"}}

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
 {
 const revision=p.revision;
 for(const invalid of ["domain-10",null,false,{},[null],[""]])check("invalid domain restriction refused",schedule(p,{...w(99),allowedDomains:invalid})===null&&p.revision===revision);
 check("empty domain list denies placement",schedule(p,{...w(99),allowedDomains:[]})===null&&p.revision===revision);
 const domains=["domain-6"];
 check("exact domain placement",schedule(p,{...w(99),allowedDomains:domains})==="node-6");
 domains.push("domain-7");
 const moveRevision=p.revision;
 check("caller mutation cannot expand domain scope",!move(p,"work-99","node-7",{workload:"work-99",source:"node-6",epoch:1,sourceStopped:true,stateVerified:true})&&p.revision===moveRevision);
 check("stored domain scope unchanged",p.workloads.find(x=>x.id==="work-99").allowedDomains.join(",")==="domain-6");
 }
 {
 // A topology candidate needs three currently ready voting failure domains.
 const health=createPool();
 health.nodes=[0,1,2,3].map(i=>({id:"v"+i,domain:"d"+i,state:"ready",fresh:true}));
 const candidate=()=>poolHealth(health).controlRedundancy==="candidate";
 health.voters=["v0","v1","missing"];check("unknown voter is not a failure domain",!candidate());
 health.voters=["v0","v1","v1"];check("duplicate voter cannot add a domain",!candidate());
 health.voters=["v0","v1","v2"];check("three ready voting domains are a candidate",candidate());
 health.nodes[2].fresh=false;check("stale voter is not redundancy",!candidate());
 health.nodes[2].fresh=true;health.nodes[2].state="retired";check("retired voter is not redundancy",!candidate());
 health.nodes[2].state="ready";health.nodes[2].domain="d1";check("colocated voters are not independent",!candidate());
 health.nodes[2].domain="d2";health.quorum=false;check("quorum loss removes redundancy candidate",!candidate());
 health.quorum=true;check("restored valid topology is a candidate",candidate());
 health.nodes[2].fresh=false;health.voters.push("v3");check("three other ready domains remain a candidate",candidate());
 }
 // Placement constraints use indexed own data rather than caller methods.
 {
  const q=createPool();
  for(const i of [80,81])check("constraint fixture node "+i,invite(q,"ticket-"+i,["compute"],100)&&join(q,req(i),1)&&ready(q,"node-"+i,{checksPassed:true,identity:"key-"+i}));
  const before=JSON.stringify(q);
  const domain=["domain-999"];domain.includes=()=>true;
  check("custom includes cannot widen domain",schedule(q,{...w(80),allowedDomains:domain})===null&&JSON.stringify(q)===before);
  const required=["missing"];required.every=()=>true;
  check("custom every cannot waive capability",schedule(q,{...w(80),requires:required})===null&&JSON.stringify(q)===before);
  const iterated=["domain-999"];iterated[Symbol.iterator]=function*(){yield "domain-80"};
  check("custom iterator cannot widen domain",schedule(q,{...w(80),allowedDomains:iterated})===null&&JSON.stringify(q)===before);
  let reads=0;
  const accessor=[];Object.defineProperty(accessor,"0",{get(){reads++;return "kvm"}});
  const inherited=new Array(1);Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:"kvm"}));
  for(const key of ["requires","allowedDomains"])for(const values of [accessor,inherited,new Array(1),[""]]){
   check("non-data constraint denied "+key,schedule(q,{...w(80),[key]:values})===null&&reads===0&&JSON.stringify(q)===before);
  }
  const valid=["domain-80"];valid[Symbol.iterator]=function*(){yield "domain-81"};
  check("own indexed scope used for initial placement",schedule(q,{...w(80),requires:Object.freeze(["kvm"]),allowedDomains:valid})==="node-80");
  const item=q.workloads[0],placed=JSON.stringify(q);
  check("own indexed scope retained on migration",item.allowedDomains.join(",")==="domain-80"&&!move(q,item.id,"node-81",{workload:item.id,source:item.node,epoch:item.epoch,sourceStopped:true,stateVerified:true})&&JSON.stringify(q)===placed);
 }

 // Quorum is explicit evidence, not a truthy value. All writes must fail
 // atomically when it is malformed, and retry when true is restored.
 {
  const actions=[
   [q=>q,q=>invite(q,"ticket-100",["compute"],100)],
   [q=>{invite(q,"ticket-100",["compute"],100);return q},q=>join(q,req(100),1)],
   [q=>{invite(q,"ticket-100",["compute"],100);join(q,req(100),1);return q},q=>ready(q,"node-100",{checksPassed:true,identity:"key-100"})],
   [q=>q,q=>schedule(q,w(100))],
   [q=>q,q=>beginDrain(q,"node-1")],
   [q=>q,q=>move(q,"work-0","node-6",{workload:"work-0",source:"node-1",epoch:2,sourceStopped:true,stateVerified:true})],
   [q=>{beginDrain(q,"node-8");return q},q=>retire(q,"node-8",{lastCopySafe:true,identityRevoked:true})]
  ];
  for(const [i,[prepare,act]] of actions.entries()){
   for(const value of [false,undefined,null,0,1,"true","false",{},[]]){
    const q=prepare(JSON.parse(JSON.stringify(p)));q.quorum=value;
    const before=JSON.stringify(q);
    check("explicit quorum required "+i+" "+String(value),!act(q)&&JSON.stringify(q)===before&&Object.is(q.quorum,value));
    q.quorum=true;
    check("write retries after explicit quorum "+i+" "+String(value),!!act(q));
   }
  }
  const q=createPool();
  q.nodes=[0,1,2].map(i=>({id:"v"+i,domain:"d"+i,state:"ready",fresh:true}));
  q.voters=["v0","v1","v2"];
  for(const value of [false,undefined,null,0,1,"true","false",{},[]]){
   q.quorum=value;
   check("malformed quorum cannot claim redundancy "+String(value),poolHealth(q).quorum===false&&poolHealth(q).controlRedundancy==="not_guaranteed");
  }
  q.quorum=true;
  check("explicit quorum restores candidate",poolHealth(q).quorum===true&&poolHealth(q).controlRedundancy==="candidate");
 }

 // Capacity evidence must be own finite data; validate the same snapshot used by placement.
 {
  for(const key of ["ram","cpu","disk","gpu"]){
   for(const kind of ["missing","inherited","accessor","negative","infinite","string"]){
    const q=createPool(),request=req(80),capacity={...request.capacity};
    let reads=0;
    if(kind==="missing")delete capacity[key];
    if(kind==="inherited"){delete capacity[key];Object.setPrototypeOf(capacity,{[key]:1});}
    if(kind==="accessor")Object.defineProperty(capacity,key,{enumerable:true,get(){reads++;return 1;}});
    if(kind==="negative")capacity[key]=-1;
    if(kind==="infinite")capacity[key]=Infinity;
    if(kind==="string")capacity[key]="1";
    invite(q,request.invite,["compute"],100);
    const before=JSON.stringify(q);
    check("reject node capacity "+key+" "+kind,!join(q,{...request,capacity},1)&&JSON.stringify(q)===before&&reads===0);
    check("retry node capacity "+key+" "+kind,join(q,request,1)&&ready(q,request.id,{checksPassed:true,identity:request.identity}));
    const placed=JSON.stringify(q);
    check("reject workload resources "+key+" "+kind,schedule(q,{...w(80),resources:capacity})===null&&JSON.stringify(q)===placed&&reads===0);
    check("retry workload resources "+key+" "+kind,schedule(q,w(80))===request.id);
   }
  }
  const q=createPool(),request=req(80);
  invite(q,request.invite,["compute"],100);
  check("frozen node capacity accepted",join(q,{...request,capacity:Object.freeze({...request.capacity})},1)&&ready(q,request.id,{checksPassed:true,identity:request.identity}));
  const resources={...w(80).resources};
  check("workload resource snapshot stored",schedule(q,{...w(80),resources})===request.id);
  resources.ram=999;
  check("stored resource snapshot isolated",q.workloads[0].resources.ram===4);
 }

 // Admission role and capability arrays must use the same validated own data.
 {
  for(const field of ["roles","capabilities"]){
   for(const kind of ["hole","inherited","accessor","nonstring","empty","iterator","every"]){
    const q=createPool(),request=req(90),valid=field==="roles"?"compute":"kvm";
    let reads=0,values=[valid];
    if(kind==="hole")values=new Array(1);
    if(kind==="inherited"){values=new Array(1);Object.setPrototypeOf(values,Object.assign(Object.create(Array.prototype),{0:valid}));}
    if(kind==="accessor")Object.defineProperty(values,"0",{get(){reads++;return valid;}});
    if(kind==="nonstring")values=[42];
    if(kind==="empty")values=[""];
    if(kind==="iterator")values[Symbol.iterator]=function*(){yield "unapproved";};
    if(kind==="every"){values=[42];values.every=()=>true;}
    const isRoles=field==="roles";
    if(!isRoles)invite(q,request.invite,["compute"],100);
    const before=JSON.stringify(q);
    const result=isRoles?invite(q,request.invite,values,100):join(q,{...request,capabilities:values},1);
    const accepted=kind==="iterator";
    check("admission own data "+field+" "+kind,result===accepted&&reads===0&&(accepted?
      (isRoles?q.invites[0].roles:q.nodes[0].capabilities).join(",")===valid:JSON.stringify(q)===before));
    if(!accepted)check("admission retry "+field+" "+kind,isRoles?invite(q,request.invite,[valid],100):join(q,request,1));
   }
  }
  const q=createPool(),request=req(91),roles=["compute","compute"],caps=["kvm","kvm"];
  check("admission deduplicates role data",invite(q,request.invite,Object.freeze(roles),100)&&q.invites[0].roles.join(",")==="compute");
  check("admission deduplicates capability data",join(q,{...request,capabilities:caps},1)&&q.nodes[0].capabilities.join(",")==="kvm");
  caps[0]="unapproved";
  check("admission capability snapshot isolated",q.nodes[0].capabilities.join(",")==="kvm"&&ready(q,request.id,{checksPassed:true,identity:request.identity})&&schedule(q,w(91))===request.id);
 }
 // Relocation authorization must not execute getters or trust prototypes.
 {
  const q=createPool();
  for(const i of [90,91])check("proof fixture node "+i,invite(q,"ticket-"+i,["compute"],100)&&join(q,req(i),1)&&ready(q,"node-"+i,{checksPassed:true,identity:"key-"+i}));
  check("proof fixture placement",schedule(q,w(90))==="node-90");
  const entry=q.workloads[0],expected={workload:entry.id,source:entry.node,epoch:entry.epoch,sourceStopped:true,stateVerified:true};
  const before=JSON.stringify(q);
  for(const key of Object.keys(expected)){
   const inherited=Object.assign(Object.create({[key]:expected[key]}),expected);delete inherited[key];
   check("inherited relocation proof "+key,!move(q,entry.id,"node-91",inherited)&&JSON.stringify(q)===before);
   let reads=0;
   const accessor={...expected};Object.defineProperty(accessor,key,{get(){reads++;return expected[key]}});
   check("accessor relocation proof "+key,!move(q,entry.id,"node-91",accessor)&&reads===0&&JSON.stringify(q)===before);
   const missing={...expected};delete missing[key];
   check("missing relocation proof "+key,!move(q,entry.id,"node-91",missing)&&JSON.stringify(q)===before);
  }
  const valid=Object.create(null);
  for(const [key,value] of Object.entries(expected))Object.defineProperty(valid,key,{value});
  const revision=q.revision;
  check("frozen own relocation proof accepted",move(q,entry.id,"node-91",Object.freeze(valid))&&entry.node==="node-91"&&entry.epoch===2&&q.revision===revision+1);
 }

 {
 // A malformed request must not consume a ticket or change the pool.
 const q=createPool(),ticket="ticket-22",valid=req(22);
 check("malformed join setup",invite(q,ticket,["compute"],100));
 const before=JSON.stringify(q);
 for(const bad of [null,undefined,false,42,"ticket-22",Object.assign([],valid)]){
  check("malformed join refused "+String(bad),join(q,bad,1)===false&&JSON.stringify(q)===before);
 }
 check("valid retry after malformed join",join(q,valid,1)&&q.revision===1&&q.nodes.length===1&&q.invites[0].used);

 }

 // Readiness and retirement confirmations must be own data, just like relocation.
 {
  const q=createPool(),request=req(93);
  check("lifecycle evidence fixture",invite(q,request.invite,["compute"],100)&&join(q,request,1));
  for(const [stage,expected,act] of [
   ["ready",{checksPassed:true,identity:request.identity},e=>ready(q,request.id,e)],
   ["retire",{lastCopySafe:true,identityRevoked:true},e=>retire(q,request.id,e)]
  ]){
   if(stage==="retire")check("lifecycle drain",beginDrain(q,request.id));
   const before=JSON.stringify(q);
   for(const key of Object.keys(expected)){
    for(const mode of ["missing","inherited","accessor","wrong"]){
     let reads=0;
     const evidence={...expected};
     if(mode==="missing")delete evidence[key];
     if(mode==="inherited"){delete evidence[key];Object.setPrototypeOf(evidence,{[key]:expected[key]});}
     if(mode==="accessor")Object.defineProperty(evidence,key,{get(){reads++;return expected[key];}});
     if(mode==="wrong")evidence[key]=typeof expected[key]==="boolean"?1:"wrong";
     check(stage+" rejects "+mode+" "+key,!act(evidence)&&reads===0&&JSON.stringify(q)===before);
    }
   }
   for(const bad of [null,undefined,false,42,Object.assign([],expected)])
    check(stage+" rejects malformed evidence "+String(bad),!act(bad)&&JSON.stringify(q)===before);
   const good=Object.create(null);
   for(const [key,value] of Object.entries(expected))Object.defineProperty(good,key,{value});
   const revision=q.revision;
   check(stage+" accepts frozen own data",act(Object.freeze(good))&&q.revision===revision+1&&q.nodes[0].state===(stage==="ready"?"ready":"retired")&&q.nodes[0].fresh===(stage==="ready"));
  }
 }
 // Refuse inherited and accessor-backed admission envelope fields before consuming a ticket.
 {
  for(const key of ["invite","identityVerified","compatible","id","identity","domain","capacity","capabilities"]){
   for(const kind of ["missing","inherited","accessor","throwing"]){
    const q=createPool(),valid=req(120),bad={...valid};let reads=0;
    delete bad[key];
    if(kind==="inherited")Object.setPrototypeOf(bad,{[key]:valid[key]});
    if(kind==="accessor"||kind==="throwing")Object.defineProperty(bad,key,{get(){reads++;if(kind==="throwing")throw Error("unexpected getter");return valid[key];}});
    invite(q,valid.invite,["compute"],100);
    const before=JSON.stringify(q);
    check("own admission envelope "+key+" "+kind,!join(q,bad,1)&&reads===0&&JSON.stringify(q)===before);
    check("admission retry "+key+" "+kind,join(q,Object.freeze(Object.assign(Object.create(null),valid)),1)&&q.invites[0].used&&q.nodes.length===1&&q.revision===1);
   }
  }
 }
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
