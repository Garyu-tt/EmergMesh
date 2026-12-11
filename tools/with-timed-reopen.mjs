import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';

// Time only the constructor, but own its returned handle even if the clock fails.
export function withTimedReopen(open,inspect,now=()=>performance.now()){
 const start=now();
 assert.ok(Number.isFinite(start)&&start>=0,'invalid monotonic reopen clock');
 const store=open();
 let failed=false,primary;
 try {
  const end=now();
  assert.ok(Number.isFinite(end)&&end>=start,'invalid monotonic reopen clock');
  return inspect(store,end-start);
 } catch(error) {
  failed=true;primary=error;
  throw error;
 } finally {
  try {store.close();} catch(cleanup) {
   if(failed)throw new AggregateError([primary,cleanup],'reopen inspection and cleanup failed',{cause:primary});
   throw cleanup;
  }
 }
}
