// SPDX-License-Identifier: GPL-2.0-only
// Test-only, private-file coordination for the actual loopback R05 UI test.
// The app can request only these named phases. Grants remain server-owned.
import assert from 'node:assert/strict';
import {lstat, readFile, writeFile, rename} from 'node:fs/promises';
import {isAbsolute, join} from 'node:path';
import {longVisualWorkspaceId} from '../labs/r05-readonly-bridge.mjs';

export const visualPhases = [
  {name:'empty', status:'empty', ids:[]},
  {name:'single-long', status:'single', ids:[longVisualWorkspaceId]},
  {name:'multiple', status:'multiple', ids:['lab-workspace-a','lab-workspace-b']},
  {name:'scope-reduced', status:'single', ids:['lab-workspace-b']},
  {name:'denied', status:'denied', ids:[], revoked:true},
  {name:'recovered', status:'single', ids:['lab-workspace-a']}
];
export const scales = [100,125,150,175,200];
export const phaseStem = (index, phase) => String(index+1).padStart(2,'0')+'-'+phase.name;

async function exists(path) {
  try {return await lstat(path);} catch(error) {if(error.code === 'ENOENT') return null; throw error;}
}
async function newAtomicFile(path, contents, mode=0o600) {
  assert.equal(await exists(path),null,'QA acknowledgement already exists.');
  await writeFile(path+'.pending',contents,{flag:'wx',mode});
  await rename(path+'.pending',path);
}

export async function createVisualPhaseController({directory, credentialPath, credential}) {
  assert(isAbsolute(directory)&&isAbsolute(credentialPath));
  const info=await lstat(directory);
  assert(info.isDirectory()&&!info.isSymbolicLink(),'QA phases require the fresh ordinary private directory.');
  assert(credential.isolatedLab===true&&credential.schema===1&&credential.revoked===false);
  let next=0;
  const history=[];
  return {
    history,
    async tick() {
      if(next===visualPhases.length)return false;
      const phase=visualPhases[next],stem=phaseStem(next,phase);
      const request=join(directory,stem+'.request'),info=await exists(request);
      if(!info) {
        for(let later=next+1;later<visualPhases.length;++later)
          assert.equal(await exists(join(directory,phaseStem(later,visualPhases[later])+'.request')),null,'Visual phases arrived out of order.');
        return false;
      }
      assert(info.isFile()&&!info.isSymbolicLink()&&info.size<=64,'Invalid visual phase request.');
      assert.equal(await readFile(request,'utf8'),phase.name+'\n','The application cannot supply grants or endpoints.');
      // Reject stale acknowledgement artifacts before changing server authority.
      const ack=join(directory,stem+'.ack');
      assert.equal(await exists(ack),null,'QA acknowledgement already exists.');
      assert.equal(await exists(ack+'.pending'),null,'QA acknowledgement staging file already exists.');
      const candidate={...credential,revoked:phase.revoked===true,
        principal:{...credential.principal,grants:phase.ids.map(workspaceId=>({kind:'workspace.get',workspaceId}))}};
      const temporary=credentialPath+'.phase-'+next;
      await writeFile(temporary,JSON.stringify(candidate),{flag:'wx',mode:0o600});
      await rename(temporary,credentialPath);
      Object.assign(credential,candidate);
      const appliedAt=Date.now();
      await newAtomicFile(ack,phase.name+'\n');
      history.push({sequence:next+1,phase:phase.name,appliedAt,status:phase.status,
        expectedIds:[...phase.ids],revoked:credential.revoked});
      ++next;return true;
    },
    assertComplete() {assert.equal(next,visualPhases.length,'The app did not request every authority phase.');}
  };
}

export function expectedVisualCaptures() {
  const baseline=['dark-home','dark-workspaces','light-home','light-workspaces',
    'dark-source','dark-network-unavailable','dark-organization-unavailable','dark-zephyr'];
  const result=baseline.map(name=>({file:'Live-R05-'+name+'.png',phase:'baseline',status:'multiple',
    ids:['lab-workspace-a','lab-workspace-b'],connected:true,scale:null,viewport:'baseline',scroll:'top'}));
  for(const [index,phase] of visualPhases.entries()) {
    for(const scale of index<3?scales:[100]) {
      for(const viewport of ['wide','narrow']) {
        const base='Personal-'+phase.name+'-'+scale+'-'+viewport;
        const item={phase:phase.name,status:phase.status,ids:phase.ids,connected:!phase.revoked,
          scale,viewport,scroll:'top'};
        result.push({file:base+'.png',...item});
        if(phase.name==='single-long')result.push({file:base+'-card.png',...item,scroll:'card'});
      }
    }
  }
  result.push({file:'Live-R05-dark-stopped.png',phase:'stopped',status:'signed_out',
    ids:[],connected:false,scale:null,viewport:'baseline',scroll:'top'});
  return result;
}
