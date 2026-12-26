import {createHash} from 'node:crypto';

const KEYS = new Set(['schema_version','work_unit_id','tenant_id','requester','agent','purpose','capability_requests','delegation','deadline','idempotency_key','context_refs']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 256;

function canonical(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || seen.has(value) || (!Array.isArray(value) && !object(value))) throw new TypeError('non-canonical value');
  seen.add(value);
  let result;
  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key === 'symbol' || (key !== 'length' && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))))
      throw new TypeError('array has non-index properties');
    const items = [];
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('sparse or accessor array');
      items.push(canonical(descriptor.value, seen));
    }
    result = '[' + items.join(',') + ']';
  }
  else {
    // Take one descriptor snapshot. Re-querying a Proxy descriptor while
    // serializing can otherwise validate one value and hash another.
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some(key => typeof key === 'symbol')) throw new TypeError('symbol property');
    const entries = [];
    for (const key of ownKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value'))
        throw new TypeError('accessor or non-enumerable property');
      entries.push([key, descriptor.value]);
    }
    entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    result = '{' + entries.map(([key, item]) =>
      JSON.stringify(key) + ':' + canonical(item, seen)).join(',') + '}';
  }
  seen.delete(value);
  return result;
}
const digest = value => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

function validatePlainWorkUnit(input) {
  if (Object.keys(input).some(key => !KEYS.has(key))) return {ok:false, reason:'unknown_field'};
  if (input.schema_version !== 1) return {ok:false, reason:'unsupported_schema'};
  for (const key of ['work_unit_id','tenant_id','purpose','idempotency_key'])
    if (!nonEmpty(input[key])) return {ok:false, reason:'invalid_' + key};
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
      !Array.isArray(grant.resources) || !grant.capabilities.every(nonEmpty) ||
      !grant.resources.every(nonEmpty) || !Number.isSafeInteger(grant.policy_revision) ||
      grant.policy_revision < 1 || !Number.isFinite(grant.expires_at))
    return {ok:false, reason:'invalid_delegation'};
  const targets = new Set();
  for (const request of input.capability_requests) {
    if (!object(request) || !nonEmpty(request.capability_id) || !Number.isSafeInteger(request.version) ||
        request.version < 1 || !nonEmpty(request.resource_id) || !object(request.arguments))
      return {ok:false, reason:'invalid_capability_request'};
    const key = request.capability_id + '\0' + request.resource_id;
    if (targets.has(key)) return {ok:false, reason:'duplicate_capability_target'};
    if (!grant.capabilities.includes(request.capability_id) || !grant.resources.includes(request.resource_id))
      return {ok:false, reason:'request_outside_delegation'};
    targets.add(key);
  }
  if (!Number.isFinite(input.deadline) || input.deadline > grant.expires_at ||
      !Array.isArray(input.context_refs) || input.context_refs.length > 64)
    return {ok:false, reason:'invalid_deadline_or_context'};
  for (const ref of input.context_refs)
    if (!object(ref) || !nonEmpty(ref.ref_id) || ref.tenant_id !== input.tenant_id ||
        !nonEmpty(ref.owner) || !nonEmpty(ref.scope)) return {ok:false, reason:'invalid_context_ref'};
  return {ok:true};
}

function inspectWorkUnit(input) {
  let encoded;
  let envelope;
  try {
    if (!object(input)) return {ok:false, reason:'envelope_not_object'};
    encoded = canonical(input);
    envelope = JSON.parse(encoded);
  } catch {
    return {ok:false, reason:'non_canonical_envelope'};
  }
  // All semantic checks operate on the exact detached value that will be
  // returned and hashed, never on caller-controlled Proxy get traps.
  const checked = validatePlainWorkUnit(envelope);
  if (!checked.ok) return checked;
  return {ok:true, envelope, digest:createHash('sha256').update(encoded, 'utf8').digest('hex')};
}

function validateWorkUnit(input) {
  const checked = inspectWorkUnit(input);
  return checked.ok ? {ok:true, digest:checked.digest} : checked;
}

function snapshotWorkUnit(input) {
  const checked = inspectWorkUnit(input);
  if (!checked.ok) return checked;
  return {ok:true, envelope:freezeDeep(checked.envelope), digest:checked.digest};
}

function attenuateDelegation(parent, child) {
  if (!object(parent) || !object(child) || !Array.isArray(parent.capabilities) ||
      !Array.isArray(parent.resources) || !Array.isArray(child.capabilities) || !Array.isArray(child.resources)) return false;
  return child.capabilities.every(v => parent.capabilities.includes(v)) &&
    child.resources.every(v => parent.resources.includes(v)) &&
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
    delegation:{grant_id:'grant-1',capabilities:['ticket.read'],resources:['ticket-7'],expires_at:500,policy_revision:8},
    deadline:400,idempotency_key:'effect-1',
    context_refs:[{ref_id:'ctx-1',tenant_id:'tenant-a',owner:'user-1',scope:'ticket.read'}]
  };
  check('valid envelope accepted',validateWorkUnit(envelope).ok);
  check('unsupported schema rejected',validateWorkUnit({...envelope,schema_version:2}).reason==='unsupported_schema');
  check('unknown authority field rejected',validateWorkUnit({...envelope,is_admin:true}).reason==='unknown_field');
  check('duplicate capability target rejected',validateWorkUnit({...envelope,capability_requests:[...envelope.capability_requests,envelope.capability_requests[0]]}).reason==='duplicate_capability_target');
  check('cross-tenant context rejected',validateWorkUnit({...envelope,context_refs:[{...envelope.context_refs[0],tenant_id:'tenant-b'}]}).reason==='invalid_context_ref');
  check('capability outside delegation rejected',validateWorkUnit({...envelope,capability_requests:[{...envelope.capability_requests[0],capability_id:'ticket.send'}]}).reason==='request_outside_delegation');
  check('resource outside delegation rejected',validateWorkUnit({...envelope,capability_requests:[{...envelope.capability_requests[0],resource_id:'ticket-8'}]}).reason==='request_outside_delegation');
  check('deadline beyond grant expiry rejected',validateWorkUnit({...envelope,deadline:501}).reason==='invalid_deadline_or_context');
  const snap=snapshotWorkUnit(envelope);
  envelope.capability_requests[0].arguments.include_notes=true;
  check('snapshot detached from caller mutation',snap.envelope.capability_requests[0].arguments.include_notes===false);
  check('snapshot deeply immutable',Object.isFrozen(snap.envelope.capability_requests[0].arguments));
  const parent={capabilities:['ticket.read','ticket.draft'],resources:['ticket-7','ticket-8'],expires_at:500};
  check('attenuated delegation accepted',attenuateDelegation(parent,{capabilities:['ticket.read'],resources:['ticket-7'],expires_at:400}));
  check('capability expansion rejected',!attenuateDelegation(parent,{capabilities:['ticket.send'],resources:['ticket-7'],expires_at:400}));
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
  const proxyTarget=JSON.parse(JSON.stringify(envelope));
  const proxyEnvelope=new Proxy(proxyTarget,{get(target,key,receiver){if(key==='purpose')return 'proxy-substituted';return Reflect.get(target,key,receiver);}});
  const proxySnapshot=snapshotWorkUnit(proxyEnvelope);
  check('proxy get trap cannot substitute canonical snapshot data',proxySnapshot.ok&&proxySnapshot.envelope.purpose==='prepare draft');
  const invalidDeadline={...JSON.parse(JSON.stringify(envelope)),deadline:600};
  const deadlineProxy=new Proxy(invalidDeadline,{get(target,key,receiver){if(key==='deadline')return 400;return Reflect.get(target,key,receiver);}});
  check('proxy get trap cannot validate a different deadline than the snapshot',!snapshotWorkUnit(deadlineProxy).ok);
  let purposeDescriptorReads=0;
  const descriptorProxy=new Proxy(JSON.parse(JSON.stringify(envelope)),{getOwnPropertyDescriptor(target,key){
    const descriptor=Reflect.getOwnPropertyDescriptor(target,key);
    if(key==='purpose'&&descriptor&&++purposeDescriptorReads>1)return {...descriptor,value:'substituted'};
    return descriptor;
  }});
  const descriptorSnapshot=snapshotWorkUnit(descriptorProxy);
  check('canonical snapshot reads each own descriptor once',descriptorSnapshot.ok&&descriptorSnapshot.envelope.purpose==='prepare draft'&&purposeDescriptorReads===1);
  const hostilePrototypeProxy=new Proxy(JSON.parse(JSON.stringify(envelope)),{getPrototypeOf(){throw Error('hostile prototype trap');}});
  check('hostile top-level prototype trap fails closed',!snapshotWorkUnit(hostilePrototypeProxy).ok);
  return tests;
}
export {validateWorkUnit,snapshotWorkUnit,attenuateDelegation,bindApproval,approvalMatches,runWorkUnitTests};
