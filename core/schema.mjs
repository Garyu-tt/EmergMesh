// Single-node laboratory storage format, not a distributed migration protocol.
export const CONTROL_APPLICATION_ID = 0x454d5348; // EMSH
export const CONTROL_SCHEMA_VERSION = 1;

const TABLES = {
 control_state: 'CREATE TABLE control_state (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL CHECK(revision>=0), payload TEXT NOT NULL)',
 operations: 'CREATE TABLE operations (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE)',
 outbox: 'CREATE TABLE outbox (id TEXT PRIMARY KEY REFERENCES operations(id), tenant TEXT NOT NULL, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE, delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)))'
};

function isKnownLayout(objects){
 const normalize=sql=>sql.replace(/\s+/g,' ').trim();
 return objects.length===Object.keys(TABLES).length && objects.every(({type,name,sql})=>
  type==='table' && Object.hasOwn(TABLES,name) && normalize(sql)===normalize(TABLES[name]));
}

export function initializeSchema(db,initialPayload){
 // Serialize first-open and v0 adoption. Never initialize a changed or foreign layout.
 db.exec('BEGIN IMMEDIATE');
 try{
  const {application_id:id}=db.prepare('PRAGMA application_id').get();
  const {user_version:version}=db.prepare('PRAGMA user_version').get();
  if(id!==0 && id!==CONTROL_APPLICATION_ID)throw Error('foreign_control_database');
  if((id===0 && version!==0) || (id===CONTROL_APPLICATION_ID && version!==CONTROL_SCHEMA_VERSION))throw Error('unsupported_control_schema');
  const objects=db.prepare('SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
  if(id===0 && objects.length===0){
   if(initialPayload===undefined)throw Error('initial_state_required');
   db.exec(Object.values(TABLES).join(';'));
   db.prepare('INSERT INTO control_state(id,revision,payload) VALUES(1,0,?)').run(initialPayload());
  }else{
   if(!isKnownLayout(objects))throw Error('unrecognized_control_layout');
   if(!db.prepare('SELECT id FROM control_state WHERE id=1').get())throw Error('missing_control_state');
  }
  if(id===0){
   db.exec('PRAGMA application_id='+CONTROL_APPLICATION_ID+'; PRAGMA user_version='+CONTROL_SCHEMA_VERSION+';');
  }
  db.exec('COMMIT');
 }catch(error){
  try{db.exec('ROLLBACK')}catch{}
  throw error;
 }
}
