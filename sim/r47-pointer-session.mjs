// R47 presentation model: the adapter assigns a unique token per connection
// incarnation and an increasing sequence in capture order, not arrival order.
// No identity authentication, transport, or native input delivery is performed.
import {routeButtons} from './r47-multi-button.mjs';
import {reconcileReleasedButtons} from './r47-reconcile-release.mjs';

export function createPointerSession(token, pointerId) {
  if (typeof token !== 'string' || token.length === 0 || !Number.isSafeInteger(pointerId)) {
    throw new TypeError('invalid pointer session');
  }
  return Object.freeze({token, pointerId, lastSequence: -1, closed: false, owners: Object.freeze(Array(5).fill(null))});
}

// State comes only from this model. Foreign, duplicate and delayed events
// must not consume the current sequence or change any button owner.
export function advancePointerSession(state, event) {
  if (!event || typeof event.token !== 'string' || !Number.isSafeInteger(event.pointerId) ||
      !Number.isSafeInteger(event.sequence) || event.sequence < 0) {
    throw new TypeError('invalid pointer event stamp');
  }
  if (state.closed || event.token !== state.token || event.pointerId !== state.pointerId ||
      event.sequence <= state.lastSequence) return {state, actions: []};
  const result = event.kind === 'snapshot'
    ? reconcileReleasedButtons(state.owners, event.mask)
    : routeButtons(state.owners, event.kind, event.button, event.overBar);
  return {state: Object.freeze({...state, lastSequence: event.sequence,
    closed: event.kind === 'cancel-all', owners: Object.freeze(result.owners)}), actions: result.actions};
}
