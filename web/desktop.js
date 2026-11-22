// memsim desktop chrome: the taskbar with its Start menu, task buttons and
// clock. Shared by the public pages and the console (served at /desktop.js).
//
//   desktop95.mountTaskbar({
//     tasks: [{ label, href, icon, current }],
//     menu:  [{ label, href | onClick, icon } | 'sep'],
//     user:  { name, email } | null,       // shown at the top of the Start menu
//   })
// Labels and user values are written with textContent, never innerHTML.

(() => {
  const SPRITE = '/icons.svg';

  function icon(id) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `${SPRITE}#${id}`);
    svg.append(use);
    return svg;
  }

  function node(tag, props = {}, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    n.append(...children.filter((c) => c != null));
    return n;
  }

  const mark = () => {
    const m = node('span', { class: 'brand__mark', 'aria-hidden': 'true' });
    m.innerHTML = '<i></i><i></i><i></i><i></i>';
    return m;
  };

  function clockText() {
    return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function mountTaskbar({ tasks = [], menu = [], user = null } = {}) {
    document.querySelector('.taskbar')?.remove();
    document.querySelector('.start-menu')?.remove();

    const items = menu.map((m) => {
      if (m === 'sep') return node('hr');
      const props = { role: 'menuitem' };
      const label = node('span', { text: m.label });
      return m.href
        ? node('a', { ...props, href: m.href }, icon(m.icon ?? 'doc'), label)
        : node('button', { ...props, type: 'button', onclick: m.onClick }, icon(m.icon ?? 'doc'), label);
    });
    const header = user
      ? [node('div', { class: 'start-menu__user' }, icon('user'),
          node('div', {}, node('b', { text: user.name }), node('small', { text: user.email }))), node('hr')]
      : [];
    const startMenu = node('div', { class: 'start-menu', role: 'menu', id: 'startMenu' }, ...header, ...items);

    const startBtn = node('button', {
      class: 'btn start-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-controls': 'startMenu', 'aria-expanded': 'false',
    }, mark(), node('span', { text: 'Start' }));

    const clock = node('span', { text: clockText() });
    setInterval(() => { clock.textContent = clockText(); }, 15_000);

    const bar = node('div', { class: 'taskbar', role: 'navigation', 'aria-label': 'Taskbar' },
      startBtn,
      node('span', { class: 'taskbar__sep' }),
      node('div', { class: 'taskbar__tasks' }, ...tasks.map((t) => node('a', {
        class: 'btn task' + (t.current ? ' is-pressed' : ''), href: t.href, title: t.label,
        ...(t.current ? { 'aria-current': 'page' } : {}),
      }, icon(t.icon ?? 'doc'), node('span', { text: t.label })))),
      node('div', { class: 'tray' }, clock),
    );

    const setOpen = (open) => {
      startMenu.classList.toggle('open', open);
      startBtn.classList.toggle('is-pressed', open);
      startBtn.setAttribute('aria-expanded', String(open));
      if (open) startMenu.querySelector('a, button')?.focus();
    };
    startBtn.addEventListener('click', (e) => { e.stopPropagation(); setOpen(!startMenu.classList.contains('open')); });
    document.addEventListener('click', (e) => { if (!startMenu.contains(e.target)) setOpen(false); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && startMenu.classList.contains('open')) { setOpen(false); startBtn.focus(); }
    });
    startMenu.addEventListener('click', (e) => { if (e.target.closest('a, button')) setOpen(false); });

    document.body.append(startMenu, bar);
  }

  window.desktop95 = { mountTaskbar, icon, node, mark };
})();
