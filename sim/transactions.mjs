function createStore(initial){return {revision:0, state:JSON.parse(JSON.stringify(initial)), operations:[],outbox:[]}}

function copy(value){return JSON.parse(JSON.stringify(value))}

function canonical(v){
 if(v===null||typeof v==="string"||typeof v==="boolean")return JSON.stringify(v);
 if(typeof v==="number"&&Number.isFinite(v))return JSON.stringify(v);
 if(Array.isArray(v)){
  const items=[];
  for(let i=0;i<v.length;i++){
   const d=Object.getOwnPropertyDescriptor(v,String(i));
   if(!d||!Object.hasOwn(d,"value"))throw Error("non_json_value");
   items.push(canonical(d.value));
  }
  return "["+items.join(",")+"]";
 }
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

 // A hole must not share the fingerprint of an empty array. Require own data
 // indices even when inherited values or getters would make JSON.stringify succeed.
 const dense=createStore({counter:0});
 const dr=request("dense","test",{items:[]},0);
 let denseCalls=0, getterCalls=0;
 const applyDense=state=>{denseCalls++;state.counter++;return {ok:true,count:state.counter}};
 const malformed=[Array(1),[1,,2],Object.setPrototypeOf(Array(1),{0:7})];
 const accessor=[0];Object.defineProperty(accessor,"0",{get(){getterCalls++;return 0}});
 malformed.push(accessor);
 const initialDense=JSON.stringify(dense);
 for(const items of malformed){
  check("malformed array before commit",prepare(dense,{...dr,args:{items}},applyDense).reason==="invalid_payload"&&denseCalls===0&&getterCalls===0&&JSON.stringify(dense)===initialDense);
 }
 check("empty array commits",commit(dense,prepare(dense,dr,applyDense)).ok&&denseCalls===1);
 const reopenedDense=copy(dense), savedDense=JSON.stringify(reopenedDense);
 for(const items of malformed){
  check("malformed array cannot replay empty array",prepare(reopenedDense,{...dr,args:{items}},applyDense).reason==="invalid_payload"&&denseCalls===1&&getterCalls===0&&JSON.stringify(reopenedDense)===savedDense);
 }
 check("valid empty array replays",prepare(reopenedDense,dr,applyDense).replayed&&denseCalls===1);
 check("explicit null does not alias empty array",prepare(reopenedDense,{...dr,args:{items:[null]}},applyDense).reason==="id_conflict");
 const nextDense=request("nextDense","test",{},1);
 check("sparse transition state is rejected",prepare(reopenedDense,nextDense,state=>{state.items=Array(1);return {ok:true}}).reason==="transition_failed"&&JSON.stringify(reopenedDense)===savedDense);
 check("sparse result is rejected",prepare(reopenedDense,nextDense,()=>({ok:true,items:Array(1)})).reason==="transition_failed"&&JSON.stringify(reopenedDense)===savedDense);
 check("dense null result can commit",commit(reopenedDense,prepare(reopenedDense,nextDense,()=>({ok:true,items:[null]}))).ok&&reopenedDense.revision===2);
 return tests;
}

export {createStore,prepare,commit,acknowledge,consume,runFaultTests};
