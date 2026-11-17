const film = document.querySelector('#film-player');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

if (!reducedMotion.matches) {
  film.play().catch(() => {
    // Native controls remain available when autoplay is blocked.
  });
}

reducedMotion.addEventListener('change', ({ matches }) => {
  if (matches) film.pause();
});
