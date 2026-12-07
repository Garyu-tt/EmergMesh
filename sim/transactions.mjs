function createStore(initial){return {revision:0, state:JSON.parse(JSON.stringify(initial)), operations:[],outbox:[]}}

function copy(value){return JSON.parse(JSON.stringify(value))}

function canonical(v){
 if(v===null||typeof v==="string"||typeof v==="boolean")return JSON.stringify(v);
 if(typeof v==="number"&&Number.isFinite(v))return JSON.stringify(v);
 if(Array.isArray(v))return "["+v.map(canonical).join(",")+"]";
 if(v&&typeof v==="object"&&Object.getPrototypeOf(v)===Object.prototype)return "{"+Object.keys(v).sort().map(k=>JSON.stringify(k)+":"+canonical(v[k])).join(",")+"}";
 throw Error("non_json_value")
}

function prepare(store,req,apply){
 if(!req||typeof req.id!=="string"||!req.id||typeof req.tenant!=="string"||!req.tenant||typeof req.actor!=="string"||!req.actor||typeof req.kind!=="string"||!req.kind||!Number.isSafeInteger(req.expectedRevision))return {ok:false,reason:"invalid"};
 let fingerprint;try{fingerprint=canonical({tenant:req.tenant,actor:req.actor,kind:req.kind,args:req.args})}catch{return {ok:false,reason:"invalid_payload"}}
 const prior=store.operations.find(x=>x.id===req.id);
 if(prior)return prior.fingerprint===fingerprint?{ok:true,replayed:true,result:copy(prior.result)}:{ok:false,reason:"id_conflict"};
 if(req.expectedRevision!==store.revision)return {ok:false,reason:"revision_conflict"};
 const state=copy(store.state);let output;
 try{output=apply(state,copy(req.args));if(!output||output.ok!==true)return {ok:false,reason:"rejected"};canonical(output);canonical(state)}catch{return {ok:false,reason:"transition_failed"}}
 return {ok:true,baseRevision:store.revision,id:req.id,fingerprint,tenant:req.tenant,kind:req.kind,state,result:copy(output)}
}

function commit(store,p,fault="none"){
 if(!p?.ok||p.replayed)return {ok:false,reason:"invalid_plan"};
 const prior=store.operations.find(x=>x.id===p.id);
 if(prior)return prior.fingerprint===p.fingerprint?{ok:true,replayed:true,result:copy(prior.result)}:{ok:false,reason:"id_conflict"};
 if(p.baseRevision!==store.revision)return {ok:false,reason:"revision_conflict"};
 if(fault==="before_commit")return {ok:false,reason:"crash_before_commit"};
 const revision=store.revision+1;
 const next={revision,state:copy(p.state),operations:[...store.operations,{id:p.id,fingerprint:p.fingerprint,result:copy(p.result),revision}],outbox:[...store.outbox,{id:p.id,tenant:p.tenant,kind:p.kind,revision,delivered:false}]};
 // One atomic assignment of a simulated persistent record; not a disk transaction.
 Object.assign(store,next);
 if(fault==="after_commit")return {ok:false,reason:"response_lost"};
 return {ok:true,result:copy(p.result),revision};
}

function acknowledge(store,id,revision){
 const e=store.outbox.find(x=>x.id===id&&x.revision===revision);
 if(!e)return false;e.delivered=true;return true
}

function consume(inbox,event){
 if(!event||!event.id||!event.tenant||!Number.isSafeInteger(event.revision))return false;
 const old=inbox.find(x=>x.id===event.id);
 if(old)return old.revision===event.revision&&old.tenant===event.tenant&&old.kind===event.kind;
 inbox.push({id:event.id,tenant:event.tenant,revision:event.revision,kind:event.kind});return true
}

function runFaultTests(){
 const tests=[],check=(n,b)=>{if(!b)throw Error(n);tests.push(n)};
 const s=createStore({workspace:{tenant:"t1",owner:"n1",epoch:1,active:true},counter:0});
 const request=(id,kind,args={},expectedRevision=s.revision)=>({id,tenant:"t1",actor:"operator",kind,args,expectedRevision});
 const move=(state,args)=>{if(!state.workspace.active||args.epoch!==state.workspace.epoch||args.fenced!==true)return {ok:false};state.workspace.owner=args.target;state.workspace.epoch++;return {ok:true,epoch:state.workspace.epoch}};
 const freeze=(state)=>{if(!state.workspace.active)return {ok:false};state.workspace.active=false;return {ok:true}};
 const r=request("move1","move",{epoch:1,target:"n2",fenced:true}),p=prepare(s,r,move);
 check("prepare has no side effects",p.ok&&s.state.workspace.owner==="n1");
 check("crash before commit leaves old state",!commit(s,p,"before_commit").ok&&s.revision===0&&s.operations.length===0&&s.outbox.length===0);
 const competing=prepare(s,request("freeze1","freeze"),freeze);
 check("lost response after commit",commit(s,p,"after_commit").reason==="response_lost"&&s.state.workspace.owner==="n2"&&s.state.workspace.epoch===2);
 const recovered=copy(s);
 check("restart reconstructs committed operation",prepare(recovered,r,move).replayed&&recovered.revision===1);
 check("same operation does not increment epoch again",commit(recovered,p).replayed&&recovered.state.workspace.epoch===2&&recovered.outbox.length===1);
 check("same ID changed payload rejected",prepare(recovered,{...r,args:{...r.args,target:"n3"}},move).reason==="id_conflict");
 check("same ID different actor rejected",prepare(recovered,{...r,actor:"other"},move).reason==="id_conflict");
 check("competing freeze stale revision blocked",commit(recovered,competing).reason==="revision_conflict");
 const fr=prepare(recovered,request("freeze2","freeze",{},recovered.revision),freeze);
 check("freeze replan succeeds",commit(recovered,fr).ok&&!recovered.state.workspace.active);
 check("move after freeze rejected",!prepare(recovered,request("move2","move",{epoch:2,target:"n3",fenced:true},recovered.revision),move).ok);
 check("stale epoch rejected",!prepare(createStore({workspace:{active:true,epoch:2}}),request("old","move",{epoch:1,target:"n3",fenced:true},0),move).ok);
 check("unfenced source rejected",!prepare(createStore({workspace:{active:true,epoch:1}}),request("bad","move",{epoch:1,target:"n3",fenced:false},0),move).ok);
 const bad=prepare(recovered,request("bad","test",{},recovered.revision),state=>{state.counter=99;throw Error("fault")});
 check("transition exception has no partial state",!bad.ok&&recovered.state.counter===0);
 check("non-json input rejected",!prepare(recovered,request("bad2","test",{x:undefined},recovered.revision),freeze).ok);
 const inbox=[],event=recovered.outbox[0];
 check("outbox survives restart",event.id==="move1"&&!event.delivered);
 check("consumer handles repeated delivery",consume(inbox,event)&&consume(inbox,event)&&inbox.length===1);
 check("conflicting duplicate event rejected",!consume(inbox,{...event,tenant:"t2"}));
 check("wrong revision ack blocked",!acknowledge(recovered,event.id,99));
 check("ack idempotent",acknowledge(recovered,event.id,event.revision)&&acknowledge(recovered,event.id,event.revision)&&recovered.outbox[0].delivered);
 const reversed=createStore({workspace:{active:true,owner:"n1",epoch:1}});
 const pm=prepare(reversed,request("m","move",{epoch:1,target:"n2",fenced:true},0),move),pf=prepare(reversed,request("f","freeze",{},0),freeze);
 check("freeze wins before move",commit(reversed,pf).ok&&!commit(reversed,pm).ok&&reversed.state.workspace.owner==="n1");

 // Canonical request identity: record key order is insignificant, array order
 // and tenant/kind/value are not. Historical replay never calls the transition.
 const identityStore=createStore({counter:0});
 const original={id:"identity",tenant:"t1",actor:"operator",kind:"test",expectedRevision:0,
  args:{outer:{b:2,a:1},array:[1,2]}};
 let calls=0;
 const applyIdentity=state=>{calls++;state.counter++;return {ok:true,count:state.counter}};
 const plan=prepare(identityStore,original,applyIdentity);
 const equivalent={...original,args:{array:[1,2],outer:{a:1,b:2}}};
 const equivalentPlan=prepare(identityStore,equivalent,applyIdentity);
 check("canonical record ordering gives identical prepared fingerprints",plan.ok&&equivalentPlan.ok&&plan.fingerprint===equivalentPlan.fingerprint);
 check("canonical identity commits exactly once",commit(identityStore,plan).ok&&identityStore.revision===1);
 const snapshot=copy(identityStore);
 const replay=prepare(identityStore,{...equivalent,expectedRevision:1},applyIdentity);
 check("reordered record historical replay bypasses transition",replay.ok&&replay.replayed&&replay.result.count===1&&calls===2);
 check("equivalent competing plan replays instead of changing revision",commit(identityStore,equivalentPlan).replayed===true);
 for(const [name,changed] of [
  ["array order",{args:{...original.args,array:[2,1]}}],
  ["nested value",{args:{...original.args,outer:{a:1,b:3}}}],
  ["tenant",{tenant:"t2"}],["kind",{kind:"other"}]
 ]){
  check("canonical identity rejects changed "+name,prepare(identityStore,{...original,...changed},applyIdentity).reason==="id_conflict");
 }
 check("all canonical identity replays preserve store and transition count",JSON.stringify(identityStore)===JSON.stringify(snapshot)&&calls===2);

 // Returned nested results are disposable copies, never mutable journal aliases.
 const copies=createStore({counter:0});
 const cr={id:"copy",tenant:"t1",actor:"operator",kind:"test",expectedRevision:0,args:{}};
 let copyCalls=0;
 const applyCopy=state=>{copyCalls++;state.counter++;return {ok:true,detail:{items:[state.counter]}}};
 const cp=prepare(copies,cr,applyCopy);
 const committed=commit(copies,cp);
 check("nested result committed",committed.ok&&committed.result.detail.items[0]===1);
 const originalCopy=copy(copies);
 committed.result.detail.items.push(99);
 check("commit response is detached from journal",JSON.stringify(copies)===JSON.stringify(originalCopy));
 const firstReplay=prepare(copies,cr,applyCopy);
 check("prepare replay returns original result",firstReplay.replayed&&firstReplay.result.detail.items.length===1&&firstReplay.result.detail.items[0]===1);
 firstReplay.result.detail.items[0]=77;
 check("prepare replay result is detached",JSON.stringify(copies)===JSON.stringify(originalCopy));
 const planReplay=commit(copies,cp);
 check("commit replay returns original result",planReplay.replayed&&planReplay.result.detail.items[0]===1);
 planReplay.result.detail.items[0]=66;
 check("commit replay result is detached",JSON.stringify(copies)===JSON.stringify(originalCopy));
 const later=prepare(copies,{...cr,id:"later",expectedRevision:1},applyCopy);
 check("later independent operation commits",commit(copies,later).ok&&copies.revision===2&&copies.state.counter===2);
 const reopenedCopies=copy(copies),laterSnapshot=copy(reopenedCopies);
 const historical=prepare(reopenedCopies,cr,applyCopy);
 check("historical nested result survives later operation and simulated reopen",historical.replayed&&historical.result.detail.items[0]===1&&historical.result.detail.items.length===1&&copyCalls===2);
 historical.result.detail.items.pop();
 check("historical replay cannot mutate reopened journal or outbox",JSON.stringify(reopenedCopies)===JSON.stringify(laterSnapshot));
 return tests;
}

export {createStore,prepare,commit,acknowledge,consume,runFaultTests};
