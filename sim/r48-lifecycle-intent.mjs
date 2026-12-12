// R48 isolated shell contract. This constructs intents, never authorizes or
// dispatches them. The broker must enforce current scoped grants, fencing,
// idempotency and disruptive-operation confirmation independently.
export function prepareLifecycleIntent(action, workspace, id, confirmedAction, confirmedWorkspace, confirmedId) {
 // Match the R48 synthetic profile scope token grammar; no coercion.
 const validId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(value);
 if(!validId(workspace)||!validId(id))return {kind:'refused',reason:'invalid_identity'};
 let kind;
 switch(action){
  case 'connect':case 'disconnect':case 'reconnect':kind='connection';break;
  case 'start':case 'resume':case 'shutdown':case 'restart':kind='power';break;
  default:return {kind:'refused',reason:'unsupported_action'};
 }
 const command=Object.freeze({action,workspace,id});
 // A stale confirmation for another command, workspace or action is not valid.
 // This is a UI guard, not an authenticated confirmation token.
 if((action==='shutdown'||action==='restart')&&
    (confirmedAction!==action||confirmedWorkspace!==workspace||confirmedId!==id))
  return {kind:'confirmation_required',command};
 return {kind,command};
}

export function runR48LifecycleIntentTests(){
 const tests=[],check=(name,value)=>{if(!value)throw Error(name);tests.push(name)};
 const call=(...args)=>prepareLifecycleIntent(...args);
 for(const action of ['connect','disconnect','reconnect','start','resume']){
  const expected=['connect','disconnect','reconnect'].includes(action)?'connection':'power';
  const intent=call(action,'w1','id1');
  check(action+' routed without power/connection confusion',intent.kind===expected&&intent.command.action===action&&intent.command.workspace==='w1'&&intent.command.id==='id1');
  check(action+' command immutable',Object.isFrozen(intent.command));
 }
 for(const action of ['shutdown','restart']){
  const other=action==='shutdown'?'restart':'shutdown';
  for(const [name,confirmation] of [
   ['absent',[]],['wrong action',[other,'w1','id1']],['wrong workspace',[action,'w2','id1']],
   ['wrong request',[action,'w1','id2']],['boolean',[true,true,true]],
   ['boxed action',[new String(action),'w1','id1']],
  ]){
   const intent=call(action,'w1','id1',...confirmation);
   check(action+' rejects '+name+' confirmation',intent.kind==='confirmation_required'&&intent.command.action===action);
  }
  const accepted=call(action,'w1','id1',action,'w1','id1');
  check(action+' matching confirmation produces power intent',accepted.kind==='power'&&accepted.command.action===action);
 }
 for(const action of ['force_restart','pin','mute','constructor','__proto__',null,[],Symbol('shutdown'),{toString(){throw Error('coercion')}}]){
  check('unsupported action is inert',call(action,'w1','id1').kind==='refused');
 }
 for(const invalid of ['',null,undefined,0,' w1','w1 ',{},Symbol('id')]){
  check('invalid workspace refused',call('connect',invalid,'id1').reason==='invalid_identity');
  check('invalid request refused',call('connect','w1',invalid).reason==='invalid_identity');
 }
 // A matching confirmation cannot turn an invalid identity into a power intent.
 for(const invalid of ['a b','a\nb','a\rb','a\x00b','a\t','a/b','a:b','-a','é','a'.repeat(97)]){
  check('invalid confirmed workspace refused',call('restart',invalid,'id1','restart',invalid,'id1').reason==='invalid_identity');
  check('invalid confirmed request refused',call('shutdown','w1',invalid,'shutdown','w1',invalid).reason==='invalid_identity');
 }
 for(const valid of ['a','A0_.-','a'.repeat(96)]){
  const intent=call('restart',valid,valid,'restart',valid,valid);
  check('valid token boundary accepted',intent.kind==='power'&&intent.command.workspace===valid&&intent.command.id===valid);
 }
 const first=call('restart','w1','id1','restart','w1','id1');
 check('confirmation cannot carry to next request',first.kind==='power'&&call('restart','w1','id2','restart','w1','id1').kind==='confirmation_required');
 return tests;
}
