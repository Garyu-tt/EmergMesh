export const busyTimeoutMs=5000;
const walRetryPauseMs=20;
const walRetrySignal=new Int32Array(new SharedArrayBuffer(4));

// SQLite may return BUSY immediately when switching journal modes, even with
// busy_timeout enabled. Other validated openers can still hold migration locks
// after this connection committed; only retry the WAL handshake, not migration.
export function requireWal(db){
 const deadline=performance.now()+busyTimeoutMs;
 let retryError;
 try{
  for(;;){
   const remaining=Math.max(0,Math.floor(deadline-performance.now()));
   db.exec('PRAGMA busy_timeout='+Math.min(walRetryPauseMs,remaining));
   // Timeout setup can itself consume the remaining retry budget.
   if(retryError&&performance.now()>=deadline)throw retryError;
   try{
    const mode=db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
    if(mode!=='wal')throw Error('wal_required');
    return;
   }catch(e){
    if(e?.code!=='ERR_SQLITE_ERROR'||e.errcode!==5)throw e;
    retryError=e;
    const left=deadline-performance.now();
    if(left<=0)throw e;
    Atomics.wait(walRetrySignal,0,0,Math.min(walRetryPauseMs,left));
    // A delayed wakeup must not start a new handshake outside the budget.
    if(performance.now()>=deadline)throw e;
   }
  }
 }finally{db.exec('PRAGMA busy_timeout='+busyTimeoutMs)}
}
