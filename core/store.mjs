import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {isPromise,isProxy} from 'node:util/types';
import {deliverySql,reserveDelivery,finishDelivery,isDeliveryId,isStoredIdentity} from './delivery.mjs';

// A transaction must never await a trusted handler. Observe rejected native
// promises so accidental async handlers cannot also terminate the process.
function asynchronous(value){
 if(!isPromise(value))return false;
 Promise.prototype.then.call(value,undefined,()=>{});
 return true;
}

function canonical(v){
 if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return JSON.stringify(v);
 // Reject proxies before inspecting shape, including revoked array proxies.
 if(isProxy(v))throw Error('invalid_json');
 if(Array.isArray(v)){
  // JSON arrays must have an own data value at every index. Never call map
  // on caller-owned arrays; it can skip holes or be overridden.
  const length=v.length,items=[];
  for(let i=0;i<length;i++){
   const entry=Object.getOwnPropertyDescriptor(v,String(i));
   if(!entry||!Object.hasOwn(entry,'value'))throw Error('invalid_json');
   items.push(canonical(entry.value));
  }
  return '['+items.join(',')+']';
 }
 if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype){
  const fields=Reflect.ownKeys(v);
  const descriptors=Object.getOwnPropertyDescriptors(v);
  if(fields.some(k=>typeof k!=='string'||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],'value')))throw Error('invalid_json');
  return '{'+fields.sort().map(k=>JSON.stringify(k)+':'+canonical(descriptors[k].value)).join(',')+'}';
 }
 throw Error('invalid_json');
}
const TABLES = new Map([
 ['control_state', `CREATE TABLE control_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0), payload TEXT NOT NULL)`],
 ['operations', `CREATE TABLE operations (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE)`],
 ['outbox', `CREATE TABLE outbox (id TEXT PRIMARY KEY REFERENCES operations(id), tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))`],
]);

const APPLICATION_ID = 0x454d4347; // EMCG
const SCHEMA_VERSION = 2;
const CURRENT_TABLES = new Map([...TABLES,['delivery_receipts',deliverySql]]);
const sqlShape = sql => sql?.replace(/\s+/g,' ').trim();
function exactSchema(rows,tables){
 return rows.length===tables.size && rows.every(row =>
  row.type==='table' && tables.has(row.name) && sqlShape(row.sql)===sqlShape(tables.get(row.name)));
}
// Validate durable cross-table invariants before accepting or migrating a store.
// Historical delivered events need not have a receipt, but a present receipt
// must agree with the delivered flag. Never repair ambiguous effects implicitly.
function checkDurableState(db,version){
 if(db.prepare('PRAGMA foreign_key_check').get())
  throw Error(version===SCHEMA_VERSION?'invalid_durable_references':'invalid_legacy_references');
 if(db.prepare(`SELECT 1 FROM operations AS op LEFT JOIN outbox AS ob ON ob.id=op.id
  WHERE ob.id IS NULL OR op.tenant<>ob.tenant OR op.kind<>ob.kind OR op.revision<>ob.revision
  LIMIT 1`).get()||db.prepare(`SELECT 1 FROM outbox AS ob LEFT JOIN operations AS op ON op.id=ob.id
  WHERE op.id IS NULL LIMIT 1`).get())throw Error('invalid_outbox_identity');
 // Replay must decode a successful transition using the same JSON parser as
 // execute(). SQL checks raw NUL before the Node SQLite binding can truncate it.
 // Iterate rather than materializing the entire journal or imposing SQLite
 // JSON's nesting limit on otherwise valid JavaScript JSON.
 if(db.prepare("SELECT 1 FROM operations WHERE typeof(result)<>'text' OR instr(result,char(0))>0 LIMIT 1").get())
  throw Error('invalid_operation_result');
 for(const {result} of db.prepare('SELECT result FROM operations').iterate()){
  let decoded;
  try{decoded=JSON.parse(result)}catch{throw Error('invalid_operation_result')}
  if(!decoded||typeof decoded!=='object'||Array.isArray(decoded)||!Object.hasOwn(decoded,'ok')||decoded.ok!==true)
   throw Error('invalid_operation_result');
 }
 if(version===SCHEMA_VERSION&&db.prepare(`SELECT 1 FROM delivery_receipts AS dr
  JOIN outbox AS ob ON ob.id=dr.id
  WHERE (ob.delivered=0 AND dr.receipt_digest IS NOT NULL)
     OR (ob.delivered=1 AND dr.receipt_digest IS NULL)
  LIMIT 1`).get())throw Error('invalid_delivery_receipt_state');
}
function openSchema(db,initial){
 // One writer owns the check and the migration. No DDL, journal mode change, or
 // version stamp occurs before we know this is an empty or recognized database.
 db.exec('BEGIN IMMEDIATE');
 try{
  const version=db.prepare('PRAGMA user_version').get().user_version;
  const app=db.prepare('PRAGMA application_id').get().application_id;
  if(app!==0&&app!==APPLICATION_ID)throw Error('foreign_database');
  if(version!==0&&version!==1&&version!==SCHEMA_VERSION)throw Error('unsupported_schema_version');
  if((version===0&&app!==0)||(version!==0&&app!==APPLICATION_ID))
   throw Error('invalid_schema_identity');
  const rows=db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  if(version===0&&rows.length===0){
   if(initial===undefined)throw Error('initial_state_required');
   const payload=canonical(initial);
   for(const ddl of TABLES.values())db.exec(ddl);
   db.prepare('INSERT INTO control_state VALUES(1,0,?)').run(payload);
  }else{
   if(!exactSchema(rows,version===SCHEMA_VERSION?CURRENT_TABLES:TABLES))throw Error('unexpected_schema');
   const state=db.prepare('SELECT id,revision,payload FROM control_state WHERE id=1').get();
   if(!state||!Number.isSafeInteger(state.revision)||state.revision<0)throw Error('invalid_control_state');
   try{JSON.parse(state.payload)}catch{throw Error('invalid_control_state')}
   checkDurableState(db,version);
  }
  if(version!==SCHEMA_VERSION){
   db.exec(deliverySql);
   db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION}`);
  }
  db.exec('COMMIT');
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
}

export class ControlStore {
 #db; #authorize; #transition; #verifyReceipt;
 constructor(path,{initial,authorize,transition,verifyReceipt}){
  if(typeof authorize!=='function'||typeof transition!=='function')throw Error('trusted_handlers_required');
  this.#authorize=authorize;this.#transition=transition;this.#verifyReceipt=verifyReceipt;
  this.#db=new DatabaseSync(path);
  try{
   this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
   openSchema(this.#db,initial);
   const mode=this.#db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
   if(mode!=='wal')throw Error('wal_required');
  }catch(e){this.#db.close();throw e}
 }
 // Internal trusted operator view only. Never expose this raw snapshot to tenants.
 snapshot(){const row=this.#db.prepare('SELECT revision,payload FROM control_state WHERE id=1').get();return {revision:row.revision,state:JSON.parse(row.payload)}}
 execute(subject,req,{faultHook}={}){
  const deny=reason=>({ok:false,reason});
  // Capture the trusted host's JSON principal once. Policy and transition get
  // independent copies; durable attribution must never reread caller fields.
  let subjectJson,identity;
  try{
   subjectJson=canonical(subject);
   identity=JSON.parse(subjectJson);
   if(!identity||Array.isArray(identity)||!isStoredIdentity(identity.id)||!isDeliveryId(identity.tenant))return deny('invalid');
  }catch{return deny('invalid')}
  let command;
  try{
   const {id,kind,expectedRevision}=req??{};
   if(!isDeliveryId(id)||!isDeliveryId(kind)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)return deny('invalid');
   command={id,kind,expectedRevision};
  }catch{return deny('invalid')}
  let fingerprint,argsJson;
  try{
   argsJson=canonical(req.args);
   fingerprint=createHash('sha256').update(canonical({actor:identity.id,tenant:identity.tenant,kind:command.kind,args:JSON.parse(argsJson)})).digest('hex');
  }catch{return deny('invalid_payload')}
  this.#db.exec('BEGIN IMMEDIATE');
  let committed=false;
  try{
   const snap=this.snapshot();
   // This function is a trusted internal policy hook, not client-supplied evidence.
   const authorized=this.#authorize(JSON.parse(subjectJson),{...command,args:JSON.parse(argsJson)},structuredClone(snap.state));
   if(asynchronous(authorized)||authorized!==true){this.#db.exec('ROLLBACK');return deny('authorization')}
   const prior=this.#db.prepare('SELECT fingerprint,result,revision FROM operations WHERE id=?').get(command.id);
   if(prior){this.#db.exec('ROLLBACK');return prior.fingerprint===fingerprint?{ok:true,replayed:true,result:JSON.parse(prior.result),revision:prior.revision}:deny('id_conflict')}
   if(snap.revision!==command.expectedRevision){this.#db.exec('ROLLBACK');return deny('revision_conflict')}
   const result=this.#transition(snap.state,command.kind,JSON.parse(argsJson),JSON.parse(subjectJson));
   if(asynchronous(result)||result?.ok!==true){this.#db.exec('ROLLBACK');return deny('transition_rejected')}
   const revision=snap.revision+1;
   if(!Number.isSafeInteger(revision))throw Error('revision_overflow');
   const updated=this.#db.prepare('UPDATE control_state SET revision=?,payload=? WHERE id=1 AND revision=?').run(revision,canonical(snap.state),snap.revision);
   if(updated.changes!==1)throw Error('revision_conflict');
   this.#db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(command.id,identity.tenant,identity.id,command.kind,fingerprint,canonical(result),revision);
   this.#db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(command.id,identity.tenant,command.kind,revision);
   faultHook?.('before_commit');
   this.#db.exec('COMMIT');committed=true;
   faultHook?.('after_commit');
   return {ok:true,result,revision};
  }catch(e){if(!committed){try{this.#db.exec('ROLLBACK')}catch{}}throw e}
 }
 pending(){return this.#db.prepare('SELECT id,tenant,kind,revision FROM outbox WHERE delivered=0 ORDER BY revision').all()}
 // Reserved for a trusted control-plane consumer; never expose to tenants.
 reserveDelivery(event,consumer){return reserveDelivery(this.#db,this.#verifyReceipt,event,consumer)}
 finishDelivery(event,consumer,digest){return finishDelivery(this.#db,this.#verifyReceipt,event,consumer,digest)}
 close(){this.#db.close()}
}
) IS NOT 'object' OR json_type(result,'$.ok') IS NOT 'true'
    OR (SELECT COUNT(*) FROM json_each(result) WHERE key='ok')<>1
  END LIMIT 1`).get())throw Error('invalid_operation_result');
 if(version===SCHEMA_VERSION&&db.prepare(`SELECT 1 FROM delivery_receipts AS dr
  JOIN outbox AS ob ON ob.id=dr.id
  WHERE (ob.delivered=0 AND dr.receipt_digest IS NOT NULL)
     OR (ob.delivered=1 AND dr.receipt_digest IS NULL)
  LIMIT 1`).get())throw Error('invalid_delivery_receipt_state');
}
function openSchema(db,initial){
 // One writer owns the check and the migration. No DDL, journal mode change, or
 // version stamp occurs before we know this is an empty or recognized database.
 db.exec('BEGIN IMMEDIATE');
 try{
  const version=db.prepare('PRAGMA user_version').get().user_version;
  const app=db.prepare('PRAGMA application_id').get().application_id;
  if(app!==0&&app!==APPLICATION_ID)throw Error('foreign_database');
  if(version!==0&&version!==1&&version!==SCHEMA_VERSION)throw Error('unsupported_schema_version');
  if((version===0&&app!==0)||(version!==0&&app!==APPLICATION_ID))
   throw Error('invalid_schema_identity');
  const rows=db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  if(version===0&&rows.length===0){
   if(initial===undefined)throw Error('initial_state_required');
   const payload=canonical(initial);
   for(const ddl of TABLES.values())db.exec(ddl);
   db.prepare('INSERT INTO control_state VALUES(1,0,?)').run(payload);
  }else{
   if(!exactSchema(rows,version===SCHEMA_VERSION?CURRENT_TABLES:TABLES))throw Error('unexpected_schema');
   const state=db.prepare('SELECT id,revision,payload FROM control_state WHERE id=1').get();
   if(!state||!Number.isSafeInteger(state.revision)||state.revision<0)throw Error('invalid_control_state');
   try{JSON.parse(state.payload)}catch{throw Error('invalid_control_state')}
   checkDurableState(db,version);
  }
  if(version!==SCHEMA_VERSION){
   db.exec(deliverySql);
   db.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION}`);
  }
  db.exec('COMMIT');
 }catch(e){try{db.exec('ROLLBACK')}catch{}throw e}
}

export class ControlStore {
 #db; #authorize; #transition; #verifyReceipt;
 constructor(path,{initial,authorize,transition,verifyReceipt}){
  if(typeof authorize!=='function'||typeof transition!=='function')throw Error('trusted_handlers_required');
  this.#authorize=authorize;this.#transition=transition;this.#verifyReceipt=verifyReceipt;
  this.#db=new DatabaseSync(path);
  try{
   this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
   openSchema(this.#db,initial);
   const mode=this.#db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
   if(mode!=='wal')throw Error('wal_required');
  }catch(e){this.#db.close();throw e}
 }
 // Internal trusted operator view only. Never expose this raw snapshot to tenants.
 snapshot(){const row=this.#db.prepare('SELECT revision,payload FROM control_state WHERE id=1').get();return {revision:row.revision,state:JSON.parse(row.payload)}}
 execute(subject,req,{faultHook}={}){
  const deny=reason=>({ok:false,reason});
  // Capture the trusted host's JSON principal once. Policy and transition get
  // independent copies; durable attribution must never reread caller fields.
  let subjectJson,identity;
  try{
   subjectJson=canonical(subject);
   identity=JSON.parse(subjectJson);
   if(!identity||Array.isArray(identity)||!isStoredIdentity(identity.id)||!isDeliveryId(identity.tenant))return deny('invalid');
  }catch{return deny('invalid')}
  let command;
  try{
   const {id,kind,expectedRevision}=req??{};
   if(!isDeliveryId(id)||!isDeliveryId(kind)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)return deny('invalid');
   command={id,kind,expectedRevision};
  }catch{return deny('invalid')}
  let fingerprint,argsJson;
  try{
   argsJson=canonical(req.args);
   fingerprint=createHash('sha256').update(canonical({actor:identity.id,tenant:identity.tenant,kind:command.kind,args:JSON.parse(argsJson)})).digest('hex');
  }catch{return deny('invalid_payload')}
  this.#db.exec('BEGIN IMMEDIATE');
  let committed=false;
  try{
   const snap=this.snapshot();
   // This function is a trusted internal policy hook, not client-supplied evidence.
   const authorized=this.#authorize(JSON.parse(subjectJson),{...command,args:JSON.parse(argsJson)},structuredClone(snap.state));
   if(asynchronous(authorized)||authorized!==true){this.#db.exec('ROLLBACK');return deny('authorization')}
   const prior=this.#db.prepare('SELECT fingerprint,result,revision FROM operations WHERE id=?').get(command.id);
   if(prior){this.#db.exec('ROLLBACK');return prior.fingerprint===fingerprint?{ok:true,replayed:true,result:JSON.parse(prior.result),revision:prior.revision}:deny('id_conflict')}
   if(snap.revision!==command.expectedRevision){this.#db.exec('ROLLBACK');return deny('revision_conflict')}
   const result=this.#transition(snap.state,command.kind,JSON.parse(argsJson),JSON.parse(subjectJson));
   if(asynchronous(result)||result?.ok!==true){this.#db.exec('ROLLBACK');return deny('transition_rejected')}
   const revision=snap.revision+1;
   if(!Number.isSafeInteger(revision))throw Error('revision_overflow');
   const updated=this.#db.prepare('UPDATE control_state SET revision=?,payload=? WHERE id=1 AND revision=?').run(revision,canonical(snap.state),snap.revision);
   if(updated.changes!==1)throw Error('revision_conflict');
   this.#db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(command.id,identity.tenant,identity.id,command.kind,fingerprint,canonical(result),revision);
   this.#db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(command.id,identity.tenant,command.kind,revision);
   faultHook?.('before_commit');
   this.#db.exec('COMMIT');committed=true;
   faultHook?.('after_commit');
   return {ok:true,result,revision};
  }catch(e){if(!committed){try{this.#db.exec('ROLLBACK')}catch{}}throw e}
 }
 pending(){return this.#db.prepare('SELECT id,tenant,kind,revision FROM outbox WHERE delivered=0 ORDER BY revision').all()}
 // Reserved for a trusted control-plane consumer; never expose to tenants.
 reserveDelivery(event,consumer){return reserveDelivery(this.#db,this.#verifyReceipt,event,consumer)}
 finishDelivery(event,consumer,digest){return finishDelivery(this.#db,this.#verifyReceipt,event,consumer,digest)}
 close(){this.#db.close()}
}
