// Synthetic shared Client/Guest Companion profile contract (R14/#372).
// The caller is the trusted simulator authority and serializes successful updates.
// Auth is synthetic evidence, not authentication. Inputs are plain JSON data.
// No audio, transport, secret, device control or production dependency.
const modes=['direct','processed','translated'];
const language=x=>typeof x==='string'&&/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(x);
const id=x=>typeof x==='string'&&x.length>0&&x.length<=128;
const rev=x=>Number.isSafeInteger(x)&&x>=0;
function profileFields(p){
 if(!p||!modes.includes(p.mode)||typeof p.muted!=='boolean')return null;
 if(p.mode==='translated'){
  if(!language(p.sourceLanguage)||!language(p.targetLanguage)||p.sourceLanguage===p.targetLanguage)return null;
 }else if(p.sourceLanguage!==null||p.targetLanguage!==null)return null;
 return {mode:p.mode,muted:p.muted,sourceLanguage:p.sourceLanguage,targetLanguage:p.targetLanguage};
}
function updateMediaProfile(current,request,authority){
 const deny=reason=>({ok:false,reason});
 if(!current||!id(current.tenant)||!id(current.workspace)||!id(current.principal)||!rev(current.revision)||!profileFields(current))return deny('invalid_current');
 if(!authority||authority.verified!==true||authority.action!=='media.profile.edit'||authority.tenant!==current.tenant||authority.workspace!==current.workspace||authority.principal!==current.principal)return deny('denied');
 if(!request||!rev(request.expectedRevision)||request.expectedRevision!==current.revision)return deny('revision_conflict');
 const fields=profileFields(request.profile);
 if(!fields)return deny('invalid_profile');
 if(current.revision===Number.MAX_SAFE_INTEGER)return deny('revision_exhausted');
 return {ok:true,profile:{tenant:current.tenant,workspace:current.workspace,principal:current.principal,revision:current.revision+1,...fields}};
}
function runMediaProfileTests(){
 const tests=[],check=(name,condition)=>{if(!condition)throw Error(name);tests.push(name)};
 const initial=Object.freeze({tenant:'t',workspace:'w',principal:'u',revision:0,mode:'direct',muted:false,sourceLanguage:null,targetLanguage:null});
 const auth={verified:true,action:'media.profile.edit',tenant:'t',workspace:'w',principal:'u'};
 const translated={mode:'translated',muted:true,sourceLanguage:'en',targetLanguage:'uk'};
 const req={expectedRevision:0,profile:translated};
 const snapshot=JSON.stringify(initial);
 const first=updateMediaProfile(initial,req,auth);
 check('shared profile edit',first.ok&&first.profile.revision===1&&first.profile.mode==='translated'&&first.profile.muted===true);
 check('unchanged current',JSON.stringify(initial)===snapshot);
 check('stale second client',updateMediaProfile(first.profile,req,auth).reason==='revision_conflict');
 const second=updateMediaProfile(first.profile,{expectedRevision:1,profile:{mode:'direct',muted:true,sourceLanguage:null,targetLanguage:null}},auth);
 check('fresh second client',second.ok&&second.profile.revision===2&&second.profile.mode==='direct'&&second.profile.muted===true);
 for(const [key,value] of [['verified',false],['tenant','other'],['workspace','other'],['principal','other'],['action','media.profile.read']]){
  check('denied '+key,updateMediaProfile(initial,req,{...auth,[key]:value}).reason==='denied');
 }
 for(const [key,value] of [['mode','unknown'],['muted','false'],['targetLanguage','en'],['sourceLanguage',null],['targetLanguage','*']]){
  check('invalid '+key,updateMediaProfile(initial,{...req,profile:{...translated,[key]:value}},auth).reason==='invalid_profile');
 }
 check('no language on direct',updateMediaProfile(initial,{...req,profile:{...translated,mode:'direct'}},auth).reason==='invalid_profile');
 check('invalid revision',updateMediaProfile(initial,{...req,expectedRevision:'0'},auth).reason==='revision_conflict');
 check('revision exhaustion',updateMediaProfile({...initial,revision:Number.MAX_SAFE_INTEGER},{...req,expectedRevision:Number.MAX_SAFE_INTEGER},auth).reason==='revision_exhausted');
 check('no request-supplied ownership',updateMediaProfile(initial,{...req,profile:{...translated,tenant:'other',principal:'other',revision:99}},auth).profile.tenant==='t');
 check('no alias to proposed profile',first.profile!==translated&&first.profile.principal==='u');
 return tests;
}
export {updateMediaProfile,runMediaProfileTests};
