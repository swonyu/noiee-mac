/* Presentation preferences only. History, execution and permissions remain owned by their existing controllers. */
(() => {
  'use strict';
  const key = 'noiee-workspace-ui-v1';
  const empty = () => ({ version: 1, pinnedChat: [], collapsedProjects: [] });
  const valid = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit;
  function normalize(value) {
    if (value === null) return empty();
    if (!value || value.version !== 1 || Array.isArray(value))
      throw Error('Saved sidebar settings have an unsupported format. They were kept unchanged.');
    const result = empty();
    for (const name of ['pinnedChat', 'collapsedProjects']) {
      const rows = value[name];
      if (
        !Array.isArray(rows) ||
        rows.length > 500 ||
        rows.some((row) => !valid(row, name === 'collapsedProjects' ? 4096 : 512))
      )
        throw Error('Saved sidebar settings could not be read. They were kept unchanged.');
      result[name] = [...new Set(rows)];
    }
    return result;
  }
  function createStore(storage, changed = () => {}, failed = () => {}) {
    let state = empty();
    const read = () => normalize(JSON.parse(storage.getItem(key) || 'null'));
    function refresh() {
      try {
        state = read();
        changed();
      } catch (error) {
        failed(error.message);
      }
    }
    function mutate(field, id, replacement) {
      if (
        !valid(id, field === 'collapsedProjects' ? 4096 : 512) ||
        (replacement !== undefined && !valid(replacement, 512))
      )
        return false;
      try {
        const next = read();
        if (replacement !== undefined && !next[field].includes(id)) return true;
        next[field] =
          replacement !== undefined
            ? [...new Set(next[field].map((value) => (value === id ? replacement : value)))]
            : next[field].includes(id)
              ? next[field].filter((value) => value !== id)
              : [...next[field], id];
        if (next[field].length > 500)
          throw Error('Sidebar limit reached. Unpin a chat or expand a project before adding more.');
        storage.setItem(key, JSON.stringify(next));
        state = next;
        changed();
        return true;
      } catch (error) {
        failed(
          error.message || 'Sidebar settings could not be saved. Existing history and drafts are unchanged.',
        );
        return false;
      }
    }
    const field = (scope) => {
      if (scope !== 'chat') throw Error('Unknown workspace.');
      return 'pinnedChat';
    };
    return {
      refresh,
      pinned: (scope, id) => state[field(scope)].includes(id),
      collapsed: (path) => state.collapsedProjects.includes(path),
      togglePin: (scope, id) => mutate(field(scope), id),
      remapPin: (scope, oldId, newId) => mutate(field(scope), oldId, newId),
      toggleProject: (path) => mutate('collapsedProjects', path),
    };
  }
  globalThis.NoieeWorkspaceState = Object.freeze({ normalize, createStore, key });
  if (typeof document === 'undefined') return;
  const $ = (id) => document.getElementById(id);
  let activeDialog = null;
  const dialogVisible = (node) =>
    node?.isConnected && !node.disabled && !node.closest('[hidden],[inert]') && node.getClientRects().length;
  const dialogInert = (node) => {
    activeDialog?.syncInert();
    return activeDialog?.inert.has(node) ? activeDialog.inert.get(node) !== null : node.inert;
  };
  const dialogControls = (dialog) =>
    [...dialog.querySelectorAll('button,input,select,textarea,a[href],summary,[tabindex]')].filter(
      (node) => node.tabIndex >= 0 && dialogVisible(node),
    );
  function closeDialog(dialog, restore = true) {
    const state = activeDialog?.dialog === dialog ? activeDialog : null;
    if (!state) {
      dialog.close();
      return;
    }
    state.syncInert();
    activeDialog = null;
    state.observer.disconnect();
    if (dialog.matches(':popover-open')) dialog.hidePopover();
    dialog.close();
    for (const [node, value] of state.inert)
      if (value === null) node.removeAttribute('inert');
      else node.setAttribute('inert', value);
    for (const [name, value] of state.attributes)
      if (value === null) dialog.removeAttribute(name);
      else dialog.setAttribute(name, value);
    if (restore)
      [state.opener, document.getElementById('prompt')]
        .find((node) => dialogVisible(node) && node.tabIndex >= 0)
        ?.focus();
  }
  function openDialog(dialog, opener = document.activeElement) {
    if (!(dialog instanceof HTMLDialogElement) || dialog.parentElement !== document.body || document.body.inert)
      throw Error('The dialog cannot open in this page state.');
    if (activeDialog?.dialog === dialog) return;
    if (activeDialog) closeDialog(activeDialog.dialog, false);
    if (document.querySelector('dialog[open]')) throw Error('Close the existing dialog first.');
    if (typeof dialog.showPopover !== 'function')
      throw Error('This WebKit does not support the dialog presentation.');
    const state = {
      dialog,
      opener,
      lastFocus: null,
      inert: new Map(),
      attributes: new Map(
        ['popover', 'aria-modal', 'tabindex'].map((name) => [name, dialog.getAttribute(name)]),
      ),
      observer: null,
    };
    function isolate() {
      state.observer.disconnect();
      for (const node of document.body.children)
        if (node !== dialog) {
          if (!state.inert.has(node)) state.inert.set(node, node.getAttribute('inert'));
          node.inert = true;
        }
      state.observer.observe(document.body, { childList: true });
      for (const node of state.inert.keys())
        if (node.parentElement === document.body)
          state.observer.observe(node, { attributes: true, attributeFilter: ['inert'] });
    }
    state.observer = new MutationObserver((records) => {
      if (activeDialog !== state) return;
      state.syncInert(records);
      if (!dialog.isConnected || !dialog.open || !dialog.matches(':popover-open')) {
        closeDialog(dialog);
        return;
      }
    });
    state.syncInert = (records = state.observer.takeRecords()) => {
      for (const record of records)
        if (record.type === 'attributes' && state.inert.has(record.target))
          state.inert.set(record.target, record.target.getAttribute('inert'));
      if (records.length) isolate();
    };
    activeDialog = state;
    try {
      dialog.popover = 'manual';
      dialog.setAttribute('aria-modal', 'true');
      dialog.tabIndex = -1;
      dialog.show();
      dialog.showPopover();
      isolate();
      (dialogControls(dialog)[0] || dialog).focus();
    } catch (error) {
      closeDialog(dialog, false);
      throw error;
    }
  }
  document.addEventListener(
    'focusin',
    (event) => {
      const state = activeDialog;
      if (!state || document.body.inert) return;
      if (state.dialog.contains(event.target)) {
        state.lastFocus = event.target;
        return;
      }
      event.stopPropagation();
      (dialogVisible(state.lastFocus)
        ? state.lastFocus
        : dialogControls(state.dialog)[0] || state.dialog
      ).focus();
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      const state = activeDialog;
      if (!state || event.isComposing || document.body.inert) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (state.dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) closeDialog(state.dialog);
      } else if (event.key === 'Tab') {
        const controls = dialogControls(state.dialog),
          first = controls[0],
          last = controls.at(-1),
          outside = !state.dialog.contains(document.activeElement);
        if (
          !controls.length ||
          outside ||
          (event.shiftKey && document.activeElement === first) ||
          (!event.shiftKey && document.activeElement === last) ||
          document.activeElement === state.dialog
        ) {
          event.preventDefault();
          event.stopImmediatePropagation();
          ((event.shiftKey ? last : first) || state.dialog).focus();
        }
      }
    },
    true,
  );
  document.addEventListener(
    'close',
    (event) => {
      if (activeDialog?.dialog === event.target && !event.target.open) closeDialog(event.target);
    },
    true,
  );
  document.addEventListener(
    'toggle',
    (event) => {
      if (activeDialog?.dialog === event.target && !event.target.matches(':popover-open'))
        closeDialog(event.target);
    },
    true,
  );
  window.addEventListener('pagehide', () => {
    if (activeDialog) closeDialog(activeDialog.dialog, false);
  });

  function feedback(text) {
    let node = $('workspace-feedback');
    if (!node) {
      node = document.createElement('p');
      node.id = 'workspace-feedback';
      node.className = 'banner';
      node.setAttribute('role', 'status');
      document.querySelector('main').prepend(node);
    }
    node.textContent = text;
  }
  const preferences = createStore(
    {
      getItem: (name) => localStorage.getItem(name),
      setItem: (name, value) => localStorage.setItem(name, value),
    },
    () => window.dispatchEvent(new Event('workspace-preferences-change')),
    feedback,
  );
  function pinButton(scope, id, title) {
    const button = document.createElement('button'),
      pinned = preferences.pinned(scope, id);
    button.className = 'workspace-pin';
    button.type = 'button';
    button.innerHTML =
      '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 3h6l-1 5 3 3v1h-4v5l-1-1-1 1v-5H5v-1l3-3-1-5Z"/></svg>';
    button.dataset.workspacePin = id;
    button.dataset.workspaceScope = scope;
    button.setAttribute('aria-pressed', String(pinned));
    button.setAttribute('aria-label', `${pinned ? 'Unpin' : 'Pin'} ${title}`);
    button.title = pinned ? 'Unpin chat' : 'Pin chat';
    button.onclick = (event) => {
      event.stopPropagation();
      preferences.togglePin(scope, id);
      [...document.querySelectorAll('[data-workspace-pin]')]
        .find((node) => node.dataset.workspacePin === id && node.dataset.workspaceScope === scope)
        ?.focus();
    };
    return button;
  }
  const revealed = new WeakMap();
  function revealCurrent(list, id) {
    if (!list || !id || revealed.get(list) === id) return;
    const selected = list.querySelector('[aria-current="page"]');
    if (!selected?.getClientRects().length) return;
    selected.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    revealed.set(list, id);
  }
  globalThis.noieeWorkspace = Object.freeze({
    ...preferences,
    pinButton,
    openDialog,
    closeDialog,
    dialogInert,
    revealCurrent,
  });

  let returnFocus = null;
  const utilityOverlay = matchMedia('(max-width: 1149px)');
  function utilityPanel() {
    if (
      !utilityOverlay.matches ||
      document.body.inert ||
      document.querySelector('dialog[open]') ||
      $('sidebar')?.getAttribute('aria-modal') === 'true'
    )
      return null;
    return [$('workspace-settings')].find((node) => node && !node.hidden && !node.inert) || null;
  }
  const utilityControls = (panel) =>
    [
      ...panel.querySelectorAll(
        'button:not(:disabled),a[href],input:not(:disabled),textarea:not(:disabled),select:not(:disabled),summary,[tabindex="0"]',
      ),
    ].filter((node) => node.getClientRects().length && !node.closest('[inert],[hidden]'));
  function containUtilityFocus() {
    const panel = utilityPanel();
    if (panel && !panel.contains(document.activeElement)) utilityControls(panel)[0]?.focus();
  }
  document.addEventListener(
    'focusin',
    (event) => {
      const panel = utilityPanel();
      if (panel && !panel.contains(event.target)) {
        event.stopPropagation();
        containUtilityFocus();
      }
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing) return;
      const panel = utilityPanel();
      if (!panel) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeSettings();
        return;
      }
      if (event.key === 'Tab') {
        const controls = utilityControls(panel),
          first = controls[0],
          last = controls.at(-1),
          outside = !panel.contains(document.activeElement);
        if (
          outside ||
          (event.shiftKey && document.activeElement === first) ||
          (!event.shiftKey && document.activeElement === last)
        ) {
          event.preventDefault();
          event.stopPropagation();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    },
    true,
  );
  utilityOverlay.addEventListener('change', containUtilityFocus);
  window.addEventListener('workspace-reveal-main', () => {
    closeSettings(false);
  });
  function closeOtherPanels() {
    if (!$('context-panel')?.hidden) $('close-context')?.click();
    if (document.body.classList.contains('sidebar-open')) $('close-sidebar')?.click();
  }
  function closeSettings(restore = true) {
    if (!$('workspace-settings')) return;
    $('workspace-settings').hidden = true;
    $('workspace-settings-open')?.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('workspace-utility-open');
    if (restore)
      [returnFocus, $('sidebar-toggle'), $('open-sidebar'), $('prompt')]
        .find(
          (node) =>
            node?.isConnected &&
            !node.disabled &&
            !node.closest('[inert],[hidden]') &&
            node.getClientRects().length,
        )
        ?.focus();
  }
  $('workspace-settings-open')?.addEventListener('click', () => {
    if (!$('workspace-settings').hidden) {
      closeSettings();
      return;
    }
    closeOtherPanels();
    returnFocus = $('workspace-settings-open');
    $('workspace-settings').hidden = false;
    document.body.classList.add('workspace-utility-open');
    $('workspace-settings-open').setAttribute('aria-expanded', 'true');
    $('workspace-settings-close').focus();
  });
  $('workspace-settings-close')?.addEventListener('click', () => closeSettings());
  document.addEventListener(
    'click',
    (event) => {
      const id = event.target.closest?.('button')?.id;
      if (['new-chat', 'toggle-context'].includes(id)) {
        closeSettings(false);
      }
    },
    true,
  );
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (document.querySelector('dialog[open]')) return;
      if (
        event.key === 'Escape' &&
        !$('workspace-settings')?.hidden &&
        $('workspace-settings')?.contains(document.activeElement)
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeSettings();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ',' && !$('rename-dialog')?.open) {
        event.preventDefault();
        $('workspace-settings-open')?.click();
      }
    },
    true,
  );
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) preferences.refresh();
  });
  preferences.refresh();
})();
