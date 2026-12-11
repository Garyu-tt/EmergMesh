// R47 (#949): isolated per-button presentation model, not a native input adapter.
// Capture ownership on press, never reclassify release after overlay movement.
// Cancel releases the original owner BEFORE transport/session teardown; the
// caller must maintain one state per button and never carry it across sessions.
// No guest input is emitted here. Rollback: remove this standalone experiment.
export function routeButton(owner, event, overBar) {
  if (![null, "bar", "guest"].includes(owner) ||
      !["down", "up", "cancel"].includes(event) ||
      typeof overBar !== "boolean") throw new TypeError("invalid pointer transition");
  if (event === "cancel") return {owner: null, target: owner, event: owner === null ? null : "up"};
  if (event === "down") {
    if (owner !== null) return {owner, target: null, event: null};
    const next = overBar ? "bar" : "guest";
    return {owner: next, target: next, event: "down"};
  }
  return {owner: null, target: owner, event: owner === null ? null : "up"};
}
