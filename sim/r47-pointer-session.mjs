// R47 presentation model: the adapter assigns a unique token per connection
// incarnation and an increasing sequence in capture order, not arrival order.
// No identity authentication, transport, or native input delivery is performed.
import {isProxy} from 'node:util/types';
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

export function createPointerSession(token, pointerId) {
  if (typeof token !== 'string' || token.length === 0 || !Number.isSafeInteger(pointerId)) {
    throw new TypeError('invalid pointer session');
  }
  return Object.freeze({token, pointerId, lastSequence: -1, closed: false, owners: Object.freeze(Array(5).fill(null))});
}

// Adapter events are inert records; never invoke a getter or proxy trap.
function ownValue(event, key) {
  const descriptor = Object.getOwnPropertyDescriptor(event, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

// State comes only from this model. Foreign, duplicate and delayed events
// must not consume the current sequence or change any button owner.
export function advancePointerSession(state, event) {
  if (!event || typeof event !== 'object' || isProxy(event)) {
    throw new TypeError('invalid pointer event stamp');
  }
  const token = ownValue(event, 'token'), pointerId = ownValue(event, 'pointerId'),
    sequence = ownValue(event, 'sequence');
  if (typeof token !== 'string' || token.length === 0 || !Number.isSafeInteger(pointerId) ||
      !Number.isSafeInteger(sequence) || sequence < 0) {
    throw new TypeError('invalid pointer event stamp');
  }
  if (state.closed || token !== state.token || pointerId !== state.pointerId ||
      sequence <= state.lastSequence) return {state, actions: []};
  const kind = ownValue(event, 'kind');
  const result = kind === 'snapshot'
    ? reconcileReleasedButtons(state.owners, ownValue(event, 'mask'))
    : routeButtons(state.owners, kind, ownValue(event, 'button'), ownValue(event, 'overBar'));
  return {state: Object.freeze({...state, lastSequence: sequence,
    closed: kind === 'cancel-all', owners: Object.freeze(result.owners)}), actions: result.actions};
}

// Trusted adapter lifecycle operation, not a queued pointer event. Require the
// intended incarnation and pointer even if the sequence is exhausted. Consume
// the returned actions before disconnecting; never call with an obsolete state.
export function closePointerSession(state, token, pointerId) {
  if (typeof token !== 'string' || token.length === 0 || !Number.isSafeInteger(pointerId)) {
    throw new TypeError('invalid pointer session');
  }
  if (state.closed || token !== state.token || pointerId !== state.pointerId) return {state, actions: []};
  const result = routeButtons(state.owners, 'cancel-all', null, false);
  return {state: Object.freeze({...state, closed: true, owners: Object.freeze(result.owners)}), actions: result.actions};
}
