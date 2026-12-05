import {mkdtempSync,realpathSync,rmdirSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {tmpdir} from 'node:os';

// Only the newly allocated, still-empty directory is ours to remove if
// canonicalization fails. Never recursively delete a rejected resolved path.
export function createSyntheticFixtureRoot(prefix){
 const parent=realpathSync(tmpdir());
 const created=mkdtempSync(join(parent,prefix));
 try{
  const root=realpathSync(created);
  if(dirname(root)!==parent||!basename(root).startsWith(prefix)||root!==created){
   throw Error('unexpected temporary directory');
  }
  return root;
 }catch(error){
  rmdirSync(created);
  throw error;
 }
}
