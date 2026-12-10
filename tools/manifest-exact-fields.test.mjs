import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const verifier=fileURLToPath(new URL('./verify-offline-candidate.mjs',import.meta.url));

test('manifest requires all six exact fields and rejects substitutes before opening archive',t=>{
 const dir=mkdtempSync(join(tmpdir(),'emergmesh-fields-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const repo=join(dir,'repo'),copy=join(dir,'copy');mkdirSync(repo);mkdirSync(copy);
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
 const git=(...args)=>execFileSync('git',args,{cwd:repo,env,encoding:'utf8',timeout:10000}).trim();
 git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
 git('config','commit.gpgsign','false');git('commit','--allow-empty','-qm','synthetic');
 const commit=git('rev-parse','HEAD'),name='EmergMesh-'+commit+'.tar';
 const archive=join(copy,name),manifest=join(copy,'manifest.json');
 git('archive','--format=tar','--output='+archive,commit);
 const bytes=readFileSync(archive),sha256=createHash('sha256').update(bytes).digest('hex');
 const valid={version:1,mode:'offline-source-only',commit,archive:name,bytes:bytes.length,sha256};
 const run=()=>spawnSync(process.execPath,[verifier,copy,commit,sha256],{env,encoding:'utf8',timeout:15000});
 const good=()=>{writeFileSync(manifest,JSON.stringify(valid));const r=run();assert.ifError(r.error);assert.equal(r.status,0,r.stderr);assert.deepEqual(JSON.parse(r.stdout),{version:1,mode:'offline-source-verification',commit,sha256,bytes:bytes.length});};
 good();rmSync(archive);
 const cases=[];
 for(const key of Object.keys(valid)){
  const missing={...valid};delete missing[key];cases.push(missing);
  for(const replacement of ['__proto__','constructor',key.toUpperCase()]){
   cases.push({...missing,[replacement]:valid[key]});
  }
 }
 cases.push({...valid,extra:true},{...valid,version:'1'},{...valid,bytes:String(valid.bytes)},{...valid,bytes:0});
 for(const value of cases){
  const source=JSON.stringify(value);writeFileSync(manifest,source);
  const r=run();assert.ifError(r.error);assert.equal(r.status,1,source);assert.equal(r.stdout,'');
  assert.match(r.stderr,/manifest mismatch/,source);assert.equal(readFileSync(manifest,'utf8'),source);
 }
 writeFileSync(archive,bytes);good();assert.deepEqual(readFileSync(archive),bytes);
});
