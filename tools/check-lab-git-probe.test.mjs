import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,mkdtempSync,mkdirSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('Git format probe reports failures and cleans its temporary repository', {skip:process.platform!=='linux'}, t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-git-matrix-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bin=join(root,'bin'),tools=join(root,'tools'),scratch=join(root,'scratch'),log=join(root,'calls');
 for(const dir of [bin,tools,scratch])mkdirSync(dir);
 const script=join(tools,'check-lab-prerequisites.mjs');
 copyFileSync(new URL('./check-lab-prerequisites.mjs',import.meta.url),script);
 writeFileSync(join(root,'.node-version'),process.versions.node);
 writeFileSync(join(bin,'tar'),`#!${process.execPath}\nconsole.log('synthetic tar')\n`,{mode:0o700});
 writeFileSync(join(bin,'git'),`#!${process.execPath}\nconst fs=require('node:fs');\nconst args=process.argv.slice(2);\nfs.appendFileSync(process.env.PROBE_LOG,JSON.stringify(args)+'\\n');\nconst mode=process.env.PROBE_MODE;\nif(args[0]==='--version')console.log('synthetic git');\nelse if(args[0]==='init'){fs.writeFileSync('marker','');if(mode==='init-exit')process.exitCode=7;}\nelse if(args[0]==='rev-parse'){if(mode==='format-exit')process.exitCode=8;else console.log(mode==='wrong'?'sha1':mode==='empty'?'':mode==='extra'?'sha256\\nsha1':'sha256');}\nelse process.exitCode=99;\n`,{mode:0o700});
 for(const [mode,reason] of [['init-exit','sha256-init-exit-7'],['format-exit','sha256-format-exit-8'],['wrong','sha256-format-mismatch'],['empty','sha256-format-mismatch'],['extra','sha256-format-mismatch'],['valid',null]]){
  writeFileSync(log,'');
  const result=spawnSync(process.execPath,[script],{cwd:root,env:{...process.env,PATH:bin,TMPDIR:scratch,PROBE_LOG:log,PROBE_MODE:mode},encoding:'utf8',timeout:20000});
  assert.ifError(result.error);
  assert.equal(result.status,reason?1:0,result.stderr);
  const report=JSON.parse(result.stdout);
  assert.equal(report.ok,!reason);
  assert.deepEqual(report.checks.git,{ok:!reason,version:'synthetic git',...(reason?{reason}:{})});
  for(const name of ['node','sqlite','tar'])assert.equal(report.checks[name].ok,true);
  const calls=readFileSync(log,'utf8').trim().split('\n').map(JSON.parse);
  const expected=[['--version'],['init','--bare','--object-format=sha256','--template=','.']];
  if(mode!=='init-exit')expected.push(['rev-parse','--show-object-format']);
  assert.deepEqual(calls,expected);
  assert.deepEqual(readdirSync(scratch),[],mode+' left a temporary Git repository');
 }
});
