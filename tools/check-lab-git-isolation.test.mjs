import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

test('all Git preflight phases share one isolated cwd and sanitized environment',{skip:process.platform!=='linux'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-phase-env-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),scratch=join(root,'scratch'),caller=join(root,'caller');
 for(const dir of [bin,scratch,caller])mkdirSync(dir);
 const config=join(caller,'config'),log=join(root,'calls.jsonl');
 const original=Buffer.from('[invalid\n');
 writeFileSync(config,original);
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nconst fs=require('node:fs');\nconst args=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args,cwd:process.cwd(),git:Object.fromEntries(Object.entries(process.env).filter(([k])=>/^GIT_/i.test(k)))})+'\\n');\nif(args[0]==='--version')console.log('synthetic git');\nelse if(args[0]==='rev-parse')console.log('sha256');\n`,{mode:0o700});
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar');\n`,{mode:0o700});
 const env={...process.env,PATH:bin,TMPDIR:scratch,GIT_DIR:join(caller,'repo'),GIT_CONFIG_GLOBAL:config,gIt_CoNfIg_CoUnT:'1',GIT_CONFIG_KEY_0:'init.defaultObjectFormat',GIT_CONFIG_VALUE_0:'sha1'};
 const result=spawnSync(process.execPath,[fileURLToPath(new URL('./check-lab-prerequisites.mjs',import.meta.url))],{cwd:caller,env,encoding:'utf8',timeout:30000});
 assert.ifError(result.error);
 assert.equal(result.signal,null);
 assert.equal(result.status,0,result.stderr);
 assert.equal(JSON.parse(result.stdout).checks.git.ok,true);
 const calls=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line));
 assert.deepEqual(calls.map(c=>c.args),[['--version'],['init','--bare','--object-format=sha256','--template=','.'],['rev-parse','--show-object-format']]);
 const isolated=calls[0].cwd;
 assert.equal(dirname(isolated),scratch);
 for(const call of calls){
  assert.equal(call.cwd,isolated);
  assert.deepEqual(call.git,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(isolated,'no-global-config')});
 }
 assert.deepEqual(readdirSync(scratch),[]);
 assert.deepEqual(readdirSync(caller),['config']);
 assert.deepEqual(readFileSync(config),original);
});
