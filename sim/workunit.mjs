import {createHash} from 'node:crypto';
import {isProxy} from 'node:util/types';
import {runInNewContext} from 'node:vm';

const KEYS = Object.freeze(['schema_version','work_unit_id','tenant_id','requester','agent','purpose','capability_requests','delegation','deadline','idempotency_key','context_refs']);
const object = value => !isProxy(value) && value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
const boundedContains = (values, expected) => {
  for (let index = 0; index < values.length; index++)
    if (values[index] === expected) return true;
  return false;
};
const boundedSubset = (child, parent) => {
  for (let index = 0; index < child.length; index++)
    if (!boundedContains(parent, child[index])) return false;
  return true;
};
const hasUnknownKeys = value => {
  const keys = Object.keys(value);
  for (let index = 0; index < keys.length; index++)
    if (!boundedContains(KEYS, keys[index])) return true;
  return false;
};
const sortedEnumerableKeys = value => {
  const keys = Object.keys(value);
  for (let index = 1; index < keys.length; index++) {
    const key = keys[index];
    let position = index;
    while (position > 0 && keys[position - 1] > key) {
      keys[position] = keys[position - 1];
      position--;
    }
    keys[position] = key;
  }
  return keys;
};
const boundedUniqueMembers = (values, limit) => {
  if (!Array.isArray(values) || values.length > limit) return false;
  const seen = [];
  for (let index = 0; index < values.length; index++) {
    const member = values[index];
    if (!nonEmpty(member) || boundedContains(seen, member)) return false;
    seen[seen.length] = member;
  }
  return true;
};

function canonical(value, seen = []) {
  if (isProxy(value)) throw new TypeError('proxy value');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || boundedContains(seen, value) || (!Array.isArray(value) && !object(value))) throw new TypeError('non-canonical value');
  seen[seen.length] = value;
  let result;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new TypeError('non-ordinary array');
    const keys = Reflect.ownKeys(value);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (typeof key === 'symbol' || (key !== 'length' && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length)))
        throw new TypeError('array has non-index properties');
    }
    const items = [];
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)
        throw new TypeError('sparse, hidden or accessor array');
      items[items.length] = canonical(descriptor.value, seen);
    }
    let body = '';
    for (let index = 0; index < items.length; index++) body += (index ? ',' : '') + items[index];
    result = '[' + body + ']';
  }
  else {
    const ownKeys = Reflect.ownKeys(value);
    for (let index = 0; index < ownKeys.length; index++)
      if (typeof ownKeys[index] === 'symbol') throw new TypeError('symbol property');
    const keys = sortedEnumerableKeys(value);
    if (Object.getOwnPropertyNames(value).length !== keys.length) throw new TypeError('non-enumerable property');
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('accessor property');
    }
    let body = '';
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      body += (index ? ',' : '') + JSON.stringify(key) + ':' + canonical(value[key], seen);
    }
    result = '{' + body + '}';
  }
  seen.length -= 1;
  return result;
}
const digest = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    const keys = Object.keys(value);
    for (let index = 0; index < keys.length; index++) freezeDeep(value[keys[index]]);
    Object.freeze(value);
  }
  return value;
}

function validateWorkUnit(input) {
  if (!object(input)) return {ok:false, reason:'envelope_not_object'};
  try { canonical(input); } catch { return {ok:false, reason:'non_canonical_envelope'}; }
  if (hasUnknownKeys(input)) return {ok:false, reason:'unknown_field'};
  if (input.schema_version !== 1) return {ok:false, reason:'unsupported_schema'};
  const requiredFields = ['work_unit_id','tenant_id','purpose','idempotency_key'];
  for (let index = 0; index < requiredFields.length; index++) {
    const key = requiredFields[index];
    if (!nonEmpty(input[key])) return {ok:false, reason:'invalid_' + key};
  }
  if (!object(input.requester) || !nonEmpty(input.requester.principal_id) ||
      !Number.isSafeInteger(input.requester.identity_revision) || input.requester.identity_revision < 1)
    return {ok:false, reason:'invalid_requester'};
  if (!object(input.agent) || !nonEmpty(input.agent.passport_id) ||
      !Number.isSafeInteger(input.agent.passport_revision) || input.agent.passport_revision < 1)
    return {ok:false, reason:'invalid_agent'};
  if (!Array.isArray(input.capability_requests) || input.capability_requests.length < 1 || input.capability_requests.length > 32)
    return {ok:false, reason:'invalid_capability_requests'};
  const grant = input.delegation;
  if (!object(grant) || !nonEmpty(grant.grant_id) || !Array.isArray(grant.capabilities) ||
      !boundedUniqueMembers(grant.capabilities, 32) || !boundedUniqueMembers(grant.resources, 64) ||
      !Number.isSafeInteger(grant.policy_revision) ||
      grant.policy_revision < 1 || !Number.isFinite(grant.expires_at))
    return {ok:false, reason:'invalid_delegation'};
  // A grant is a subject-bound authority, not a reusable capability bag.
  // Bind it to the exact tenant, requester revision and selected agent.
  if (grant.tenant_id !== input.tenant_id ||
      grant.principal_id !== input.requester.principal_id ||
      grant.identity_revision !== input.requester.identity_revision ||
      grant.agent_passport_id !== input.agent.passport_id ||
      grant.agent_passport_revision !== input.agent.passport_revision)
    return {ok:false, reason:'delegation_subject_mismatch'};
  const targets = [];
  for (let requestIndex = 0; requestIndex < input.capability_requests.length; requestIndex++) {
    const request = input.capability_requests[requestIndex];
    if (!object(request) || !nonEmpty(request.capability_id) || !Number.isSafeInteger(request.version) ||
        request.version < 1 || !nonEmpty(request.resource_id) || !object(request.arguments))
      return {ok:false, reason:'invalid_capability_request'};
    const key = request.capability_id + '\0' + request.resource_id;
    if (boundedContains(targets, key)) return {ok:false, reason:'duplicate_capability_target'};
    if (!boundedContains(grant.capabilities, request.capability_id) || !boundedContains(grant.resources, request.resource_id))
      return {ok:false, reason:'request_outside_delegation'};
    targets[targets.length] = key;
  }
  if (!Number.isFinite(input.deadline) || input.deadline > grant.expires_at ||
      !Array.isArray(input.context_refs) || input.context_refs.length > 64)
    return {ok:false, reason:'invalid_deadline_or_context'};
  for (let refIndex = 0; refIndex < input.context_refs.length; refIndex++) {
    const ref = input.context_refs[refIndex];
    if (!object(ref) || !nonEmpty(ref.ref_id) || ref.tenant_id !== input.tenant_id ||
        !nonEmpty(ref.owner) || !nonEmpty(ref.scope)) return {ok:false, reason:'invalid_context_ref'};
  }
  return {ok:true, digest:digest(input)};
}

function snapshotWorkUnit(input) {
  const checked = validateWorkUnit(input);
  if (!checked.ok) return checked;
  return {ok:true, envelope:freezeDeep(JSON.parse(canonical(input))), digest:checked.digest};
}
function attenuateDelegation(parent, child) {
  if (!object(parent) || !object(child)) return false;
  try { canonical(parent); canonical(child); } catch { return false; }
  if (!Array.isArray(parent.capabilities) ||
      !Array.isArray(parent.resources) || !Array.isArray(child.capabilities) || !Array.isArray(child.resources)) return false;
  if (!boundedUniqueMembers(parent.capabilities, 32) || !boundedUniqueMembers(child.capabilities, 32) ||
      !boundedUniqueMembers(parent.resources, 64) || !boundedUniqueMembers(child.resources, 64)) return false;
  // Attenuation may narrow authority, but it cannot change or omit the execution subject.
  const subjectKeys = ['tenant_id','principal_id','agent_passport_id'];
  for (let index = 0; index < subjectKeys.length; index++) {
    const key = subjectKeys[index];
    if (!nonEmpty(parent[key]) || !nonEmpty(child[key]) || parent[key] !== child[key]) return false;
  }
  const revisionKeys = ['identity_revision','agent_passport_revision'];
  for (let index = 0; index < revisionKeys.length; index++) {
    const key = revisionKeys[index];
    if (!Number.isSafeInteger(parent[key]) || parent[key] < 1 ||
        !Number.isSafeInteger(child[key]) || child[key] < 1 || parent[key] !== child[key]) return false;
  }
  return boundedSubset(child.capabilities, parent.capabilities) &&
    boundedSubset(child.resources, parent.resources) &&
    Number.isFinite(parent.expires_at) && Number.isFinite(child.expires_at) && child.expires_at <= parent.expires_at;
}
function bindApproval(plan, args, destination, policyRevision) {
  if (!nonEmpty(destination) || !Number.isSafeInteger(policyRevision) || policyRevision < 1) return null;
  try { return digest({plan,args,destination,policy_revision:policyRevision}); } catch { return null; }
}
function approvalMatches(binding, plan, args, destination, policyRevision) {
  const expected = bindApproval(plan,args,destination,policyRevision);
  return typeof binding === 'string' && expected !== null && binding === expected;
}
function runWorkUnitTests() {
  const tests=[];
  const check=(name,ok)=>{if(!ok)throw Error(name);tests.push(name);};
  const envelope={
    schema_version:1,work_unit_id:'wu-1',tenant_id:'tenant-a',
    requester:{principal_id:'user-1',identity_revision:3},
    agent:{passport_id:'agent-1',passport_revision:2},purpose:'prepare draft',
    capability_requests:[{capability_id:'ticket.read',version:1,resource_id:'ticket-7',arguments:{include_notes:false}}],
    delegation:{grant_id:'grant-1',tenant_id:'tenant-a',principal_id:'user-1',identity_revision:3,
      agent_passport_id:'agent-1',agent_passport_revision:2,
      capabilities:['ticket.read'],resources:['ticket-7'],expires_at:500,policy_revision:8},
    deadline:400,idempotency_key:'effect-1',
    context_refs:[{ref_id:'ctx-1',tenant_id:'tenant-a',owner:'user-1',scope:'ticket.read'}]
  };
  check('valid envelope accepted',validateWorkUnit(envelope).ok);
  const setHas = Set.prototype.has, setAdd = Set.prototype.add, setDelete = Set.prototype.delete;
  try {
    Set.prototype.has = Set.prototype.add = Set.prototype.delete = () => { throw new Error('mutable Set prototype must not run'); };
    check('validation avoids mutable Set prototype',validateWorkUnit(envelope).ok);
    check('attenuation avoids mutable Set prototype',attenuateDelegation(envelope.delegation,{...envelope.delegation,capabilities:['ticket.read'],resources:['ticket-7'],expires_at:450}));
  } finally {
    Set.prototype.has = setHas; Set.prototype.add = setAdd; Set.prototype.delete = setDelete;
  }
  const originalIterator = Array.prototype[Symbol.iterator];
  let iteratorSafeValidation, iteratorSafeSnapshot;
  try {
    Array.prototype[Symbol.iterator] = function* () { throw new Error('mutable Array iterator must not run'); };
    iteratorSafeValidation = validateWorkUnit(envelope).ok;
    iteratorSafeSnapshot = snapshotWorkUnit(envelope).ok;
  } finally {
    Array.prototype[Symbol.iterator] = originalIterator;
  }
  check('canonical validation avoids mutable Array iterator', iteratorSafeValidation);
  check('snapshot avoids mutable Array iterator', iteratorSafeSnapshot);
  const originalSome = Array.prototype.some;
  const originalSort = Array.prototype.sort;
  let intrinsicSafeValidation, intrinsicSafeSnapshot;
  try {
    Array.prototype.some = () => { throw new Error('mutable Array.prototype.some must not run'); };
    Array.prototype.sort = () => { throw new Error('mutable Array.prototype.sort must not run'); };
    intrinsicSafeValidation = validateWorkUnit(envelope).ok;
    intrinsicSafeSnapshot = snapshotWorkUnit(envelope).ok;
  } finally {
    Array.prototype.some = originalSome;
    Array.prototype.sort = originalSort;
  }
  check('canonical validation avoids mutable Array.prototype.some and sort', intrinsicSafeValidation);
  check('snapshot avoids mutable Array.prototype.some and sort', intrinsicSafeSnapshot);
  const originalJoin = Array.prototype.join;
  let joinSafeValidation, joinSafeAttenuation;
  try {
    Array.prototype.join = () => { throw new Error('mutable Array.prototype.join must not run'); };
    joinSafeValidation = validateWorkUnit(envelope).ok;
    joinSafeAttenuation = attenuateDelegation(envelope.delegation,
      {...envelope.delegation,capabilities:['ticket.read'],resources:['ticket-7'],expires_at:450});
  } finally {
    Array.prototype.join = originalJoin;
  }
  check('canonical validation avoids mutable Array.prototype.join',joinSafeValidation);
  check('attenuation avoids mutable Array.prototype.join',joinSafeAttenuation);
  const originalPop = Array.prototype.pop;
  try {
    Array.prototype.pop = () => { throw new Error('mutable Array.prototype.pop must not run'); };
    check('canonical traversal avoids mutable Array.prototype.pop',validateWorkUnit(envelope).ok);
    check('attenuation canonical traversal avoids mutable Array.prototype.pop',
      attenuateDelegation(envelope.delegation,{...envelope.delegation,capabilities:['ticket.read'],resources:['ticket-7'],expires_at:450}));
  } finally {
    Array.prototype.pop = originalPop;
  }
  const originalPush = Array.prototype.push;
  let pushSafeValidation, pushSafeAttenuation;
  try {
    Array.prototype.push = () => { throw new Error('mutable Array.prototype.push must not run'); };
    pushSafeValidation = validateWorkUnit(envelope).ok;
    pushSafeAttenuation = attenuateDelegation(envelope.delegation,
      {...envelope.delegation,capabilities:['ticket.read'],resources:['ticket-7'],expires_at:450});
  } finally {
    Array.prototype.push = originalPush;
  }
  check('canonical validation avoids mutable Array.prototype.push',pushSafeValidation);
  check('attenuation avoids mutable Array.prototype.push',pushSafeAttenuation);
  const originalEvery = Array.prototype.every;
  const originalIncludes = Array.prototype.includes;
  try {
    Array.prototype.every = () => { throw new Error('mutable Array.prototype.every must not run'); };
    Array.prototype.includes = () => { throw new Error('mutable Array.prototype.includes must not run'); };
    check('grant validation avoids mutable Array iteration helpers',validateWorkUnit(envelope).ok);
  } finally {
    Array.prototype.every = originalEvery;
    Array.prototype.includes = originalIncludes;
  }
  const grantCap32 = ['ticket.read', ...Array.from({length:31}, (_, index) => 'capability.' + index)];
  const grantCap33 = [...grantCap32, 'capability.31'];
  const grantResource64 = ['ticket-7', ...Array.from({length:63}, (_, index) => 'resource-' + index)];
  const grantResource65 = [...grantResource64, 'resource-63'];
  check('32 grant capabilities accepted at exact limit',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,capabilities:grantCap32}}).ok);
  check('33 grant capabilities rejected above limit',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,capabilities:grantCap33}}).reason==='invalid_delegation');
  check('duplicate grant capabilities rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,capabilities:['ticket.read','ticket.read']}}).reason==='invalid_delegation');
  check('64 grant resources accepted at exact limit',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,resources:grantResource64}}).ok);
  check('65 grant resources rejected above limit',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,resources:grantResource65}}).reason==='invalid_delegation');
  check('duplicate grant resources rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,resources:['ticket-7','ticket-7']}}).reason==='invalid_delegation');
  let proxyTraps = 0;
  const trap = () => { proxyTraps++; throw new Error('proxy trap must not run'); };
  const proxyEnvelope = new Proxy(envelope, {
    getPrototypeOf: trap, ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap
  });
  check('proxy envelope rejected before traps',!validateWorkUnit(proxyEnvelope).ok && proxyTraps === 0);
  const proxyRequests = new Proxy([...envelope.capability_requests], {
    getPrototypeOf: trap, ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap
  });
  check('nested proxy array rejected before traps',
    !validateWorkUnit({...envelope,capability_requests:proxyRequests}).ok && proxyTraps === 0);
  const proxyRequest = new Proxy(envelope.capability_requests[0], {
    getPrototypeOf: trap, ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap
  });
  check('nested proxy record rejected before traps',
    !validateWorkUnit({...envelope,capability_requests:[proxyRequest]}).ok && proxyTraps === 0);
  const hiddenIndex = [envelope.capability_requests[0]];
  Object.defineProperty(hiddenIndex,'0',{value:envelope.capability_requests[0],enumerable:false});
  check('non-enumerable array index rejected',
    !validateWorkUnit({...envelope,capability_requests:hiddenIndex}).ok);
  const foreignRequests = runInNewContext('[]');
  foreignRequests.push(envelope.capability_requests[0]);
  check('cross-realm arrays rejected',
    !validateWorkUnit({...envelope,capability_requests:foreignRequests}).ok);
  check('unsupported schema rejected',validateWorkUnit({...envelope,schema_version:2}).reason==='unsupported_schema');
  check('unknown authority field rejected',validateWorkUnit({...envelope,is_admin:true}).reason==='unknown_field');
  check('duplicate capability target rejected',validateWorkUnit({...envelope,capability_requests:[...envelope.capability_requests,envelope.capability_requests[0]]}).reason==='duplicate_capability_target');
  check('cross-tenant context rejected',validateWorkUnit({...envelope,context_refs:[{...envelope.context_refs[0],tenant_id:'tenant-b'}]}).reason==='invalid_context_ref');
  check('capability outside delegation rejected',validateWorkUnit({...envelope,capability_requests:[{...envelope.capability_requests[0],capability_id:'ticket.send'}]}).reason==='request_outside_delegation');
  check('resource outside delegation rejected',validateWorkUnit({...envelope,capability_requests:[{...envelope.capability_requests[0],resource_id:'ticket-8'}]}).reason==='request_outside_delegation');
  check('deadline beyond grant expiry rejected',validateWorkUnit({...envelope,deadline:501}).reason==='invalid_deadline_or_context');
  check('grant from another tenant rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,tenant_id:'tenant-b'}}).reason==='delegation_subject_mismatch');
  check('grant for another requester rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,principal_id:'user-2'}}).reason==='delegation_subject_mismatch');
  check('grant for stale identity revision rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,identity_revision:2}}).reason==='delegation_subject_mismatch');
  check('grant for another agent passport rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,agent_passport_id:'agent-2'}}).reason==='delegation_subject_mismatch');
  check('grant for stale agent passport revision rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,agent_passport_revision:1}}).reason==='delegation_subject_mismatch');
  check('grant for newer agent passport revision rejected',
    validateWorkUnit({...envelope,delegation:{...envelope.delegation,agent_passport_revision:3}}).reason==='delegation_subject_mismatch');
  const snap=snapshotWorkUnit(envelope);
  envelope.capability_requests[0].arguments.include_notes=true;
  check('snapshot detached from caller mutation',snap.envelope.capability_requests[0].arguments.include_notes===false);
  check('snapshot deeply immutable',Object.isFrozen(snap.envelope.capability_requests[0].arguments));
  const parent={tenant_id:'tenant-a',principal_id:'user-1',identity_revision:3,
    agent_passport_id:'agent-1',agent_passport_revision:2,
    capabilities:['ticket.read','ticket.draft'],resources:['ticket-7','ticket-8'],expires_at:500};
  const proxyCapabilities = new Proxy(['ticket.read'], {
    getPrototypeOf: trap, ownKeys: trap, get: trap, getOwnPropertyDescriptor: trap
  });
  check('proxy delegation arrays rejected before traps',
    !attenuateDelegation({capabilities:proxyCapabilities,resources:['ticket-7'],expires_at:500},
                         {capabilities:['ticket.read'],resources:['ticket-7'],expires_at:400}) && proxyTraps === 0);
  const child={...parent,capabilities:['ticket.read'],resources:['ticket-7'],expires_at:400};
  check('attenuated delegation accepted',attenuateDelegation(parent,child));
  for (const field of ['capabilities','resources']) {
    const valid = field === 'capabilities' ? ['ticket.read'] : ['ticket-7'];
    const invalidSets = [[7], [''], ['duplicate','duplicate'], Array(65).fill('x')];
    for (const values of invalidSets) {
      check('malformed child delegation members rejected: '+field,
        !attenuateDelegation(parent,{...child,[field]:values}));
      check('malformed parent delegation members rejected: '+field,
        !attenuateDelegation({...parent,[field]:values},child));
    }
    check('valid child delegation member set retained: '+field,
      attenuateDelegation(parent,{...child,[field]:valid}));
  }
  const cap32 = Array.from({length:32}, (_, index) => 'capability.' + index);
  const cap33 = [...cap32, 'capability.32'];
  const resource64 = Array.from({length:64}, (_, index) => 'resource-' + index);
  const resource65 = [...resource64, 'resource-64'];
  check('32 capability members accepted at exact limit',
    attenuateDelegation({...parent,capabilities:cap32},{...child,capabilities:[cap32[0]]}));
  check('33 capability members rejected above limit',
    !attenuateDelegation({...parent,capabilities:cap33},child));
  check('64 resource members accepted at exact limit',
    attenuateDelegation({...parent,resources:resource64},{...child,resources:[resource64[0]]}));
  check('65 resource members rejected above limit',
    !attenuateDelegation({...parent,resources:resource65},child));
  for (const field of ['tenant_id','principal_id','identity_revision','agent_passport_id','agent_passport_revision']) {
    const incompleteParent={...parent}, incompleteChild={...child};
    delete incompleteParent[field]; delete incompleteChild[field];
    check('missing delegation subject rejected: '+field,
      !attenuateDelegation(incompleteParent,incompleteChild));
  }
  for (const [field,value] of Object.entries({tenant_id:'tenant-b',principal_id:'user-2',identity_revision:4,
       agent_passport_id:'agent-2',agent_passport_revision:3}))
    check('delegation subject change rejected: '+field,
      !attenuateDelegation(parent,{...child,[field]:value}));
  for (const field of ['tenant_id','principal_id','agent_passport_id']) {
    for (const value of ['', '   ', 7, 'x'.repeat(257), null]) {
      check('malformed parent subject rejected: '+field+':'+String(value),
        !attenuateDelegation({...parent,[field]:value},child));
      check('malformed child subject rejected: '+field+':'+String(value),
        !attenuateDelegation(parent,{...child,[field]:value}));
    }
  }
  for (const field of ['identity_revision','agent_passport_revision']) {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', NaN, Infinity, null]) {
      check('malformed parent revision rejected: '+field+':'+String(value),
        !attenuateDelegation({...parent,[field]:value},child));
      check('malformed child revision rejected: '+field+':'+String(value),
        !attenuateDelegation(parent,{...child,[field]:value}));
    }
  }
  check('capability expansion rejected',!attenuateDelegation(parent,{...child,capabilities:['ticket.send']}));
  check('resource expansion rejected',!attenuateDelegation(parent,{capabilities:['ticket.read'],resources:['ticket-9'],expires_at:400}));
  check('delegation expiry extension rejected',!attenuateDelegation(parent,{capabilities:['ticket.read'],resources:['ticket-7'],expires_at:501}));
  const approval=bindApproval({steps:['draft']},{body:'hello'},'ticket-7',8);
  check('exact approval binding accepted',approvalMatches(approval,{steps:['draft']},{body:'hello'},'ticket-7',8));
  check('changed arguments invalidate approval',!approvalMatches(approval,{steps:['draft']},{body:'changed'},'ticket-7',8));
  check('changed destination invalidates approval',!approvalMatches(approval,{steps:['draft']},{body:'hello'},'ticket-8',8));
  check('changed policy invalidates approval',!approvalMatches(approval,{steps:['draft']},{body:'hello'},'ticket-7',9));
  const accessor={...snapshotWorkUnit(envelope).envelope};
  Object.defineProperty(accessor,'purpose',{get(){return 'forged';},enumerable:true});
  check('accessor payload rejected',!validateWorkUnit(accessor).ok);
  return tests;
}
export {validateWorkUnit,snapshotWorkUnit,attenuateDelegation,bindApproval,approvalMatches,runWorkUnitTests};
