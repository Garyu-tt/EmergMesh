import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyPreview} from './preview-evidence.mjs';
const p = {version:1,id:'change-1',tenant:'tenant-a',revision:4,digest:'a'.repeat(64)};
const e = {...p,observedAtMs:100,expiresAtMs:200,outcome:'pass'};
const c = {version:1,tenant:p.tenant,revision:4,nowMs:150};
const cases = [
  ['current',p,e,c,'preview-current'],
  ['missing',p,null,c,'missing'],
  ['tenant',p,e,{...c,tenant:'tenant-b'},'mismatch'],
  ['revision',p,e,{...c,revision:5},'stale'],
  ['evidence tenant',p,{...e,tenant:'tenant-b'},c,'mismatch'],
  ['evidence revision',p,{...e,revision:3},c,'mismatch'],
  ['evidence id',p,{...e,id:'change-2'},c,'mismatch'],
  ['evidence digest',p,{...e,digest:'b'.repeat(64)},c,'mismatch'],
  ['expiry exact',p,e,{...c,nowMs:200},'stale'],
  ['last valid ms',p,e,{...c,nowMs:199},'preview-current'],
  ['observed exact',p,e,{...c,nowMs:100},'preview-current'],
  ['future',p,e,{...c,nowMs:99},'invalid'],
  ['empty interval',p,{...e,expiresAtMs:100},c,'invalid'],
  ['failed',p,{...e,outcome:'fail'},c,'fail'],
  ['unknown',p,{...e,outcome:'unknown'},c,'unknown'],
  ['boolean',p,{...e,outcome:true},c,'invalid'],
  ['version',p,{...e,version:2},c,'invalid'],
  ['unsafe revision',{...p,revision:2**53},e,c,'invalid'],
  ['invalid clock',p,e,{...c,nowMs:NaN},'invalid'],
  ['bad digest',{...p,digest:'a'.repeat(63)},e,c,'invalid'],
  ['newline digest',{...p,digest:'a'.repeat(64)+'\n'},e,c,'invalid'],
];
for (const [name,proposal,evidence,current,expected] of cases) test(name,()=>{
  assert.equal(classifyPreview(proposal,evidence,current),expected);
});
