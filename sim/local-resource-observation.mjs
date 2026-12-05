import os from 'node:os';

// Offline lab adapter only (#370/#377). These are process-visible observations,
// NOT allocatable host capacity, enrollment, identity, or scheduling authority.
// No network, filesystem writes, hostname, addresses, or device identifiers.
function positive(unit, read) {
  try {
    const value = read();
    if (Number.isSafeInteger(value) && value > 0) return {status:'observed',unit,value};
  } catch { /* unavailable observations must not become zero capacity */ }
  return {status:'unknown',unit};
}

export function observeLocalResources({osApi=os, processApi=process, clock=()=>new Date()}={}) {
  const availableParallelism = positive('logical-cpu',()=>osApi.availableParallelism());
  const systemMemory = positive('byte',()=>osApi.totalmem());
  const processMemoryLimit = positive('byte',()=>processApi.constrainedMemory());
  // This timestamp is the local collection completion, not remote attestation.
  const observedAt = clock().toISOString();
  return {version:1,scope:'local-runtime-view',allocatable:false,
    physicalHostIdentity:'unknown',observedAt,
    availableParallelism,systemMemory,processMemoryLimit};
}
