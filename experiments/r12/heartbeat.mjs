// Experimental R12 (#370). Pure admission of decoded heartbeat data only.
// The caller supplies authenticated identity/epoch, durable last accepted
// state (null only on new enrollment), and a trusted clock/policy. No lease,
// fencing, liveness inference or placement authority is granted here.
const uint = x => Number.isSafeInteger(x) && x >= 0;
const id = x => typeof x === 'string' && x.length > 0 && x.length <= 128;
export function admitHeartbeat(sample, context) {
  const refuse = reason => ({accepted:false, reason});
  if (!context || !id(context.nodeId) || !id(context.epoch) ||
      !uint(context.nowMs) || !uint(context.maxAgeMs) ||
      !(context.last === null || (context.last && uint(context.last.sequence) &&
        uint(context.last.observedMs) && context.last.observedMs <= context.nowMs)))
    return refuse('invalid-context');
  if (!sample || !id(sample.nodeId) || !id(sample.epoch) ||
      !uint(sample.sequence) || !uint(sample.observedMs)) return refuse('invalid-sample');
  if (sample.nodeId !== context.nodeId || sample.epoch !== context.epoch)
    return refuse('identity-mismatch');
  if (sample.observedMs > context.nowMs) return refuse('future');
  if (context.nowMs - sample.observedMs > context.maxAgeMs) return refuse('stale');
  if (context.last && (sample.sequence <= context.last.sequence ||
      sample.observedMs <= context.last.observedMs)) return refuse('nonmonotonic');
  return {accepted:true, next:{sequence:sample.sequence, observedMs:sample.observedMs}};
}
