import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync,mkdirSync,writeFileSync,lstatSync,readdirSync} from 'node:fs';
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
// alone cannot establish that a locally installed Git supports both formats.
function checkGit(){
 let version;
 try{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-git-probe-'));
  try{
   const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
   const options={cwd:dir,env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-global-config')}};
   version=checkCommand('git',options);
   if(!version.ok)return version;
   const fail=reason=>({...version,ok:false,reason});
   const init=runCommand('git',['init','--bare','--object-format=sha256','--template=','.'],options);
   if(init.error||init.status!==0)return fail('sha256-init-'+failureReason(init));
   const format=runCommand('git',['rev-parse','--show-object-format'],options);
   if(format.error||format.status!==0)return fail('sha256-format-'+failureReason(format));
   if(format.stdout.trim()!=='sha256')return fail('sha256-format-mismatch');
   const sha1Dir=mkdtempSync(join(dir,'sha1-'));
   const sha1Options={...options,cwd:sha1Dir};
   const sha1Init=runCommand('git',['init','--bare','--object-format=sha1','--template=','.'],sha1Options);
   if(sha1Init.error||sha1Init.status!==0)return fail('sha1-init-'+failureReason(sha1Init));
   const sha1Format=runCommand('git',['rev-parse','--show-object-format'],sha1Options);
   if(sha1Format.error||sha1Format.status!==0)return fail('sha1-format-'+failureReason(sha1Format));
   if(sha1Format.stdout.trim()!=='sha1')return fail('sha1-format-mismatch');
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return {...version,ok:false,reason:'sha256-probe-'+(error.code??'failed')};
 }
}

// A version banner does not prove that the archive gate can round-trip bytes.
function checkTar(){
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^TAR_OPTIONS$/i.test(key)));
 const options={env};
 const version=checkCommand('tar',options);
 if(!version.ok)return version;
 const fail=reason=>({...version,ok:false,reason});
 try{
  const dir=resolve(mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-')));
  try{
   const src=join(dir,'source'),dst=join(dir,'output'),archive=join(dir,'fixture.tar');
   mkdirSync(src);mkdirSync(dst);
   const payload=Buffer.from([0,1,10,13,127,128,255]);
   writeFileSync(join(src,'fixture.bin'),payload);
   const create=runCommand('tar',['-cf',archive,'-C',src,'fixture.bin'],options);
   if(create.error||create.status!==0)return fail('archive-create-'+failureReason(create));
   const archiveStat=lstatSync(archive,{throwIfNoEntry:false});
   if(!archiveStat?.isFile()||archiveStat.size===0)return fail('archive-create-invalid-output');
   const extract=runCommand('tar',['-xf',archive,'-C',dst],options);
   if(extract.error||extract.status!==0)return fail('archive-extract-'+failureReason(extract));
   const outputStat=lstatSync(dst,{throwIfNoEntry:false});
   if(!outputStat?.isDirectory())return fail('archive-content-mismatch');
   const names=readdirSync(dst);
   if(names.length!==1||names[0]!=='fixture.bin')return fail('archive-content-mismatch');
   const file=join(dst,'fixture.bin'),stat=lstatSync(file);
   if(!stat.isFile()||stat.size!==payload.length||!readFileSync(file).equals(payload))return fail('archive-content-mismatch');
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){return fail('archive-probe-'+(error.code??'failed'))}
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
