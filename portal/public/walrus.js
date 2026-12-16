// Plays the walrus mark's hover animation once. .is-playing stays until the animation ends,
// so moving the cursor away does not cut the backflip short.
document.querySelectorAll('.walrus-mark').forEach((m) => {
  const play = () => m.classList.add('is-playing');
  m.addEventListener('mouseenter', play);
  m.addEventListener('touchstart', play, { passive: true });
  m.addEventListener('animationend', (e) => { if (e.target === m) m.classList.remove('is-playing'); });
});

// YakShaver Anywhere, for signed-in pages only (they show the account form). /auth/me says whether the
// widget is on, and the same /yakshaver.js loader runs on the dashboards.
if (document.querySelector('form.account')) {
  fetch('/auth/me', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((me) => {
      if (!me || !me.yakshaver) return;
      const s = document.createElement('script');
      s.src = '/yakshaver.js';
      s.setAttribute('data-walrus-yak-src', me.yakshaver.scriptUrl);
      s.setAttribute('data-walrus-yak-key', me.yakshaver.key);
      document.head.appendChild(s);
    })
    .catch(() => {});
}

// A filter box (such as "Hide alumni") applies as soon as it changes. Without this script the form's button still works.
document.querySelectorAll('input[data-autosubmit]').forEach((box) => {
  box.addEventListener('change', () => box.form.requestSubmit());
});
