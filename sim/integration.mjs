import * as Life from './lifecycle.mjs';
import * as Pool from './membership.mjs';
import * as Access from './access.mjs';
import * as Sip from './telephony.mjs';
import * as Power from './power.mjs';
import * as Layers from './layers.mjs';

function createMesh(){return {life:Life.createLifecycle(),pool:Pool.createPool(),access:{devices:[],grants:[],sessions:[],journal:[]},sip:Sip.createSip(),power:{workspaces:[],requests:[]},events:[]}}

function active(s,id){return s.life.records.find(r=>r.workspace===id&&r.state==="active"&&r.accessEnabled===true)}

function emit(s,type,record){s.events.push({sequence:s.events.length+1,type,tenant:record.tenant,workspace:record.workspace,generation:record.generation})}

function attach(s,id,proof){
 const r=active(s,id),w=s.pool.workloads.find(x=>x.id===id);
 if(!r||!w||w.tenant!==r.tenant||proof?.verified!==true||proof.epoch!==w.epoch||proof.node!==w.node||s.access.devices.some(d=>d.id===id)||s.power.workspaces.some(d=>d.id===id))return false;
 s.access.devices.push({id,tenant:r.tenant,owner:r.principal,kind:r.kind==="agent"?"agent_workspace":"workspace",epoch:w.epoch,online:true,capabilities:["diagnose","repair","screen","input"]});
 s.power.workspaces.push({id,tenant:r.tenant,assigned:[r.principal],owner:w.node,epoch:w.epoch,mode:"movable",exclusive:true,status:"running"});
 emit(s,"workspace.attached",r);return true
}

function grant(s,issuer,g,now){
 const r=active(s,g?.target);
 if(!r||r.tenant!==issuer?.tenant)return false;
 return Access.issueGrant(s.access,issuer,g,now)
}

function session(s,subject,r,env,opening=false){
 const rec=active(s,r?.target),w=s.pool.workloads.find(x=>x.id===r?.target);
 if(!rec||!w||rec.tenant!==subject?.tenant||env?.epoch!==w.epoch)return {ok:false,reason:"inactive_or_stale"};
 if(subject.kind==="agent"&&!s.life.records.some(x=>x.principal===subject.id&&x.tenant===subject.tenant&&x.kind==="agent"&&x.state==="active"&&x.accessEnabled))return {ok:false,reason:"agent_inactive"};
 return opening?Access.openSession(s.access,subject,r,env):Access.execute(s.access,subject,r,env)
}

function power(s,subject,r,env){
 const rec=active(s,r?.workspace),w=s.pool.workloads.find(x=>x.id===r?.workspace);
 if(!rec||!w||rec.tenant!==subject?.tenant||env?.epoch!==w.epoch||env.owner!==w.node)return {ok:false,reason:"inactive_or_stale"};
 if(s.power.workspaces.find(x=>x.id===r.workspace)?.status==="unknown")return {ok:false,reason:"boot_reconciliation_required"};
 return Power.requestPower(s.power,subject,r,env)
}

function addSip(s,a,auth){const rec=active(s,a?.workspace);return !!rec&&rec.tenant===a.tenant&&rec.principal===a.principal&&Sip.addAccount(s.sip,a,auth)}

function observeSip(s,e){
 const a=s.sip.accounts.find(x=>x.id===e?.account),w=s.pool.workloads.find(x=>x.id===a?.workspace);
 return !!a&&a.enabled&&!!active(s,a.workspace)&&!!w&&s.access.devices.some(d=>d.id===a.workspace&&d.online&&d.epoch===w.epoch)&&e.epoch===w.epoch&&e.node===w.node&&Sip.observe(s.sip,e)
}

function invalidate(s,id){
 for(const g of s.access.grants)if(g.target===id)g.revoked=true;
 for(const x of s.access.sessions)if(x.target===id)x.active=false;
 for(const q of s.power.requests)if(q.workspace===id&&q.status==="queued")q.status="reconcile_required";
 s.sip.observations=s.sip.observations.filter(o=>o.workspace!==id);
 for(const a of s.sip.accounts.filter(a=>a.workspace===id))a.revision++;
 for(const c of s.sip.changes.filter(c=>s.sip.accounts.some(a=>a.id===c.account&&a.workspace===id)&&c.state==="pending"))c.state="reconcile_required";
}

function relocate(s,id,target,manifest,cache,proof){
 const r=active(s,id),w=s.pool.workloads.find(x=>x.id===id),d=s.access.devices.find(x=>x.id===id),p=s.power.workspaces.find(x=>x.id===id);
 if(!r||!w||!d||!p||d.epoch!==w.epoch||p.epoch!==w.epoch||p.owner!==w.node||manifest?.workspace!==id||manifest.tenant!==r.tenant||manifest.ownerEpoch!==w.epoch||cache?.node!==target||proof?.destination!==target||proof.source!==w.node||proof.epoch!==w.epoch)return {ok:false,reason:"scope"};
 if(s.power.requests.some(q=>q.workspace===id&&["queued","reconcile_required"].includes(q.status))||s.sip.changes.some(c=>["pending","reconcile_required"].includes(c.state)&&s.sip.accounts.some(a=>a.id===c.account&&a.workspace===id)))return {ok:false,reason:"pending_change"};
 const plan=Layers.restorePlan(manifest,cache,proof);if(!plan.ok)return plan;
 if(!Pool.move(s.pool,id,target,proof))return {ok:false,reason:"placement"};
 invalidate(s,id);d.epoch=w.epoch;p.epoch=w.epoch;p.owner=w.node;p.status="unknown";d.online=false;emit(s,"workspace.relocated",r);return plan
}

function confirmBoot(s,id,e){
 const r=active(s,id),w=s.pool.workloads.find(x=>x.id===id),d=s.access.devices.find(x=>x.id===id),p=s.power.workspaces.find(x=>x.id===id);
 if(!r||!w||!d||!p||e?.verified!==true||e.node!==w.node||e.epoch!==w.epoch||e.tenant!==r.tenant)return false;
 if(d.online&&p.status==="running")return true;
 if(d.online||p.status!=="unknown")return false;
 d.online=true;p.status="running";emit(s,"workspace.boot_verified",r);return true
}

function freeze(s,id,request,auth){
 const r=s.life.records.find(x=>x.id===id);if(!r||!Life.beginOffboard(s.life,id,request,auth))return false;
 if(s.events.some(e=>e.type==="workspace.frozen"&&e.workspace===r.workspace&&e.generation===r.generation))return true;
 invalidate(s,r.workspace);
 for(const g of s.access.grants)if(g.tenant===r.tenant&&g.subject===r.principal){g.revoked=true;for(const x of s.access.sessions)if(x.grant===g.id)x.active=false}
 const d=s.access.devices.find(d=>d.id===r.workspace);if(d)d.online=false;
 for(const a of s.sip.accounts.filter(a=>a.workspace===r.workspace&&a.tenant===r.tenant)){a.enabled=false;a.revision++}
 emit(s,"workspace.frozen",r);return true
}

function projection(s,tenant){
 const nodes=[],edges=[],add=(id,type,props={})=>nodes.push({id,type,...props}),edge=(from,to,type)=>edges.push({from,to,type});
 add("tenant:"+tenant,"tenant");
 for(const r of s.life.records.filter(x=>x.tenant===tenant)){
 const id="workspace:"+r.workspace,person="principal:"+r.kind+":"+r.principal;
 if(!nodes.some(n=>n.id===person))add(person,r.kind);add(id,"workspace",{state:r.state,generation:r.generation});edge(person,id,"owns");edge(id,"tenant:"+tenant,"belongs_to");
 const w=s.pool.workloads.find(x=>x.id===r.workspace);if(w){const host="node:"+w.node;if(!nodes.some(n=>n.id===host))add(host,"node_ref");edge(id,host,"assigned_to")}
 for(const a of s.sip.accounts.filter(a=>a.workspace===r.workspace&&a.tenant===tenant)){add("sip:"+a.id,"sip",{enabled:a.enabled});edge("sip:"+a.id,id,"assigned_to")}
 }
 return {nodes,edges}
}

function runIntegrationTests(){
 const s=createMesh(),tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const profile={id:"p",version:1,kind:"human",os:"windows",baseDigest:"base",roles:["office"],minimum:{ram:4,cpu:2,disk:20,gpu:0},maximum:{ram:8,cpu:4,disk:40,gpu:0}};
 const auth=t=>({verified:true,tenant:t,actions:["onboard","offboard","sip.manage","sip.apply"],profiles:["p"],roles:["office"],workspaces:["w","other"]});
 const enroll=(i)=>Pool.invite(s.pool,"i"+i,["compute"],100)&&Pool.join(s.pool,{invite:"i"+i,id:"n"+i,identity:"key"+i,domain:"d"+i,capacity:{ram:32,cpu:16,disk:200,gpu:0},capabilities:["kvm"],compatible:true,identityVerified:true},1)&&Pool.ready(s.pool,"n"+i,{checksPassed:true,identity:"key"+i});
 check("bootstrap first node",enroll(1));
 const setup=(id,tenant,principal,kind,workspace)=>{
  const p={...profile,kind,os:kind==="agent"?"linux":"windows"};
  if(!Life.onboard(s.life,{id,tenant,principal,kind,workspace},p,auth(tenant)).ok)return false;
  const node=Pool.schedule(s.pool,{id:workspace,tenant,role:"compute",requires:["kvm"],resources:p.minimum});if(!node)return false;
  if(attach(s,workspace,{verified:true,epoch:1,node}))return false;
  for(const [i,step] of ["identity_created","policy_applied","capacity_reserved","image_verified","workspace_ready","backup_verified","access_verified"].entries())if(!Life.provision(s.life,id,{verified:true,tenant,workspace,generation:1,step,ref:id+i}))return false;
  return attach(s,workspace,{verified:true,epoch:1,node})
 };
 check("human onboarding to pool",setup("r1","t1","u","human","w"));
 check("agent same lifecycle",setup("r2","t1","a","agent","a-vm"));
 check("other tenant onboarding",setup("r3","t2","other-user","human","other"));
 check("second node joins",enroll(2));
 const issuer={valid:true,tenant:"t1",canDelegate:true,targets:["w","other"],actions:["diagnose"]},g={id:"g",target:"w",subject:"a",task:"ticket",actions:["diagnose"],expires:100};
 check("grant to enrolled workspace",grant(s,issuer,g,10));
 check("cross tenant grant denied",!grant(s,issuer,{...g,id:"foreign",target:"other"},10));
 const actor={valid:true,id:"a",kind:"agent",tenant:"t1"},request={session:"ss",grant:"g",target:"w",task:"ticket",action:"diagnose"},env={now:11,policyFresh:true,targetVerified:true,epoch:1,agentIdentityVerified:true};
 check("agent session established",session(s,actor,request,env,true).ok);
 const account={id:"sip1",tenant:"t1",principal:"u",workspace:"w",provider:"p",secretRef:"ref",mode:"direct"};
 check("SIP assigned to correct owner",addSip(s,account,auth("t1")));
 check("incorrect SIP owner denied",!addSip(s,{...account,id:"bad",principal:"other"},auth("t1")));
 const obs={account:"sip1",tenant:"t1",workspace:"w",revision:1,verified:true,time:12,registration:"registered",media:"healthy",microphone:"ready",call:"idle",epoch:1,node:"n1"};
 check("current telephony observation",observeSip(s,obs)&&Sip.health(s.sip,"sip1",12)==="healthy");
 const manifest={workspace:"w",tenant:"t1",generation:1,ownerEpoch:1,baseDigest:"base",objects:[{digest:"delta",bytes:100},{digest:"machine",bytes:5}]},cache={node:"n2",tenant:"t1",baseDigests:["base"],verifiedObjects:["delta"]},proof={workload:"w",source:"n1",destination:"n2",epoch:1,ownerEpoch:1,sourceStopped:true,stateVerified:true,manifestVerified:true,consistentCheckpoint:true,generation:1,keysAvailable:true,machineStateVerified:true,sourceFenced:true,destinationGrant:true};
 check("missing fence blocks move",!relocate(s,"w","n2",manifest,cache,{...proof,sourceFenced:false}).ok);
 check("destination cache binding",!relocate(s,"w","n2",manifest,{...cache,node:"n3"},proof).ok);
 check("cold restore transfers only missing state",relocate(s,"w","n2",manifest,cache,proof).bytes===5);
 check("old access revoked after move",!session(s,actor,request,env).ok&&!s.access.sessions[0].active);
 check("old SIP observation invalidated",Sip.health(s.sip,"sip1",13)==="unknown"&&!observeSip(s,{...obs,time:13}));
 check("old boot proof rejected",!confirmBoot(s,"w",{verified:true,node:"n1",epoch:1,tenant:"t1"}));
 check("unverified destination cannot report healthy SIP",!observeSip(s,{...obs,node:"n2",epoch:2,revision:2,time:14}));
 check("new boot confirmed",confirmBoot(s,"w",{verified:true,node:"n2",epoch:2,tenant:"t1"}));
 check("boot replay is idempotent",confirmBoot(s,"w",{verified:true,node:"n2",epoch:2,tenant:"t1"})&&s.events.filter(e=>e.type==="workspace.boot_verified").length===1);
 check("new SIP observation accepted",observeSip(s,{...obs,node:"n2",epoch:2,revision:2,time:14}));
 const user={valid:true,id:"u",tenant:"t1",capabilities:["workspace.power.restart"]},powerReq={id:"restart1",workspace:"w",action:"restart"},pe={now:20,localAvailable:true,policyFresh:true,storageAvailable:true,owner:"n2",epoch:2,bootGuardValid:true,currentOwnerGrant:true};
 check("power resolves new placement",power(s,user,powerReq,pe).ok);
 check("tenant-scoped graph",projection(s,"t1").nodes.every(n=>n.id!=="workspace:other")&&projection(s,"t1").nodes.some(n=>n.id==="sip:sip1"));
 check("offboarding freezes all new access",freeze(s,"r1",{id:"off",now:21,cloudDeadline:100},auth("t1"))&&!power(s,user,{...powerReq,id:"new"},pe).ok&&!s.sip.accounts[0].enabled);
 check("queued power requires reconciliation",s.power.requests[0].status==="reconcile_required");
 check("other tenant unaffected",!!active(s,"other"));
 check("offboarding replay no duplicate event",freeze(s,"r1",{id:"off",now:21,cloudDeadline:100},auth("t1"))&&s.events.filter(e=>e.type==="workspace.frozen").length===1);
 const graph=projection(s,"t1");
 check("projection endpoints valid",graph.edges.every(e=>graph.nodes.some(n=>n.id===e.from)&&graph.nodes.some(n=>n.id===e.to)));
 check("graph does not expose secret refs",!JSON.stringify(graph).includes("secretRef"));
 // A retired human identifier may later be reused by an agent; Atlas must
 // preserve the historical principal kind rather than conflate the nodes.
 const historical=createMesh();
 const old={tenant:"t1",principal:"shared",kind:"human",workspace:"old",state:"retired",generation:2};
 const current={tenant:"t1",principal:"shared",kind:"agent",workspace:"new",state:"active",generation:1};
 const other={...current,tenant:"t2",workspace:"foreign"};
 for(const records of [[old,current,other],[current,old,other]]){
  historical.life.records=records;
  const before=JSON.stringify(historical),view=projection(historical,"t1");
  check("typed historical principal projection "+records[0].kind,view.nodes.some(n=>n.id==="principal:human:shared"&&n.type==="human")&&view.nodes.some(n=>n.id==="principal:agent:shared"&&n.type==="agent"));
  check("typed ownership edges "+records[0].kind,view.edges.some(e=>e.from==="principal:human:shared"&&e.to==="workspace:old"&&e.type==="owns")&&view.edges.some(e=>e.from==="principal:agent:shared"&&e.to==="workspace:new"&&e.type==="owns"));
  check("projection is tenant scoped and read only "+records[0].kind,!view.nodes.some(n=>n.id==="workspace:foreign")&&JSON.stringify(historical)===before);
 }
 // Build historical ownership using lifecycle transitions, not injected records.
 {
  const history=createMesh();
  const enrollHistory=(id,tenant,kind)=>{
   const p={...profile,kind,os:kind==="agent"?"linux":"windows"};
   return Life.onboard(history.life,{id,tenant,principal:"reused",kind,workspace:id+"-vm"},p,auth(tenant)).ok;
  };
  const retireHistory=id=>{
   if(!Life.beginOffboard(history.life,id,{id:id+"-off",now:1,cloudDeadline:2},auth("t1")))return false;
   return ["credentials_revoked","sessions_terminated","workspace_stopped","retention_classified","recovery_verified","resources_released","cloud_retention_registered","retirement_verified"].every((step,i)=>Life.offboard(history.life,id,{verified:true,tenant:"t1",workspace:id+"-vm",generation:2,step,ref:id+"-proof-"+i,independentCopyVerified:true,exclusiveOwnershipCleared:true,deadline:2}));
  };
  check("first historical human retired",enrollHistory("h1","t1","human")&&retireHistory("h1"));
  check("same human identity retired again",enrollHistory("h2","t1","human")&&retireHistory("h2"));
  check("agent may reuse retired textual identity",enrollHistory("a1","t1","agent"));
  check("foreign tenant may reuse textual identity",enrollHistory("a2","t2","agent"));
  const before=JSON.stringify(history),view=projection(history,"t1");
  const ids=view.nodes.map(n=>n.id);
  check("same-kind principal deduplicated",ids.filter(id=>id==="principal:human:reused").length===1&&new Set(ids).size===ids.length);
  check("distinct kind principal retained",ids.filter(id=>id==="principal:agent:reused").length===1);
  check("all three historical ownership edges exact",view.edges.filter(e=>e.type==="owns").length===3&&[["human","h1"],["human","h2"],["agent","a1"]].every(([kind,id])=>view.edges.filter(e=>e.type==="owns"&&e.from==="principal:"+kind+":reused"&&e.to==="workspace:"+id+"-vm").length===1));
  check("foreign same-identity workspace excluded",!ids.includes("workspace:a2-vm")&&view.edges.every(e=>ids.includes(e.from)&&ids.includes(e.to)));
  check("historical graph remains read only",JSON.stringify(history)===before);
  const reverse=projection(history,"t2"),empty=projection(history,"t3");
  check("reverse tenant sees only its own historical identity",
    reverse.nodes.length===3&&reverse.nodes.some(n=>n.id==="principal:agent:reused")&&
    reverse.nodes.some(n=>n.id==="workspace:a2-vm")&&reverse.edges.length===2&&
    reverse.edges.some(e=>e.type==="owns"&&e.from==="principal:agent:reused"&&e.to==="workspace:a2-vm")&&
    reverse.edges.some(e=>e.type==="belongs_to"&&e.from==="workspace:a2-vm"&&e.to==="tenant:t2"));
  check("empty tenant has no borrowed principals or workspaces",
    empty.nodes.length===1&&empty.nodes[0].id==="tenant:t3"&&empty.edges.length===0);
  check("retired and provisioning workspace states remain distinct",
    ["h1","h2","a1"].every(id=>view.nodes.some(n=>n.id==="workspace:"+id+"-vm"&&
      n.state===(id==="a1"?"provisioning":"retired")&&n.generation===(id==="a1"?1:2))));
  check("repeated tenant projections do not mutate history",
    JSON.stringify(projection(history,"t1"))===JSON.stringify(view)&&JSON.stringify(history)===before);
 }
 return tests
}

export {createMesh,attach,grant,session,power,addSip,observeSip,relocate,confirmBoot,freeze,projection,runIntegrationTests};
