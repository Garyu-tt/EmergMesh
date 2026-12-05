import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync,mkdirSync,writeFileSync,lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function runCommand(command,args,options={}){
 return spawnSync(command,args,{
  encoding:'utf8',timeout:5000,killSignal:'SIGKILL',maxBuffer:65536,windowsHide:true,...options
 });
}
function failureReason(result){
 return result.error?.code??(result.signal?'signal-'+result.signal:'exit-'+result.status);
}
function checkCommand(command,options={}){
 const result=runCommand(command,['--version'],options);
 if(result.error||result.status!==0)return {ok:false,reason:failureReason(result)};
 const version=result.stdout.trim().split(/\r?\n/)[0];
 return version?{ok:true,version}:{ok:false,reason:'missing-version-output'};
}

// The candidate roundtrip gate uses both Git object formats. A version string
// alone cannot establish that a locally installed Git supports SHA-256.
function checkGit(){
 const version=checkCommand('git');
 if(!version.ok)return version;
 try{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-git-probe-'));
  try{
   const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
   const options={cwd:dir,env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-global-config')}};
   const fail=reason=>({...version,ok:false,reason});
   const init=runCommand('git',['init','--bare','--object-format=sha256','--template=','.'],options);
   if(init.error||init.status!==0)return fail('sha256-init-'+failureReason(init));
   const format=runCommand('git',['rev-parse','--show-object-format'],options);
   if(format.error||format.status!==0)return fail('sha256-format-'+failureReason(format));
   if(format.stdout.trim()!=='sha256')return fail('sha256-format-mismatch');
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return {...version,ok:false,reason:'sha256-probe-'+(error.code??'failed')};
 }
}

// Version output alone does not establish that tar can restore the bytes used
// by the offline transfer. Probe only synthetic files in an owned directory.
function checkTar(){
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^TAR_OPTIONS$/i.test(key)));
 const version=checkCommand('tar',{env});
 if(!version.ok)return version;
 const fail=reason=>({...version,ok:false,reason});
 try{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-'));
  try{
   const payload=Buffer.from([0,65,10,255]);
   mkdirSync(join(dir,'source'));
   mkdirSync(join(dir,'restored'));
   writeFileSync(join(dir,'source','probe.bin'),payload,{flag:'wx'});
   const options={cwd:dir,env};
   const create=runCommand('tar',['-cf','probe.tar','source'],options);
   if(create.error||create.status!==0)return fail('tar-create-'+failureReason(create));
   const archive=lstatSync(join(dir,'probe.tar'));
   if(!archive.isFile()||archive.size===0)return fail('tar-archive-invalid');
   const extract=runCommand('tar',['-xf','probe.tar','-C','restored'],options);
   if(extract.error||extract.status!==0)return fail('tar-extract-'+failureReason(extract));
   const restored=join(dir,'restored','source','probe.bin');
   const stat=lstatSync(restored);
   if(!stat.isFile()||stat.size!==payload.length||!readFileSync(restored).equals(payload))
    return fail('tar-content-mismatch');
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return fail('tar-probe-'+(error.code??'failed'));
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
  required=readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
 }catch{
  return {ok:false,actual,reason:'pin-unreadable'};
 }
 if(!/^\d+\.\d+\.\d+$/.test(required))return {ok:false,actual,reason:'pin-invalid'};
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
