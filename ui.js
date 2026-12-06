// In-app dialogs and menus, styled by the theme (ui.css), instead of the OS's confirm() / native context menus.
//   ui.confirm({ title, message, ok, cancel, danger }) -> Promise<boolean>   Enter = ok, Esc / click outside = cancel
//   ui.menu(items, at) -> Promise<value|null>                               at: { x, y } or an element to sit under
//     item: { label, value?, click?, hint?, checked?, danger?, disabled? } | 'sep'
//     ↑/↓ move, Enter picks, Esc / click outside closes. Picking runs item.click() and resolves item.value.
const ui = (() => {
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text; // never innerHTML: labels can come from paths/names
    return e;
  };
  // Give focus back to whatever had it (usually a terminal) when a dialog/menu goes away.
  const restoreFocus = prev => { if (prev?.isConnected) prev.focus(); };

  function confirm({ title = 'Emin misin?', message = '', ok = 'Tamam', cancel = 'Vazgeç', danger = false } = {}) {
    return new Promise(resolve => {
      const prev = document.activeElement;
      const back = el('div', 'ui-backdrop');
      const box = el('div', 'ui-dialog');
      box.setAttribute('role', 'alertdialog');
      box.setAttribute('aria-modal', 'true');
      const h = el('div', 'ui-dialog-title', title);
      h.id = 'ui-dialog-title-' + Date.now();
      box.setAttribute('aria-labelledby', h.id);
      const msg = el('div', 'ui-dialog-msg');
      for (const line of String(message).split('\n')) msg.append(el('p', '', line)); // blank lines keep spacing
      const bCancel = el('button', 'ui-btn', cancel);
      const bOk = el('button', 'ui-btn primary' + (danger ? ' danger' : ''), ok);
      const actions = el('div', 'ui-dialog-actions');
      actions.append(bCancel, bOk);
      box.append(h, msg, actions);
      back.append(box);
      const done = v => {
        back.remove();
        removeEventListener('keydown', onKey, true);
        restoreFocus(prev);
        resolve(v);
      };
      // Capture phase: the terminal's own key handling must not see Enter/Esc while the dialog is up.
      const onKey = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
        else if (e.key === 'Enter' && document.activeElement !== bCancel) { e.preventDefault(); e.stopPropagation(); done(true); }
        else if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === bOk ? bCancel : bOk).focus(); } // focus trap
      };
      bOk.onclick = () => done(true);
      bCancel.onclick = () => done(false);
      back.onmousedown = e => { if (e.target === back) done(false); };
      addEventListener('keydown', onKey, true);
      document.body.append(back);
      bOk.focus();
    });
  }

  let closeOpenMenu = null;
  function menu(items, at) {
    closeOpenMenu?.(null);
    return new Promise(resolve => {
      const prev = document.activeElement;
      const m = el('div', 'ui-menu');
      m.setAttribute('role', 'menu');
      m.tabIndex = -1;
      const rows = [];
      for (const it of items) {
        if (it === 'sep') { m.append(el('div', 'ui-menu-sep')); continue; }
        const r = el('div', 'ui-menu-item' + (it.danger ? ' danger' : '') + (it.disabled ? ' disabled' : ''));
        r.setAttribute('role', it.checked === undefined ? 'menuitem' : 'menuitemcheckbox');
        if (it.checked !== undefined) r.setAttribute('aria-checked', String(!!it.checked));
        r.append(el('span', 'ui-menu-check', it.checked ? '✓' : ''), el('span', 'ui-menu-label', it.label), el('span', 'ui-menu-hint', it.hint || ''));
        if (!it.disabled) {
          r.onmouseenter = () => hover(rows.indexOf(r));
          r.onclick = () => pick(it);
          rows.push(r);
          r._item = it;
        }
        m.append(r);
      }
      let cur = -1;
      const hover = i => { rows[cur]?.classList.remove('active'); cur = i; rows[cur]?.classList.add('active'); };
      const close = v => {
        if (closeOpenMenu !== close) return;
        closeOpenMenu = null;
        m.remove();
        removeEventListener('keydown', onKey, true);
        removeEventListener('mousedown', onOutside, true);
        removeEventListener('blur', onBlur);
        removeEventListener('resize', onBlur);
        restoreFocus(prev);
        resolve(v);
      };
      const pick = it => { close(it.value ?? null); it.click?.(); };
      const onKey = e => {
        const k = e.key;
        if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape', 'Home', 'End'].includes(k)) return;
        e.preventDefault();
        e.stopPropagation();
        if (k === 'Escape') return close(null);
        if (k === 'Enter') return cur >= 0 && pick(rows[cur]._item);
        if (!rows.length) return;
        hover(k === 'Home' ? 0 : k === 'End' ? rows.length - 1 : (cur + (k === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length);
      };
      const onOutside = e => { if (!m.contains(e.target)) close(null); };
      const onBlur = () => close(null);
      closeOpenMenu = close;
      document.body.append(m);
      // Position: under an anchor element, or at the pointer; kept inside the window.
      const r = at instanceof Element ? at.getBoundingClientRect() : null;
      let x = r ? r.right - m.offsetWidth : at.x, y = r ? r.bottom + 4 : at.y;
      x = Math.max(6, Math.min(x, innerWidth - m.offsetWidth - 6));
      if (y + m.offsetHeight > innerHeight - 6) y = r ? r.top - m.offsetHeight - 4 : at.y - m.offsetHeight;
      m.style.left = x + 'px';
      m.style.top = Math.max(6, y) + 'px';
      addEventListener('keydown', onKey, true);
      setTimeout(() => addEventListener('mousedown', onOutside, true)); // not the click that opened it
      addEventListener('blur', onBlur);
      addEventListener('resize', onBlur);
      m.focus();
    });
  }

  return { confirm, menu };
})();
