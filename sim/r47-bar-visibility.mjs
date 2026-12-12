// R47 offline presentation model. No input injection or session authority.
// Events are local synchronous UI notifications, not transport messages.
// The adapter reports a single pointer region per update (no leave/enter race).
export function initialBarVisibility() {
  return Object.freeze({active:false, pinned:false, focused:false, pointer:'outside'});
}
export function barVisible(s) {
  return s.active && (s.pinned || s.focused || s.pointer !== 'outside');
}
export function reduceBarVisibility(s, event) {
  if (event === 'session-end') return initialBarVisibility();
  if (event === 'session-start') return s.active ? s : Object.freeze({...initialBarVisibility(), active:true});
  const change = {
    'pointer-edge':{pointer:'edge'}, 'pointer-bar':{pointer:'bar'},
    'pointer-outside':{pointer:'outside'},
    'focus-enter':{focused:true}, 'focus-leave':{focused:false},
    'pin':{pinned:true}, 'unpin':{pinned:false},
    'window-blur':{pointer:'outside', focused:false},
  };
  if (typeof event !== 'string' || !Object.hasOwn(change,event)) throw new TypeError('unknown bar event');
  if (!s.active) return s;
  // An invisible bar cannot receive ordinary pointer hover or a pin click.
  // Keyboard focus is allowed to reveal it independently of the pointer.
  if ((event === 'pointer-bar' || event === 'pin') && !barVisible(s)) return s;
  return Object.freeze({...s,...change[event]});
}
