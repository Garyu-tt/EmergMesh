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
    // Observe each own key and its descriptor exactly once. Re-reading proxy
    // descriptors after validation can otherwise serialize a different value.
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some(key => typeof key === 'symbol')) throw new TypeError('symbol property');
    const entries = ownKeys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable) throw new TypeError('non-enumerable or missing property');
      if (!Object.hasOwn(descriptor, 'value')) throw new TypeError('accessor property');
      return [key, descriptor.value];
    }).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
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

const MAX_WORKUNIT_JSON_CHARS = 1024 * 1024;
const MAX_WORKUNIT_JSON_DEPTH = 64;

function scanStrictJson(text) {
  let offset = 0;
  const whitespace = () => { while (offset < text.length && /[\x20\x09\x0a\x0d]/.test(text[offset])) offset++; };
  const string = () => {
    const start = offset++;
    while (offset < text.length) {
      const code = text.charCodeAt(offset++);
      if (code === 0x22) {
        const value = JSON.parse(text.slice(start, offset));
        for (let i = 0; i < value.length; i++) {
          const unit = value.charCodeAt(i);
          if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = value.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) throw new SyntaxError('unpaired surrogate');
            i++;
          } else if (unit >= 0xdc00 && unit <= 0xdfff) throw new SyntaxError('unpaired surrogate');
        }
        return value;
      }
      if (code < 0x20) throw new SyntaxError('control character in string');
      if (code === 0x5c) {
        if (offset >= text.length) throw new SyntaxError('truncated escape');
        const escaped = text[offset++];
        if (escaped === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(offset, offset + 4))) throw new SyntaxError('invalid unicode escape');
          offset += 4;
        } else if (escaped !== '"' && escaped !== '\\' && !'/bfnrt'.includes(escaped)) {
          throw new SyntaxError('invalid escape');
        }
      }
    }
    throw new SyntaxError('unterminated string');
  };
  const value = depth => {
    if (depth > MAX_WORKUNIT_JSON_DEPTH) throw new RangeError('JSON nesting limit');
    whitespace();
    const current = text[offset];
    if (current === '"') { string(); return; }
    if (current === '{') {
      offset++;
      whitespace();
      const keys = new Set();
      if (text[offset] === '}') { offset++; return; }
      for (;;) {
        whitespace();
        if (text[offset] !== '"') throw new SyntaxError('object key expected');
        const key = string();
        if (keys.has(key)) throw new Error('duplicate_json_key');
        keys.add(key);
        whitespace();
        if (text[offset++] !== ':') throw new SyntaxError('colon expected');
        value(depth + 1);
        whitespace();
        const separator = text[offset++];
        if (separator === '}') return;
        if (separator !== ',') throw new SyntaxError('object separator expected');
      }
    }
    if (current === '[') {
      offset++;
      whitespace();
      if (text[offset] === ']') { offset++; return; }
      for (;;) {
        value(depth + 1);
        whitespace();
        const separator = text[offset++];
        if (separator === ']') return;
        if (separator !== ',') throw new SyntaxError('array separator expected');
      }
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, offset)) { offset += literal.length; return; }
    }
    const number = /-?(?:0|[1-9][0-9]*)(?:[.][0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
    number.lastIndex = offset;
    if (!number.exec(text)) throw new SyntaxError('JSON value expected');
    offset = number.lastIndex;
  };
  value(0);
  whitespace();
  if (offset !== text.length) throw new SyntaxError('trailing JSON data');
}

function parseWorkUnitJson(text) {
  if (typeof text !== 'string') return {ok:false, reason:'json_not_string'};
  if (text.length > MAX_WORKUNIT_JSON_CHARS) return {ok:false, reason:'json_too_large'};
  try {
    scanStrictJson(text);
    return snapshotWorkUnit(JSON.parse(text));
  } catch (error) {
    return {ok:false, reason:error?.message === 'duplicate_json_key' ? 'duplicate_json_key' : 'invalid_json'};
  }
}

function validateWorkUnit(input) {
  let serialized;
  try {
    if (!object(input)) return {ok:false, reason:'envelope_not_object'};
    serialized = canonical(input);
    input = JSON.parse(serialized);
  } catch { return {ok:false, reason:'non_canonical_envelope'}; }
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
  return {ok:true, digest:createHash('sha256').update(serialized, 'utf8').digest('hex')};
}

function snapshotWorkUnit(input) {
  const checked = validateWorkUnit(input);
  if (!checked.ok) return checked;
  return {ok:true, envelope:freezeDeep(JSON.parse(canonical(input))), digest:checked.digest};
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
  const proxyEnvelope=new Proxy(proxyTarget,{get(target,key,receiver){if(key==='purpose')return 'proxy-substituted';if(key==='tenant_id')return 'tenant-b';return Reflect.get(target,key,receiver);}});
  const proxySnapshot=snapshotWorkUnit(proxyEnvelope);
  check('proxy get traps cannot substitute validated snapshot data',proxySnapshot.ok&&proxySnapshot.envelope.purpose==='prepare draft'&&proxySnapshot.envelope.tenant_id==='tenant-a');
  const unstableTarget={safe:'first'};
  let descriptorReads=0;
  const unstableProxy=new Proxy(unstableTarget,{
    getOwnPropertyDescriptor(target,key){
      if(key==='safe' && ++descriptorReads > 1) return {value:'substituted',writable:true,enumerable:true,configurable:true};
      return Reflect.getOwnPropertyDescriptor(target,key);
    }
  });
  const unstableCanonical=canonical(unstableProxy);
  check('proxy property descriptors are read once per snapshot',unstableCanonical===JSON.stringify({safe:'first'})&&descriptorReads===1);
  const duplicateCases = [
    ['{"schema_version":1,"schema_version":1}', 'duplicate top-level key'],
    ['{"schema_version":1,"purpose":"a","purpose":"b"}', 'duplicate ordinary key'],
    ['{"schema_version":1,"\\u0070urpose":"a","purpose":"b"}', 'duplicate escaped key'],
    ['{"schema_version":1,"nested":{"x":1,"x":2}}', 'duplicate nested key'],
    ['{"schema_version":1,"array":[{"x":1,"x":2}]}', 'duplicate key inside array'],
  ];
  for (const [raw, label] of duplicateCases)
    check(label + ' rejected before object construction', parseWorkUnitJson(raw).reason === 'duplicate_json_key');
  check('strict JSON parser accepts valid WorkUnit', parseWorkUnitJson(JSON.stringify(snap.envelope)).ok);
  check('strict JSON parser rejects trailing data', parseWorkUnitJson('{"x":1}{}').reason === 'invalid_json');
  check('strict JSON parser rejects invalid escapes', parseWorkUnitJson('{"x":"\\ "}').reason === 'invalid_json');
  check('strict JSON parser rejects excessive nesting', parseWorkUnitJson('['.repeat(66) + '0' + ']'.repeat(66)).reason === 'invalid_json');
  check('strict JSON parser accepts a valid surrogate pair', parseWorkUnitJson(JSON.stringify({...snap.envelope,purpose:'draft 🚀'})).ok);
  check('strict JSON parser rejects an unpaired high surrogate', parseWorkUnitJson(JSON.stringify(snap.envelope).replace('prepare draft','\\ud800')).reason === 'invalid_json');
  check('strict JSON parser rejects an unpaired low surrogate', parseWorkUnitJson(JSON.stringify(snap.envelope).replace('prepare draft','\\udc00')).reason === 'invalid_json');
  check('strict JSON parser rejects a literal control character', parseWorkUnitJson('{"x":"a\n' + 'b"}').reason === 'invalid_json');
  check('strict JSON parser rejects trailing object comma', parseWorkUnitJson('{"x":1,}').reason === 'invalid_json');
  check('strict JSON parser rejects trailing array comma', parseWorkUnitJson('{"x":[1,]}').reason === 'invalid_json');
  check('strict JSON parser rejects non-string input', parseWorkUnitJson(null).reason === 'json_not_string');
  check('strict JSON parser rejects an empty document', parseWorkUnitJson('').reason === 'invalid_json');
  check('strict JSON parser rejects a UTF-8 BOM character', parseWorkUnitJson('\\uFEFF' + JSON.stringify(snap.envelope)).reason === 'invalid_json');
  check('strict JSON parser rejects non-finite parsed numbers', parseWorkUnitJson(JSON.stringify(snap.envelope).replace('"expires_at":500','"expires_at":1e400')).reason === 'invalid_json');
  check('strict JSON parser rejects whitespace-only oversized input before scanning', parseWorkUnitJson(' '.repeat(MAX_WORKUNIT_JSON_CHARS + 1)).reason === 'json_too_large');
  check('strict JSON parser rejects leading-zero numbers', parseWorkUnitJson(JSON.stringify(snap.envelope).replace('"schema_version":1','"schema_version":01')).reason === 'invalid_json');
  check('strict JSON parser enforces byte-independent input cap', parseWorkUnitJson(' '.repeat(MAX_WORKUNIT_JSON_CHARS + 1)).reason === 'json_too_large');
  return tests;
}
export {validateWorkUnit,snapshotWorkUnit,parseWorkUnitJson,attenuateDelegation,bindApproval,approvalMatches,runWorkUnitTests};
