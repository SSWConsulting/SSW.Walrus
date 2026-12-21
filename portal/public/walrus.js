// Plays the walrus mark's hover animation once. .is-playing stays until the animation ends,
// so moving the cursor away does not cut the backflip short.
document.querySelectorAll('.walrus-mark').forEach((m) => {
  const play = () => m.classList.add('is-playing');
  m.addEventListener('mouseenter', play);
  m.addEventListener('touchstart', play, { passive: true });
  m.addEventListener('animationend', (e) => { if (e.target === m) m.classList.remove('is-playing'); });
});

// After the first hover (or tap) on a walrus mark, its pupils follow the pointer around the page.
// Each pupil moves up to 1.6 SVG units (to the edge of the white) from its eye's centre, towards the pointer. Its rest place is
// 0.9 right and 0.6 down, so the translate takes that away.
function followPointer(marks) {
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  let on = false;
  let frame = 0;
  let px = 0;
  let py = 0;
  const pupils = [...marks].flatMap((m) => [...m.querySelectorAll('.walrus-pupil')]);
  const look = () => {
    frame = 0;
    pupils.forEach((pupil) => {
      const eye = pupil.previousElementSibling.getBoundingClientRect();
      const dx = px - (eye.left + eye.width / 2);
      const dy = py - (eye.top + eye.height / 2);
      const far = Math.hypot(dx, dy) || 1;
      const reach = 1.6 * Math.min(1, far / 120);
      pupil.setAttribute('transform', `translate(${(dx / far * reach - 0.9).toFixed(2)} ${(dy / far * reach - 0.6).toFixed(2)})`);
    });
  };
  const move = (e) => {
    px = e.clientX;
    py = e.clientY;
    if (on && !frame) frame = requestAnimationFrame(look);
  };
  document.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerdown', move, { passive: true });
  marks.forEach((m) => m.addEventListener('pointerenter', (e) => { on = true; move(e); }));
}
followPointer(document.querySelectorAll('.walrus-mark'));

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
// One submit per page view: a datalist pick fires both input and change. The guard resets when the
// browser shows the page again from its back-forward cache.
let sent = false;
window.addEventListener('pageshow', () => { sent = false; });
document.querySelectorAll('input[data-autosubmit], select[data-autosubmit]').forEach((box) => {
  const submit = () => { if (!sent) { sent = true; box.form.requestSubmit(); } };
  box.addEventListener('change', () => { if (box.value.trim() || box.tagName === 'SELECT') submit(); });
  // A pick from a datalist fills the box in one step: send it then, not when the box loses focus.
  if (box.list) {
    box.addEventListener('input', () => {
      if ([...box.list.options].some((o) => o.value === box.value)) submit();
    });
  }
});

// A search box that holds the current pick selects its text on focus, so typing replaces it and the
// browser lists every suggestion again.
document.querySelectorAll('input[data-select-on-focus]').forEach((box) => {
  box.addEventListener('focus', () => box.select());
});
