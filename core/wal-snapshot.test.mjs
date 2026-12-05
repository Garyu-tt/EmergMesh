import assert from 'node:assert/strict';
import {constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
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
   assert.ok(statSync(source+'-wal').size > 32,'expected committed WAL frames');

   // This write is only a synthetic marker in a private fixture. It is never endorsed
   // by the gateway and is never committed. Snapshot only from a different connection.
   withDb(source,{},writer => {
    writer.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    try {
     writer.prepare('UPDATE control_state SET revision=2,payload=? WHERE id=1').run(JSON.stringify(initial));
     writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('uncommitted','lab','lab-operator','workspace.freeze','fixture','{}',2);
     writer.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run('uncommitted','lab','workspace.freeze',2,0);
     assert.equal(revision(writer),2);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM operations WHERE id='uncommitted'").get().n,1);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM outbox WHERE id='uncommitted'").get().n,1);
     withDb(source,{readOnly:true},reader => {
      reader.exec('PRAGMA busy_timeout=1000');
      assert.equal(revision(reader),1);
      firstState=persisted(reader);
      reader.prepare('VACUUM INTO ?').run(artifact);
     });
     assert.equal(revision(writer),2,'backup must finish before writer rolls back');
    } finally {writer.exec('ROLLBACK')}
   });
   firstImage=readFileSync(artifact);
   assert.deepEqual(await gateway.handle(context,thaw),{ok:true,replayed:false,workspace:thawed});
   withDb(source,{readOnly:true},reader => {
    laterState=persisted(reader);
    assert.deepEqual(laterState.journal.map(rows => rows.map(({kind,revision}) => [kind,revision])),
     Array.from({length:2},() => [['workspace.freeze',1],['workspace.thaw',2]]));
    reader.prepare('VACUUM INTO ?').run(laterArtifact);
   });
  } finally {gateway.close()}

  renameSync(primary,join(root,'source-offline'));
  assert.equal(existsSync(source),false);
  for (const image of [artifact,laterArtifact]) {
   for (const suffix of ['-wal','-shm','-journal']) assert.equal(existsSync(image+suffix),false);
  }
  assert.deepEqual(readFileSync(artifact),firstImage,'later commit and snapshot cannot change the first image');

  // Transfer only each database file into an independent fresh directory.
  // Remove all source material inside the private fixture before recovery.
  const firstDir=join(root,'first-restore'),laterDir=join(root,'later-restore');
  mkdirSync(firstDir); mkdirSync(laterDir);
  const firstCopy=join(firstDir,'control.sqlite'),laterCopy=join(laterDir,'control.sqlite');
  const laterImage=readFileSync(laterArtifact);
  copyFileSync(artifact,firstCopy,constants.COPYFILE_EXCL);
  copyFileSync(laterArtifact,laterCopy,constants.COPYFILE_EXCL);
  assert.deepEqual(readFileSync(firstCopy),firstImage);
  assert.deepEqual(readFileSync(laterCopy),laterImage);
  assert.throws(()=>copyFileSync(firstCopy,laterCopy,constants.COPYFILE_EXCL),{code:'EEXIST'});
  assert.deepEqual(readFileSync(laterCopy),laterImage);
  rmSync(artifact); rmSync(laterArtifact);
  rmSync(join(root,'source-offline'),{recursive:true});
  assert.equal(existsSync(artifact),false);
  assert.equal(existsSync(laterArtifact),false);
  assert.equal(existsSync(source),false);
  withDb(firstCopy,{readOnly:true},db => {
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
  const restored = openWorkspaceGateway(firstCopy,{verifyPrincipal});
  try {
   assert.deepEqual(await restored.handle(context,get),{ok:true,workspace:committed});
   assert.deepEqual(await restored.handle(context,freeze),{ok:true,replayed:true,workspace:committed});
  } finally {restored.close()}
  withDb(firstCopy,{readOnly:true},db => assert.deepEqual(persisted(db),firstState));
  withDb(laterCopy,{readOnly:true},db => {
   assert.equal(revision(db),2);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
   assert.deepEqual(persisted(db),laterState);
  });
  const later = openWorkspaceGateway(laterCopy,{verifyPrincipal});
  try {
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,freeze),{ok:true,replayed:true,workspace:committed});
   assert.deepEqual(await later.handle(context,thaw),{ok:true,replayed:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
  } finally {later.close()}
  withDb(laterCopy,{readOnly:true},db => assert.deepEqual(persisted(db),laterState));
 } finally {
  rmSync(root,{recursive:true,force:true});
 }
});
