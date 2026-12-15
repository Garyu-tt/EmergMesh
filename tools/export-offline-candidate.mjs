import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {closeSync, createReadStream, mkdtempSync, lstatSync, openSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, isAbsolute, join, parse, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const [commit, ...rest] = process.argv.slice(2);
if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || rest.length) {
 console.error('Usage: node tools/export-offline-candidate.mjs <full lowercase commit SHA>');
 process.exitCode = 2;
} else {
 try {
  console.log(JSON.stringify(await exportCandidate(commit)));
 } catch (error) {
  console.error('Offline candidate export failed:', error.message);
  process.exitCode = 1;
 }
}

async function exportCandidate(commit) {
 const cwd = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
 // Always use the repository containing this tool, not caller-selected Git inputs.
 const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
 env.GIT_NO_LAZY_FETCH = '1';
 env.GIT_ATTR_NOSYSTEM = '1';
 const git = (args, options = {}) => execFileSync('git',['--no-replace-objects','-c','core.attributesFile=',...args],
  {cwd, env, encoding:'utf8', windowsHide:true, timeout:30000, killSignal:'SIGKILL', ...options});

 // An extracted source directory can be inside an unrelated Git checkout.
 // Refuse parent discovery before reading an object or creating an archive.
 // Ask Git for its relative prefix instead of comparing native absolute paths
 // (Git for Windows and Node may spell the same directory differently).
 const location = git(['rev-parse','--is-inside-work-tree','--show-prefix']).replace(/\r\n/g,'\n');
 if (location !== 'true\n\n') throw Error('expected a Git checkout rooted at the tool directory');

 // Git archive uses uncommitted repository info/attributes even without
 // --worktree-attributes. Refuse this override rather than silently exporting
 // different content for the same commit. Global/system attributes are disabled.
 const attributes = git(['rev-parse','--path-format=relative','--git-path','info/attributes']).replace(/\r?\n$/,'');
 // Git may return a fully qualified absolute path when a linked worktree
 // and its common directory are on different Windows drives.
 // Reject ambiguous Windows root-relative or drive-relative paths.
 if (!attributes || (process.platform === 'win32' &&
     ((isAbsolute(attributes) && parse(attributes).root.length === 1) ||
      (/^[a-z]:/i.test(attributes) && !isAbsolute(attributes))))) {
  throw Error('expected an unambiguous repository attributes path');
 }
 // Git can resolve the final attributes symlink when returning --git-path.
 // Inspect the directory entry itself using the shared metadata directory.
 const commonDir = git(['rev-parse','--path-format=relative','--git-common-dir']).replace(/\r?\n$/,'');
 if (!commonDir || (process.platform === 'win32' &&
     ((isAbsolute(commonDir) && parse(commonDir).root.length === 1) ||
      (/^[a-z]:/i.test(commonDir) && !isAbsolute(commonDir))))) {
  throw Error('expected an unambiguous repository common directory');
 }
 const entryStat = lstatSync(resolve(cwd,commonDir,'info','attributes'),{throwIfNoEntry:false});
 if (entryStat && (!entryStat.isFile() || entryStat.size !== 0)) {
  throw Error('repository info/attributes must be absent or empty');
 }
 const attrStat = lstatSync(resolve(cwd,attributes),{throwIfNoEntry:false});
 if (attrStat && (!attrStat.isFile() || attrStat.size !== 0)) {
  throw Error('repository info/attributes must be absent or empty');
 }

 const format = git(['rev-parse','--show-object-format']).trim();
 if (!((format === 'sha1' && commit.length === 40) ||
       (format === 'sha256' && commit.length === 64))) {
  throw Error('expected the exact ID of a local commit, not a tag or other object');
 }
 const objectPath = git(['rev-parse','--path-format=relative','--git-path','objects']).replace(/\r?\n$/,'');
 if (!objectPath || (process.platform === 'win32' &&
     ((isAbsolute(objectPath) && parse(objectPath).root.length === 1) ||
      (/^[a-z]:/i.test(objectPath) && !isAbsolute(objectPath))))) {
  throw Error('expected an unambiguous repository object path');
 }
 const objects = realpathSync(resolve(cwd,objectPath));
 if (git(['cat-file','-t',commit]).trim() !== 'commit') {
  throw Error('expected the exact ID of a local commit, not a tag or other object');
 }

 const tempRoot = realpathSync(tmpdir());
 const prefix = 'emergmesh-offline-candidate-';
 const dir = realpathSync(mkdtempSync(join(tempRoot,prefix)));
 if (dirname(dir) !== tempRoot || !basename(dir).startsWith(prefix)) throw Error('unexpected temporary directory');
 const file = 'EmergMesh-'+commit+'.tar';
 const path = join(dir,file);
 try {
  // Do not let the source repository's mutable info/attributes race the
  // preflight check. Archive with private, template-free Git metadata and
  // read the original object database without copying or modifying it.
  const metadata = join(dir,'archive.git');
  const isolatedEnv = {...env,GIT_CONFIG_NOSYSTEM:'1',
   GIT_CONFIG_GLOBAL:join(dir,'unused-global-config')};
  git(['init','-q','--bare','--template=','--object-format='+format,metadata],
   {cwd:dir,env:isolatedEnv});
  git(['--git-dir='+metadata,'-c','tar.umask=0002','archive','--format=tar','--prefix=EmergMesh/','--output='+path,commit],
   {cwd:dir,env:{...isolatedEnv,GIT_OBJECT_DIRECTORY:objects}});
  rmSync(metadata,{recursive:true,force:true});
  const fd = openSync(path,'r');
  try {
   if (git(['get-tar-commit-id'],{stdio:[fd,'pipe','pipe']}).trim() !== commit) {
    throw Error('archive commit does not match the requested commit');
   }
  } finally {closeSync(fd)}
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {hash.update(chunk);bytes += chunk.length}
  const evidence = {version:1, mode:'offline-source-only', commit, archive:file, bytes, sha256:hash.digest('hex')};
  writeFileSync(join(dir,'manifest.json'),JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
  return {...evidence,directory:dir};
 } catch (error) {
  rmSync(dir,{recursive:true,force:true});
  throw error;
 }
}
