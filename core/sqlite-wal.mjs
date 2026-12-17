export const busyTimeoutMs=5000;
const walRetryPauseMs=20;
const walRetrySignal=new Int32Array(new SharedArrayBuffer(4));

// SQLite may return BUSY immediately when switching journal modes, even with
// busy_timeout enabled. Other validated openers can still hold migration locks
// after this connection committed; only retry the WAL handshake, not migration.
export function requireWal(db){
 const deadline=performance.now()+busyTimeoutMs;
 let failed=false,failure,lastBusy;
 try{
  for(;;){
   const leftBeforeSetup=deadline-performance.now();
   if(leftBeforeSetup<=0)throw lastBusy??Error('wal_timeout');
   const remaining=Math.floor(leftBeforeSetup);
   db.exec('PRAGMA busy_timeout='+Math.min(walRetryPauseMs,remaining));
   if(performance.now()>=deadline)throw lastBusy??Error('wal_timeout');
   try{
    const mode=db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
    if(mode!=='wal')throw Error('wal_required');
    return;
   }catch(e){
    if(e?.code!=='ERR_SQLITE_ERROR'||e.errcode!==5)throw e;
    lastBusy=e;
    const left=deadline-performance.now();
    if(left<=0)throw e;
    Atomics.wait(walRetrySignal,0,0,Math.min(walRetryPauseMs,left));
    if(performance.now()>=deadline)throw e;
   }
  }
 }catch(e){
  failed=true;failure=e;throw e;
 }finally{
  try{db.exec('PRAGMA busy_timeout='+busyTimeoutMs)}catch(restoreError){
   if(failed)throw new AggregateError([failure,restoreError],
    'wal negotiation and busy_timeout restoration failed',{cause:failure});
   throw restoreError;
  }
 }
}
