import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {ControlStore} from './store.mjs';
import {openWorkspaceGateway} from '../api/workspace-gateway.mjs';

test('WAL snapshots retain distinct committed generations and exclude an open write', async () => {
 const parent = realpathSync(tmpdir());
 const root = realpathSync(mkdtempSync(join(parent,'emergmesh-wal-snapshot-')));
 assert.equal(dirname(root),parent);
 const primary = join(root,'primary');
 const source = join(primary,'control.sqlite');
 const artifact = join(root,'snapshot.sqlite');
 const laterArtifact = join(root,'later-snapshot.sqlite');
 const context = Symbol('offline operator');
 const workspaceId = 'lab-workspace';
 const get = {version:1,kind:'workspace.get',workspaceId};
 const freeze = {version:1,kind:'workspace.freeze',workspaceId,requestId:'committed',expectedEpoch:0};
 const thaw = {...freeze,kind:'workspace.thaw',requestId:'later-committed',expectedEpoch:1};
 const sha256 = value => createHash('sha256').update(value).digest('hex');
 const delivery = {id:sha256(JSON.stringify([1,'lab','lab-operator',freeze.requestId])),tenant:'lab',kind:freeze.kind,revision:1};
 const consumer = 'lab-synthetic-consumer';
 const digest = sha256('committed receipt');
 const dirtyDigest = sha256('uncommitted receipt');
 const assertReceipt = (snapshot,receiptDigest,delivered) => {
  assert.equal(snapshot.receipts.length,1);
  const [receipt] = snapshot.receipts;
  assert.equal(receipt.id,delivery.id);
  assert.equal(receipt.consumer,consumer);
  assert.equal(receipt.receipt_digest,receiptDigest);
  assert.equal(snapshot.journal[1].find(row => row.id===delivery.id)?.delivered,delivered);
 };
 const withDelivery = run => {
  const store = new ControlStore(source,{
   authorize:()=>false,transition:()=>({ok:false}),
   verifyReceipt:e=>e.id===delivery.id&&e.tenant===delivery.tenant&&e.kind===delivery.kind&&
    e.revision===delivery.revision&&e.consumer===consumer&&e.digest===digest,
  });
  try { return run(store); } finally { store.close(); }
 };
 const thawed = {workspaceId,epoch:2,active:true};
 const journal = db => ['operations','outbox'].map(table =>
  db.prepare('SELECT * FROM '+table+' ORDER BY revision').all());
 const persisted = db => ({
  state:db.prepare('SELECT * FROM control_state ORDER BY id').all(),
  journal:journal(db),
  receipts:db.prepare('SELECT * FROM delivery_receipts ORDER BY id').all(),
 });
 let firstState, laterState, firstImage;
 const verifyPrincipal = c => c === context ? {
  id:'lab-operator',tenant:'lab',
  grants:['workspace.get','workspace.freeze','workspace.thaw'].map(kind => ({kind,workspaceId})),
 } : null;
 const initial = {workspaces:{[workspaceId]:{tenant:'lab',epoch:0,active:true}}};
 const committed = {workspaceId,epoch:1,active:false};
 const revision = db => db.prepare('SELECT revision FROM control_state WHERE id=1').get().revision;
 const withDb = (path, options, run) => {
  const db = new DatabaseSync(path, options);
  try { return run(db); } finally { db.close(); }
 };
 try {
  mkdirSync(primary);
  const gateway = openWorkspaceGateway(source,{initial,verifyPrincipal});
  try {
   withDb(source,{},db => db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get());
   assert.deepEqual(await gateway.handle(context,freeze),{ok:true,replayed:false,workspace:committed});
   withDelivery(store => assert.deepEqual(store.reserveDelivery(delivery,consumer),{ok:true,state:'reserved'}));
   assert.ok(statSync(source+'-wal').size > 32,'expected committed WAL frames');

   // This write is only a synthetic marker in a private fixture. It is never endorsed
   // by the gateway and is never committed. Snapshot only from a different connection.
   withDb(source,{},writer => {
    writer.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    try {
     writer.prepare('UPDATE control_state SET revision=2,payload=? WHERE id=1').run(JSON.stringify(initial));
     writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('uncommitted','lab','lab-operator','workspace.freeze','fixture','{}',2);
     writer.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run('uncommitted','lab','workspace.freeze',2,0);
     writer.prepare('UPDATE delivery_receipts SET receipt_digest=? WHERE id=?').run(dirtyDigest,delivery.id);
     writer.prepare('UPDATE outbox SET delivered=1 WHERE id=?').run(delivery.id);
     assertReceipt(persisted(writer),dirtyDigest,1);
     assert.equal(revision(writer),2);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM operations WHERE id='uncommitted'").get().n,1);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM outbox WHERE id='uncommitted'").get().n,1);
     withDb(source,{readOnly:true},reader => {
      reader.exec('PRAGMA busy_timeout=1000');
      assert.equal(revision(reader),1);
      firstState=persisted(reader);
      assertReceipt(firstState,null,0);
      reader.prepare('VACUUM INTO ?').run(artifact);
     });
     assert.equal(revision(writer),2,'backup must finish before writer rolls back');
    } finally {writer.exec('ROLLBACK')}
   });
   firstImage=readFileSync(artifact);
   withDelivery(store => assert.deepEqual(store.finishDelivery(delivery,consumer,digest),{ok:true,replayed:false}));
   assert.deepEqual(await gateway.handle(context,thaw),{ok:true,replayed:false,workspace:thawed});
   withDb(source,{readOnly:true},reader => {
    laterState=persisted(reader);
    assertReceipt(laterState,digest,1);
    assert.equal(laterState.journal[1].find(row => row.revision===2)?.delivered,0);
    assert.deepEqual(laterState.journal.map(rows => rows.map(({kind,revision}) => [kind,revision])),
     Array.from({length:2},() => [['workspace.freeze',1],['workspace.thaw',2]]));
    reader.prepare('VACUUM INTO ?').run(laterArtifact);
   });
  } finally {gateway.close()}

  renameSync(primary,join(root,'source-offline'));
  assert.equal(existsSync(source),false);
  assert.equal(existsSync(artifact+'-wal'),false);
  assert.equal(existsSync(laterArtifact+'-wal'),false);
  assert.deepEqual(readFileSync(artifact),firstImage,'later commit and snapshot cannot change the first image');
  withDb(artifact,{readOnly:true},db => {
   assert.equal(revision(db),1);
   assert.deepEqual(persisted(db),firstState);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
   for (const table of ['operations','outbox']) {
    const rows = db.prepare('SELECT id,revision FROM '+table).all();
    assert.deepEqual(rows.map(row => row.revision),[1]);
    assert.notEqual(rows[0].id,'uncommitted');
   }
  });
  const restored = openWorkspaceGateway(artifact,{verifyPrincipal});
  try {
   assert.deepEqual(await restored.handle(context,get),{ok:true,workspace:committed});
   assert.deepEqual(await restored.handle(context,freeze),{ok:true,replayed:true,workspace:committed});
  } finally {restored.close()}
  withDb(artifact,{readOnly:true},db => assert.deepEqual(persisted(db),firstState));
  withDb(laterArtifact,{readOnly:true},db => {
   assert.equal(revision(db),2);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
   assert.deepEqual(persisted(db),laterState);
  });
  const later = openWorkspaceGateway(laterArtifact,{verifyPrincipal});
  try {
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,freeze),{ok:true,replayed:true,workspace:committed});
   assert.deepEqual(await later.handle(context,thaw),{ok:true,replayed:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
  } finally {later.close()}
  withDb(laterArtifact,{readOnly:true},db => assert.deepEqual(persisted(db),laterState));
 } finally {
  rmSync(root,{recursive:true,force:true});
 }
});
