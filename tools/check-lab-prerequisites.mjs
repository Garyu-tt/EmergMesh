import {spawnSync} from 'node:child_process';
import {constants,statSync,openSync,fstatSync,readSync,closeSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';

function runCommand(command,args,options={}){
 return spawnSync(command,args,{
  encoding:'utf8',timeout:5000,killSignal:'SIGKILL',maxBuffer:65536,windowsHide:true,...options
 });
}
function failureReason(result){
 return result.error?.code??(result.signal?'signal-'+result.signal:'exit-'+result.status);
}
function checkCommand(command,options){
 const result=runCommand(command,['--version'],options);
 if(result.error||result.status!==0)return {ok:false,reason:failureReason(result)};
 const version=result.stdout.trim().split(/\r?\n/)[0];
 return version?{ok:true,version}:{ok:false,reason:'missing-version-output'};
}

// The candidate roundtrip gate uses both Git object formats. A version string
// alone cannot establish that a locally installed Git supports SHA-256.
function checkGit(){
 let version;
 try{
  // Resolve POSIX symlinks before lexical normalization of '..'.
  const temp=process.platform==='win32'?tmpdir():realpathSync.native(tmpdir());
  const dir=mkdtempSync(resolve(temp,'emergmesh-git-probe-'));
  let result;
  try{
   result=(()=>{
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(GIT_|HOME$|XDG_CONFIG_HOME$)/i.test(key)));
    // Preserve POSIX PATH lookup semantics when the probe changes its cwd.
    if(process.platform!=='win32'&&env.PATH!==undefined)env.PATH=env.PATH.split(':').map(entry=>entry.startsWith('/')?entry:process.cwd()+'/'+entry).join(':');
    const options={cwd:dir,env:{...env,GIT_DIR:dir,HOME:dir,XDG_CONFIG_HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-global-config')}};
    // Even git --version may parse the caller's Git configuration.
    version=checkCommand('git',options);
    if(!version.ok)return version;
    const fail=reason=>({...version,ok:false,reason});
    const init=runCommand('git',['init','--bare','--object-format=sha256','--template=','.'],options);
    if(init.error||init.status!==0)return fail('sha256-init-'+failureReason(init));
    const format=runCommand('git',['rev-parse','--show-object-format'],options);
    if(format.error||format.status!==0)return fail('sha256-format-'+failureReason(format));
    if(format.stdout.trim()!=='sha256')return fail('sha256-format-mismatch');
    return version;
   })();
  }catch(error){
   result={...version,ok:false,reason:'sha256-probe-'+(error?.code??'failed')};
  }finally{
   try{rmSync(dir,{recursive:true,force:true})}catch(error){
    if(!result||result.ok)throw error;
    result={...result,reason:result.reason+';sha256-cleanup-'+(error?.code??'failed')};
   }
  }
  return result;
 }catch(error){
  return {...version,ok:false,reason:'sha256-probe-'+(error?.code??'failed')};
 }
}

function checkTar(){
 try{return checkCommand('tar')}
 catch(error){return {ok:false,reason:error?.code??'probe-failed'}}
}

async function checkSQLite(){
 try{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  let probeFailed=false;
  try{
   const row=db.prepare('SELECT sqlite_version() AS version').get();
   const version=row?.version;
   if(typeof version==='string'&&version.trim())return {ok:true,version};
   probeFailed=true;
   return {ok:false,reason:'missing-version-output'};
  }catch(error){
   probeFailed=true;
   throw error;
  }finally{
   // Preserve the primary query failure if cleanup also throws.
   try{db.close()}catch(error){if(!probeFailed)throw error}
  }
 }catch(error){
  return {ok:false,reason:error?.code??'sqlite-unavailable'};
 }
}

function checkNodeVersion(){
 const actual=process.versions.node;
 let required;
 try{
  const path=new URL('../.node-version',import.meta.url);
  const initial=statSync(path,{bigint:true});
  if(!initial.isFile())return {ok:false,actual,reason:'pin-unreadable'};
  if(initial.size>128n)return {ok:false,actual,reason:'pin-invalid'};
  const flags=constants.O_RDONLY|(constants.O_NONBLOCK??0);
  const fd=openSync(path,flags);
  try{
   const opened=fstatSync(fd,{bigint:true});
   if(!opened.isFile())return {ok:false,actual,reason:'pin-unreadable'};
   // Windows pathname stat may omit the volume serial; confirm with a second handle below.
   const missingDevice=process.platform==='win32'&&initial.dev===0n&&opened.dev!==0n;
   if((!missingDevice&&initial.dev!==opened.dev)||initial.ino!==opened.ino)return {ok:false,actual,reason:'pin-invalid'};
   if(initial.size!==opened.size||initial.mtimeNs!==opened.mtimeNs||initial.ctimeNs!==opened.ctimeNs)return {ok:false,actual,reason:'pin-invalid'};
   if(opened.size>128n)return {ok:false,actual,reason:'pin-invalid'};
   const bytes=Buffer.alloc(129);
   let count=0;
   while(count<bytes.length){
    const n=readSync(fd,bytes,count,bytes.length-count,null);
    if(n===0)break;
    count+=n;
   }
   if(count>128||BigInt(count)!==opened.size)return {ok:false,actual,reason:'pin-invalid'};
   const after=fstatSync(fd,{bigint:true});
   if(!after.isFile()||after.dev!==opened.dev||after.ino!==opened.ino)return {ok:false,actual,reason:'pin-invalid'};
   if(after.size!==opened.size||after.mtimeNs!==opened.mtimeNs||after.ctimeNs!==opened.ctimeNs)return {ok:false,actual,reason:'pin-invalid'};
   const final=statSync(path,{bigint:true});
   if(!final.isFile()||final.dev!==initial.dev||final.ino!==initial.ino)return {ok:false,actual,reason:'pin-invalid'};
   if(final.size!==after.size||final.mtimeNs!==after.mtimeNs||final.ctimeNs!==after.ctimeNs)return {ok:false,actual,reason:'pin-invalid'};
   if(missingDevice){
    const verifyFd=openSync(path,flags);
    try{
     const verify=fstatSync(verifyFd,{bigint:true});
     if(!verify.isFile()||['dev','ino','size','mtimeNs','ctimeNs'].some(field=>verify[field]!==after[field]))return {ok:false,actual,reason:'pin-invalid'};
     const confirmed=statSync(path,{bigint:true});
     if(!confirmed.isFile()||['dev','ino','size','mtimeNs','ctimeNs'].some(field=>confirmed[field]!==final[field]))return {ok:false,actual,reason:'pin-invalid'};
    }finally{closeSync(verifyFd)}
   }
   required=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,count)).trim();
  }finally{closeSync(fd)}
 }catch{
  return {ok:false,actual,reason:'pin-unreadable'};
 }
 if(!/^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/.test(required))return {ok:false,actual,reason:'pin-invalid'};
 return {ok:actual===required,required,actual};
}

if(process.argv.length!==2){
 console.error('Usage: node tools/check-lab-prerequisites.mjs (no arguments)');
 process.exitCode=2;
}else{
 const node=checkNodeVersion();
 const checks={node,sqlite:await checkSQLite(),git:checkGit(),tar:checkTar()};
 const ok=Object.values(checks).every(check=>check.ok);
 console.log(JSON.stringify({schemaVersion:1,mode:'synthetic-offline-preflight',ok,checks},null,2));
 if(!ok)process.exitCode=1;
}
