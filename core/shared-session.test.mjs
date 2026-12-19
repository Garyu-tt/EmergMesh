import test from 'node:test';
import assert from 'node:assert/strict';
import {validateSharedSessionState,sharedSessionTransition} from './shared-session.mjs';

const session = (revision, authorityRevision) => ({sessionId:'desk',tenant:'red',targetId:'desktop',ownerId:'owner',incarnationId:'first',revision,authorityRevision,controller:{kind:'local'},members:[],revoked:[]});
const state = (revision, authorityRevision) => ({sharedSessionsV1:{sessions:[session(revision,authorityRevision)]}});

test('persisted authority generation cannot exceed session revision',()=>{
  for (const [rev,gen] of [[1,2],[17,18],[Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER]])
    assert.throws(()=>validateSharedSessionState(state(rev,gen)),/invalid_shared_session_state/);
  for (const [rev,gen] of [[1,1],[17,2],[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER]])
    assert.doesNotThrow(()=>validateSharedSessionState(state(rev,gen)));
});

test('trusted registration and recovery preserve revision ordering',()=>{
  const s = {}, p = {host:true,tenant:'red',now:1};
  const args = {sessionId:'desk',targetId:'desktop',ownerId:'owner',incarnationId:'first'};
  assert.equal(sharedSessionTransition(s,'session.host-register',args,p).ok,true);
  assert.equal(sharedSessionTransition(s,'session.host-register',{...args,incarnationId:'second'},p).ok,true);
  assert.deepEqual([s.sharedSessionsV1.sessions[0].revision,s.sharedSessionsV1.sessions[0].authorityRevision],[2,2]);
  assert.doesNotThrow(()=>validateSharedSessionState(s));
});
