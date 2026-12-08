import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('./check-p0-session-stdin.mjs',import.meta.url));
const make=()=>{
 const candidate='a'.repeat(40),environment='synthetic-lab',workspace='ws-1',session='run-1';
 const start='2026-01-01T00:00:00.000Z',end='2026-01-01T00:01:00.000Z';
 const rows=Object.fromEntries(['F','T','M','G','Recovery'].map(g=>[g,{status:'PASS',evidence:[{ref:'synthetic-'+g,candidate,environment,workspace,session,observedAt:start}]}]));
 return {schemaVersion:1,candidate,environment,workspace,session,start,end,authorizationRef:'synthetic-auth',operator:'operator-1',reviewer:'reviewer-2',rows,sip:{required:false,status:'OUT OF SCOPE',scopeApprovalRef:'synthetic-scope'}};
};
function run(input,status){
 const child=spawnSync(process.execPath,[script],{input,encoding:'utf8',timeout:5000});
 assert.ifError(child.error);assert.equal(child.signal,null);assert.equal(child.status,status,child.stderr);assert.equal(child.stderr,'');
 const report=JSON.parse(child.stdout);assert.equal(report.consistent,status!==1);assert.equal(report.allRowsReportedPass,status===0);
 assert(!child.stdout.includes('synthetic-auth'));assert(!child.stdout.includes('operator-1'));return report;
}
test('stdin distinguishes structural pass from incomplete receipt',()=>{
 run(JSON.stringify(make()),0);
 for(const status of ['FAIL','NOT RUN']){const r=make();r.rows.G={status,evidence:[]};run(JSON.stringify(r),2);}
 const r=make();r.sip={required:true,status:'NOT RUN',evidence:[]};run(JSON.stringify(r),2);
});
test('malformed, noncanonical, oversized and invalid UTF-8 fail closed',()=>{
 const valid=JSON.stringify(make());
 for(const input of ['', '{', valid+'\n', '\ufeff'+valid, Buffer.from([0xc0,0xaf]),'x'.repeat(65537)])run(input,1);
 const r=make();r.reviewer=r.operator;run(JSON.stringify(r),1);
});
