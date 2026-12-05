import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Windows-oriented archives can preserve CRLF; the shell recipe requires LF.
const doc=readFileSync(new URL('../docs/offline-lab-acceptance-record.md',import.meta.url),'utf8').replace(/\r\n/g,'\n');
const recipe=doc.match(/POSIX shell:\s*\n\s*```sh\n([\s\S]*?)\n```/);
assert.ok(recipe,'documented POSIX capture recipe missing');
for (const exitCode of [0,17]) test('POSIX capture retains child exit '+exitCode,{skip:process.platform==='win32'},t=>{
 const root=mkdtempSync(join(tmpdir(),'emergmesh-capture-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const cwd=join(root,'EmergMesh'), evidence=join(root,'evidence');mkdirSync(join(cwd,'tools'),{recursive:true});
 const script="process.stdout.write('{\"synthetic\":true}\\n');process.stderr.write('gate diagnostic\\n');process.exitCode="+exitCode+";";
 writeFileSync(join(cwd,'tools','run-lab-checks.mjs'),script);
 const invoke=()=>spawnSync('sh',['-ec',recipe[1]],{cwd,encoding:'utf8',timeout:10000});
 const result=invoke();assert.ifError(result.error);assert.equal(result.status,exitCode);assert.equal(result.signal,null);
 assert.deepEqual(readdirSync(evidence).sort(),['exit-code.txt','gates.json','gates.stderr']);
 const expected={'exit-code.txt':String(exitCode)+'\n','gates.json':'{"synthetic":true}\n','gates.stderr':'gate diagnostic\n'};
 for(const [name,value] of Object.entries(expected))assert.equal(readFileSync(join(evidence,name),'utf8'),value);
 writeFileSync(join(cwd,'tools','run-lab-checks.mjs'),"throw Error('must not rerun');");
 const retry=invoke();assert.ifError(retry.error);assert.equal(retry.status,1);
 for(const [name,value] of Object.entries(expected))assert.equal(readFileSync(join(evidence,name),'utf8'),value);
});
