import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requireWal,busyTimeoutMs} from './sqlite-wal.mjs';

test('WAL retry stops at the first non-BUSY error after contention',()=>{
 const dir=mkdtempSync(join(tmpdir(),'wal-retry-stop-'));
 try{
  const db=new DatabaseSync(join(dir,'probe.sqlite'));
  try{
   db.exec('CREATE TABLE probe(value INTEGER); INSERT INTO probe VALUES(42)');
   const busy=Object.assign(Error('busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
   const denied=Object.assign(Error('denied'),{code:'ERR_SQLITE_ERROR',errcode:8});
   let attempts=0;
   const wrapped={exec:sql=>db.exec(sql),prepare:sql=>({get(){
    if(++attempts===1)throw busy;
    if(attempts===2)throw denied;
    return db.prepare(sql).get();
   }})};
   assert.throws(()=>requireWal(wrapped),error=>error===denied);
   assert.equal(attempts,2);
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,busyTimeoutMs);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   assert.equal(db.prepare('SELECT value FROM probe').get().value,42);
   requireWal(db);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close()}
 }finally{rmSync(dir,{recursive:true,force:true})}
});
