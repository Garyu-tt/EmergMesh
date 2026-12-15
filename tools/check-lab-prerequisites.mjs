import {spawnSync} from 'node:child_process';
import {readSync,mkdtempSync,rmSync,statSync,openSync,fstatSync,closeSync,constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';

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
// alone cannot establish that a locally installed Git supports both formats.
function checkGit(){
 let version;
 try{
  const dir=mkdtempSync(resolve(tmpdir(),'emergmesh-git-probe-'));
  try{
   const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(GIT_|HOME$|XDG_CONFIG_HOME$)/i.test(key)));
   // Preserve POSIX PATH lookup semantics when the probe changes its cwd.
   if(process.platform!=='win32'&&env.PATH!==undefined)env.PATH=env.PATH.split(':').map(entry=>entry.startsWith('/')?entry:process.cwd()+'/'+entry).join(':');
   const options={cwd:dir,env:{...env,HOME:dir,XDG_CONFIG_HOME:dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-global-config')}};
   // Git --version can read configuration before reporting its version.
   version=checkCommand('git',{...options,env:{...options.env,GIT_DIR:dir}});
   if(!version.ok)return version;
   const fail=reason=>({...version,ok:false,reason});
   for(const objectFormat of ['sha1','sha256']){
    const repo=join(dir,objectFormat);
    const init=runCommand('git',['init','--bare',`--object-format=${objectFormat}`,'--template=',repo],options);
    if(init.error||init.status!==0)return fail(objectFormat+'-init-'+failureReason(init));
    const format=runCommand('git',['rev-parse','--show-object-format'],{...options,cwd:repo});
    if(format.error||format.status!==0)return fail(objectFormat+'-format-'+failureReason(format));
    if(format.stdout.trim()!==objectFormat)return fail(objectFormat+'-format-mismatch');
    // A usable object database must write and read actual objects in that format.
    const payload='emergmesh-offline-preflight\n';
    const expected=createHash(objectFormat).update(`blob ${Buffer.byteLength(payload)}\0`).update(payload).digest('hex');
    const written=runCommand('git',['hash-object','-w','--stdin'],{...options,cwd:repo,input:payload});
    if(written.error||written.status!==0)return fail(objectFormat+'-hash-'+failureReason(written));
    if(written.stdout.trim()!==expected)return fail(objectFormat+'-hash-mismatch');
    const read=runCommand('git',['cat-file','blob',expected],{...options,cwd:repo});
    if(read.error||read.status!==0)return fail(objectFormat+'-read-'+failureReason(read));
    if(read.stdout!==payload)return fail(objectFormat+'-read-mismatch');
   }
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return {...version,ok:false,reason:'object-format-probe-'+(error.code??'failed')};
 }
}

async function checkSQLite(){
 try{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  try{
   const row=db.prepare('SELECT sqlite_version() AS version').get();
   return row?.version?{ok:true,version:row.version}:{ok:false,reason:'missing-version-output'};
  }finally{db.close()}
 }catch(error){
  return {ok:false,reason:error.code??'sqlite-unavailable'};
 }
}

function checkNodeVersion(){
 const actual=process.versions.node;
 let required;
 try{
  const pin=new URL('../.node-version',import.meta.url);
  if(!statSync(pin).isFile())return {ok:false,actual,reason:'pin-unreadable'};
  // Nonblocking open also covers a regular file replaced by a FIFO after stat.
  const fd=openSync(pin,constants.O_RDONLY|(constants.O_NONBLOCK??0));
  try{
   const stat=fstatSync(fd);
   if(!stat.isFile())return {ok:false,actual,reason:'pin-unreadable'};
   // The version pin is a small text file. Bound both allocation and actual reads.
   const limit=4096;
   if(stat.size>limit)return {ok:false,actual,reason:'pin-invalid'};
   const bytes=Buffer.alloc(limit+1);
   let total=0;
   while(total<bytes.length){
    const n=readSync(fd,bytes,total,bytes.length-total,null);
    if(n===0)break;
    total+=n;
   }
   if(total>limit)return {ok:false,actual,reason:'pin-invalid'};
   required=bytes.subarray(0,total).toString('utf8').trim();
  }finally{closeSync(fd)}
 }catch{
  return {ok:false,actual,reason:'pin-unreadable'};
 }
 if(!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(required))return {ok:false,actual,reason:'pin-invalid'};
 return {ok:actual===required,required,actual};
}

if(process.argv.length!==2){
 console.error('Usage: node tools/check-lab-prerequisites.mjs (no arguments)');
 process.exitCode=2;
}else{
 const node=checkNodeVersion();
 const checks={node,sqlite:await checkSQLite(),git:checkGit(),tar:checkCommand('tar')};
 const ok=Object.values(checks).every(check=>check.ok);
 console.log(JSON.stringify({schemaVersion:1,mode:'synthetic-offline-preflight',ok,checks},null,2));
 if(!ok)process.exitCode=1;
}
