// Plays the walrus mark's hover animation once. .is-playing stays until the animation ends,
// so moving the cursor away does not cut the backflip short.
document.querySelectorAll('.walrus-mark').forEach((m) => {
  const play = () => m.classList.add('is-playing');
  m.addEventListener('mouseenter', play);
  m.addEventListener('touchstart', play, { passive: true });
  m.addEventListener('animationend', (e) => { if (e.target === m) m.classList.remove('is-playing'); });
});
