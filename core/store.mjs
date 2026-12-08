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

// Read the command envelope without invoking caller accessors.
function ownData(record,key){
 const field=Object.getOwnPropertyDescriptor(record,key);
 if(!field||!Object.hasOwn(field,'value'))throw Error('invalid_request');
 return field.value;
}
function canonical(v){
 const active=new Set(),frames=[],parts=[];
 let value=v;
 // Explicit frames avoid the JS call-stack limit while retaining ancestor-only
 // cycle detection and the original canonical byte ordering.
 for(;;){
  if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))parts.push(JSON.stringify(value));
  else{
   if(isProxy(value)||!value||typeof value!=='object'||active.has(value))throw Error('invalid_json');
   if(Array.isArray(value)){
    if(Reflect.ownKeys(value).length!==value.length+1)throw Error('invalid_json');
    frames.push({value,length:value.length,index:0,keys:null});parts.push('[');
   }else{
    if(Object.getPrototypeOf(value)!==Object.prototype)throw Error('invalid_json');
    const keys=Reflect.ownKeys(value),descriptors=Object.getOwnPropertyDescriptors(value);
    if(keys.some(k=>typeof k!=='string'||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],'value')))throw Error('invalid_json');
    keys.sort();frames.push({value,length:keys.length,index:0,keys,descriptors});parts.push('{');
   }
   active.add(value);
  }
  while(frames.length){
   const frame=frames[frames.length-1];
   if(frame.index===frame.length){
    parts.push(frame.keys===null?']':'}');active.delete(frame.value);frames.pop();continue;
   }
   if(frame.index)parts.push(',');
   const key=frame.keys===null?String(frame.index):frame.keys[frame.index];
   const entry=frame.keys===null?Object.getOwnPropertyDescriptor(frame.value,key):frame.descriptors[key];
   if(!entry||!Object.hasOwn(entry,'value'))throw Error('invalid_json');
   if(frame.keys!==null)parts.push(JSON.stringify(key),':');
   frame.index++;value=entry.value;break;
  }
  if(!frames.length)return parts.join('');
 }
}
// JSON.parse accepts exponent overflow as +/-Infinity, which the canonical
// writer rejects. Refuse those persisted values before accepting a database.
function parseDurableJson(text){
 const decoded=JSON.parse(text);
 // A reviver recursively visits every value and can overflow the JS call
 // stack even for finite JSON that the writer successfully serialized.
 const pending=[decoded];
 while(pending.length){
  const value=pending.pop();
  if(typeof value==='number'&&!Number.isFinite(value))throw Error('invalid_json');
  if(value!==null&&typeof value==='object'){
   for(const child of Object.values(value))pending.push(child);
  }
 }
 return decoded;
}
// A successful transition must be an ordinary JSON record with its own ok
// flag. Inspect descriptors before reading any caller-controlled property.
function successfulResultJson(result){
 if(isProxy(result))throw Error('invalid_json');
 if(!result||typeof result!=='object'||Array.isArray(result)||Object.getPrototypeOf(result)!==Object.prototype)return null;
 const ok=Object.getOwnPropertyDescriptor(result,'ok');
 if(!ok)return null;
 if(!Object.hasOwn(ok,'value'))throw Error('invalid_json');
 if(ok.value!==true)return null;
 return canonical(result);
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
function checkDurableState(db,version,revision,decoder){
 if(db.prepare('PRAGMA foreign_key_check').get())
  throw Error(version===SCHEMA_VERSION?'invalid_durable_references':'invalid_legacy_references');
 if(db.prepare(`SELECT 1 FROM operations AS op LEFT JOIN outbox AS ob ON ob.id=op.id
  WHERE ob.id IS NULL OR op.tenant<>ob.tenant OR op.kind<>ob.kind OR op.revision<>ob.revision
  LIMIT 1`).get()||db.prepare(`SELECT 1 FROM outbox AS ob LEFT JOIN operations AS op ON op.id=ob.id
  WHERE op.id IS NULL LIMIT 1`).get())throw Error('invalid_outbox_identity');
 // The journal is append-only: each successful command consumes exactly one
 // integer revision, starting at one. UNIQUE plus count and bounds proves
 // continuity without materializing the history or trusting the maximum alone.
 if(db.prepare('SELECT COUNT(*) FROM operations HAVING COUNT(*)<>?').get(revision)||
  db.prepare("SELECT 1 FROM operations WHERE typeof(revision)<>'integer' OR revision<1 OR revision>? LIMIT 1").get(revision))
  throw Error('invalid_journal_revision');
 // Matching journal/outbox identities can both be malformed. Validate the
 // stored types and raw NUL before SQLite converts TEXT to JS, then use the
 // producer's exact UTF-16 bounds (actor IDs have no delivery length cap).
 if(db.prepare(`SELECT 1 FROM operations WHERE
  typeof(id)<>'text' OR instr(id,char(0))>0 OR
  typeof(tenant)<>'text' OR instr(tenant,char(0))>0 OR
  typeof(kind)<>'text' OR instr(kind,char(0))>0 OR
  typeof(actor)<>'text' OR instr(actor,char(0))>0 LIMIT 1`).get())throw Error('invalid_operation_identity');
 for(const row of db.prepare('SELECT CAST(id AS BLOB) AS id, CAST(tenant AS BLOB) AS tenant, CAST(kind AS BLOB) AS kind, CAST(actor AS BLOB) AS actor FROM operations').iterate()){
  try{
   if(!isDeliveryId(decoder.decode(row.id))||!isDeliveryId(decoder.decode(row.tenant))||
    !isDeliveryId(decoder.decode(row.kind))||!isStoredIdentity(decoder.decode(row.actor)))throw Error('invalid_identity');
  }catch{throw Error('invalid_operation_identity')}
 }
 // Reject invalid persisted replay results before migration or WAL setup.
 // SQL detects raw NUL before the SQLite binding can truncate the string.
 if(db.prepare("SELECT 1 FROM operations WHERE typeof(result)<>'text' OR instr(result,char(0))>0 LIMIT 1").get())
  throw Error('invalid_operation_result');
 for(const {result} of db.prepare('SELECT CAST(result AS BLOB) AS result FROM operations').iterate()){
  let decoded;
  try{decoded=parseDurableJson(decoder.decode(result))}catch{throw Error('invalid_operation_result')}
  if(!decoded||typeof decoded!=='object'||Array.isArray(decoded)||!Object.hasOwn(decoded,'ok')||decoded.ok!==true)
   throw Error('invalid_operation_result');
 }
 // SQLite length/GLOB may ignore text after a raw NUL, and the CHECK
 // can admit BLOBs. Refuse malformed stored digests before any JS read.
 // CHECK constraints may have been bypassed by an offline writer. A flag
 // outside 0/1 can disappear from pending() without being delivered.
 if(db.prepare("SELECT 1 FROM outbox WHERE typeof(delivered)<>'integer' OR delivered NOT IN (0,1) LIMIT 1").get())
  throw Error('invalid_outbox_delivery_flag');
 if(version===SCHEMA_VERSION&&db.prepare(`SELECT 1 FROM delivery_receipts
  WHERE receipt_digest IS NOT NULL AND (typeof(receipt_digest)<>'text'
   OR instr(receipt_digest,char(0))>0 OR length(receipt_digest)<>64
   OR receipt_digest GLOB '*[^0-9a-f]*') LIMIT 1`).get())
  throw Error('invalid_delivery_receipt_digest');
 if(version===SCHEMA_VERSION&&db.prepare(`SELECT 1 FROM delivery_receipts AS dr
  JOIN outbox AS ob ON ob.id=dr.id
  WHERE (ob.delivered=0 AND dr.receipt_digest IS NOT NULL)
     OR (ob.delivered=1 AND dr.receipt_digest IS NULL)
  LIMIT 1`).get())throw Error('invalid_delivery_receipt_state');
 // Replay compares this value to a SHA-256 hex digest. A raw NUL suffix
 // can disappear at the SQLite-to-JS boundary and falsely match a request.
 if(db.prepare(`SELECT 1 FROM operations WHERE typeof(fingerprint)<>'text'
  OR instr(fingerprint,char(0))>0 OR length(fingerprint)<>64
  OR fingerprint GLOB '*[^0-9a-f]*' LIMIT 1`).get())throw Error('invalid_operation_fingerprint');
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
   // Check storage before converting SQLite TEXT to JS: embedded NUL can truncate
   // a malformed payload to valid JSON. Also refuse unexpected extra state rows.
   if(db.prepare("SELECT 1 FROM control_state WHERE id<>1 OR typeof(payload)<>'text' OR instr(payload,char(0))>0 LIMIT 1").get())
    throw Error('invalid_control_state');
   // Node SQLite may replace malformed encoded TEXT with U+FFFD on read.
   // Read original bytes using the database encoding, preserving real U+FFFD
   // and BOM characters, and reject malformed sequences before migration.
   const decoder=new TextDecoder(db.prepare('PRAGMA encoding').get().encoding,{fatal:true,ignoreBOM:true});
   const state=db.prepare('SELECT id,revision,CAST(payload AS BLOB) AS payload FROM control_state WHERE id=1').get();
   if(!state||!Number.isSafeInteger(state.revision)||state.revision<0)throw Error('invalid_control_state');
   try{parseDurableJson(decoder.decode(state.payload))}catch{throw Error('invalid_control_state')}
   checkDurableState(db,version,state.revision,decoder);
   if(version===SCHEMA_VERSION){
    // Refuse raw NUL and BLOB before the binding converts claimant identity.
    if(db.prepare("SELECT 1 FROM delivery_receipts WHERE typeof(consumer)<>'text' OR instr(consumer,char(0))>0 LIMIT 1").get())
     throw Error('invalid_delivery_receipt_consumer');
    // Match the writer's UTF-16 length bound, not SQLite's code-point count.
    for(const {consumer} of db.prepare('SELECT CAST(consumer AS BLOB) AS consumer FROM delivery_receipts').iterate()){
     try{if(!isDeliveryId(decoder.decode(consumer)))throw Error('invalid_identity')}
     catch{throw Error('invalid_delivery_receipt_consumer')}
    }
   }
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
   if(!req||typeof req!=='object'||isProxy(req)||Object.getPrototypeOf(req)!==Object.prototype)return deny('invalid');
   const id=ownData(req,'id'),kind=ownData(req,'kind'),expectedRevision=ownData(req,'expectedRevision');
   if(!isDeliveryId(id)||!isDeliveryId(kind)||!Number.isSafeInteger(expectedRevision)||expectedRevision<0)return deny('invalid');
   command={id,kind,expectedRevision};
  }catch{return deny('invalid')}
  let fingerprint,argsJson;
  try{
   argsJson=canonical(ownData(req,'args'));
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
   if(asynchronous(result)){this.#db.exec('ROLLBACK');return deny('transition_rejected')}
   const resultJson=successfulResultJson(result);
   if(resultJson===null){this.#db.exec('ROLLBACK');return deny('transition_rejected')}
   const durableResult=JSON.parse(resultJson);
   const revision=snap.revision+1;
   if(!Number.isSafeInteger(revision))throw Error('revision_overflow');
   const updated=this.#db.prepare('UPDATE control_state SET revision=?,payload=? WHERE id=1 AND revision=?').run(revision,canonical(snap.state),snap.revision);
   if(updated.changes!==1)throw Error('revision_conflict');
   this.#db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(command.id,identity.tenant,identity.id,command.kind,fingerprint,resultJson,revision);
   this.#db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(command.id,identity.tenant,command.kind,revision);
   faultHook?.('before_commit');
   this.#db.exec('COMMIT');committed=true;
   faultHook?.('after_commit');
   return {ok:true,result:durableResult,revision};
  }catch(e){if(!committed){try{this.#db.exec('ROLLBACK')}catch{}}throw e}
 }
 pending(){return this.#db.prepare('SELECT id,tenant,kind,revision FROM outbox WHERE delivered=0 ORDER BY revision').all()}
 // Reserved for a trusted control-plane consumer; never expose to tenants.
 reserveDelivery(event,consumer){return reserveDelivery(this.#db,this.#verifyReceipt,event,consumer)}
 finishDelivery(event,consumer,digest){return finishDelivery(this.#db,this.#verifyReceipt,event,consumer,digest)}
 close(){this.#db.close()}
}
