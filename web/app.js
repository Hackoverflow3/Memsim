// memsim console helpers, shared by every /app page:
// who is signed in, the header, sign out, the Memory Agent side panel,
// the logo / thinking indicator, toasts and small DOM helpers.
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
    stack ??= document.body.appendChild(memsim.el('div', { class: 'toast-stack', role: 'status', 'aria-live': 'polite' }));
    const t = stack.appendChild(memsim.el('div', { class: 'toast' + (isError ? ' toast--error' : ''), text: message }));
    setTimeout(() => t.remove(), 4200);
  };

  memsim.initials = (name = '') =>
    name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';

  memsim.timeAgo = (iso) => {
    if (!iso) return 'never';
    const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'Now';
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} hours ago`;
    if (s < 86400 * 30) return `${Math.floor(s / 86400)} days ago`;
    return new Date(iso).toLocaleDateString();
  };

  memsim.avatar = (user, large = false) => {
    const a = memsim.el('span', { class: 'avatar' + (large ? ' avatar--lg' : ''), 'aria-hidden': 'true' });
    if (user.avatar_url) {
      const img = memsim.el('img', { src: user.avatar_url, alt: '', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => { img.remove(); a.textContent = memsim.initials(user.name); });
      a.append(img);
    } else {
      a.textContent = memsim.initials(user.name);
    }
    return a;
  };

  /** The memsim logo as an SVG element. writing: the logo draws itself on a loop (thinking). */
  memsim.mark = (size = 36, writing = false) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', writing ? 'mark mark--writing' : 'mark');
    svg.setAttribute('width', size); svg.setAttribute('height', size);
    svg.setAttribute('viewBox', '0 0 32 32'); svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML =
      '<rect width="32" height="32" rx="8" fill="#0E1F1D"/>' +
      '<path class="mark__m" pathLength="1" d="M8.5 22V13.5a3.75 3.75 0 0 1 7.5 0V22M16 13.5a3.75 3.75 0 0 1 7.5 0V17" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round"/>' +
      '<circle class="mark__dot" cx="23.5" cy="22" r="2.3" fill="#F59E0B"/>';
    return svg;
  };

  const THINKING_STEPS = ['Reading your question', 'Recalling what matters', 'Weighing memory architectures', 'Checking the tradeoffs', 'Writing the answer'];

  /** The Memory Agent "thinking" row: the logo writing itself next to a
   *  reply-shaped bubble whose status line moves through the steps. */
  memsim.thinking = () => {
    const text = memsim.el('span', { class: 'thinking__text', text: THINKING_STEPS[0] });
    const row = memsim.el('div', { class: 'thinking', role: 'status', 'aria-label': 'Memory Agent is thinking' },
      memsim.mark(36, true),
      memsim.el('div', { class: 'thinking__bubble' },
        text,
        memsim.el('span', { class: 'thinking__dots', 'aria-hidden': 'true' }, memsim.el('i'), memsim.el('i'), memsim.el('i')),
      ),
    );
    // step through the status lines; the last one stays until the reply lands
    let step = 0;
    const timer = setInterval(() => {
      if (!row.isConnected || step >= THINKING_STEPS.length - 1) return clearInterval(timer);
      step += 1;
      text.classList.add('swap');
      setTimeout(() => { text.textContent = THINKING_STEPS[step]; text.classList.remove('swap'); }, 250);
    }, 2600);
    return row;
  };

  memsim.signOut = async () => {
    try { await memsim.api('/api/signout', {}); } catch { /* signed out either way */ }
    location.href = '/signin';
  };

  /* ---------- who is signed in ---------- */

  memsim.user = memsim.api('/api/me').then((d) => d.user);
  memsim.user.then(fillUserSlots).catch(() => {});
  memsim.refreshUser = fillUserSlots;

  function fillUserSlots(user) {
    const first = user.name.split(/\s+/)[0];
    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
    document.querySelectorAll('[data-user-first]').forEach((n) => { n.textContent = first; });
    document.querySelectorAll('[data-user-name]').forEach((n) => { n.textContent = user.name; });
    document.querySelectorAll('[data-user-email]').forEach((n) => { n.textContent = user.email; });
    document.querySelectorAll('[data-greeting]').forEach((n) => { n.textContent = greeting; });
    document.querySelectorAll('[data-user-avatar]').forEach((n) => n.replaceChildren(memsim.avatar(user)));
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-signout]')) { e.preventDefault(); memsim.signOut(); }
  });

  /* ---------- Memory Agent side panel ---------- */

  const EXAMPLES = [
    'Which memory fits a support agent that remembers each customer?',
    'Mem0 or Graphiti when facts change over time?',
    'How do I keep memory from leaking between users?',
  ];
  memsim.EXAMPLES = EXAMPLES;
  const MAX = 8000;
  const openChat = (text) => { location.href = 'chat.html' + (text?.trim() ? '?q=' + encodeURIComponent(text.trim()) : ''); };

  const ICON_PLUS = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>';
  const ICON_OPEN = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M9 2h5v5M14 2L8 8M12 10v4H2V4h4"/></svg>';
  const ICON_SEND = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg>';

  /** Fills every [data-agent-panel] host. Sending opens the full chat with the message. */
  function mountPanels() {
    document.querySelectorAll('[data-agent-panel]').forEach((host) => {
      const iconLink = (label, svg) => { const a = memsim.el('a', { class: 'iconbtn', href: 'chat.html', 'aria-label': label }); a.innerHTML = svg; return a; };
      const textarea = memsim.el('textarea', { id: 'panel-msg', rows: '3', maxlength: String(MAX), placeholder: 'Describe your agent…' });
      const count = memsim.el('span', { class: 'composer__count', text: `0 / 8,000 · Enter to send` });
      const send = memsim.el('button', { type: 'submit', class: 'send', 'aria-label': 'Send' });
      send.innerHTML = ICON_SEND;
      const form = memsim.el('form', { class: 'composer' },
        memsim.el('label', { for: 'panel-msg', class: 'sr-only', text: 'Message the Memory Agent' }),
        textarea,
        memsim.el('div', { class: 'composer__foot' }, count, send),
      );
      textarea.addEventListener('input', () => { count.textContent = `${textarea.value.length.toLocaleString()} / 8,000 · Enter to send`; });
      textarea.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); openChat(textarea.value); } });
      form.addEventListener('submit', (e) => { e.preventDefault(); openChat(textarea.value); });

      host.replaceChildren(memsim.el('aside', { class: 'panel', 'aria-label': 'Memory Agent' },
        memsim.el('div', { class: 'panel__head' },
          memsim.el('div', { class: 'panel__id' }, memsim.mark(40),
            memsim.el('div', {}, memsim.el('b', { text: 'Memory Agent' }), memsim.el('span', { text: 'Claude Opus 5.5' }))),
          memsim.el('div', { class: 'panel__acts' }, iconLink('New chat', ICON_PLUS), iconLink('Open full chat', ICON_OPEN)),
        ),
        memsim.el('div', { class: 'panel__rule' }),
        memsim.el('div', { class: 'panel__body' },
          memsim.el('div', { class: 'eb', text: 'Ask about agent memory' }),
          memsim.el('h2', { text: 'Which memory fits your agent?' }),
          memsim.el('p', { text: 'Describe your use case and get a recommendation with the tradeoffs explained.' }),
          memsim.el('div', { style: 'display:flex;flex-direction:column;gap:8px;margin-top:6px;' },
            ...EXAMPLES.map((q) => memsim.el('button', { type: 'button', class: 'suggest', onclick: () => openChat(q) },
              q, memsim.el('span', { 'aria-hidden': 'true', text: '→' })))),
        ),
        form,
      ));
    });
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', mountPanels); else mountPanels();

  /* ---------- one-time notices passed in the URL ---------- */

  const NOTICES = {
    password_cleared: 'Signed in with Google. Your old password was removed because this e-mail had never been verified. Set a new one in Settings if you want one.',
  };
  const params = new URLSearchParams(location.search);
  const notice = NOTICES[params.get('notice')];
  if (notice) {
    params.delete('notice');
    history.replaceState(null, '', location.pathname + (params.size ? `?${params}` : '') + location.hash);
    addEventListener('DOMContentLoaded', () => memsim.toast(notice));
  }
})();
