// Keyed patching for the cockpit page (src/queue.html imports it as /cockpit-patch.js; test/cockpit.test.ts tests the
// plan). A poll rebuilds only rows whose signature changed and moves a row only when the order changed, so focus,
// typed text, scroll position and loaded images survive every poll that brings nothing new.

// prev and next: [{ key, sig }] in display order.
export function planPatch(prev, next) {
  const before = new Map(prev.map(p => [p.key, p.sig]));
  const after = new Set(next.map(n => n.key));
  const keep = [], rebuild = [], add = [];
  for (const n of next) (!before.has(n.key) ? add : before.get(n.key) === n.sig ? keep : rebuild).push(n.key);
  const remove = prev.filter(p => !after.has(p.key)).map(p => p.key);
  const order = xs => xs.join('\u0000');
  const reorder = order(prev.map(p => p.key).filter(k => after.has(k))) !== order(next.map(n => n.key).filter(k => before.has(k)));
  return { keep, rebuild, add, remove, reorder, idle: !rebuild.length && !add.length && !remove.length && !reorder };
}

// box: the list element. items: [{ key, sig, html }], each html one element. Returns the plan it applied.
export function patchList(box, items) {
  const rows = [...box.children].filter(el => el.dataset.key !== undefined);
  const plan = planPatch(rows.map(el => ({ key: el.dataset.key, sig: el.dataset.sig })), items);
  if (plan.idle) return plan;
  const byKey = new Map(rows.map(el => [el.dataset.key, el]));
  for (const k of plan.remove) byKey.get(k)?.remove();
  const rebuild = new Set(plan.rebuild);
  let prev = null;
  for (const it of items) {
    let el = byKey.get(it.key);
    if (!el || rebuild.has(it.key)) {
      const t = document.createElement('template');
      t.innerHTML = it.html.trim();
      const fresh = t.content.firstElementChild;
      fresh.dataset.key = it.key;
      fresh.dataset.sig = it.sig;
      if (el) el.replaceWith(fresh);
      el = fresh;
    }
    const want = prev ? prev.nextElementSibling : box.firstElementChild;
    if (want !== el) box.insertBefore(el, want);
    prev = el;
  }
  return plan;
}

// One element whose whole content is rebuilt only when its signature changed.
export function patchHtml(el, sig, html) {
  if (el.dataset.sig === sig) return false;
  el.dataset.sig = sig;
  el.innerHTML = html;
  return true;
}
