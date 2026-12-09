import {types} from 'node:util';

function createPool(){return {revision:0,nodes:[],invites:[],workloads:[],voters:[],quorum:true}}

function canAdvance(p){return Number.isSafeInteger(p.revision)&&p.revision>=0&&p.revision<Number.MAX_SAFE_INTEGER}

// Snapshot the four authoritative resource fields before validation and use.
function capacitySnapshot(c){
 if(!c||typeof c!=="object"||types.isProxy(c)||Array.isArray(c))return null;
 const copy={};
 for(const k of ["ram","cpu","disk","gpu"]){
  const d=Object.getOwnPropertyDescriptor(c,k);
  if(!d||!Object.hasOwn(d,"value")||!Number.isFinite(d.value)||d.value<0)return null;
  copy[k]=d.value;
 }
 return copy;
}

function stringList(value){
 if(types.isProxy(value)||!Array.isArray(value))return null;
 const copy=[];for(let i=0;i<value.length;i++){const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!Object.hasOwn(d,"value")||typeof d.value!=="string")return null;copy.push(d.value)}
 return copy
}

function invite(p,id,roles,expires){if(p.quorum!==true||typeof id!=="string"||!id||p.invites.some(t=>t.id===id)||!Number.isFinite(expires))return false;const list=stringList(roles);if(!list)return false;p.invites.push({id,roles:[...new Set(list)],expires,used:false});return true}

function join(p,request,now){
 if(!canAdvance(p)||p.quorum!==true||!Number.isFinite(now)||!request||typeof request!=="object"||types.isProxy(request)||Array.isArray(request))return false;
 const snapshot={};
 for(const key of ["invite","identityVerified","compatible","id","identity","domain","capacity","capabilities"]){
  const field=Object.getOwnPropertyDescriptor(request,key);
  if(!field||!Object.hasOwn(field,"value"))return false;
  snapshot[key]=field.value;
 }
 const t=p.invites.find(i=>i.id===snapshot.invite);
 if(!t||t.used||now>=t.expires||snapshot.identityVerified!==true||snapshot.compatible!==true||typeof snapshot.id!=="string"||!snapshot.id||typeof snapshot.identity!=="string"||!snapshot.identity||typeof snapshot.domain!=="string"||!snapshot.domain)return false;
 const capacity=capacitySnapshot(snapshot.capacity),capabilities=stringList(snapshot.capabilities);
 if(!capacity||!capabilities||p.nodes.some(n=>n.id===snapshot.id||n.identity===snapshot.identity))return false;
 t.used=true;p.nodes.push({id:snapshot.id,identity:snapshot.identity,domain:snapshot.domain,capacity,capabilities:[...new Set(capabilities)],roles:t.roles.slice(),state:"joining",fresh:false});p.revision++;return true
}

// Lifecycle evidence is inert own data, not a callback or inherited proof.
function evidenceSnapshot(value,keys){
 if(!value||typeof value!=="object"||types.isProxy(value)||Array.isArray(value))return null;
 const copy={};
 for(const key of keys){const field=Object.getOwnPropertyDescriptor(value,key);if(!field||!Object.hasOwn(field,"value"))return null;copy[key]=field.value}
 return copy;
}
function ready(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||p.quorum!==true||!n||n.state!=="joining")return false;const e=evidenceSnapshot(evidence,["checksPassed","identity"]);if(!e||e.checksPassed!==true||e.identity!==n.identity)return false;n.state="ready";n.fresh=true;p.revision++;return true}

function used(p,id){return p.workloads.filter(w=>w.node===id).reduce((a,w)=>{for(const k of Object.keys(a))a[k]+=w.resources[k];return a},{ram:0,cpu:0,disk:0,gpu:0})}

function eligible(p,w,n){const u=used(p,n.id);return n.state==="ready"&&n.fresh&&n.roles.includes(w.role)&&w.requires.every(c=>n.capabilities.includes(c))&&(w.allowedDomains===undefined||w.allowedDomains.includes(n.domain))&&Object.keys(u).every(k=>u[k]+w.resources[k]<=n.capacity[k])}

// Copy indexed own data before checking placement; caller array methods and
// iterators cannot change the constraints used for eligibility or migration.
function placementStrings(values){
 if(types.isProxy(values)||!Array.isArray(values))return null;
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

function move(p,id,target,proof){const w=p.workloads.find(w=>w.id===id),n=p.nodes.find(n=>n.id===target);if(!canAdvance(p)||p.quorum!==true||!w||!n||w.node===target||!Number.isSafeInteger(w.epoch)||w.epoch<1||w.epoch>=Number.MAX_SAFE_INTEGER||!eligible(p,w,n))return false;const e=evidenceSnapshot(proof,["workload","source","epoch","sourceStopped","stateVerified"]);if(!e||e.workload!==id||e.source!==w.node||e.epoch!==w.epoch||e.sourceStopped!==true||e.stateVerified!==true)return false;w.node=target;w.epoch++;p.revision++;return true}

function retire(p,id,evidence){const n=p.nodes.find(n=>n.id===id);if(!canAdvance(p)||p.quorum!==true||!n||n.state!=="draining"||p.workloads.some(w=>w.node===id)||p.voters.includes(id))return false;const e=evidenceSnapshot(evidence,["lastCopySafe","identityRevoked"]);if(!e||e.lastCopySafe!==true||e.identityRevoked!==true)return false;n.state="retired";n.fresh=false;p.revision++;return true}

function poolHealth(p){const ready=p.nodes.filter(n=>n.state==="ready"&&n.fresh);const voterIds=new Set(p.voters);const readyVoterDomains=new Set(ready.filter(n=>voterIds.has(n.id)&&typeof n.domain==="string"&&n.domain).map(n=>n.domain));return {nodes:ready.length,failureDomains:new Set(ready.map(n=>n.domain)).size,controlVoters:p.voters.length,quorum:p.quorum===true,controlRedundancy:p.quorum===true&&readyVoterDomains.size>=3?"candidate":"not_guaranteed"}}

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
  for(const key of ["requires","allowedDomains"])for(const mode of ["transparent","trapping","revoked"]){
   const trial=JSON.parse(JSON.stringify(q)),initial=JSON.stringify(trial),revision=trial.revision;
   const values=key==="requires"?["kvm"]:["domain-80"];
   let traps=0,proxy;
   if(mode==="revoked"){const revocable=Proxy.revocable(values,{});revocable.revoke();proxy=revocable.proxy}
   else proxy=new Proxy(values,mode==="trapping"?{get(){traps++;throw Error("unexpected get")},getOwnPropertyDescriptor(){traps++;throw Error("unexpected descriptor")}}:{});
   check("proxy placement constraint denied "+key+" "+mode,schedule(trial,{...w(80),[key]:proxy})===null&&JSON.stringify(trial)===initial&&traps===0);
   check("plain placement constraint retry "+key+" "+mode,schedule(trial,{...w(80),[key]:Object.freeze([...values])})==="node-80"&&trial.revision===revision+1);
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
 {
 const q=createPool();
 q.nodes=[{id:"a",domain:"a",state:"ready",fresh:true},{id:"b",domain:"b",state:"ready",fresh:true},{id:"c",domain:"",state:"ready",fresh:true}];q.voters=["a","b","c"];
 for(const domain of ["",null,undefined,0,{}]){q.nodes[2].domain=domain;check("invalid voter domain excluded",poolHealth(q).controlRedundancy==="not_guaranteed")}
 q.nodes[2].domain="c";check("valid voter domains retained",poolHealth(q).controlRedundancy==="candidate");
 }
 {
 const base=req(101);
 for(const key of Object.keys(base)){
  for(const mode of ["accessor","inherited","missing"]){
   const q=createPool();invite(q,base.invite,["compute"],100);
   const before=JSON.stringify(q);let reads=0;const value={...base};delete value[key];
   if(mode==="accessor")Object.defineProperty(value,key,{enumerable:true,get(){reads++;return base[key]}});
   if(mode==="inherited")Object.setPrototypeOf(value,{[key]:base[key]});
   check("invalid join field "+key+" "+mode,join(q,value,1)===false&&reads===0&&JSON.stringify(q)===before);
   check("retry after rejected field "+key+" "+mode,join(q,Object.freeze({...base}),1)&&q.revision===1&&q.invites[0].used&&q.nodes[0].id===base.id);
  }
 }
 const q=createPool();invite(q,base.invite,["compute"],100);
 check("null prototype join accepted",join(q,Object.assign(Object.create(null),base),1));
 }

 {
 const request=req(102),roles=["compute"];
 for(const mode of ["trapping","revoked","transparent"]){
  let traps=0;
  const wrap=value=>{
   if(mode==="revoked"){const r=Proxy.revocable(value,{});r.revoke();return r.proxy}
   if(mode==="transparent")return new Proxy(value,{});
   return new Proxy(value,{get(){traps++;throw Error("unexpected get")},getOwnPropertyDescriptor(){traps++;throw Error("unexpected descriptor")}});
  };
  const q=createPool(),empty=JSON.stringify(q);
  check("proxy roles refused "+mode,invite(q,request.invite,wrap(roles),100)===false&&JSON.stringify(q)===empty&&traps===0);
  check("plain roles retry "+mode,invite(q,request.invite,roles,100));
  const before=JSON.stringify(q);
  for(const [key,invalid] of [["request",wrap(request)],["capacity",{...request,capacity:wrap(request.capacity)}],["capabilities",{...request,capabilities:wrap(request.capabilities)}]]){
   check("proxy join "+key+" "+mode,join(q,invalid,1)===false&&JSON.stringify(q)===before&&traps===0);
  }
  check("plain join retry "+mode,join(q,request,1)&&q.revision===1&&q.invites[0].used&&q.nodes.length===1);
 }
 }
 {
  const cases=[
   [q=>{invite(q,"ticket-103",["compute"],100);join(q,req(103),1)}, {checksPassed:true,identity:"key-103"},(q,e)=>ready(q,"node-103",e)],
   [q=>q,{workload:"work-0",source:"node-1",epoch:2,sourceStopped:true,stateVerified:true},(q,e)=>move(q,"work-0","node-6",e)],
   [q=>beginDrain(q,"node-8"),{lastCopySafe:true,identityRevoked:true},(q,e)=>retire(q,"node-8",e)]
  ];
  for(const [i,[prepare,valid,act]] of cases.entries()){
   let reads=0;
   const invalid=[new Proxy(valid,{get(){reads++;throw Error("unexpected get")},getOwnPropertyDescriptor(){reads++;throw Error("unexpected descriptor")}}),new Proxy(valid,{})];
   const revoked=Proxy.revocable(valid,{});revoked.revoke();invalid.push(revoked.proxy);
   for(const key of Object.keys(valid)){
    const missing={...valid};delete missing[key];
    invalid.push(missing,Object.assign(Object.create({[key]:valid[key]}),missing),Object.defineProperty({...missing},key,{get(){reads++;return valid[key]}}));
   }
   for(const [j,e] of invalid.entries()){
    const q=JSON.parse(JSON.stringify(p));prepare(q);
    const before=JSON.stringify(q),revision=q.revision;
    check("inert lifecycle evidence "+i+"/"+j,act(q,e)===false&&JSON.stringify(q)===before&&reads===0);
    check("plain lifecycle evidence retry "+i+"/"+j,act(q,Object.freeze({...valid}))===true&&q.revision===revision+1);
   }
  }
 }
 return tests
}

export {createPool,invite,join,ready,schedule,beginDrain,move,retire,poolHealth,runMembershipTests};
