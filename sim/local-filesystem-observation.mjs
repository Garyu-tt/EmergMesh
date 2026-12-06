import {statfsSync} from 'node:fs';

// Isolated lab adapter (#370/#377). A path-visible filesystem observation is
// neither a physical disk inventory nor a reservation, quota or capacity grant.
// Caller chooses a disposable lab path; no path, identity or error is returned.
export function observeLocalFilesystem(path,{read=statfsSync,clock=()=>new Date()}={}) {
  let capacity={status:'unknown',unit:'byte'};
  if(typeof path==='string' && path.length>0 && !path.includes('\0')) {
    try {
      const {bsize,blocks,bfree,bavail}=read(path,{bigint:true});
      const values=[bsize,blocks,bfree,bavail];
      if(values.every(v=>typeof v==='bigint' && v>=0n) && bsize>0n && blocks>0n &&
         bavail<=bfree && bfree<=blocks && blocks*bsize<=BigInt(Number.MAX_SAFE_INTEGER)) {
        capacity={status:'observed',unit:'byte',total:Number(blocks*bsize),
          free:Number(bfree*bsize),available:Number(bavail*bsize)};
      }
    } catch { /* unavailable or malformed observations remain unknown */ }
  }
  return {version:1,scope:'local-filesystem-view',allocatable:false,
    physicalHostIdentity:'unknown',observedAt:clock().toISOString(),capacity};
}
