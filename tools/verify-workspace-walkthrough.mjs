import assert from 'node:assert/strict';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {openWorkspaceGateway} from '../api/workspace-gateway.mjs';

if (process.argv.length !== 2) {
 console.error('Usage: node tools/verify-workspace-walkthrough.mjs (no arguments)');
 process.exitCode = 2;
} else {
 await walkthrough();
}

async function walkthrough() {
 const GET = 'workspace.get', FREEZE = 'workspace.freeze', THAW = 'workspace.thaw', LIST = 'workspace.list';
 const red = Object.freeze({}), blue = Object.freeze({}), throwingVerifier = Object.freeze({});
 const grants = (workspaceId, kinds) => kinds.map(kind => ({kind, workspaceId}));
 const principals = new Map([
  [red, {id:'operator-red', tenant:'red', grants:grants('lab-red',[GET,FREEZE])}],
  [blue, {id:'observer-blue', tenant:'blue', grants:grants('lab-blue',[GET])}],
 ]);
 const list = {version:1, kind:LIST};
 const get = workspaceId => ({version:1, kind:GET, workspaceId});
 const freeze = {version:1, kind:FREEZE, workspaceId:'lab-red', requestId:'lab-freeze', expectedEpoch:1};
 const redBefore = {workspaceId:'lab-red', epoch:1, active:true};
 const redAfter = {workspaceId:'lab-red', epoch:2, active:false};
 const blueBefore = {workspaceId:'lab-blue', epoch:5, active:true};
 let verifierCalls = 0;
 const verifyPrincipal = context => {
  verifierCalls++;
  if(context===throwingVerifier)throw Error('host verifier unavailable');
  return principals.get(context);
 };
 const tempRoot = realpathSync(tmpdir());
 const prefix = 'emergmesh-walkthrough-';
 const dir = realpathSync(mkdtempSync(join(tempRoot,prefix)));
 if (dirname(dir) !== tempRoot || !basename(dir).startsWith(prefix)) throw Error('unexpected temporary directory');
 const database = join(dir,'workspace.sqlite');
 let gateway;
 let results;
 try {
  gateway = openWorkspaceGateway(database, {verifyPrincipal, initial:{workspaces:{
   'lab-red':{tenant:'red', epoch:1, active:true, owner:'internal-lab-host'},
   'lab-blue':{tenant:'blue', epoch:5, active:true, owner:'internal-lab-host'},
  }}});
  // Untrusted request shapes must be rejected before the host verifier runs.
  const invalid = {ok:false,reason:'invalid_request'};
  const callsBeforeInvalid = verifierCalls;
  const accessorRequest = {version:1, workspaceId:'lab-red'};
  Object.defineProperty(accessorRequest,'kind',{enumerable:true,get(){throw Error('must not invoke accessor')}});
  assert.deepEqual(await gateway.handle(red,accessorRequest),invalid);
  const forgedTenant = {...get('lab-red'),tenant:'blue'};
  assert.deepEqual(await gateway.handle(red,forgedTenant),invalid);
  const proxyRequest = new Proxy(get('lab-red'),{
   ownKeys(){throw Error('request proxy trap must not run')},
   getPrototypeOf(){throw Error('request proxy prototype trap must not run')}
  });
  assert.deepEqual(await gateway.handle(red,proxyRequest),invalid);
  assert.equal(verifierCalls,callsBeforeInvalid);

  // A host verifier returning a Proxy principal fails closed as denied.
  const trustedRed = principals.get(red);
  principals.set(red,new Proxy(trustedRed,{
   get(){throw Error('principal getter must not run')},
   ownKeys(){throw Error('principal ownKeys trap must not run')},
   getPrototypeOf(){throw Error('principal prototype trap must not run')}
  }));
  assert.deepEqual(await gateway.handle(red,get('lab-red')),{ok:false,reason:'denied'});
  principals.set(red,trustedRed);

  // Malformed trusted-principal envelopes must fail closed without invoking
  // accessors or Proxy traps embedded in the grants collection.
  const accessorGrant = {};
  Object.defineProperty(accessorGrant,'kind',{enumerable:true,get(){throw Error('grant accessor must not run')}});
  const hostileGrantProxy = new Proxy([grants('lab-red',[GET])[0]],{
   get(){throw Error('grant proxy trap must not run')},
   ownKeys(){throw Error('grant proxy ownKeys must not run')}
  });
  const hiddenTenantPrincipal = {...trustedRed};
  Object.defineProperty(hiddenTenantPrincipal,'tenant',{value:'red',enumerable:false});
  const hiddenIdPrincipal = {...trustedRed};
  Object.defineProperty(hiddenIdPrincipal,'id',{value:'operator-red',enumerable:false});
  const hiddenGrantsPrincipal = {...trustedRed};
  Object.defineProperty(hiddenGrantsPrincipal,'grants',{value:trustedRed.grants,enumerable:false});
  const hiddenKindGrant = {workspaceId:'lab-red'};
  Object.defineProperty(hiddenKindGrant,'kind',{value:GET,enumerable:false});
  const hiddenWorkspaceGrant = {kind:GET};
  Object.defineProperty(hiddenWorkspaceGrant,'workspaceId',{value:'lab-red',enumerable:false});
  const hiddenAccessorTenantPrincipal = {...trustedRed};
  Object.defineProperty(hiddenAccessorTenantPrincipal,'tenant',{enumerable:false,get(){throw Error('hidden tenant accessor must not run')}});
  const hiddenAccessorIdPrincipal = {...trustedRed};
  Object.defineProperty(hiddenAccessorIdPrincipal,'id',{enumerable:false,get(){throw Error('hidden id accessor must not run')}});
  const hiddenAccessorGrantsPrincipal = {...trustedRed};
  Object.defineProperty(hiddenAccessorGrantsPrincipal,'grants',{enumerable:false,get(){throw Error('hidden grants accessor must not run')}});
  const hiddenAccessorKindGrant = {workspaceId:'lab-red'};
  Object.defineProperty(hiddenAccessorKindGrant,'kind',{enumerable:false,get(){throw Error('hidden kind accessor must not run')}});
  const hiddenAccessorWorkspaceGrant = {kind:GET};
  Object.defineProperty(hiddenAccessorWorkspaceGrant,'workspaceId',{enumerable:false,get(){throw Error('hidden workspace accessor must not run')}});
  const symbolGrant = {kind:GET,workspaceId:'lab-red'};
  Object.defineProperty(symbolGrant,Symbol('unexpected'),{value:true});
  const symbolGrants = grants('lab-red',[GET]);
  Object.defineProperty(symbolGrants,Symbol('unexpected'),{value:true});
  const proxyDescriptorCalls = {principal:0,grants:0,grant:0};
  const descriptorTrapGrant = new Proxy(grants('lab-red',[GET])[0],{
   getOwnPropertyDescriptor(){proxyDescriptorCalls.grant++;throw Error('grant descriptor trap must not run')}
  });
  const descriptorTrapPrincipal = new Proxy(trustedRed,{
   getOwnPropertyDescriptor(){proxyDescriptorCalls.principal++;throw Error('principal descriptor trap must not run')}
  });
  const descriptorTrapGrants = new Proxy(grants('lab-red',[GET]),{
   getOwnPropertyDescriptor(){proxyDescriptorCalls.grants++;throw Error('grants descriptor trap must not run')}
  });
  const malformedPrincipals = [
   descriptorTrapPrincipal,
   {...trustedRed,grants:descriptorTrapGrants},
   {...trustedRed,grants:[descriptorTrapGrant]},
   {...trustedRed,grants:new Proxy([], {get(){throw Error('grants proxy trap must not run')}})},
   {...trustedRed,grants:[accessorGrant]},
   {...trustedRed,grants:new Array(257)},
   {...trustedRed,grants:[hostileGrantProxy]},
   {...trustedRed,grants:[{kind:'workspace.delete',workspaceId:'lab-red'}]},
   {...trustedRed,grants:[Object.create(null)]},
   {...trustedRed,tenant:'not a tenant'},
   {...trustedRed,admin:true},
   {...trustedRed,grants:[{kind:GET,workspaceId:'lab-red',admin:true}]},
   {...trustedRed,grants:Object.assign(grants('lab-red',[GET]),{admin:true})},
   hiddenTenantPrincipal,
   hiddenIdPrincipal,
   hiddenGrantsPrincipal,
   {...trustedRed,grants:[hiddenKindGrant]},
   {...trustedRed,grants:[hiddenWorkspaceGrant]},
   hiddenAccessorTenantPrincipal,
   hiddenAccessorIdPrincipal,
   hiddenAccessorGrantsPrincipal,
   {...trustedRed,grants:[hiddenAccessorKindGrant]},
   {...trustedRed,grants:[hiddenAccessorWorkspaceGrant]},
   {...trustedRed,grants:[symbolGrant]},
   {...trustedRed,grants:symbolGrants}
  ];
  for(const malformed of malformedPrincipals){
   principals.set(red,malformed);
   assert.deepEqual(await gateway.handle(red,get('lab-red')),{ok:false,reason:'denied'});
  }
  assert.deepEqual(proxyDescriptorCalls,{principal:0,grants:0,grant:0});
  principals.set(red,trustedRed);
  assert.deepEqual(await gateway.handle(throwingVerifier,get('lab-red')),{ok:false,reason:'denied'});

  const read = await gateway.handle(red,get('lab-red'));
  assert.deepEqual(read,{ok:true,workspace:redBefore});
  assert.deepEqual(await gateway.handle(blue,get('lab-blue')),{ok:true,workspace:blueBefore});
  const assignedBefore = await gateway.handle(red,list);
  assert.deepEqual(assignedBefore,{ok:true,workspaces:[redBefore]});
  assert.deepEqual(await gateway.handle(blue,list),{ok:true,workspaces:[blueBefore]});
  const crossTenantRead = await gateway.handle(red,get('lab-blue'));
  assert.deepEqual(crossTenantRead,{ok:false,reason:'denied'});
  const frozen = await gateway.handle(red,freeze);
  assert.deepEqual(frozen,{ok:true,replayed:false,workspace:redAfter});
  gateway.close();
  gateway = undefined;

  // Reopen the existing store without bootstrap state and repeat the same request.
  gateway = openWorkspaceGateway(database,{verifyPrincipal});
  const replay = await gateway.handle(red,freeze);
  assert.deepEqual(replay,{ok:true,replayed:true,workspace:redAfter});
  const persisted = await gateway.handle(red,get('lab-red'));
  assert.deepEqual(persisted,{ok:true,workspace:redAfter});
  const otherTenant = await gateway.handle(blue,get('lab-blue'));
  assert.deepEqual(otherTenant,{ok:true,workspace:blueBefore});
  const assignedAfter = await gateway.handle(red,list);
  assert.deepEqual(assignedAfter,{ok:true,workspaces:[redAfter]});
  assert.deepEqual(await gateway.handle(blue,list),{ok:true,workspaces:[blueBefore]});
  // A trusted policy update must take effect without restarting the gateway.
  const authorizedRed = principals.get(red);
  principals.set(red,{...authorizedRed, grants:[]});
  const listedAfterRevocation = await gateway.handle(red,list);
  const readAfterRevocation = await gateway.handle(red,get('lab-red'));
  const replayAfterRevocation = await gateway.handle(red,freeze);
  const denied = {ok:false,reason:'denied'};
  assert.deepEqual(listedAfterRevocation,{ok:true,workspaces:[]});
  assert.deepEqual(readAfterRevocation,denied);
  assert.deepEqual(replayAfterRevocation,denied);
  assert.deepEqual(await gateway.handle(blue,list),{ok:true,workspaces:[blueBefore]});

  principals.set(red,authorizedRed);
  const replayAfterRegrant = await gateway.handle(red,freeze);
  assert.deepEqual(replayAfterRegrant,replay);
  assert.deepEqual(await gateway.handle(red,list),assignedAfter);
  const thaw = {version:1, kind:THAW, workspaceId:'lab-red', requestId:'lab-thaw', expectedEpoch:2};
  const withoutGrant = await gateway.handle(red,thaw);
  assert.deepEqual(withoutGrant,denied);
  const authorizedBlue = principals.get(blue);
  principals.set(blue,{...authorizedBlue,grants:[...authorizedBlue.grants,...grants('lab-red',[THAW])]});
  const crossTenantThaw = await gateway.handle(blue,thaw);
  assert.deepEqual(crossTenantThaw,denied);
  principals.set(blue,authorizedBlue);
  const thawPrincipal = {...authorizedRed,grants:[...authorizedRed.grants,...grants('lab-red',[THAW])]};
  principals.set(red,thawPrincipal);
  const staleThaw = await gateway.handle(red,{...thaw,requestId:'lab-stale-thaw',expectedEpoch:1});
  assert.deepEqual(staleThaw,{ok:false,reason:'conflict'});
  assert.deepEqual(await gateway.handle(red,get('lab-red')),{ok:true,workspace:redAfter});
  const thawed = {workspaceId:'lab-red',epoch:3,active:true};
  const desiredStateThaw = await gateway.handle(red,thaw);
  assert.deepEqual(desiredStateThaw,{ok:true,replayed:false,workspace:thawed});
  gateway.close();
  gateway = undefined;
  gateway = openWorkspaceGateway(database,{verifyPrincipal});
  const thawReplay = await gateway.handle(red,thaw);
  assert.deepEqual(thawReplay,{ok:true,replayed:true,workspace:thawed});
  // Revoking only thaw must deny both replay and fresh thaw while read/freeze
  // remain authorized. Restoring the grant must not create a second write.
  principals.set(red,authorizedRed);
  const thawReplayAfterRevocation = await gateway.handle(red,thaw);
  assert.deepEqual(thawReplayAfterRevocation,denied);
  const freshThawAfterRevocation = await gateway.handle(red,{...thaw,requestId:'lab-denied-thaw',expectedEpoch:3});
  assert.deepEqual(freshThawAfterRevocation,denied);
  assert.deepEqual(await gateway.handle(red,get('lab-red')),{ok:true,workspace:thawed});
  assert.deepEqual(await gateway.handle(red,freeze),replay);
  principals.set(red,thawPrincipal);
  const thawReplayAfterRegrant = await gateway.handle(red,thaw);
  assert.deepEqual(thawReplayAfterRegrant,thawReplay);
  const assignedAfterThaw = await gateway.handle(red,list);
  assert.deepEqual(assignedAfterThaw,{ok:true,workspaces:[thawed]});
  assert.deepEqual(await gateway.handle(red,get('lab-red')),{ok:true,workspace:thawed});
  assert.deepEqual(await gateway.handle(blue,list),{ok:true,workspaces:[blueBefore]});
  results = {version:1, mode:'synthetic-offline', read, assignedBefore, assignedAfter, crossTenantRead,
   desiredStateFreeze:frozen, replayAfterReopen:replay, persisted, otherTenant,
   revocation:{listedAfterRevocation, readAfterRevocation, replayAfterRevocation, replayAfterRegrant},
   thaw:{withoutGrant,crossTenantThaw,staleThaw,desiredStateThaw,thawReplay,
    thawReplayAfterRevocation,freshThawAfterRevocation,thawReplayAfterRegrant,assignedAfterThaw}};
 } finally {
  try {gateway?.close()}
  finally {rmSync(dir,{recursive:true,force:true})}
 }
 // Print success only after all checks and cleanup have passed.
 console.log(JSON.stringify(results,null,2));
}
