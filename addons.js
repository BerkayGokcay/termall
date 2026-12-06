// Extra terminal features (search, clickable links). Loaded before renderer.js.
// Contract used by renderer.js:
//   addons.attach(term, paneEl)     — once per pane, right after the Terminal is created (before term.open)
//   addons.openSearch(term, paneEl) — Ctrl+Shift+F on the focused pane
const addons = (() => {
  const states = new WeakMap();

  const DECORATIONS = {
    matchBackground: '#26354d',
    matchBorder: '#3b5278',
    matchOverviewRuler: '#5b9cf6',
    activeMatchBackground: '#5e4c1e',
    activeMatchBorder: '#e6c373',
    activeMatchColorOverviewRuler: '#e6c373',
  };

  function mkBtn(html, title, cls = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = ('term-search-btn ' + cls).trim();
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = html;
    return b;
  }

  function createSearchBar(state) {
    const { term, paneEl, search } = state;

    const bar = document.createElement('div');
    bar.className = 'term-search';
    bar.hidden = true;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'term-search-input';
    input.placeholder = 'Ara…';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Terminalde ara');

    const count = document.createElement('span');
    count.className = 'term-search-count';

    const caseBtn = mkBtn('Aa', 'Büyük/küçük harf duyarlı', 'term-search-toggle');
    const regexBtn = mkBtn('.*', 'Düzenli ifade', 'term-search-toggle');
    const prevBtn = mkBtn(theme.icons.chevron, 'Önceki (Shift+Enter)', 'term-search-prev');
    const nextBtn = mkBtn(theme.icons.chevron, 'Sonraki (Enter)', 'term-search-next');
    const closeBtn = mkBtn(theme.icons.close, 'Kapat (Esc)', 'term-search-close');

    caseBtn.setAttribute('aria-pressed', 'false');
    regexBtn.setAttribute('aria-pressed', 'false');

    bar.append(input, count, caseBtn, regexBtn, prevBtn, nextBtn, closeBtn);
    paneEl.append(bar);

    const hasDecorations = () => Boolean(term.options.allowProposedApi);
    const getOpts = (incremental = false) => {
      const opts = {
        caseSensitive: state.caseSensitive,
        regex: state.regex,
        incremental,
      };
      if (hasDecorations()) opts.decorations = DECORATIONS;
      return opts;
    };

    const setNoMatch = empty => {
      bar.classList.toggle('no-match', empty);
    };

    const updateCount = (index, total) => {
      if (!input.value) {
        count.textContent = '';
        setNoMatch(false);
        return;
      }
      if (total === 0) {
        count.textContent = '0/0';
        setNoMatch(true);
        return;
      }
      count.textContent = index >= 0 ? `${index + 1}/${total}` : `–/${total}`;
      setNoMatch(false);
    };

    search.onDidChangeResults(({ resultIndex, resultCount }) => {
      if (!bar.hidden) updateCount(resultIndex, resultCount);
    });

    const run = (dir, incremental = false) => {
      const q = input.value;
      if (!q) {
        search.clearDecorations();
        term.clearSelection();
        count.textContent = '';
        setNoMatch(false);
        return;
      }
      let found = false;
      try {
        const opts = getOpts(incremental);
        found = dir === 'prev' ? search.findPrevious(q, opts) : search.findNext(q, opts);
      } catch {
        // Invalid regex while typing
        found = false;
      }
      if (!hasDecorations()) {
        count.textContent = found ? '' : '0/0';
        setNoMatch(!found);
      } else if (!found) {
        updateCount(-1, 0);
      }
    };

    const close = () => {
      if (bar.hidden) return;
      bar.hidden = true;
      search.clearDecorations();
      term.focus();
    };

    const toggle = (key, btn) => {
      state[key] = !state[key];
      btn.classList.toggle('active', state[key]);
      btn.setAttribute('aria-pressed', String(state[key]));
      input.focus();
      run('next', false);
    };

    input.addEventListener('input', () => run('next', true));
    caseBtn.addEventListener('click', () => toggle('caseSensitive', caseBtn));
    regexBtn.addEventListener('click', () => toggle('regex', regexBtn));
    prevBtn.addEventListener('click', () => { input.focus(); run('prev'); });
    nextBtn.addEventListener('click', () => { input.focus(); run('next'); });
    closeBtn.addEventListener('click', close);

    // Keep keyboard and context-menu events inside the search bar from reaching xterm or document shortcuts.
    bar.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        run(e.shiftKey ? 'prev' : 'next');
      } else if (e.ctrlKey && e.shiftKey && e.code === 'KeyF') {
        e.preventDefault();
        input.focus();
        input.select();
      }
    });
    bar.addEventListener('contextmenu', e => e.stopPropagation());

    state.bar = bar;
    state.input = input;
    state.run = run;
  }

  return {
    attach(term, paneEl) {
      const search = new SearchAddon.SearchAddon();
      term.loadAddon(search);

      let tip = null;
      const hideTip = () => { if (tip) tip.hidden = true; };
      const showTip = (e, text) => {
        if (!tip) {
          tip = document.createElement('div');
          tip.className = 'term-link-tip';
          tip.hidden = true;
          paneEl.append(tip);
        }
        tip.textContent = `Ctrl+tıkla: ${text}`;
        const pr = paneEl.getBoundingClientRect();
        tip.hidden = false;
        const left = Math.max(8, Math.min(e.clientX - pr.left, pr.width - tip.offsetWidth - 8));
        const top = Math.max(32, e.clientY - pr.top - tip.offsetHeight - 8);
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      };

      const webLinks = new WebLinksAddon.WebLinksAddon(
        (event, uri) => {
          if (event.ctrlKey) {
            event.preventDefault();
            api.openUrl(uri);
          }
        },
        { hover: showTip, leave: hideTip },
      );
      term.loadAddon(webLinks);

      states.set(term, {
        term,
        paneEl,
        search,
        caseSensitive: false,
        regex: false,
        bar: null,
        input: null,
        run: null,
      });
    },

    openSearch(term, paneEl) {
      let state = states.get(term);
      if (!state) return;
      if (!state.bar) createSearchBar(state);

      const wasHidden = state.bar.hidden;
      if (wasHidden) {
        const sel = term.hasSelection() ? term.getSelection().trim() : '';
        if (sel && !/[\r\n]/.test(sel)) state.input.value = sel;
        state.bar.hidden = false;
      }
      state.input.focus();
      state.input.select();
      if (wasHidden && state.input.value) state.run('next', true);
    },
  };
})();
