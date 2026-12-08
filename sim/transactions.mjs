function createStore(initial){return {revision:0, state:JSON.parse(JSON.stringify(initial)), operations:[],outbox:[]}}

function copy(value){return JSON.parse(JSON.stringify(value))}

function canonical(v){
 if(v===null||typeof v==="string"||typeof v==="boolean")return JSON.stringify(v);
 if(typeof v==="number"&&Number.isFinite(v))return JSON.stringify(v);
 if(Array.isArray(v)){
  const parts=[];
  // A JSON array has dense own data indices only. Never call a caller's
  // map method or read inherited/accessor elements when defining identity.
  if(Object.getPrototypeOf(v)!==Array.prototype||Reflect.ownKeys(v).length!==v.length+1)throw Error("non_json_value");
  for(let i=0;i<v.length;i++){
   const d=Object.getOwnPropertyDescriptor(v,String(i));
   if(!d||!("value" in d))throw Error("non_json_value");
   parts.push(canonical(d.value));
  }
  return "["+parts.join(",")+"]";
 }
 if(v&&typeof v==="object"&&Object.getPrototypeOf(v)===Object.prototype){
  const fields=Object.getOwnPropertyDescriptors(v),keys=Reflect.ownKeys(fields);
  if(keys.some(k=>typeof k!=="string"||!fields[k].enumerable||!Object.hasOwn(fields[k],"value")))throw Error("non_json_value");
  return "{"+keys.sort().map(k=>JSON.stringify(k)+":"+canonical(fields[k].value)).join(",")+"}";
 }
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
 let invoked=0;
 const accessor={};Object.defineProperty(accessor,"x",{enumerable:true,get(){invoked++;return 1}});
 const hidden={};Object.defineProperty(hidden,"toJSON",{value(){invoked++;return {x:2}}});
 const symbolic={[Symbol("hidden")]:1};
 for(const [name,args] of [["accessor",accessor],["hidden toJSON",hidden],["symbol",symbolic]]){
  const before=copy(recovered);
  check(name+" rejected before transition",prepare(recovered,request("bad-record","test",args,recovered.revision),()=>{invoked++;return {ok:true}}).reason==="invalid_payload");
  check(name+" leaves state intact",JSON.stringify(recovered)===JSON.stringify(before)&&invoked===0);
 }
 check("accessor transition result rejected",prepare(recovered,request("bad-result","test",{},recovered.revision),()=>({ok:true,nested:accessor})).reason==="transition_failed"&&invoked===0);
 check("plain record remains valid",prepare(recovered,request("good-record","test",{x:1},recovered.revision),()=>({ok:true})).ok);
 const inbox=[],event=recovered.outbox[0];
 check("outbox survives restart",event.id==="move1"&&!event.delivered);
 check("consumer handles repeated delivery",consume(inbox,event)&&consume(inbox,event)&&inbox.length===1);
 check("conflicting duplicate event rejected",!consume(inbox,{...event,tenant:"t2"}));
 check("wrong revision ack blocked",!acknowledge(recovered,event.id,99));
 check("ack idempotent",acknowledge(recovered,event.id,event.revision)&&acknowledge(recovered,event.id,event.revision)&&recovered.outbox[0].delivered);
 const reversed=createStore({workspace:{active:true,owner:"n1",epoch:1}});
 const pm=prepare(reversed,request("m","move",{epoch:1,target:"n2",fenced:true},0),move),pf=prepare(reversed,request("f","freeze",{},0),freeze);
 check("freeze wins before move",commit(reversed,pf).ok&&!commit(reversed,pm).ok&&reversed.state.workspace.owner==="n1");

 // Dense arrays define identity; holes and decorated arrays are not JSON.
 const arrayStore=createStore({counter:0});
 const arrayRequest={id:"array-shape",tenant:"t1",actor:"operator",kind:"test",expectedRevision:0,args:[]};
 let arrayCalls=0, getterCalls=0;
 const arrayApply=state=>{arrayCalls++;state.counter++;return {ok:true}};
 const arrayPlan=prepare(arrayStore,arrayRequest,arrayApply);
 check("empty array operation commits",arrayPlan.ok&&commit(arrayStore,arrayPlan).ok);
 const savedArrayStore=copy(arrayStore);
 const inherited=Array(1);Object.setPrototypeOf(inherited,{0:7});
 const accessor=[0];Object.defineProperty(accessor,"0",{get(){getterCalls++;return 7}});
 const extra=[];extra.extra=1;
 const symbol=[];symbol[Symbol("extra")]=1;
 const customMap=[];customMap.map=()=>{getterCalls++;return []};
 const sparseExtra=Array(1);sparseExtra.extra=1;
 const decorated=[];Object.setPrototypeOf(decorated,Object.create(Array.prototype,{toJSON:{value(){getterCalls++;return [7]}}}));
 const malformed=[decorated,Array(1),Array(2),[Array(1)],inherited,accessor,extra,symbol,customMap,sparseExtra];
 for(const [i,args] of malformed.entries()){
  check("invalid array shape rejects historical replay "+i,prepare(arrayStore,{...arrayRequest,args},arrayApply).reason==="invalid_payload");
  check("invalid array shape rejects fresh request "+i,prepare(arrayStore,{...arrayRequest,id:"fresh-"+i,args,expectedRevision:1},arrayApply).reason==="invalid_payload");
 }
 check("array rejection leaves store and callbacks unchanged",JSON.stringify(arrayStore)===JSON.stringify(savedArrayStore)&&arrayCalls===1&&getterCalls===0);
 for(const [i,value] of malformed.entries()){
  check("invalid array transition state rejects "+i,prepare(arrayStore,{...arrayRequest,id:"state-"+i,expectedRevision:1},state=>{state.value=value;return {ok:true}}).reason==="transition_failed");
  check("invalid array transition result rejects "+i,prepare(arrayStore,{...arrayRequest,id:"result-"+i,expectedRevision:1},()=>({ok:true,value})).reason==="transition_failed");
 }
 check("invalid transition leaves store and getters unchanged",JSON.stringify(arrayStore)===JSON.stringify(savedArrayStore)&&getterCalls===0);
 check("dense frozen empty array still replays",prepare(arrayStore,{...arrayRequest,args:Object.freeze([])},arrayApply).replayed===true);
 const dense=Object.freeze([null,1,Object.freeze([2])]);
 check("dense frozen nested arrays still commit",commit(arrayStore,prepare(arrayStore,{...arrayRequest,id:"dense",args:dense,expectedRevision:1},arrayApply)).ok);
 return tests;
}

export {createStore,prepare,commit,acknowledge,consume,runFaultTests};
