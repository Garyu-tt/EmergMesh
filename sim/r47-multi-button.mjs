// R47 (#949): five standard DOM pointer buttons, presentation only.
// Emit cancellation actions before teardown; never reuse owners across sessions.
// Physical input capture and transport delivery remain adapter responsibilities.
import {routeButton} from './r47-pointer-ownership.mjs';
export function routeButtons(owners, event, button, overBar) {
  if (!Array.isArray(owners) || owners.length !== 5 ||
      !["down", "up", "cancel-all"].includes(event) ||
      (event === "cancel-all" ? button !== null : !Number.isInteger(button) || button < 0 || button > 4) ||
      typeof overBar !== "boolean") throw new TypeError("invalid pointer transition");
  // Snapshot exactly the validated own data slots; caller iterators and slice
  // must not change capture ownership between validation and release.
  const next = [];
  for (let i = 0; i < 5; i++) {
    const slot = Object.getOwnPropertyDescriptor(owners, i);
    if (!slot || !Object.hasOwn(slot, 'value') ||
        ![null, "bar", "guest"].includes(slot.value)) throw new TypeError("invalid pointer transition");
    next.push(slot.value);
  }
  const actions = [];
  for (const i of event === "cancel-all" ? [0, 1, 2, 3, 4] : [button]) {
    const result = routeButton(next[i], event === "cancel-all" ? "cancel" : event, overBar);
    next[i] = result.owner;
    if (result.target !== null) actions.push({button: i, target: result.target, event: result.event});
  }
  return {owners: next, actions};
}
