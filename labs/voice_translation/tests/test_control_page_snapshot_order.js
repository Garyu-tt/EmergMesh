/* One static UI regression, no browser/credentials/network/audio.
 * Run from the repository root with node <this-file>.
 * The old source fails: a delayed poll paints a fresh Muted view after Original
 * was accepted. A corrected UI may show fresh Original or explicitly stale.
 */
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

const elements = new Map();
function element() {
  return {textContent:'', hidden:false, disabled:false, value:'', checked:false,
    children:[], addEventListener(){}, setAttribute(){},
    append(...items){this.children.push(...items);}, replaceChildren(){this.children=[];}};
}
function state(mode) {
  return {agent_connected:true, fresh:true, state_age_ms:0, state:{
    controller_id:'a'.repeat(32), view_id:(mode === 'Muted' ? 'b' : 'c').repeat(32),
    routes:{incoming:{mode, epoch:mode === 'Muted' ? 1 : 2,
      source_language:'ru', target_language:'en', identity_required:false,
      voice_state:'baseline', permitted_speakers:[], withdrawal_status:'not_requested',
      closed:false, can_enroll:false}}}};
}
const response = value => ({ok:true, status:200, json:async()=>value});
let stateRequests = 0;
let releaseOld;
const context = vm.createContext({
  document:{getElementById(id){
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }, createElement:element},
  crypto:{randomUUID:()=> 'd'.repeat(32)},
  AbortController, DOMException, performance, Date, setTimeout, clearTimeout,
  setInterval:()=>0, clearInterval:()=>{}, console,
  fetch:async(url, options={})=>{
    if (url.endsWith('/session')) return response({csrf:'synthetic_csrf'});
    if (url.endsWith('/command')) return response({ok:true, state:state('Original').state});
    if (url.endsWith('/state')) {
      stateRequests += 1;
      if (stateRequests === 2) return new Promise((resolve,reject)=>{
        releaseOld = ()=>resolve(response(state('Muted')));
        if (options.signal) options.signal.addEventListener('abort',
          ()=>reject(new DOMException('synthetic request aborted','AbortError')), {once:true});
      });
      return response(state(stateRequests === 1 ? 'Muted' : 'Original'));
    }
    throw new Error('unexpected synthetic path');
  }
});
vm.runInContext(fs.readFileSync('labs/voice_translation/control_page.js','utf8'), context);
const tick = ()=>new Promise(resolve=>setImmediate(resolve));

(async()=>{
  for (let i=0;i<5;i++) await tick();
  const pendingPoll = vm.runInContext('refresh()',context);
  await tick();
  assert(releaseOld, 'second snapshot was not requested');
  const applied = await vm.runInContext('apply("incoming","set_mode",{mode:"Original"})',context);
  assert.strictEqual(applied,true);
  releaseOld();
  await pendingPoll;
  await tick();
  const falseFreshMute = vm.runInContext(
    '!!(snapshot && snapshot.fresh && snapshot.state && snapshot.state.routes.incoming.mode === "Muted")',context);
  assert.strictEqual(falseFreshMute,false,'late HTTP poll painted fresh Muted after accepted Original');
  console.log('snapshot-order UI regression PASS; no network/audio/native browser');
})().catch(error=>{console.error(error.name+': '+error.message);process.exitCode=1;});
