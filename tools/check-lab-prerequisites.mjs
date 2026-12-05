import {spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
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
function checkCommand(command){
 const result=runCommand(command,['--version']);
 if(result.error||result.status!==0)return {ok:false,reason:failureReason(result)};
 const version=result.stdout.trim().split(/\r?\n/)[0];
 return version?{ok:true,version}:{ok:false,reason:'missing-version-output'};
}

// Probe the actual Git archive/embedded-commit contract in both object formats.
function checkGit(){
 const version=checkCommand('git');
 if(!version.ok)return version;
 try{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-git-probe-'));
  try{
   const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
   const options={cwd:dir,env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(dir,'no-global-config')}};
   for(const kind of ['sha1','sha256']){
    const repo=join(dir,kind);mkdirSync(repo);
    const opts={...options,cwd:repo};
    const fail=reason=>({...version,ok:false,reason:kind+'-'+reason});
    const init=runCommand('git',['init','--bare','--object-format='+kind,'--template=','.'],opts);
    if(init.error||init.status!==0)return fail('init-'+failureReason(init));
    const format=runCommand('git',['rev-parse','--show-object-format'],opts);
    if(format.error||format.status!==0)return fail('format-'+failureReason(format));
    if(format.stdout.trim()!==kind)return fail('format-mismatch');
    const tree=runCommand('git',['mktree'],{...opts,input:''});
    if(tree.error||tree.status!==0)return fail('mktree-'+failureReason(tree));
    const commit=runCommand('git',['-c','user.name=Offline probe','-c','user.email=probe@example.invalid','commit-tree',tree.stdout.trim()],{...opts,input:'synthetic archive probe\n'});
    if(commit.error||commit.status!==0)return fail('commit-'+failureReason(commit));
    const id=commit.stdout.trim();
    if(!(kind==='sha1'?/^[0-9a-f]{40}$/:/^[0-9a-f]{64}$/).test(id))return fail('commit-id-invalid');
    const archive=runCommand('git',['archive','--format=tar',id],{...opts,encoding:null});
    if(archive.error||archive.status!==0)return fail('archive-'+failureReason(archive));
    const embedded=runCommand('git',['get-tar-commit-id'],{...opts,input:archive.stdout});
    if(embedded.error||embedded.status!==0)return fail('archive-id-'+failureReason(embedded));
    if(embedded.stdout.trim()!==id)return fail('archive-id-mismatch');
   }
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return {...version,ok:false,reason:'git-probe-'+(error.code??'failed')};
 }
}

// A version banner alone does not prove native tar can create and extract a candidate.
function checkTar(){
 const version=checkCommand('tar');
 if(!version.ok)return version;
 try{
  const dir=mkdtempSync(join(tmpdir(),'emergmesh-tar-probe-'));
  try{
   const input=join(dir,'input'),restored=join(dir,'restored'),archive=join(dir,'probe.tar');
   mkdirSync(input);mkdirSync(restored);
   const bytes=Buffer.from([0,10,13,127,255]);
   writeFileSync(join(input,'payload.bin'),bytes);
   const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toUpperCase()!=='TAR_OPTIONS'));
   const fail=reason=>({...version,ok:false,reason});
   const create=runCommand('tar',['-cf',archive,'payload.bin'],{cwd:input,env});
   if(create.error||create.status!==0)return fail('tar-create-'+failureReason(create));
   const extract=runCommand('tar',['-xf',archive],{cwd:restored,env});
   if(extract.error||extract.status!==0)return fail('tar-extract-'+failureReason(extract));
   if(!readFileSync(join(restored,'payload.bin')).equals(bytes))return fail('tar-roundtrip-mismatch');
   return version;
  }finally{rmSync(dir,{recursive:true,force:true})}
 }catch(error){
  return {...version,ok:false,reason:'tar-probe-'+(error.code??'failed')};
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
