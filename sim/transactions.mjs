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
 let id,tenant,kind,revision;
 try{
  if(!event||typeof event!=="object"||Array.isArray(event))return false;
  const fields=["id","tenant","kind","revision"].map(key=>Object.getOwnPropertyDescriptor(event,key));
  if(fields.some(d=>!d||!Object.hasOwn(d,"value")||!d.enumerable))return false;
  [id,tenant,kind,revision]=fields.map(d=>d.value);
 }catch{return false}
 if([id,tenant,kind].some(v=>typeof v!=="string"||!v)||!Number.isSafeInteger(revision)||revision<1)return false;
 const old=inbox.find(x=>x.id===id);
 if(old)return old.revision===revision&&old.tenant===tenant&&old.kind===kind;
 inbox.push({id,tenant,kind,revision});return true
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

 // A malformed primitive identity must never create or match a receipt.
 const valid={id:"typed",tenant:"t1",kind:"move",revision:1}, typed=[];
 const invalidEvents=[null,1,[],...["id","tenant","kind"].flatMap(key=>
  [undefined,null,"",0,1,true,{},["x"]].map(value=>({...valid,[key]:value}))),
  ...[0,-1,1.5,"1",NaN,Infinity,Number.MAX_SAFE_INTEGER+1].map(revision=>({...valid,revision}))];
 for(const [i,event] of invalidEvents.entries())
  check("malformed consumer identity before receipt "+i,!consume(typed,event)&&typed.length===0);
 check("valid consumer receipt",consume(typed,valid)&&typed.length===1);
 const snapshot=JSON.stringify(typed);
 for(const [i,event] of invalidEvents.entries())
  check("malformed consumer identity after receipt "+i,!consume(typed,event)&&JSON.stringify(typed)===snapshot);
 check("valid consumer duplicate",consume(typed,valid)&&JSON.stringify(typed)===snapshot);

 // Only own enumerable data fields are accepted; ordinary getters are not invoked.
 let getterCalls=0;
 for(const key of ["id","tenant","kind","revision"]){
  const getter={...valid};Object.defineProperty(getter,key,{enumerable:true,get(){getterCalls++;throw Error("getter")}});
  const hidden={...valid};Object.defineProperty(hidden,key,{enumerable:false});
  const inherited=Object.create({[key]:valid[key]});for(const k of Object.keys(valid))if(k!==key)inherited[k]=valid[k];
  for(const [i,event] of [getter,hidden,inherited].entries()){
   const empty=[];
   check("consumer own data before "+key+" "+i,!consume(empty,event)&&empty.length===0);
   check("consumer own data after "+key+" "+i,!consume(typed,event)&&JSON.stringify(typed)===snapshot);
  }
 }
 check("consumer never calls ordinary getter",getterCalls===0);
 const revoked=Proxy.revocable({...valid},{});revoked.revoke();
 check("consumer rejects revoked proxy",!consume(typed,revoked.proxy)&&JSON.stringify(typed)===snapshot);
 const nullProto=Object.assign(Object.create(null),{...valid,id:"null-proto"});
 check("consumer accepts own null-prototype data",consume(typed,nullProto)&&typed.length===2);
 check("consumer accepts frozen duplicate",consume(typed,Object.freeze({...valid}))&&typed.length===2);

 // Receipt strings are opaque, not normalized or used as object keys.
 const opaque=[];
 const identities=["__proto__","constructor","prototype","a\u0000b","\ud800","\u00e9","e\u0301","01","1"];
 for(const id of identities){
  const event={id,tenant:id,kind:id,revision:Number.MAX_SAFE_INTEGER};
  check("opaque identity accepted "+JSON.stringify(id),consume(opaque,event));
 }
 check("all opaque IDs distinct",opaque.length===identities.length);
 const restored=copy(opaque),before=JSON.stringify(restored);
 for(const id of identities){
  const event={id,tenant:id,kind:id,revision:Number.MAX_SAFE_INTEGER};
  check("opaque identity replay "+JSON.stringify(id),consume(restored,event)&&JSON.stringify(restored)===before);
  check("opaque tenant mismatch "+JSON.stringify(id),!consume(restored,{...event,tenant:id+"x"})&&JSON.stringify(restored)===before);
  check("opaque kind mismatch "+JSON.stringify(id),!consume(restored,{...event,kind:id+"x"})&&JSON.stringify(restored)===before);
  check("opaque revision mismatch "+JSON.stringify(id),!consume(restored,{...event,revision:Number.MAX_SAFE_INTEGER-1})&&JSON.stringify(restored)===before);
 }

 // Descriptor failures must not insert or match receipts, including late-field failures.
 for(const key of ["id","tenant","kind","revision"]){
  const trap=new Proxy({...valid},{getOwnPropertyDescriptor(target,k){
   if(k===key)throw Error("descriptor unavailable");
   return Reflect.getOwnPropertyDescriptor(target,k);
  }});
  const empty=[];
  check("descriptor refusal empty "+key,!consume(empty,trap)&&empty.length===0);
  check("descriptor refusal existing "+key,!consume(typed,trap)&&typed.length===2);
  check("descriptor refusal retry "+key,consume(typed,valid)&&typed.length===2);
 }
 return tests;
}

export {createStore,prepare,commit,acknowledge,consume,runFaultTests};
