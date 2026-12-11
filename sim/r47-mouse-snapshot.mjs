// R47: isolated DOM mouse buttons snapshot adapter, no native input injection.
// A coherent event changes at most one button. If edges were lost, the caller
// must cancel existing owners and wait for a neutral (zero) mask before
// resuming; do not infer new presses from an ambiguous event.
// DOM button indices 0..4 are NOT the same order as the buttons bit field.
import {routeButtons} from './r47-multi-button.mjs';
const bits = [1, 4, 2, 8, 16];
export function routeMouseSnapshot(owners, buttons, overBar) {
  if (!Array.isArray(owners) || owners.length !== 5 ||
      Array.from(owners).some(owner => ![null, 'bar', 'guest'].includes(owner)) ||
      !Number.isInteger(buttons) || buttons < 0 || buttons > 31 ||
      typeof overBar !== 'boolean') throw new TypeError('invalid mouse snapshot');
  const changed = bits.flatMap((bit, index) =>
    Boolean(buttons & bit) !== (owners[index] !== null) ? [index] : []);
  if (changed.length > 1) throw new RangeError('ambiguous mouse snapshot; cancel capture before resync');
  if (changed.length === 0) return {owners: owners.slice(), actions: []};
  const button = changed[0];
  return routeButtons(owners, buttons & bits[button] ? 'down' : 'up', button, overBar);
}
