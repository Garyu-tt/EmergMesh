import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {open, lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {devNull} from 'node:os';

const oid = s => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const fields = ['archive','bytes','commit','mode','sha256','version'];
async function regular(path) {
 const before = await lstat(path);
 if (!before.isFile()) throw Error('expected regular file');
 const fd = await open(path,'r');
 try {
  const stat = await fd.stat();
  if (!stat.isFile()) throw Error('file changed');
  // Windows path-based stat and handle-based stat can report different file
  // identities (notably on Node 22). This tool assumes a stable trusted directory.
  if (process.platform === 'win32') {
   const after = await lstat(path);
   if (!after.isFile() || before.size !== after.size ||
       before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
       stat.size !== after.size) throw Error('file changed');
  } else if (before.dev !== stat.dev || before.ino !== stat.ino) {
   throw Error('file changed');
  }
  return fd;
 } catch (e) { await fd.close(); throw e; }
}
async function verify(dir, commit, sha256) {
 const manifest = await regular(join(dir,'manifest.json'));
 let m;
 try {
  const buf = Buffer.alloc(4097);
  let n = 0;
  while (n < buf.length) {
   const {bytesRead} = await manifest.read(buf,n,buf.length-n,n);
   if (!bytesRead) break;
   n += bytesRead;
  }
  if (n === buf.length) throw Error('manifest too large');
  const source = new TextDecoder('utf-8',{fatal:true}).decode(buf.subarray(0,n));
  m = JSON.parse(source);
  // JSON.parse silently keeps the last duplicate key. Count property names
  // in the validated JSON text before trusting its flat manifest projection.
  // Tokenize complete strings first so escaped quotes/colons in values are not keys.
  const seen = new Set();
  for (const token of source.matchAll(/"(?:[^"\\]|\\[\s\S])*"/g)) {
   if (!/^[\x20\t\r\n]*:/.test(source.slice(token.index + token[0].length))) continue;
   const key = JSON.parse(token[0]);
   if (seen.has(key)) throw Error('duplicate manifest key');
   // The exporter writes integer literals. Do not let JSON.parse round
   // a different decimal or exponent into an accepted version or byte count.
   if ((key === 'version' || key === 'bytes') &&
       !/^[\x20\t\r\n]*:[\x20\t\r\n]*(?:0|[1-9][0-9]*)[\x20\t\r\n]*(?=[,}])/.test(source.slice(token.index + token[0].length))) {
    throw Error('manifest mismatch');
   }
   seen.add(key);
  }
  if (seen.size !== fields.length) throw Error('manifest mismatch');
 } finally { await manifest.close(); }
 const name = 'EmergMesh-'+commit+'.tar';
 if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).sort().join(',') !== fields.join(',') ||
     m.version !== 1 || m.mode !== 'offline-source-only' || m.archive !== name || m.commit !== commit ||
     m.sha256 !== sha256 || !Number.isSafeInteger(m.bytes) || m.bytes <= 0) throw Error('manifest mismatch');
 const archive = await regular(join(dir,name));
 try {
  const before = await archive.stat();
  if (before.size !== m.bytes) throw Error('archive size mismatch');
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of archive.createReadStream({start:0,autoClose:false})) {
   bytes += chunk.length;
   if (bytes > m.bytes) throw Error('archive size mismatch');
   hash.update(chunk);
  }
  if (bytes !== m.bytes || hash.digest('hex') !== sha256) throw Error('archive digest mismatch');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  // The built-in tar probe needs no user or system Git configuration.
  Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:devNull});
  const embedded = execFileSync('git',['get-tar-commit-id'],{stdio:[archive.fd,'pipe','pipe'],env,encoding:'utf8',timeout:30000,killSignal:'SIGKILL',windowsHide:true}).trim();
  if (embedded !== commit) throw Error('embedded commit mismatch');
  const after = await archive.stat();
  if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw Error('archive changed');
  return {version:1,mode:'offline-source-verification',commit,sha256,bytes};
 } finally { await archive.close(); }
}
const [dir,commit,sha256,...extra] = process.argv.slice(2);
if (!dir || !oid(commit) || !digest(sha256) || extra.length) {
 console.error('Usage: node tools/verify-offline-candidate.mjs <directory> <trusted full commit> <trusted SHA-256>');
 process.exitCode = 2;
} else {
 try { console.log(JSON.stringify(await verify(dir,commit,sha256))); }
 catch (error) { console.error('Offline candidate verification failed:',error.message); process.exitCode = 1; }
}
