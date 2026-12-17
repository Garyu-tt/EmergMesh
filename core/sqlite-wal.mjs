export const busyTimeoutMs=5000;
const walRetryPauseMs=20;
const walRetrySignal=new Int32Array(new SharedArrayBuffer(4));

// SQLite may return BUSY immediately when switching journal modes, even with
// busy_timeout enabled. Other validated openers can still hold migration locks
// after this connection committed; only retry the WAL handshake, not migration.
export function requireWal(db){
 // Invalid or regressing monotonic readings must not extend the retry window.
 let previous=-Infinity;
 const readNow=()=>{
  const now=performance.now();
  if(!Number.isFinite(now)||now<0||now<previous)throw Error('wal_clock_invalid');
  previous=now;
  return now;
 };
 const deadline=readNow()+busyTimeoutMs;
 let lastBusy;
 let failed=false, failure;
 try{
  for(;;){
   const budget=deadline-readNow();
   if(budget<=0)throw lastBusy??Error("wal_timeout");
   const remaining=Math.max(0,Math.floor(budget));
   db.exec('PRAGMA busy_timeout='+Math.min(walRetryPauseMs,remaining));
   // Timeout setup can itself consume the remaining retry budget.
   if(readNow()>=deadline)throw lastBusy??Error("wal_timeout");
   try{
    const mode=db.prepare('PRAGMA journal_mode=WAL').get().journal_mode;
    if(mode!=='wal')throw Error('wal_required');
    return;
   }catch(e){
    if(e?.code!=='ERR_SQLITE_ERROR'||e.errcode!==5)throw e;
    lastBusy=e;
    const left=deadline-readNow();
    if(left<=0)throw e;
    Atomics.wait(walRetrySignal,0,0,Math.min(walRetryPauseMs,left));
    // A delayed wakeup must not start a new handshake outside the budget.
    if(readNow()>=deadline)throw e;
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
