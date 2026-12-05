// Offline R19 planning experiment, not an execution or acceptance authority.
// Input is a synthetic prerequisite graph. Output waves express ordering only.
const validId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value);
export function bootstrapWaves(gates) {
  if (!Array.isArray(gates) || gates.length === 0 || gates.length > 128)
    throw new Error('invalid_gate_count');
  const graph = new Map();
  for (const gate of gates) {
    if (!gate || !validId(gate.id) || !Array.isArray(gate.prerequisites) || gate.prerequisites.length > 128)
      throw new Error('invalid_gate');
    if (graph.has(gate.id)) throw new Error('duplicate_gate');
    const dependencies = new Set();
    for (const dependency of gate.prerequisites) {
      if (!validId(dependency) || dependency === gate.id || dependencies.has(dependency))
        throw new Error('invalid_dependency');
      dependencies.add(dependency);
    }
    graph.set(gate.id, dependencies);
  }
  for (const dependencies of graph.values())
    for (const dependency of dependencies)
      if (!graph.has(dependency)) throw new Error('unknown_dependency');
  const waves = [];
  const completed = new Set();
  while (completed.size < graph.size) {
    const ready = [...graph.keys()].filter(id => !completed.has(id) &&
      [...graph.get(id)].every(dependency => completed.has(dependency))).sort();
    if (!ready.length) throw new Error('dependency_cycle');
    waves.push(ready);
    for (const id of ready) completed.add(id);
  }
  return waves;
}
