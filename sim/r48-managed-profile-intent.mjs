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
  let p,s,r;
  try { p=JSON.parse(policyJson); s=JSON.parse(snapshotJson); r=JSON.parse(requestJson); }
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
