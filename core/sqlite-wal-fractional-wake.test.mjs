import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requireWal} from './sqlite-wal.mjs';

test('fractional WAL wakeup at or beyond deadline preserves last BUSY and durable data',t=>{
 for(const phase of ['prepare','get'])for(const wake of [5000,5000.25])for(const prior of [false,true]){
  const dir=mkdtempSync(join(tmpdir(),'wal-fractional-wake-'));
  const path=join(dir,'probe.sqlite');
  const db=new DatabaseSync(path);
  let now=0,attempts=0;const timeouts=[],waits=[];
  const first=Object.assign(Error('first busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
  const last=Object.assign(Error('last busy'),{code:'ERR_SQLITE_ERROR',errcode:5});
  const clock=t.mock.method(performance,'now',()=>now);
  const wait=t.mock.method(Atomics,'wait',(_a,_i,_v,ms)=>{
   waits.push(ms);now=prior&&waits.length===1?20:wake;return 'timed-out';
  });
  try{
   db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE probe(id INTEGER); INSERT INTO probe VALUES(7)');
   const wrapped={exec(sql){timeouts.push(sql);db.exec(sql)},prepare(sql){
    assert.equal(sql,'PRAGMA journal_mode=WAL');
    const attempt=++attempts;
    const fail=()=>{if(prior&&attempt===1)throw first;now=4999.75;throw last};
    if(phase==='prepare')return fail();
    return {get:fail};
   }};
   assert.throws(()=>requireWal(wrapped),e=>e===last);
   assert.equal(attempts,prior?2:1);
   assert.deepEqual(waits,prior?[20,0.25]:[0.25]);
   assert.deepEqual(timeouts,[...Array(attempts).fill('PRAGMA busy_timeout=20'),'PRAGMA busy_timeout=5000']);
   assert.equal(db.prepare('PRAGMA busy_timeout').get().timeout,5000);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'delete');
   clock.mock.restore();wait.mock.restore();
   requireWal(db);
   assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
   assert.equal(db.prepare('SELECT id FROM probe').get().id,7);
   assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{wait.mock.restore();clock.mock.restore();db.close();rmSync(dir,{recursive:true,force:true})}
 }
});
