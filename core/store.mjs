import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';

function canonical(v){
 if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return JSON.stringify(v);
 if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
 if(v&&Object.getPrototypeOf(v)===Object.prototype)return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
 throw Error('invalid_json');
}
export class ControlStore {
 #db; #authorize; #transition;
 constructor(path,{initial,authorize,transition}){
  if(typeof authorize!=='function'||typeof transition!=='function')throw Error('trusted_handlers_required');
  this.#authorize=authorize;this.#transition=transition;
  this.#db=new DatabaseSync(path);
  try{
   this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
   this.#db.exec(`CREATE TABLE IF NOT EXISTS control_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0), payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS operations (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY REFERENCES operations(id), tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1))); `);
   if(!this.#db.prepare('SELECT id FROM control_state WHERE id=1').get()){
    if(initial===undefined)throw Error('initial_state_required');
    this.#db.prepare('INSERT OR IGNORE INTO control_state VALUES(1,0,?)').run(canonical(initial));
   }
  }catch(e){this.#db.close();throw e}
 }
 // Internal trusted operator view only. Never expose this raw snapshot to tenants.
 snapshot(){const row=this.#db.prepare('SELECT revision,payload FROM control_state WHERE id=1').get();return {revision:row.revision,state:JSON.parse(row.payload)}}
 execute(subject,req,{faultHook}={}){
  const deny=reason=>({ok:false,reason});
  if(!subject||typeof subject.id!=='string'||!subject.id||typeof subject.tenant!=='string'||!subject.tenant||!req||typeof req.id!=='string'||!req.id||typeof req.kind!=='string'||!req.kind||!Number.isSafeInteger(req.expectedRevision)||req.expectedRevision<0)return deny('invalid');
  let fingerprint;
  try{fingerprint=createHash('sha256').update(canonical({actor:subject.id,tenant:subject.tenant,kind:req.kind,args:req.args})).digest('hex')}catch{return deny('invalid_payload')}
  this.#db.exec('BEGIN IMMEDIATE');
  let committed=false;
  try{
   const snap=this.snapshot();
   // This function is a trusted internal policy hook, not client-supplied evidence.
   if(this.#authorize(subject,req,snap.state)!==true){this.#db.exec('ROLLBACK');return deny('authorization')}
   const prior=this.#db.prepare('SELECT fingerprint,result,revision FROM operations WHERE id=?').get(req.id);
   if(prior){this.#db.exec('ROLLBACK');return prior.fingerprint===fingerprint?{ok:true,replayed:true,result:JSON.parse(prior.result),revision:prior.revision}:deny('id_conflict')}
   if(snap.revision!==req.expectedRevision){this.#db.exec('ROLLBACK');return deny('revision_conflict')}
   const result=this.#transition(snap.state,req.kind,JSON.parse(canonical(req.args)),subject);
   if(result?.ok!==true){this.#db.exec('ROLLBACK');return deny('transition_rejected')}
   const revision=snap.revision+1;
   if(!Number.isSafeInteger(revision))throw Error('revision_overflow');
   const updated=this.#db.prepare('UPDATE control_state SET revision=?,payload=? WHERE id=1 AND revision=?').run(revision,canonical(snap.state),snap.revision);
   if(updated.changes!==1)throw Error('revision_conflict');
   this.#db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run(req.id,subject.tenant,subject.id,req.kind,fingerprint,canonical(result),revision);
   this.#db.prepare('INSERT INTO outbox(id,tenant,kind,revision) VALUES(?,?,?,?)').run(req.id,subject.tenant,req.kind,revision);
   faultHook?.('before_commit');
   this.#db.exec('COMMIT');committed=true;
   faultHook?.('after_commit');
   return {ok:true,result,revision};
  }catch(e){if(!committed){try{this.#db.exec('ROLLBACK')}catch{}}throw e}
 }
 pending(){return this.#db.prepare('SELECT id,tenant,kind,revision FROM outbox WHERE delivered=0 ORDER BY revision').all()}
 acknowledge(id,revision){return this.#db.prepare('UPDATE outbox SET delivered=1 WHERE id=? AND revision=?').run(id,revision).changes===1}
 close(){this.#db.close()}
}
