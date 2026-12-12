// R48 #950: synthetic, stateless managed-settings proposal contract.
// Does not authenticate, execute, persist or authorize a real request.
export function evaluateProfileChange(policyJson, snapshotJson, requestJson) {
  // Offline contract experiment. Policy and snapshot must come from the same
  // trusted broker in a future integration; this is not an authorization service.
  const keys = ['tenant','subject','workspace','session'];
  const fields = ['soundEnabled','microphoneEnabled','translationEnabled','language','voiceProfile'];
  const record = (v,names) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
    Object.keys(v).length === names.length && names.every(k => Object.hasOwn(v,k));
  const token = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v);
  const revision = v => Number.isSafeInteger(v) && v >= 0 && !Object.is(v,-0);
  const value = (field,v) => fields.slice(0,3).includes(field) ? typeof v === 'boolean' : token(v);
  const list = (v,check) => Array.isArray(v) && v.every(check) && new Set(v).size === v.length;
  const denied = reason => Object.freeze({status:'denied',reason});
  if (![policyJson,snapshotJson,requestJson].every(v => typeof v === 'string')) return denied('invalid');
  // Offline v1 resource budget: at most 64 KiB of UTF-8 per document.
  // Check code units first to avoid scanning an arbitrarily large string.
  if ([policyJson,snapshotJson,requestJson].some(v => v.length > 65536 ||
      Buffer.byteLength(v,'utf8') > 65536)) return denied('invalid');
  let p,s,r;
  // All numeric fields in this v1 contract are canonical unsigned integers.
  // Node 22 exposes the original token, before IEEE-754 rounding.
  const parse = json => {
    const value = JSON.parse(json, (_key,v,context) => {
      if (typeof v === 'number' && !/^(?:0|[1-9][0-9]*)$/.test(context?.source ?? ''))
        throw Error('noncanonical numeric token');
      return v;
    });
    // JSON.parse has already checked grammar, but silently discards duplicate
    // members. Scan complete strings and delimiters, comparing decoded keys
    // only within their own object (never across separate records).
    const stack=[];
    let lastString;
    for (const [token] of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:]/g)) {
      if (token==='{' || token==='[') stack.push(token==='{' ? new Set() : null);
      else if (token==='}' || token===']') stack.pop();
      else if (token===':') {
        const keys=stack.at(-1), key=JSON.parse(lastString);
        if (keys.has(key)) throw Error('duplicate JSON member');
        keys.add(key);
      } else lastString=token;
    }
    return value;
  };
  try { p=parse(policyJson); s=parse(snapshotJson); r=parse(requestJson); }
  catch { return denied('invalid'); }
  if (!record(p,['version',...keys,'revision','grants','locked','languages','voiceProfiles']) ||
      !record(s,['version',...keys,'revision','settings']) ||
      !record(r,['version',...keys,'policyRevision','profileRevision','field','value']) ||
      ![p,s,r].every(x=>x.version===1 && keys.every(k=>token(x[k]))) ||
      !revision(p.revision) || !revision(s.revision) ||
      !revision(r.policyRevision) || !revision(r.profileRevision) ||
      !list(p.grants,k=>fields.includes(k)) || !list(p.locked,k=>fields.includes(k)) ||
      !list(p.languages,token) || !list(p.voiceProfiles,token) ||
      !record(s.settings,fields) || !fields.every(k=>value(k,s.settings[k])) ||
      !fields.includes(r.field) || !value(r.field,r.value)) return denied('invalid');
  if (!keys.every(k=>p[k]===s[k] && p[k]===r[k])) return denied('scope');
  if (r.policyRevision!==p.revision || r.profileRevision!==s.revision) return denied('stale');
  if (!p.grants.includes(r.field) || p.locked.includes(r.field)) return denied('policy');
  if ((r.field==='language' && !p.languages.includes(r.value)) ||
      (r.field==='voiceProfile' && !p.voiceProfiles.includes(r.value))) return denied('policy');
  return Object.freeze({status:'allowed',field:r.field,value:r.value,
    policyRevision:p.revision,profileRevision:s.revision});
}
