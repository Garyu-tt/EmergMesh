function fixture({siteCount=3,workspaceCount=40,tenantCount=3,reserveFailures=1}={}){
 if(!Number.isInteger(siteCount)||siteCount<1||!Number.isInteger(workspaceCount)||workspaceCount<0||!Number.isInteger(tenantCount)||tenantCount<1||![0,1].includes(reserveFailures))throw Error("invalid fixture parameters");
 const sites=Array.from({length:siteCount},(_,i)=>({id:"site-"+i,available:true}));
 const hosts=sites.map((site,i)=>({id:"host-"+i,site:site.id,usableRamGiB:80,usableVcpu:40,slots:20,online:true}));
 const workspaces=Array.from({length:workspaceCount},(_,i)=>({id:"vm-"+i,tenant:"tenant-"+(i%tenantCount),host:hosts[i%siteCount].id,epoch:1,running:true,minimumGiB:4,maximumGiB:12,allocatedGiB:4,vcpus:2,replicaVerified:true,keysAvailable:true}));
 return {sites,hosts,workspaces,reserveFailures,quorum:true,controlPlane:true,translator:true,officeGateway:true};
}

function graph(s){
 const nodes=[],edges=[];
 const add=(id,type,props={})=>nodes.push({id,type,...props});
 const edge=(from,to,type)=>edges.push({from,to,type});
 for(const t of new Set(s.workspaces.map(w=>w.tenant)))add(t,"tenant");
 for(const site of s.sites)add(site.id,"site",{available:site.available});
 for(const h of s.hosts){add(h.id,"host",{online:h.online});edge(h.id,h.site,"located_at")}
 for(const w of s.workspaces){add(w.id,"workspace",{tenant:w.tenant,epoch:w.epoch,running:w.running});edge(w.id,w.tenant,"owned_by");edge(w.id,w.host,"assigned_host");if(w.running)edge(w.id,w.host,"recorded_running_on")}
 const services=[["identity","identity"],["directory","directory"],["broker","broker"],["network","overlay"],["control","controller"],["registry","graph_registry"],["audio","audio_transport"],["translation","translation"],["backup","backup"],["vault","key_vault"],["support","support"],["resource","resource_controller"],["office","gateway"]];
 for(const [id,type] of services)add(id,type);
 for(const [a,b,t] of [["broker","identity","requires_for_new_login"],["broker","directory","requires_for_windows_login"],["control","registry","reads"],["resource","registry","reads"],["resource","control","requests_action"],["translation","audio","receives_opt_in_audio"],["backup","vault","requires_for_restore"],["support","registry","reports"],["office","network","routes_via"]])edge(a,b,t);
 return {schemaVersion:1,mode:"synthetic",nodes,edges};
}

function available(s,h){return h.online&&s.sites.some(x=>x.id===h.site&&x.available)}

function usage(s,id){const ws=s.workspaces.filter(w=>w.host===id);return {slots:ws.length,ram:ws.reduce((a,w)=>a+w.allocatedGiB,0),cpu:ws.reduce((a,w)=>a+w.vcpus,0)}}

function planPlacement(s,id,target,evidence){
 const w=s.workspaces.find(x=>x.id===id), h=s.hosts.find(x=>x.id===target);
 const deny=reason=>({ok:false,reason});
 if(!w||!h||w.host===h.id)return deny("invalid_target");
 if(!s.controlPlane||!s.quorum)return deny("no_control_or_quorum");
 if(!evidence||evidence.vm!==w.id||evidence.source!==w.host||evidence.epoch!==w.epoch||evidence.fenced!==true)return deny("missing_current_fence");
 if(!w.replicaVerified||!w.keysAvailable)return deny("restore_not_verified");
 if(!available(s,h))return deny("target_unavailable");
 const u=usage(s,target);
 if(u.slots+1>h.slots||u.ram+w.allocatedGiB>h.usableRamGiB||u.cpu+w.vcpus>h.usableVcpu)return deny("capacity");
 return {ok:true,vm:id,source:w.host,target,epoch:w.epoch};
}

function commitPlacement(s,plan,evidence){
 if(!plan?.ok)return {ok:false,reason:"invalid_plan"};
 const w=s.workspaces.find(x=>x.id===plan.vm);
 if(!w||w.epoch!==plan.epoch||w.host!==plan.source)return {ok:false,reason:"stale_plan"};
 const fresh=planPlacement(s,plan.vm,plan.target,evidence);
 if(!fresh.ok)return fresh;
 w.host=plan.target;w.epoch++;w.running=true;
 return {ok:true,epoch:w.epoch};
}

function resourceDecision(s,id,requested,metrics){
 const w=s.workspaces.find(x=>x.id===id);
 if(!w||!Number.isFinite(requested)||!metrics||metrics.fresh!==true||!s.controlPlane)return {ok:false,reason:"unknown_or_stale"};
 const h=s.hosts.find(x=>x.id===w.host);
 if(!available(s,h))return {ok:false,reason:"host_unavailable"};
 const next=Math.max(w.minimumGiB,Math.min(w.maximumGiB,requested));
 if(next<w.allocatedGiB&&(metrics.paging||metrics.interactivePressure))return {ok:false,reason:"guest_pressure"};
 if(usage(s,h.id).ram-w.allocatedGiB+next>h.usableRamGiB)return {ok:false,reason:"capacity"};
 // Conservative global reserve: any single site loss must fit on surviving hosts.
 const proposed=s.workspaces.map(x=>x.id===id?{...x,allocatedGiB:next}:x);
 for(const site of (s.reserveFailures===1?s.sites:[])){
  const remaining=s.hosts.filter(x=>x.site!==site.id&&available(s,x));
  if(proposed.reduce((a,x)=>a+x.allocatedGiB,0)>remaining.reduce((a,x)=>a+x.usableRamGiB,0))return {ok:false,reason:"n_minus_one_ram_reserve"};
 }
 return {ok:true,allocatedGiB:next};
}

// Scope evidence is a dense list of exact workspace identifiers, not a substring or a custom includes method.
function resolveWorkspace(s,subject,workspace){
 const w=s.workspaces.find(x=>x.id===workspace),ids=subject?.workspaceIds;
 if(!w||subject?.valid!==true||subject.tenant!==w.tenant||!Array.isArray(ids))return false;
 let matched=false;
 for(let i=0;i<ids.length;i++){
  if(!Object.hasOwn(ids,i)||typeof ids[i]!=="string"||!ids[i])return false;
  if(ids[i]===workspace)matched=true;
 }
 return matched;
}

function supportAllowed(mode,session){return Boolean(session?.admin&&session?.mfa&&(mode==="corporate"?session.corporateDevice===true:mode==="personal"&&session.consent===true&&(!session.elevated||session.elevationConsent===true)))}

function audioDecision(s,requested){return requested==="translation"&&!s.translator?"translation_unavailable_no_raw_fallback":requested==="direct"?"direct":requested==="translation"?"translation":"denied"}

function runTests(){
 const tests=[]; const check=(name,ok)=>{if(!ok)throw Error(name);tests.push(name)};
 let s=fixture();let g=graph(s);
 const single=fixture({siteCount:1,workspaceCount:1,tenantCount:1,reserveFailures:0});
 check("standalone capacity without HA reserve",resourceDecision(single,"vm-0",8,{fresh:true}).ok);
 check("single site cannot claim N-1 reserve",!resourceDecision({...single,reserveFailures:1},"vm-0",8,{fresh:true}).ok);
 check("parametric topology",fixture({siteCount:7,workspaceCount:63,tenantCount:5}).hosts.length===7);
 check("unique nodes",new Set(g.nodes.map(n=>n.id)).size===g.nodes.length);
 check("valid edge endpoints",g.edges.every(e=>g.nodes.some(n=>n.id===e.from)&&g.nodes.some(n=>n.id===e.to)));
 check("cross-tenant deny",!resolveWorkspace(s,{valid:true,tenant:"tenant-1",workspaceIds:["vm-0"]},"vm-0"));
 check("unassigned workspace deny",!resolveWorkspace(s,{valid:true,tenant:"tenant-0",workspaceIds:[]},"vm-0"));
 // A malformed scope must never authorize a workspace, even when it contains the ID.
 const scope={valid:true,tenant:"tenant-0"};
 check("exact workspace scope accepted",resolveWorkspace(s,{...scope,workspaceIds:["vm-0","vm-3"]},"vm-0"));
 check("neighbor identifier does not authorize",!resolveWorkspace(s,{...scope,workspaceIds:["vm-01"]},"vm-0"));
 for(const [label,ids] of [["substring","vm-01"],["string","vm-0"],["object",{includes:()=>true}],["number",1],["null",null],["hole",["vm-0",,]],["mixed",["vm-0",1]],["empty id",["vm-0",""]]]){
  check("malformed workspace scope denied: "+label,!resolveWorkspace(s,{...scope,workspaceIds:ids},"vm-0"));
 }
 const spoofed=["vm-3"];spoofed.includes=()=>true;
 check("custom includes cannot grant workspace",!resolveWorkspace(s,{...scope,workspaceIds:spoofed},"vm-0"));
 check("personal consent required",!supportAllowed("personal",{admin:true,mfa:true}));
 check("personal elevation consent required",!supportAllowed("personal",{admin:true,mfa:true,consent:true,elevated:true}));
 s.translator=false;check("translation failure does not leak raw audio",audioDecision(s,"translation")==="translation_unavailable_no_raw_fallback");check("direct audio independent",audioDecision(s,"direct")==="direct");
 s.controlPlane=false;check("control failure blocks changes",!resourceDecision(s,"vm-0",8,{fresh:true}).ok);
 s=fixture();check("stale telemetry blocked",!resourceDecision(s,"vm-0",4,{fresh:false}).ok);
 check("N-1 reserve not counted as KSM",resourceDecision(s,"vm-0",8,{fresh:true}).reason==="n_minus_one_ram_reserve");
 s.workspaces[0].allocatedGiB=8;check("reclaim under pressure blocked",resourceDecision(s,"vm-0",4,{fresh:true,paging:true}).reason==="guest_pressure");
 s=fixture();s.sites[0].available=false;
 check("no fencing no failover",!planPlacement(s,"vm-0","host-1",null).ok);
 let ev={vm:"vm-0",source:"host-0",epoch:1,fenced:true};s.quorum=false;check("no quorum no failover",!planPlacement(s,"vm-0","host-1",ev).ok);s.quorum=true;
 s.workspaces[0].keysAvailable=false;check("missing keys prevent restore",!planPlacement(s,"vm-0","host-1",ev).ok);s.workspaces[0].keysAvailable=true;
 let p=planPlacement(s,"vm-0","host-1",ev);check("fenced synthetic failover",commitPlacement(s,p,ev).ok);check("stale plan rejected",!commitPlacement(s,p,ev).ok);
 for(const w of s.workspaces.filter(w=>w.host==="host-0")){const e={vm:w.id,source:w.host,epoch:w.epoch,fenced:true};const target=["host-1","host-2"].find(h=>planPlacement(s,w.id,h,e).ok);if(!target||!commitPlacement(s,planPlacement(s,w.id,target,e),e).ok)throw Error("N-1 evacuation")}
 check("40 desks fit in two synthetic hosts",s.workspaces.every(w=>w.host!=="host-0")&&["host-1","host-2"].every(h=>usage(s,h).slots===20));
 check("capacity blocks further allocation",!planPlacement(s,"vm-0","host-2",{vm:"vm-0",source:"host-1",epoch:2,fenced:true}).ok);
 return tests;
}

export {fixture,graph,planPlacement,commitPlacement,resourceDecision,resolveWorkspace,supportAllowed,audioDecision,runTests};
