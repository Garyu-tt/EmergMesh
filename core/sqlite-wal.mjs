export const busyTimeoutMs=5000;
const walRetryPauseMs=20;
const walRetrySignal=new Int32Array(new SharedArrayBuffer(4));

// SQLite may return BUSY immediately when switching journal modes, even with
// busy_timeout enabled. Other validated openers can still hold migration locks
// after this connection committed; only retry the WAL handshake, not migration.
export function requireWal(db){
 const deadline=performance.now()+busyTimeoutMs;
 let lastBusy;
 try{
  for(;;){
   const left=deadline-performance.now();
   if(lastBusy&&left<=0)throw lastBusy;
   const remaining=Math.max(0,Math.floor(left));
   db.exec('PRAGMA busy_timeout='+Math.min(walRetryPauseMs,remaining));
   // A sleep or scheduling delay may consume the remaining budget.
   // Never begin another WAL attempt once the deadline has been observed.
   if(lastBusy&&performance.now()>=deadline)throw lastBusy;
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
   }
  }
 }finally{db.exec('PRAGMA busy_timeout='+busyTimeoutMs)}
}
