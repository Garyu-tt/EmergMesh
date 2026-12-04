import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

function checkCommand(command){
 const result=spawnSync(command,['--version'],{
  encoding:'utf8',timeout:5000,maxBuffer:65536,windowsHide:true
 });
 if(result.error||result.status!==0){
  return {ok:false,reason:result.error?.code??'exit-'+result.status};
 }
 const version=result.stdout.trim().split(/\r?\n/)[0];
 return version?{ok:true,version}:{ok:false,reason:'missing-version-output'};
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

if(process.argv.length!==2){
 console.error('Usage: node tools/check-lab-prerequisites.mjs (no arguments)');
 process.exitCode=2;
}else{
 const required=readFileSync(new URL('../.node-version',import.meta.url),'utf8').trim();
 if(!/^\d+\.\d+\.\d+$/.test(required))throw Error('Invalid pinned Node version');
 const node={ok:process.versions.node===required,required,actual:process.versions.node};
 const checks={node,sqlite:await checkSQLite(),git:checkCommand('git'),tar:checkCommand('tar')};
 const ok=Object.values(checks).every(check=>check.ok);
 console.log(JSON.stringify({schemaVersion:1,mode:'synthetic-offline-preflight',ok,checks},null,2));
 if(!ok)process.exitCode=1;
}
