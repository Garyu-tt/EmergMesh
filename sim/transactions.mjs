function createStore(initial){return {revision:0, state:JSON.parse(canonical(initial)), operations:[],outbox:[]}}

function copy(value){return JSON.parse(canonical(value,false))}

function canonical(v,sortKeys=true,ancestors=new Set()){
 if(v===null||typeof v==="string"||typeof v==="boolean")return JSON.stringify(v);
 if(typeof v==="number"&&Number.isFinite(v))return JSON.stringify(v);
 if(v===null||typeof v!=="object"||ancestors.has(v))throw Error("non_json_value");
 ancestors.add(v);
 try{
 if(Array.isArray(v)){
  const items=[];
  if(Reflect.ownKeys(v).length!==v.length+1)throw Error("non_json_value");
  for(let i=0;i<v.length;i++){
   const entry=Object.getOwnPropertyDescriptor(v,String(i));
   if(!entry||!entry.enumerable||!Object.hasOwn(entry,"value"))throw Error("non_json_value");
   items.push(canonical(entry.value,sortKeys,ancestors));
  }
  return "["+items.join(",")+"]";
 }
 if(v&&typeof v==="object"&&Object.getPrototypeOf(v)===Object.prototype){
  const keys=Reflect.ownKeys(v);
  if(keys.some(k=>typeof k!=="string"))throw Error("non_json_value");
  if(sortKeys)keys.sort();
  return "{"+keys.map(k=>{
   const entry=Object.getOwnPropertyDescriptor(v,k);
   if(!entry||!entry.enumerable||!Object.hasOwn(entry,"value"))throw Error("non_json_value");
   return JSON.stringify(k)+":"+canonical(entry.value,sortKeys,ancestors);
  }).join(",")+"}";
 }
 throw Error("non_json_value")
 }finally{ancestors.delete(v)}
}

// Plans returned by prepare are immutable in memory; serialized or forged plans are not authenticated.
function freezePlan(value){
 if(value!==null&&typeof value==="object"){
  for(const child of Object.values(value))freezePlan(child);
  Object.freeze(value);
 }
 return value;
}

function prepare(store,req,apply){
 // Snapshot the required own data fields once, without evaluating accessors.
 let fields;
 try{
  if(!req||typeof req!=="object"||Array.isArray(req))return {ok:false,reason:"invalid"};
  fields=Object.create(null);
  for(const key of ["id","tenant","actor","kind","expectedRevision","args"]){
   const entry=Object.getOwnPropertyDescriptor(req,key);
   if(!entry||!entry.enumerable||!Object.hasOwn(entry,"value"))return {ok:false,reason:key==="args"?"invalid_payload":"invalid"};
   fields[key]=entry.value;
  }
 }catch{return {ok:false,reason:"invalid"}}
 const {id,tenant,actor,kind,expectedRevision}=fields;
 if(typeof id!=="string"||!id||typeof tenant!=="string"||!tenant||typeof actor!=="string"||!actor||typeof kind!=="string"||!kind||!Number.isSafeInteger(expectedRevision))return {ok:false,reason:"invalid"};
 let fingerprint,args;try{const encoded=canonical({tenant,actor,kind,args:fields.args});fingerprint=encoded;args=JSON.parse(encoded).args}catch{return {ok:false,reason:"invalid_payload"}}
 const prior=store.operations.find(x=>x.id===id);
 if(prior)return prior.fingerprint===fingerprint?{ok:true,replayed:true,result:copy(prior.result)}:{ok:false,reason:"id_conflict"};
 if(expectedRevision!==store.revision)return {ok:false,reason:"revision_conflict"};
 const baseRevision=store.revision;
 const state=copy(store.state);let output,detachedState;
 try{output=apply(state,args);if(!output)return {ok:false,reason:"rejected"};const status=Object.getOwnPropertyDescriptor(output,"ok");if(!status||!Object.hasOwn(status,"value")||status.value!==true)return {ok:false,reason:"rejected"};output=JSON.parse(canonical(output));detachedState=JSON.parse(canonical(state))}catch{return {ok:false,reason:"transition_failed"}}
 return freezePlan({ok:true,baseRevision,id,fingerprint,tenant,kind,state:detachedState,result:output})
}

function commit(store,p,fault="none"){
 if(!p?.ok||p.replayed)return {ok:false,reason:"invalid_plan"};
 const prior=store.operations.find(x=>x.id===p.id);
 if(prior)return prior.fingerprint===p.fingerprint?{ok:true,replayed:true,result:copy(prior.result)}:{ok:false,reason:"id_conflict"};
 if(p.baseRevision!==store.revision)return {ok:false,reason:"revision_conflict"};
 if(fault==="before_commit")return {ok:false,reason:"crash_before_commit"};
 const revision=store.revision+1;
 if(!Number.isSafeInteger(revision))return {ok:false,reason:"revision_overflow"};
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
 // Bind receipt identity to the validated own data fields, never to getters.
 let fields;
 try{
  if(!event||typeof event!=="object"||Array.isArray(event))return false;
  fields=Object.create(null);
  for(const key of ["id","tenant","kind","revision"]){
   const entry=Object.getOwnPropertyDescriptor(event,key);
   if(!entry||!entry.enumerable||!Object.hasOwn(entry,"value"))return false;
   fields[key]=entry.value;
  }
 }catch{return false}
 const {id,tenant,kind,revision}=fields;
 if(typeof id!=="string"||!id||typeof tenant!=="string"||!tenant||typeof kind!=="string"||!kind||!Number.isSafeInteger(revision)||revision<=0)return false;
 const old=inbox.find(x=>x.id===id);
 if(old)return old.revision===revision&&old.tenant===tenant&&old.kind===kind;
 inbox.push({id,tenant,revision,kind});return true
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
 // Sparse arrays cannot alias dense JSON fingerprints; accessors must not run.
 const arrayStore=createStore({counter:0});
 const arrayReq=request("array","test",[],0);
 const transition=(state)=>{state.counter++;return {ok:true}};
 check("dense empty array commits",commit(arrayStore,prepare(arrayStore,arrayReq,transition)).ok);
 let reads=0;const accessor=[1];Object.defineProperty(accessor,"0",{get(){reads++;return 1}});
 for(const [name,args] of [["sparse",Array(1)],["interior hole",[1,,3]],["nested hole",{nested:Array(1)}],["accessor",accessor]]){
  check(name+" rejected before replay",prepare(arrayStore,{...arrayReq,args},transition).reason==="invalid_payload");
 }
 check("invalid arrays do not invoke getter or mutate state",reads===0&&arrayStore.revision===1&&arrayStore.state.counter===1&&arrayStore.operations.length===1&&arrayStore.outbox.length===1);
 check("dense empty array still replays",prepare(arrayStore,arrayReq,transition).replayed);
 const inbox=[],event=recovered.outbox[0];
 check("outbox survives restart",event.id==="move1"&&!event.delivered);
 check("consumer handles repeated delivery",consume(inbox,event)&&consume(inbox,event)&&inbox.length===1);
 check("conflicting duplicate event rejected",!consume(inbox,{...event,tenant:"t2"}));
 check("wrong revision ack blocked",!acknowledge(recovered,event.id,99));
 check("ack idempotent",acknowledge(recovered,event.id,event.revision)&&acknowledge(recovered,event.id,event.revision)&&recovered.outbox[0].delivered);
 const reversed=createStore({workspace:{active:true,owner:"n1",epoch:1}});
 const pm=prepare(reversed,request("m","move",{epoch:1,target:"n2",fenced:true},0),move),pf=prepare(reversed,request("f","freeze",{},0),freeze);
 check("freeze wins before move",commit(reversed,pf).ok&&!commit(reversed,pm).ok&&reversed.state.workspace.owner==="n1");
 // Consolidated regression from #503.
 {
 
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
 }

 // Consolidated regression from #504.
 {
 
  // Multiple pending entries: an acknowledgement is bound to both ID and revision.
  const delivery=createStore({counter:0});
  const bump=state=>({ok:true,count:++state.counter});
  const d1=request("delivery-1","test",{},0),d2=request("delivery-2","test",{},1);
  check("two commits create distinct pending entries",commit(delivery,prepare(delivery,d1,bump)).ok&&commit(delivery,prepare(delivery,d2,bump)).ok&&delivery.outbox.length===2&&delivery.outbox.every(e=>!e.delivered));
  const pending=copy(delivery);
  check("crossed ID and revision acknowledgements refuse",!acknowledge(delivery,d1.id,2)&&!acknowledge(delivery,d2.id,1)&&JSON.stringify(delivery)===JSON.stringify(pending));
  check("later acknowledgement does not acknowledge earlier entry",acknowledge(delivery,d2.id,2)&&!delivery.outbox[0].delivered&&delivery.outbox[1].delivered);
  const reopened=copy(delivery), beforeReplay=copy(reopened);
  check("historical replay preserves independently acknowledged entries",prepare(reopened,d1,()=>{throw Error("unexpected transition")}).replayed===true&&prepare(reopened,d2,()=>{throw Error("unexpected transition")}).replayed===true&&JSON.stringify(reopened)===JSON.stringify(beforeReplay));
  check("repeated later acknowledgement changes nothing",acknowledge(reopened,d2.id,2)&&JSON.stringify(reopened)===JSON.stringify(beforeReplay));
  check("earlier acknowledgement finishes without reordering",acknowledge(reopened,d1.id,1)&&reopened.outbox.every(e=>e.delivered)&&reopened.outbox.map(e=>e.id).join(",")==="delivery-1,delivery-2"&&reopened.revision===2&&reopened.state.counter===2&&JSON.stringify(reopened.operations)===JSON.stringify(beforeReplay.operations));
 }

 // Consolidated regression from #505.
 {
 
  // Prepared contenders can share an ID before either commits. The winning
  // operation identity takes precedence over stale-revision checks on retry.
  const race=createStore({counter:0});
  const increment=(state,args)=>({ok:true,count:state.counter+=args.delta});
  const a=request("shared","increment",{delta:1},0);
  const b=request("shared","increment",{delta:2},0);
  const pa=prepare(race,a,increment), pb=prepare(race,b,increment);
  const same=prepare(race,{...a},increment);
  check("same-ID contenders prepared against identical revision",pa.ok&&pb.ok&&same.ok&&race.revision===0);
  check("winning commit loses response",commit(race,pa,"after_commit").reason==="response_lost");
  const restored=copy(race), snapshot=copy(restored);
  check("competing prepared payload conflicts after lost response",commit(restored,pb).reason==="id_conflict"&&JSON.stringify(restored)===JSON.stringify(snapshot));
  const retry=commit(restored,same);
  check("identical prepared contender replays original result",retry.ok&&retry.replayed===true&&retry.result.count===1&&JSON.stringify(restored)===JSON.stringify(snapshot));
  retry.result.count=99;
  check("replayed result is detached from durable record",prepare(restored,a,()=>{throw Error("unexpected transition")}).result.count===1&&JSON.stringify(restored)===JSON.stringify(snapshot));
  check("conflicting request remains rejected after recovery",prepare(restored,b,increment).reason==="id_conflict"&&restored.operations.length===1&&restored.outbox.length===1);
 }

 // Consolidated regression from #506.
 {
 
  // A consumer must match the entire identity of a duplicate, not merely its ID.
  const receipts=[], first={id:"a",tenant:"t1",kind:"move",revision:1},
        second={id:"b",tenant:"t1",kind:"freeze",revision:2};
  check("consumer accepts distinct events out of order",consume(receipts,second)&&consume(receipts,first)&&receipts.length===2);
  const receiptSnapshot=JSON.stringify(receipts);
  for(const [field,value] of [["revision",2],["tenant","t2"],["kind","freeze"]]){
   check("consumer rejects duplicate changed "+field,!consume(receipts,{...first,[field]:value})&&JSON.stringify(receipts)===receiptSnapshot);
  }
  for(const revision of [NaN,Infinity,1.5,Number.MAX_SAFE_INTEGER+1]){
   check("consumer refuses invalid revision "+revision,!consume(receipts,{...first,id:"invalid",revision})&&JSON.stringify(receipts)===receiptSnapshot);
  }
  first.kind="changed";
  check("consumer keeps detached receipt identity",consume(receipts,{id:"a",tenant:"t1",kind:"move",revision:1})&&JSON.stringify(receipts)===receiptSnapshot);
  check("consumer accepts repeat of later event",consume(receipts,second)&&JSON.stringify(receipts)===receiptSnapshot);
  // Malformed first deliveries must not reserve a receipt or poison a later valid delivery.
  const invalidReceipt={id:"fresh",tenant:"t1",kind:"move",revision:3};
  for(const field of ["id","tenant","kind"]){
   for(const value of [undefined,null,"",0,1,true,{},[]]){
    check("consumer refuses "+field+" type "+String(value),!consume(receipts,{...invalidReceipt,[field]:value})&&JSON.stringify(receipts)===receiptSnapshot);
   }
  }
  for(const revision of [0,-1,Number.MIN_SAFE_INTEGER,"3"]){
   check("consumer refuses nonpositive or nonnumeric revision "+revision,!consume(receipts,{...invalidReceipt,revision})&&JSON.stringify(receipts)===receiptSnapshot);
  }
  check("valid first delivery still succeeds",consume(receipts,invalidReceipt)&&receipts.length===3&&Object.keys(invalidReceipt).every(k=>receipts[2][k]===invalidReceipt[k])&&consume(receipts,invalidReceipt)&&receipts.length===3);
 }

 // The transition consumes the same canonical JSON data that was fingerprinted.
 {
  const store=createStore({counter:0}), req=request("strict-record","test",{value:1},0);
  let getters=0,calls=0;
  const apply=(state,args)=>{calls++;state.counter+=args.value;return {ok:true,count:state.counter}};
  const accessor={};Object.defineProperty(accessor,"value",{enumerable:true,get(){getters++;return 1}});
  const hidden={value:1};Object.defineProperty(hidden,"toJSON",{value(){getters++;return {value:9}}});
  const symbol={value:1,[Symbol("extra")]:2};
  const array=[1];array.toJSON=()=>{getters++;return [9]};
  const extra=[1];extra.other=2;
  const malformed=[["record accessor",accessor],["nested accessor",{value:1,nested:accessor}],["hidden toJSON",hidden],["symbol field",symbol],["array toJSON",array],["array extra field",extra]];
  const empty=JSON.stringify(store);
  for(const [name,args] of malformed)check("fresh refuses "+name,prepare(store,{...req,args},apply).reason==="invalid_payload");
  check("fresh refusals do not execute getters or transition",getters===0&&calls===0&&JSON.stringify(store)===empty);
  check("valid canonical request commits",commit(store,prepare(store,req,apply)).ok&&store.state.counter===1);
  const snapshot=JSON.stringify(store);
  for(const [name,args] of malformed)check("replay refuses "+name,prepare(store,{...req,args},apply).reason==="invalid_payload");
  check("valid replay and refusal leave exact snapshot",prepare(store,req,apply).replayed&&getters===0&&calls===1&&JSON.stringify(store)===snapshot);
 }

 {
 // A transition may retain its working state; later mutation must not rewrite a prepared plan.
 const detached=createStore({nested:{count:0}});
 const detachReq=request("detach-state","test",{},0);
 let retained;
 const detachedPlan=prepare(detached,detachReq,state=>{retained=state;state.nested.count=1;return {ok:true,count:1}});
 check("prepared state initially valid",detachedPlan.ok&&detachedPlan.state.nested.count===1&&detached.state.nested.count===0);
 retained.nested.count=99;
 retained.extra=true;
 check("prepared state detached from transition working copy",detachedPlan.state.nested.count===1&&!Object.hasOwn(detachedPlan.state,"extra"));
 check("commit preserves prepared state and matching result",commit(detached,detachedPlan).ok&&detached.state.nested.count===1&&detached.operations[0].result.count===1);
 retained.nested.count=100;
 check("historical replay preserves detached state",prepare(detached,detachReq,()=>{throw Error("unexpected transition")}).result.count===1&&detached.state.nested.count===1);

 }
 {
 // A competing commit during a transition must not relabel a stale snapshot.
 const race=createStore({counter:0});
 const req=(id,revision)=>({id,tenant:"t1",actor:"operator",kind:"increment",args:{},expectedRevision:revision});
 const increment=(state)=>{state.counter++;return {ok:true,count:state.counter}};
 const stale=prepare(race,req("outer",0),state=>{
  const inner=prepare(race,req("inner",0),increment);
  if(!commit(race,inner).ok)throw Error("inner commit failed");
  return increment(state);
 });
 const committedRace=copy(race);
 check("nested competing commit advances exactly once",race.revision===1&&race.state.counter===1&&race.operations.length===1&&race.outbox.length===1);
 check("stale outer plan is refused",commit(race,stale).reason==="revision_conflict");
 check("stale outer plan does not overwrite competing commit",JSON.stringify(race)===JSON.stringify(committedRace));
 const retry=prepare(race,req("outer",1),increment);
 check("fresh retry applies once",commit(race,retry).ok&&race.revision===2&&race.state.counter===2&&race.operations.length===2&&race.outbox.length===2);
 check("fresh retry is historically replayable",prepare(race,req("outer",0),()=>{throw Error("unexpected transition")}).replayed===true);
 }

 {
  // A transition retaining the caller's request cannot relabel a prepared command.
  const store=createStore({counter:0});
  const req=request("identity-before-transition","increment",{delta:1},0);
  const original=copy(req);
  const plan=prepare(store,req,(state,args)=>{
   req.id="other-id";req.tenant="other-tenant";req.kind="other-kind";req.actor="other-actor";
   req.args.delta=99;req.expectedRevision=99;
   state.counter+=args.delta;return {ok:true,count:state.counter};
  });
  check("prepared identity is fixed before callback",plan.ok&&plan.id===original.id&&plan.tenant===original.tenant&&plan.kind===original.kind&&plan.baseRevision===0&&plan.fingerprint===canonical({tenant:original.tenant,actor:original.actor,kind:original.kind,args:original.args}));
  check("commit retains original operation and event identities",commit(store,plan).ok&&store.operations[0].id===original.id&&store.outbox[0].id===original.id&&store.outbox[0].tenant===original.tenant&&store.outbox[0].kind===original.kind&&store.state.counter===1);
  const snapshot=copy(store);
  check("original request replays without transition",prepare(store,original,()=>{throw Error("unexpected transition")}).replayed===true);
  check("mutated request does not alias original operation",prepare(store,req,()=>{throw Error("unexpected transition")}).reason==="revision_conflict"&&JSON.stringify(store)===JSON.stringify(snapshot));
 }
 {
  // The last safe revision can commit and replay; a fresh operation cannot wrap it.
  const store=createStore({counter:0});
  store.revision=Number.MAX_SAFE_INTEGER-1;
  const last=request("last-safe-revision","increment",{},store.revision);
  const bump=state=>({ok:true,count:++state.counter});
  const plan=prepare(store,last,bump);
  check("last safe revision commits",commit(store,plan).ok&&store.revision===Number.MAX_SAFE_INTEGER&&store.state.counter===1&&store.outbox[0].revision===store.revision);
  const snapshot=JSON.stringify(store);
  const fresh=request("exhausted-revision","increment",{},store.revision);
  const next=prepare(store,fresh,bump);
  check("revision overflow refuses commit",next.ok&&commit(store,next).reason==="revision_overflow");
  check("revision overflow leaves exact snapshot",JSON.stringify(store)===snapshot);
  const restored=copy(store);
  check("last safe revision replays after restart",prepare(restored,last,()=>{throw Error("unexpected transition")}).replayed===true&&commit(restored,plan).replayed===true&&JSON.stringify(restored)===snapshot);
  check("last safe revision remains deliverable",consume([],restored.outbox[0])&&acknowledge(restored,last.id,Number.MAX_SAFE_INTEGER));
 }

 {
  // A rejected transition must never execute an accessor on its result.
  const store=createStore({counter:0});
  const req=request("result-accessor","test",{},0);
  let reads=0;
  const snapshot=JSON.stringify(store);
  for(const enumerable of [true,false]){
   for(const throws of [true,false]){
    const result={};Object.defineProperty(result,"ok",{enumerable,get(){reads++;if(throws)throw Error("unexpected getter");return true}});
    const plan=prepare(store,req,state=>{state.counter++;return result});
    check("result getter refused without invocation "+enumerable+"/"+throws,!plan.ok&&reads===0&&JSON.stringify(store)===snapshot);
   }
  }
  const rejected=prepare(store,req,state=>{state.counter++;return {ok:false}});
  check("ordinary rejection preserves state",rejected.reason==="rejected"&&JSON.stringify(store)===snapshot);
  const plan=prepare(store,req,state=>({ok:true,count:++state.counter}));
  check("ordinary result commits after refusal",commit(store,plan).ok&&store.state.counter===1);
  check("ordinary result replays",prepare(store,req,()=>{throw Error("unexpected transition")}).replayed===true&&reads===0);
 }

 {
  // Reject non-data request envelopes on both new and replay paths.
  const store=createStore({counter:0}), req=request("own-envelope","test",{delta:1},0);
  let reads=0,calls=0;
  const bump=(state,args)=>{calls++;return {ok:true,count:state.counter+=args.delta}};
  function rejectMalformed(){
   const snapshot=JSON.stringify(store),oldCalls=calls;
   for(const key of ["id","tenant","actor","kind","expectedRevision","args"]){
    for(const mode of ["enumerable","hidden","throwing","inherited"]){
     const malformed={...req};
     const descriptor={enumerable:mode!=="hidden",get(){reads++;if(mode==="throwing")throw Error("unexpected getter");return req[key]}};
     if(mode==="inherited"){
      delete malformed[key];const proto={};Object.defineProperty(proto,key,descriptor);Object.setPrototypeOf(malformed,proto);
     }else Object.defineProperty(malformed,key,descriptor);
     const result=prepare(store,malformed,bump);
     check("request field refusal "+store.revision+"/"+key+"/"+mode,!result.ok&&reads===0&&calls===oldCalls&&JSON.stringify(store)===snapshot);
    }
   }
  }
  rejectMalformed();
  check("valid own envelope commits",commit(store,prepare(store,req,bump)).ok&&calls===1&&store.state.counter===1);
  rejectMalformed();
  check("valid own envelope still replays",prepare(store,req,bump).replayed===true&&calls===1&&reads===0&&store.operations.length===1&&store.outbox.length===1);
 }
 {
  // Malformed event envelopes may neither execute getters nor poison receipts.
  const receipts=[], event={id:"receipt-own",tenant:"t1",kind:"test",revision:1};
  let reads=0;
  function refuse(){
   const snapshot=JSON.stringify(receipts);
   for(const key of ["id","tenant","kind","revision"]){
    for(const mode of ["enumerable","hidden","throwing","inherited","missing","hidden-data"]){
     const bad={...event};
     const descriptor={enumerable:mode!=="hidden",get(){reads++;if(mode==="throwing")throw Error("unexpected getter");return event[key]}};
     if(mode==="missing")delete bad[key];
     else if(mode==="inherited"){delete bad[key];const proto={};Object.defineProperty(proto,key,descriptor);Object.setPrototypeOf(bad,proto)}
     else if(mode==="hidden-data")Object.defineProperty(bad,key,{enumerable:false,value:event[key]});
     else Object.defineProperty(bad,key,descriptor);
     check("consumer envelope refusal "+receipts.length+"/"+key+"/"+mode,!consume(receipts,bad)&&reads===0&&JSON.stringify(receipts)===snapshot);
    }
   }
  }
  refuse();
  check("valid own receipt accepted after malformed inputs",consume(receipts,event)&&receipts.length===1);
  refuse();
  check("valid own receipt replays after refusals",consume(receipts,event)&&receipts.length===1&&reads===0);
 }

 {
  // Preserve canonical values despite an inherited array serialization hook.
  const store=createStore({counter:0}),req=request("canonical-transition","test",{},0);
  let hooks=0;
  class HookArray extends Array {toJSON(){hooks++;return [99]}}
  const plan=prepare(store,req,state=>{
   state.items=new HookArray(1,2);return {ok:true,items:new HookArray(3,4)};
  });
  check("transition snapshot uses validated array contents",plan.ok&&JSON.stringify(plan.state.items)==="[1,2]"&&JSON.stringify(plan.result.items)==="[3,4]"&&hooks===0);
  check("canonical snapshot commits and replays",commit(store,plan).ok&&JSON.stringify(store.state.items)==="[1,2]"&&JSON.stringify(prepare(store,req,()=>{throw Error("unexpected transition")}).result.items)==="[3,4]"&&hooks===0);
 }

 {
 const malformed=[NaN,Infinity,-Infinity,undefined,{x:undefined},{x:NaN},{x:[Infinity]},new Date(0),{x:1n}];
 for(const [index,value] of malformed.entries()){
  let rejected=false;try{createStore(value)}catch{rejected=true}
  check('initial non-JSON rejected '+index,rejected);
 }
 const initial={z:[1,null,false],a:{x:'ok'}};const isolated=createStore(initial);initial.z[0]=99;initial.a.x='changed';
 check('initial canonical snapshot is isolated',isolated.state.z[0]===1&&isolated.state.a.x==='ok'&&isolated.revision===0&&!isolated.operations.length&&!isolated.outbox.length);

 }
 {
  // Prepared plans are detached immutable in-memory artifacts, not an authentication boundary.
  const store=createStore({nested:{items:[0]}});
  const req=request("immutable-plan","test",{},0);
  const plan=prepare(store,req,state=>{state.nested.items[0]=1;return {ok:true,nested:{count:1}}});
  check("prepared plan exists",plan.ok);
  check("plan identity cannot be reassigned",!Reflect.set(plan,"id","other")&&!Reflect.set(plan,"tenant","other")&&!Reflect.set(plan,"baseRevision",9));
  check("prepared state cannot be reassigned",!Reflect.set(plan.state.nested.items,"0",99)&&!Reflect.set(plan.state.nested,"items",[]));
  check("prepared result cannot be reassigned",!Reflect.set(plan.result.nested,"count",99)&&!Reflect.deleteProperty(plan.result,"ok"));
  check("plan cannot acquire new fields",!Reflect.set(plan,"extra",true));
  const done=commit(store,plan);
  check("immutable plan commits original identity and values",done.ok&&store.state.nested.items[0]===1&&store.operations[0].id===req.id&&done.result.nested.count===1);
  done.result.nested.count=8;
  check("returned result stays mutable and detached",done.result.nested.count===8&&prepare(store,req,()=>{throw Error("unexpected transition")}).result.nested.count===1);
  check("frozen plan still replays after recovery",commit(copy(store),plan).replayed===true);
 }


 {
  // JSON property names are opaque, including names inherited by ordinary objects.
  const keys=["__proto__","constructor","prototype","toString","","\u0000","\ud800","\udc00"];
  const record=Object.fromEntries(keys.map((key,i)=>[key,{value:i}]));
  const store=createStore({record});
  const req=request("opaque-json-keys","test",record,0);
  const owns=(obj)=>Object.getPrototypeOf(obj)===Object.prototype&&keys.every((key,i)=>Object.hasOwn(obj,key)&&obj[key].value===i);
  check("opaque keys survive initial snapshot as own data",owns(store.state.record));
  const plan=prepare(store,req,(state,args)=>{
   if(!owns(args)||!owns(state.record))throw Error("lost opaque data");
   state.record=args;return {ok:true,record:args};
  });
  check("opaque keys survive validated transition and freeze",plan.ok&&owns(plan.state.record)&&owns(plan.result.record)&&Object.isFrozen(plan.state.record.__proto__));
  const done=commit(store,plan);
  check("opaque keys survive commit and detached result",done.ok&&owns(store.state.record)&&owns(done.result.record)&&owns(store.operations[0].result.record));
  done.result.record.__proto__.value=99;
  const reopened=copy(store),snapshot=JSON.stringify(reopened);
  check("opaque keys survive recovery and reordered historical replay",owns(reopened.state.record)&&prepare(reopened,{...req,args:Object.fromEntries(Object.entries(record).reverse())},()=>{throw Error("unexpected transition")}).replayed===true);
  for(const key of keys){
   const changed={...record,[key]:{value:100}};
   check("opaque identity rejects changed key "+JSON.stringify(key),prepare(reopened,{...req,args:changed},()=>{throw Error("unexpected transition")}).reason==="id_conflict"&&JSON.stringify(reopened)===snapshot);
  }
  check("prototype remains intact and replay result detached",Object.getPrototypeOf(reopened.state.record)===Object.prototype&&owns(prepare(reopened,req,()=>{throw Error("unexpected transition")}).result.record)&&reopened.revision===1&&reopened.operations.length===1&&reopened.outbox.length===1);
 }

 {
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

 const invalidArray=Object.assign([], {id:"array-receipt",tenant:"t1",kind:"move",revision:1});
 check("array with named receipt fields rejected",!consume(opaque,invalidArray)&&opaque.length===identities.length);
 }
 {
  // Cycles are invalid, but repeated references on different paths are legal.
  const self={};self.self=self;
  const array=[];array.push(array);
  const mixed={items:[]};mixed.items.push({back:mixed});
  const cycles=[self,array,mixed];
  const store=createStore({counter:0}),req=request("cycle-boundary","test",{},0);
  let calls=0;
  const bump=state=>{calls++;return {ok:true,count:++state.counter}};
  function refuseArgs(){
   const before=JSON.stringify(store),prior=calls;
   for(const args of cycles){
    check("cyclic request refused at revision "+store.revision,prepare(store,{...req,args},bump).reason==="invalid_payload");
   }
   check("cyclic requests preserve committed state and callback count",calls===prior&&JSON.stringify(store)===before);
  }
  for(const value of cycles){
   let error;try{createStore(value)}catch(e){error=e}
   check("initial cycle explicitly refused without stack exhaustion",error?.constructor===Error&&error.message==="non_json_value");
  }
  refuseArgs();
  const before=JSON.stringify(store);
  for(const value of cycles){
   check("cyclic transition output refused",prepare(store,req,()=>({ok:true,value})).reason==="transition_failed");
   check("cyclic transition state refused",prepare(store,req,state=>{state.value=value;return {ok:true}}).reason==="transition_failed");
  }
  check("cyclic transition leaves no partial state",JSON.stringify(store)===before);
  check("valid retry after cycles commits",commit(store,prepare(store,req,bump)).ok&&calls===1);
  refuseArgs();
  check("historical replay after cycles bypasses transition",prepare(store,req,bump).replayed&&calls===1);
  const child={value:1},shared={left:child,right:child,list:[child,child]};
  const dagStore=createStore(shared),dagReq=request("shared-json","test",shared,0);
  const plan=prepare(dagStore,dagReq,(state,args)=>({ok:true,record:args}));
  check("shared acyclic JSON accepted and detached",plan.ok&&plan.result.record.left!==plan.result.record.right&&plan.result.record.list[0]!==plan.result.record.list[1]);
  check("shared acyclic initial state preserved",dagStore.state.left.value===1&&dagStore.state.right.value===1&&dagStore.state.left!==dagStore.state.right);
  check("shared acyclic plan commits",commit(dagStore,plan).ok);
  check("duplicated JSON replays equivalent shared reference",prepare(dagStore,{...dagReq,args:copy(shared)},()=>{throw Error("unexpected transition")}).replayed===true);
 }

 {
  // Even detached plain objects and arrays may inherit a serialization hook.
  for(const proto of [Object.prototype,Array.prototype]){
   const store=createStore({items:[1],counter:0});
   const req=request("copy-hook","test",{},0);
   let hooks=0,calls=0;
   const previous=Object.getOwnPropertyDescriptor(proto,"toJSON");
   try{
    Object.defineProperty(proto,"toJSON",{configurable:true,value(){hooks++;return null}});
    const plan=prepare(store,req,state=>{calls++;state.counter++;state.items.push(2);return {ok:true,items:[3,4]}});
    check("inherited copy hook does not alter preparation",plan.ok&&plan.state.counter===1&&plan.state.items.join(",")==="1,2"&&hooks===0);
    const done=commit(store,plan);
    check("inherited copy hook does not alter commit",done.ok&&store.revision===1&&store.state.items.join(",")==="1,2"&&done.result.items.join(",")==="3,4"&&hooks===0);
    done.result.items[0]=99;
    const replay=prepare(store,req,()=>{throw Error("unexpected transition")});
    check("inherited copy hook does not alter historical replay",replay.replayed&&replay.result.items.join(",")==="3,4"&&calls===1&&hooks===0);
    check("inherited copy hook does not alter competing plan replay",commit(store,plan).result.items.join(",")==="3,4"&&hooks===0&&store.operations.length===1&&store.outbox.length===1);
   }finally{
    if(previous)Object.defineProperty(proto,"toJSON",previous);else delete proto.toJSON;
   }
  }
 }

 // A JSON request envelope is a record, not an array carrying named properties.
 {
  const store=createStore({counter:0});
  const req={id:"record-envelope",tenant:"t1",actor:"operator",kind:"set",expectedRevision:0,args:{value:1}};
  let calls=0;
  const apply=(state,args)=>{calls++;state.counter=args.value;return {ok:true}};
  const malformed=[Object.assign([],req),Object.assign([0],req),Object.freeze(Object.assign([],req)),new Proxy(Object.assign([],req),{})];
  const before=JSON.stringify(store);
  for(const [i,entry] of malformed.entries())
   check("array envelope rejected before commit "+i,prepare(store,entry,apply).reason==="invalid"&&calls===0&&JSON.stringify(store)===before);
  check("ordinary record commits",commit(store,prepare(store,req,apply)).ok&&calls===1);
  const reopened=copy(store),snapshot=JSON.stringify(reopened);
  for(const [i,entry] of malformed.entries())
   check("array envelope rejected on replay "+i,prepare(reopened,entry,apply).reason==="invalid"&&calls===1&&JSON.stringify(reopened)===snapshot);
  check("ordinary record replays",prepare(reopened,req,apply).replayed===true&&calls===1&&JSON.stringify(reopened)===snapshot);
 }

 return tests;
}

export {createStore,prepare,commit,acknowledge,consume,runFaultTests};
