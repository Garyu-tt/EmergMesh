// Host-only single-consumer laboratory runner. Never bind this to a remote request.
const active = new WeakSet();
function matches(observation,event){
 return observation!==null && typeof observation==='object' &&
  observation.id===event.id && observation.tenant===event.tenant &&
  observation.kind===event.kind && observation.revision===event.revision;
}
export function runOutboxBatch(store,{reconcile,apply,limit=16}={}){
 if(typeof reconcile!=='function'||typeof apply!=='function')throw TypeError('trusted_receiver_required');
 if(active.has(store))throw Error('outbox_batch_running');
 active.add(store);
 let delivered=0;
 const blocked=reason=>({status:'blocked',reason,delivered});
 try{
  for(const row of store.pendingBatch(limit)){
   const event=Object.freeze({...row});
   let proof;
   try{
    proof=reconcile(event);
    if(!matches(proof,event))return blocked('unknown');
    if(proof.status==='not_applied'){
     // A return from apply is not proof. Read the durable receiver again.
     apply(event);
     proof=reconcile(event);
    }
    if(!matches(proof,event)||proof.status!=='applied')return blocked('unknown');
   }catch{return blocked('unknown')}
   if(!store.acknowledge(event.id,event.revision))return blocked('acknowledgement_conflict');
   delivered++;
  }
  return {status:'complete',delivered};
 }finally{active.delete(store)}
}
