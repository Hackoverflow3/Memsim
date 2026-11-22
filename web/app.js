// memsim console chrome, shared by every /app page:
// who is signed in, the window title bar, the taskbar and Start menu, sign out, toasts, helpers.
// User-supplied values are always written with textContent, never innerHTML.

(() => {
  const memsim = (window.memsim = {});

  /* ---------- helpers ---------- */

  /** GET when body is undefined, otherwise POST JSON. Throws Error(message) on failure. */
  memsim.api = async (url, body) => {
    const res = await fetch(url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { location.replace('/signin'); throw new Error('Signed out.'); }
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  };

  memsim.el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    node.append(...children.filter((c) => c != null));
    return node;
  };

  let stack;
  memsim.toast = (message, isError = false) => {
    stack ??= document.body.appendChild(memsim.el('div', { class: 'toast-stack', role: 'status' }));
    const t = stack.appendChild(memsim.el('div', { class: 'toast' + (isError ? ' toast--error' : ''), text: message }));
    setTimeout(() => t.remove(), 4200);
  };

  memsim.initials = (name = '') =>
    name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';

  memsim.timeAgo = (iso) => {
    if (!iso) return 'never';
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
    return new Date(iso).toLocaleDateString();
  };

  memsim.avatar = (user) => {
    const a = memsim.el('span', { class: 'avatar', 'aria-hidden': 'true' });
    if (user.avatar_url) {
      const img = memsim.el('img', { src: user.avatar_url, alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { img.remove(); a.textContent = memsim.initials(user.name); });
      a.append(img);
    } else {
      a.textContent = memsim.initials(user.name);
    }
    return a;
  };

  memsim.signOut = async () => {
    try { await memsim.api('/api/signout', {}); } catch { /* signed out either way */ }
    location.href = '/';
  };

  /* ---------- window chrome: title bar + taskbar with Start menu ---------- */

  const PAGES = [
    { file: 'index.html', label: 'Home', icon: 'computer' },
    { file: 'simulator.html', label: 'Simulations', icon: 'sim' },
    { file: 'chooser.html', label: 'Memory Agent', icon: 'chat' },
    { file: 'settings.html', label: 'Settings', icon: 'gear' },
  ];
  const here = location.pathname.split('/').pop() || 'index.html';
  const current = PAGES.find((p) => p.file === here) ?? PAGES[0];

  function mountTitleBar() {
    const app = document.querySelector('.app');
    if (!app || app.querySelector(':scope > .title-bar')) return;
    const bar = memsim.el('div', { class: 'title-bar' },
      memsim.el('span', { class: 'title-bar__text' }, desktop95.mark(), memsim.el('span', { text: `${current.label} - memsim` })),
      memsim.el('span', { class: 'title-bar__controls' },
        memsim.el('span', { class: 'tb-min', 'aria-hidden': 'true' }),
        memsim.el('span', { class: 'tb-max', 'aria-hidden': 'true' }),
        // closing a page returns to Home; closing Home leaves for the website
        memsim.el('a', { class: 'tb-close', href: here === 'index.html' ? '/' : 'index.html', 'aria-label': 'Close' }),
      ),
    );
    app.prepend(bar);
  }

  function mountTaskbar(user) {
    desktop95.mountTaskbar({
      user,
      tasks: PAGES.map((p) => ({ label: p.label, href: p.file, icon: p.icon, current: p === current })),
      menu: [
        ...PAGES.map((p) => ({ label: p.label, href: p.file, icon: p.icon })),
        { label: 'Your activity', href: 'settings.html#activity', icon: 'doc' },
        ...(user?.is_admin ? [{ label: 'Audit log', href: 'settings.html#audit', icon: 'shield' }] : []),
        { label: 'memsim website', href: '/', icon: 'globe' },
        'sep',
        { label: 'Sign out...', onClick: memsim.signOut, icon: 'logout' },
      ],
    });
  }

  /* ---------- who is signed in ---------- */

  memsim.user = memsim.api('/api/me').then((d) => d.user);

  mountTitleBar();
  mountTaskbar(null);

  memsim.user.then((user) => {
    fillUserSlots(user);
    mountTaskbar(user);
  }).catch(() => {});

  memsim.refreshUser = (user) => {
    fillUserSlots(user);
    mountTaskbar(user);
  };

  function fillUserSlots(user) {
    const first = user.name.split(/\s+/)[0];
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    document.querySelectorAll('[data-user-name]').forEach((n) => { n.textContent = user.name; });
    document.querySelectorAll('[data-user-first]').forEach((n) => { n.textContent = first; });
    document.querySelectorAll('[data-user-email]').forEach((n) => { n.textContent = user.email; });
    document.querySelectorAll('[data-user-initials]').forEach((n) => { n.textContent = memsim.initials(user.name); });
    document.querySelectorAll('[data-greeting]').forEach((n) => { n.textContent = greeting; });
    document.querySelectorAll('[data-workspace]').forEach((n) => { n.textContent = `${first}'s workspace`; });
  }

  /* ---------- one-time notices passed in the URL ---------- */

  const NOTICES = {
    password_cleared: 'Signed in with Google. Your old password was removed because this email had never been verified. Set a new one in Settings if you want one.',
  };
  const params = new URLSearchParams(location.search);
  const notice = NOTICES[params.get('notice')];
  if (notice) {
    params.delete('notice');
    history.replaceState(null, '', location.pathname + (params.size ? `?${params}` : '') + location.hash);
    addEventListener('DOMContentLoaded', () => memsim.toast(notice));
  }
})();
