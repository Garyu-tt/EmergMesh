// Isolated integration host for the existing R05 gateway. NOT a production
// identity provider, device registry, telemetry service, or replacement core.
import {createServer} from 'node:http';
import {createHash, randomBytes, timingSafeEqual} from 'node:crypto';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {openSync, writeSync, fsyncSync, closeSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL, fileURLToPath} from 'node:url';

const lock = JSON.parse(await readFile(new URL('./r05-upstream.lock.json', import.meta.url), 'utf8'));
const tokenEqual = (a,b) => typeof a === 'string' && typeof b === 'string' &&
  a.length >= 32 && a.length <= 2048 && a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Explicit visual-QA fixture. It is an actual row in the disposable upstream
// store, and is never granted by the default lab identity.
export const longVisualWorkspaceId = 'lab-long-workspace-'.padEnd(96, 'w');

export async function verifyUpstream(root) {
  for (const [path, expected] of Object.entries(lock.files)) {
    const bytes = await readFile(join(root, path));
    if (createHash('sha256').update(bytes).digest('hex') !== expected)
      throw Error('R05 upstream source differs from the reviewed lock: ' + path);
  }
  return lock.commit;
}

export async function createR05Lab({upstreamRoot, runtimeParent, credentialPath, port = 0, includeLongVisualWorkspace = false}) {
  await verifyUpstream(upstreamRoot);
  const {openWorkspaceGateway} = await import(pathToFileURL(join(resolve(upstreamRoot), 'api/workspace-gateway.mjs')));
  await mkdir(runtimeParent, {recursive:true, mode:0o700});
  const directory = await mkdtemp(join(runtimeParent, 'r05-isolated-'));
  const database = join(directory, 'control.sqlite');
  const auditPath = join(directory, 'read-audit.jsonl');
  const audit = openSync(auditPath, 'ax', 0o600);
  let closed = false, active = 0, sequence = 0;
  const gateway = openWorkspaceGateway(database, {
    initial: {workspaces: {
      'lab-workspace-a': {tenant:'lab-tenant-a',epoch:7,active:true},
      'lab-workspace-b': {tenant:'lab-tenant-a',epoch:3,active:false},
      'lab-foreign': {tenant:'lab-tenant-b',epoch:1,active:true},
      ...(includeLongVisualWorkspace ? {[longVisualWorkspaceId]: {tenant:'lab-tenant-a',epoch:11,active:false}} : {})
    }},
    // A real server-owned verifier is called by the existing gateway for every
    // request. These are disposable lab identities, not user-supplied roles.
    verifyPrincipal: async context => {
      if (closed) return null;
      const current = JSON.parse(await readFile(credentialPath, 'utf8'));
      if (current.schema !== 1 || current.isolatedLab !== true || current.revoked !== false ||
          !Number.isSafeInteger(current.expiresAt) || current.expiresAt <= Date.now() ||
          !tokenEqual(context.bearer, current.bearer)) return null;
      // Scope comes from this owner-controlled server file, never the request.
      return current.principal;
    }
  });
  function record(status, rows) {
    // No bearer, raw request, tenant identifier, device inventory or raw errors.
    const line = JSON.stringify({version:1,sequence:++sequence,time:Date.now(),operation:'workspace.list',status,rows})+'\n';
    writeSync(audit,line); fsyncSync(audit);
  }
  function send(response, status, body) {
    if (response.destroyed) return;
    response.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Connection':'close','X-Content-Type-Options':'nosniff'});
    response.end(JSON.stringify(body));
  }
  const server = createServer({maxHeaderSize:8192,requestTimeout:3000,headersTimeout:3000}, async (request, response) => {
    if (closed || active >= 4) { send(response,503,{ok:false,reason:'unavailable'}); request.resume(); return; }
    ++active;
    try {
      if (request.method !== 'POST' || request.url !== '/r05') { record('route_refused',0); send(response,404,{ok:false,reason:'invalid_request'}); request.resume(); return; }
      const contentType = request.headers['content-type'];
      if (contentType !== 'application/json' && contentType !== 'application/json; charset=utf-8') { record('content_type_refused',0); send(response,415,{ok:false,reason:'invalid_request'}); request.resume(); return; }
      let raw = Buffer.alloc(0);
      for await (const chunk of request) {
        if (raw.length + chunk.length > 1024) { record('body_limit',0); send(response,413,{ok:false,reason:'invalid_request'}); request.destroy(); return; }
        raw = Buffer.concat([raw,chunk]);
      }
      const input = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).sort().join(',') !== 'kind,version' || input.version !== 1 || input.kind !== 'workspace.list') {
        record('read_only_refusal',0); send(response,400,{ok:false,reason:'invalid_request'}); return;
      }
      const authorization = request.headers.authorization;
      const bearer = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      const result = await gateway.handle({bearer}, input);
      if (closed) { send(response,503,{ok:false,reason:'unavailable'}); return; }
      const status = result.ok ? 200 : result.reason === 'denied' ? 403 : 503;
      record(result.ok ? 'allowed' : result.reason, result.ok ? result.workspaces.length : 0);
      send(response,status,result);
    } catch {
      // A failure to durably record a read also prevents its publication.
      send(response,503,{ok:false,reason:'unavailable'});
    } finally { --active; }
  });
  server.maxConnections = 8;
  server.keepAliveTimeout = 1;
  await new Promise((accept,reject) => { server.once('error',reject); server.listen({host:'127.0.0.1',port,exclusive:true},accept); });
  return {
    endpoint:'http://127.0.0.1:'+server.address().port+'/r05', directory, database, auditPath,
    async close() {
      if (closed) return;
      closed = true; gateway.close();
      await new Promise(resolve => {server.close(resolve); server.closeAllConnections();});
      fsyncSync(audit); closeSync(audit);
    }
  };
}

// Interactive lab launcher writes credentials to a private file, never stdout
// or argv. It refuses to open an existing database; each run is independent.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [upstreamRoot,runtimeParent] = process.argv.slice(2);
  if (!upstreamRoot || !runtimeParent || process.argv.length !== 4) throw Error('Usage: node r05-readonly-bridge.mjs UPSTREAM_CHECKOUT PRIVATE_LAB_DIRECTORY');
  await mkdir(runtimeParent,{recursive:true,mode:0o700});
  const credentialPath = join(runtimeParent,'r05-credential-'+randomBytes(8).toString('hex')+'.json');
  await writeFile(credentialPath,JSON.stringify({schema:1,isolatedLab:true,revoked:false,
    bearer:randomBytes(32).toString('hex'),expiresAt:Date.now()+3600000,
    principal:{id:'lab-reader',tenant:'lab-tenant-a',grants:[
      {kind:'workspace.get',workspaceId:'lab-workspace-a'},
      {kind:'workspace.get',workspaceId:'lab-workspace-b'}]}}),{flag:'wx',mode:0o600});
  const lab = await createR05Lab({upstreamRoot,runtimeParent,credentialPath});
  console.log(JSON.stringify({version:1,isolatedLab:true,endpoint:lab.endpoint,credentialPath,directory:lab.directory,upstream:lock.commit}));
  const stop = async () => {await lab.close(); process.exitCode = 0;};
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
}
