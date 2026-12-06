// Demo notes app. The mode comes from the URL (?mode=...):
//   fixed       listens to storage events and refetches on focus; shows errors
//   focus-only  refetches on focus only (no storage listener); shows errors
//   buggy       never listens to other tabs; ignores errors
//   stale-write follows other tabs on screen, but the note form keeps the
//               workspace and role it had when it first rendered; ignores errors
//   stale-logout logs out on screen only: the server session stays valid and
//               the note form stays on the page, so a write still goes through
//   broadcast   tells other tabs through a BroadcastChannel (no storage
//               listener, no refetch on focus); shows errors
//   broadcast-partial  as broadcast, but only workspace switches are posted on
//               the channel: role changes and logouts stay in the tab
(function () {
  const mode = new URLSearchParams(location.search).get('mode') || 'fixed';
  const broadcasts = mode === 'broadcast' || mode === 'broadcast-partial';
  const listensToStorage = mode === 'fixed' || mode === 'stale-write' || mode === 'stale-logout';
  const refetchesOnFocus = mode !== 'buggy' && !broadcasts;
  const showsErrors = mode === 'fixed' || mode === 'focus-only' || broadcasts;
  const channel = broadcasts ? new BroadcastChannel('notes') : null;

  const state = { me: null, workspace: readWorkspace(), notes: [], error: '' };
  let form = null; // { workspace, role } as captured by the note form

  function readWorkspace() {
    return localStorage.getItem('ws') || 'personal';
  }
  function writeWorkspace(ws) {
    localStorage.setItem('ws', ws);
    document.cookie = 'ws=' + ws + '; path=/';
  }
  // Tells the other tabs what changed. The workspace travels in the message,
  // so the receiving tab does not depend on when localStorage catches up.
  function announce(kind, workspace) {
    if (!channel) return;
    if (mode === 'broadcast-partial' && kind !== 'workspace') return;
    channel.postMessage({ kind, workspace });
  }
  function escape(text) {
    return String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }

  async function gql(operationName, variables) {
    const res = await fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationName, query: operationName, variables }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || 'HTTP ' + res.status);
    if (body.errors && body.errors.length) throw new Error(body.errors[0].message);
    return body.data;
  }

  function report(error) {
    if (showsErrors) state.error = error.message;
    render();
  }

  async function sync() {
    state.workspace = readWorkspace();
    if (mode === 'stale-logout' && localStorage.getItem('loggedOut')) {
      state.me = null;
      return render();
    }
    const res = await fetch('/api/me');
    state.me = res.ok ? await res.json() : null;
    if (state.me) {
      try {
        state.notes = (await gql('Notes', { workspace: state.workspace })).notes;
      } catch (error) {
        return report(error);
      }
    }
    render();
  }

  function render() {
    const root = document.getElementById('app');
    if (!state.me) {
      if (mode !== 'stale-logout') form = null;
      root.innerHTML = `
        <h1>Notes</h1>
        <form id="login">
          <label>Email <input id="email" type="email" /></label>
          <label>Password <input id="password" type="password" /></label>
          <button type="submit">Log in</button>
        </form>
        ${form && form.role === 'editor' ? noteForm() : ''}`;
      return;
    }
    if (!form || mode !== 'stale-write') form = { workspace: state.workspace, role: state.me.role };
    const nextRole = state.me.role === 'editor' ? 'viewer' : 'editor';
    root.innerHTML = `
      <header>
        <span data-testid="user">${escape(state.me.email)}</span>
        Workspace: <span data-testid="workspace">${escape(state.workspace)}</span>
        Role: <span data-testid="role">${escape(state.me.role)}</span>
        <label>Go to
          <select id="ws-select">
            ${['personal', 'work'].map((w) => `<option ${w === state.workspace ? 'selected' : ''}>${w}</option>`).join('')}
          </select>
        </label>
        <button id="switch">Switch workspace</button>
        <button id="role" data-role="${nextRole}">Become ${nextRole}</button>
        <button id="logout">Log out</button>
      </header>
      ${state.error ? `<div role="alert">${escape(state.error)}</div>` : ''}
      <ul data-testid="notes">${state.notes.map((n) => `<li>${escape(n)}</li>`).join('')}</ul>
      ${form.role === 'editor' ? noteForm() : ''}`;
  }

  function noteForm() {
    return `<form id="add"><input id="note" aria-label="Note" /><button type="submit">Add note</button></form>`;
  }

  document.addEventListener('submit', async (event) => {
    event.preventDefault();
    state.error = '';
    if (event.target.id === 'login') {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: document.getElementById('email').value,
          password: document.getElementById('password').value,
        }),
      });
      if (!res.ok) return report(new Error('Wrong email or password'));
      localStorage.removeItem('loggedOut');
      return sync();
    }
    if (event.target.id === 'add') {
      const text = document.getElementById('note').value;
      try {
        await gql('AddNote', { workspace: form.workspace, text });
        await sync();
      } catch (error) {
        report(error);
      }
    }
  });

  document.addEventListener('click', async (event) => {
    const id = event.target.id;
    if (id === 'switch') {
      state.error = '';
      const workspace = document.getElementById('ws-select').value;
      writeWorkspace(workspace);
      announce('workspace', workspace);
      await sync();
    } else if (id === 'role') {
      try {
        await gql('SetRole', { role: event.target.dataset.role });
        localStorage.setItem('authVersion', String(Date.now()));
        announce('role');
        await sync();
      } catch (error) {
        report(error);
      }
    } else if (id === 'logout') {
      if (mode === 'stale-logout') localStorage.setItem('loggedOut', '1');
      else await fetch('/api/logout', { method: 'POST' });
      localStorage.setItem('authVersion', String(Date.now()));
      announce('logout');
      state.me = null;
      render();
    }
  });

  if (listensToStorage) window.addEventListener('storage', () => sync());
  if (channel) {
    channel.addEventListener('message', (event) => {
      if (event.data && event.data.workspace) writeWorkspace(event.data.workspace);
      sync();
    });
  }
  if (refetchesOnFocus) {
    window.addEventListener('focus', () => sync());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') sync();
    });
  }

  writeWorkspace(readWorkspace());
  sync();
})();
