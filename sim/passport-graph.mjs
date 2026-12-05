// Offline R06 prototype: synthetic passports only; no I/O or grants.
// One tenant owns each node; cross-tenant edges are not supported in V1.
// Dependency edges point from consumer to prerequisite; no implicit authority.
export function planDependencies(passports) {
  if (!Array.isArray(passports) || passports.length > 1000) throw Error('invalid_inventory');
  const nodes = new Map();
  const id = v => typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(v);
  for (const p of passports) {
    if (!p || p.version !== 1 || !id(p.id) || !id(p.tenant) ||
        !Array.isArray(p.dependencies) || p.dependencies.length > 1000)
      throw Error('invalid_passport');
    if (nodes.has(p.id)) throw Error('duplicate_workload');
    const deps = new Set();
    for (const d of p.dependencies) {
      if (!id(d) || deps.has(d)) throw Error('invalid_dependency');
      deps.add(d);
    }
    nodes.set(p.id, {tenant: p.tenant, deps: [...deps].sort()});
  }
  const consumers = new Map([...nodes.keys()].map(k => [k, []]));
  const remaining = new Map();
  for (const [k, p] of nodes) {
    remaining.set(k, p.deps.length);
    for (const d of p.deps) {
      if (!nodes.has(d)) throw Error('unknown_dependency');
      if (nodes.get(d).tenant !== p.tenant) throw Error('cross_tenant_dependency');
      consumers.get(d).push(k);
    }
  }
  const ready = [...nodes.keys()].filter(k => remaining.get(k) === 0).sort();
  const order = [];
  while (ready.length) {
    const k = ready.shift();
    order.push(k);
    for (const c of consumers.get(k)) {
      remaining.set(c, remaining.get(c) - 1);
      if (remaining.get(c) === 0) ready.push(c);
    }
    ready.sort();
  }
  if (order.length !== nodes.size) throw Error('dependency_cycle');
  return order;
}
