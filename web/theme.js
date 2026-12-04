// memsim theme: light, dark, or follow the system. Served at /theme.js and
// loaded in <head> on every page, so the saved theme applies before the
// page draws (no flash of the wrong theme).
//
//   <button data-theme-toggle>            flips between light and dark
//   <input type="radio" name="theme" value="system|light|dark">   explicit choice
//
// The choice is a per-browser preference, kept in localStorage.

(() => {
  const KEY = 'memsim.theme';
  const media = matchMedia('(prefers-color-scheme: dark)');

  let fallback = null; // used when storage is blocked, so the toggle still works on this page
  const read = () => { try { return localStorage.getItem(KEY); } catch { return fallback; } };
  const effective = (pref) => (pref === 'light' || pref === 'dark' ? pref : media.matches ? 'dark' : 'light');

  function apply() {
    const pref = read();
    const theme = effective(pref);
    document.documentElement.dataset.theme = theme;
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => {
      b.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      b.setAttribute('title', theme === 'dark' ? 'Light mode' : 'Dark mode');
    });
    document.querySelectorAll('input[name="theme"]').forEach((r) => { r.checked = r.value === (pref ?? 'system'); });
  }

  function set(pref) {
    fallback = pref === 'light' || pref === 'dark' ? pref : null;
    try {
      if (pref === 'light' || pref === 'dark') localStorage.setItem(KEY, pref);
      else localStorage.removeItem(KEY);
    } catch { /* storage blocked: the change lasts for this page only */ }
    apply();
  }

  apply();
  media.addEventListener('change', apply);
  document.addEventListener('DOMContentLoaded', apply);
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-theme-toggle]')) set(effective(read()) === 'dark' ? 'light' : 'dark');
  });
  document.addEventListener('change', (e) => {
    if (e.target.matches?.('input[name="theme"]')) set(e.target.value);
  });

  window.memsimTheme = { set, get: () => read() ?? 'system' };
})();
