import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,copyFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

// Combine the literal checkout fix (#973) and implicit .js stem rule (#974).
test('CommonJS literal absolute paths and implicit JS stems compose',t=>{
 for(const prefix of ['ordinary-','checkout-#-','checkout-%73-']){
  const root=mkdtempSync(join(tmpdir(),prefix));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'tools'));mkdirSync(join(root,'core'));
  const checker=join(root,'tools','check-architecture.mjs');
  copyFileSync(new URL('./check-architecture.mjs',import.meta.url),checker);
  for(const segment of ['ordinary','literal%2Fname','literal%ZZname']){
   mkdirSync(join(root,'core',segment));
   for(const [stem,allowed] of [['helper.test',false],['helper.SpEc',false],['ordinary',true]]){
    writeFileSync(join(root,'core',segment,stem+'.js'),'module.exports=1;');
    for(const spec of ['./'+segment+'/'+stem,join(root,'core',segment,stem).replaceAll('\\','/')]){
     const store=join(root,'core','store.cjs');
     writeFileSync(store,`require(${JSON.stringify(spec)});`);
     const native=spawnSync(process.execPath,[store],{encoding:'utf8',timeout:10000});
     assert.ifError(native.error);assert.equal(native.status,0,native.stderr);
     const checked=spawnSync(process.execPath,[checker],{encoding:'utf8',timeout:10000});
     assert.ifError(checked.error);
     assert.equal(checked.status,allowed?0:1,`${prefix}/${segment}/${spec}: ${checked.stderr}`);
     if(!allowed)assert.match(checked.stderr,/Forbidden production dependencies/);
    }
   }
  }
 }
});
