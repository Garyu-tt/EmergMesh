import {isProxy} from 'node:util/types';
// R48 (#950): isolated offline presentation experiment, not a broker or policy authority.
// Input is a synthetic broker snapshot, never a credential or local device endpoint.
// A caller must invalidate on disconnect/revocation; reconnection uses a fresh session ID.
// No command execution, persistence, authentication or actual media behavior is provided.
// Rollback: remove this isolated module and its test; no migration.
export function createProfileView(scope) {
  // Only a synthetic presentation projection. Broker authorization is never inferred.
  const keys = ['tenant','subject','workspace','session'];
  const fields = ['soundEnabled','microphoneEnabled','translationEnabled','language','voiceProfile'];
  const record = (v, names) => v !== null && typeof v === 'object' && !isProxy(v) &&
    Object.getPrototypeOf(v) === Object.prototype &&
    Reflect.ownKeys(v).length === names.length && names.every(k =>
      Object.getOwnPropertyDescriptor(v,k)?.enumerable === true &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(v,k),'value'));
  const token = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(v);
  if (!record(scope,keys) || !keys.every(k=>token(scope[k]))) throw new TypeError('invalid_scope');
  const bound = Object.freeze({...scope});
  let current = null, closed = false;
  function invalidate() { closed = true; current = null; }
  return Object.freeze({
    snapshot: () => current,
    invalidate,
    apply(message) {
      if (closed) return 'closed';
      if (!record(message,['version',...keys,'revision','settings']) ||
          message.version !== 1 || !keys.every(k=>message[k] === bound[k]) ||
          !Number.isSafeInteger(message.revision) || message.revision < 0 || Object.is(message.revision,-0) ||
          !record(message.settings,fields) ||
          !fields.slice(0,3).every(k=>typeof message.settings[k] === 'boolean') ||
          !fields.slice(3).every(k=>token(message.settings[k]))) return 'invalid';
      if (current && message.revision < current.revision) return 'stale';
      if (current && message.revision === current.revision) {
        if (fields.every(k=>current.settings[k] === message.settings[k])) return 'replay';
        invalidate();
        return 'conflict';
      }
      current = Object.freeze({revision: message.revision,
        settings: Object.freeze(Object.fromEntries(fields.map(k=>[k,message.settings[k]])))});
      return 'applied';
    }
  });
}
