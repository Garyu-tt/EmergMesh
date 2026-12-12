import {evaluateProfileChange} from './r48-managed-profile-intent.mjs';
function exercise(evaluate) {
 const scope={version:1,tenant:'t1',subject:'u1',workspace:'w1',session:'s1'};
 const p={...scope,revision:2,grants:['soundEnabled','microphoneEnabled','language','voiceProfile'],locked:['microphoneEnabled'],languages:['en','uk'],voiceProfiles:['default']};
 const s={...scope,revision:5,settings:{soundEnabled:true,microphoneEnabled:false,translationEnabled:false,language:'en',voiceProfile:'default'}};
 const r={...scope,policyRevision:2,profileRevision:5,field:'soundEnabled',value:false};
 const call=(pp=p,ss=s,rr=r)=>evaluate(...[pp,ss,rr].map(JSON.stringify));
 let count=0;
 const expect=(result,status,reason)=>{if(result.status!==status || (reason!==undefined && result.reason!==reason)) throw Error(JSON.stringify({result,status,reason}));count++;};
 expect(call(),'allowed');
 expect(call(p,s,{...r,field:'language',value:'uk'}),'allowed');
 expect(call(p,s,{...r,field:'voiceProfile',value:'default'}),'allowed');
 expect(call(p,s,{...r,field:'language',value:'fr'}),'denied','policy');
 expect(call(p,s,{...r,field:'voiceProfile',value:'other'}),'denied','policy');
 expect(call(p,s,{...r,field:'microphoneEnabled',value:true}),'denied','policy');
 expect(call(p,s,{...r,field:'translationEnabled',value:true}),'denied','policy');
 expect(call({...p,grants:[]}), 'denied','policy');
 for(const key of ['tenant','subject','workspace','session']) {
   expect(call(p,s,{...r,[key]:'foreign'}),'denied','scope');
   expect(call(p,{...s,[key]:'foreign'},r),'denied','scope');
 }
 for(const key of ['policyRevision','profileRevision']) for(const n of [0,1,9]) expect(call(p,s,{...r,[key]:n}),'denied','stale');
 for(const key of ['policyRevision','profileRevision']) for(const n of [null,'2',-1,1.5,9007199254740992]) expect(call(p,s,{...r,[key]:n}),'denied','invalid');
 for(const pp of [{...p,grants:['soundEnabled','soundEnabled']},{...p,grants:'soundEnabled'},{...p,locked:null},{...p,languages:['en','en']},{...p,voiceProfiles:[false]},{...p,grants:['unknown']}]) expect(call(pp),'denied','invalid');
 for(const rr of [{...r,field:'__proto__'},{...r,value:'false'},{...r,extra:true},{...r,version:2},{...r,field:'language',value:'invalid token'}]) expect(call(p,s,rr),'denied','invalid');
 expect(evaluate('{',JSON.stringify(s),JSON.stringify(r)),'denied','invalid');
 expect(evaluate(p,JSON.stringify(s),JSON.stringify(r)),'denied','invalid');
 const allowed=call();
 if (!Object.isFrozen(allowed)||allowed.field!=='soundEnabled'||allowed.value!==false||allowed.profileRevision!==5||s.settings.soundEnabled!==true) throw Error('proposal must not mutate state');
 return count+1;
}
console.log('R48 managed profile intent:',exercise(evaluateProfileChange),'checks PASS');
