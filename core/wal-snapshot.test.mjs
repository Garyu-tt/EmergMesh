import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync} from 'node:fs';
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
  db.prepare('SELECT id,kind,revision FROM '+table+' ORDER BY revision').all());
 const committedRows = db => ['operations','outbox'].map(table =>
  db.prepare('SELECT * FROM '+table+' WHERE revision=1').all());
 let laterJournal, firstImage, firstCommittedRows;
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
   withDb(source,{readOnly:true},db => { firstCommittedRows=committedRows(db); });

   // This write is only a synthetic marker in a private fixture. It is never endorsed
   // by the gateway and is never committed. Snapshot only from a different connection.
   withDb(source,{},writer => {
    writer.exec('PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    try {
     writer.prepare('UPDATE control_state SET revision=2,payload=? WHERE id=1').run(JSON.stringify(initial));
     writer.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?)').run('uncommitted','lab','lab-operator','workspace.freeze','fixture','{}',2);
     writer.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run('uncommitted','lab','workspace.freeze',2,0);
     // Updating already committed rows must be invisible to the backup too.
     assert.equal(writer.prepare('UPDATE operations SET result=? WHERE revision=1').run('{"uncommitted":true}').changes,1);
     assert.equal(writer.prepare('UPDATE outbox SET delivered=1 WHERE revision=1').run().changes,1);
     assert.equal(committedRows(writer)[0][0].result,'{"uncommitted":true}');
     assert.equal(committedRows(writer)[1][0].delivered,1);
     assert.equal(revision(writer),2);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM operations WHERE id='uncommitted'").get().n,1);
     assert.equal(writer.prepare("SELECT count(*) AS n FROM outbox WHERE id='uncommitted'").get().n,1);
     withDb(source,{readOnly:true},reader => {
      reader.exec('PRAGMA busy_timeout=1000');
      assert.equal(revision(reader),1);
      assert.deepEqual(committedRows(reader),firstCommittedRows);
      reader.prepare('VACUUM INTO ?').run(artifact);
     });
     assert.equal(revision(writer),2,'backup must finish before writer rolls back');
    } finally {writer.exec('ROLLBACK')}
   });
   withDb(source,{readOnly:true},db => assert.deepEqual(committedRows(db),firstCommittedRows));
   firstImage=readFileSync(artifact);
   assert.deepEqual(await gateway.handle(context,thaw),{ok:true,replayed:false,workspace:thawed});
   withDb(source,{readOnly:true},reader => {
    laterJournal=journal(reader);
    assert.deepEqual(laterJournal.map(rows => rows.map(({kind,revision}) => [kind,revision])),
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
   assert.deepEqual(committedRows(db),firstCommittedRows);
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
  withDb(laterArtifact,{readOnly:true},db => {
   assert.equal(revision(db),2);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
   assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
   assert.deepEqual(journal(db),laterJournal);
  });
  const later = openWorkspaceGateway(laterArtifact,{verifyPrincipal});
  try {
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,freeze),{ok:true,replayed:true,workspace:committed});
   assert.deepEqual(await later.handle(context,thaw),{ok:true,replayed:true,workspace:thawed});
   assert.deepEqual(await later.handle(context,get),{ok:true,workspace:thawed});
  } finally {later.close()}
  withDb(laterArtifact,{readOnly:true},db => assert.deepEqual(journal(db),laterJournal));
 } finally {
  rmSync(root,{recursive:true,force:true});
 }
});
