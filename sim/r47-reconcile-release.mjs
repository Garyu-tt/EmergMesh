// R47 (#949): presentation-only recovery from a missed button-up transition.
// Accept a same-pointer, same-session DOM buttons snapshot, not an authority
// for new presses. A held but unowned button must never become a guest press.
import {routeButtons} from './r47-multi-button.mjs';
const buttonBits = [1, 4, 2, 8, 16]; // DOM button index -> buttons bit
export function reconcileReleasedButtons(owners, pressedMask) {
  if (!Array.isArray(owners) || owners.length !== 5 ||
      !Number.isInteger(pressedMask) || pressedMask < 0 || pressedMask > 31) {
    throw new TypeError('invalid button snapshot');
  }
  let next = Array.from(owners);
  if (next.some(owner => ![null, 'bar', 'guest'].includes(owner))) {
    throw new TypeError('invalid button snapshot');
  }
  const actions = [];
  for (const [button, bit] of buttonBits.entries()) {
    if (next[button] === null || (pressedMask & bit) !== 0) continue;
    // Release routing depends exclusively on the existing owner, not hit testing.
    const result = routeButtons(next, 'up', button, false);
    next = result.owners;
    actions.push(...result.actions);
  }
  return {owners: next, actions};
}
