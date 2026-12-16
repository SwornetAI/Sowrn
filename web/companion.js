// A pocket SWORN-01 that follows you down the landing page once the big one has
// scrolled away. Its screen says one thing about the section you are reading,
// using the page's live numbers, and talks while Swornet writes. Clicking it takes
// you back to the live demo. Hidden on small screens and on the app pages.

import { PAL, SPRITE, FACE, drawSprite } from './pixel.js';
import { reduce } from './util.js';

const $ = (s) => document.querySelector(s);
const W = 96, H = 36;
const hero = $('.hero');

if (hero) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'buddy';
  btn.setAttribute('aria-label', 'Back to the live demo');
  const make = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
  const canvas = make('canvas', { width: 96, height: 36 });
  canvas.setAttribute('aria-hidden', 'true');
  const foot = make('span', { className: 'buddy-foot' }, make('span', { textContent: 'SWORN-01' }), make('i'));
  foot.setAttribute('aria-hidden', 'true');
  btn.append(make('span', { className: 'buddy-screen' }, canvas), foot);
  document.body.append(btn);
  const ctx = canvas.getContext('2d');

  const text = (sel, fallback) => ($(sel)?.textContent || '').trim() || fallback;
  const cut = (s, n = 9) => (s.length > n ? `${s.slice(0, n - 1)}.` : s).toUpperCase();
  const LINES = {
    'land-try': () => ['TYPE', 'TO ME'],
    'land-where': () => [`${text('[data-hud-done]', '0')}/16`, 'MATCH'],
    'land-grow': () => ['STEP', cut(text('[data-g="step"]', '...'))],
    'land-arena': () => ['WORD', cut(text('[data-a="word"]', '...'))],
    'land-holders': () => ['HOLDERS', 'VOTE'],
    'land-agents': () => ['PAY PER', 'ANSWER'],
    'land-next': () => ['SEE YOU', 'SOON'],
  };
  const state = { section: 'land-try', writing: false, shown: false, raf: 0, last: 0 };

  function frame(now) {
    ctx.fillStyle = PAL.bg; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = PAL.ghost;
    for (let y = 0; y < H; y += 2) ctx.fillRect(0, y, W, 1);
    const bob = reduce.matches ? 0 : Math.floor(now / 420) % 2;
    const talking = state.writing && !reduce.matches && Math.floor(now / 140) % 2;
    const blink = !reduce.matches && now % 3600 < 140;
    const face = talking ? FACE.talk : state.writing ? FACE.up : blink ? FACE.blink : null;
    drawSprite(ctx, SPRITE.body, 3, 2 + bob * 2, 2, face);
    ctx.font = '10px Departure, monospace';
    ctx.textBaseline = 'top';
    const [a, b] = state.writing ? ['WRITING', '.'.repeat(reduce.matches ? 3 : 1 + (Math.floor(now / 300) % 3))] : (LINES[state.section] || LINES['land-try'])();
    ctx.fillStyle = PAL.dim; ctx.fillText(a, 39, 7);
    ctx.fillStyle = PAL.on; ctx.fillText(b, 39, 20);
  }
  function loop(now) {
    state.raf = 0;
    if (now - state.last >= 120) { frame(now); state.last = now; }
    if (state.shown && !reduce.matches && document.visibilityState === 'visible') state.raf = requestAnimationFrame(loop);
  }
  const kick = () => { if (reduce.matches) frame(performance.now()); else if (!state.raf) state.raf = requestAnimationFrame(loop); };

  function show(on) {
    on = on && document.body.dataset.view === 'home';
    if (on === state.shown) return;
    state.shown = on;
    btn.toggleAttribute('data-show', on);
    btn.tabIndex = on ? 0 : -1;
    btn.setAttribute('aria-hidden', String(!on));
    if (on) kick();
  }
  show(false);

  new IntersectionObserver(([e]) => show(!e.isIntersecting && e.boundingClientRect.top < 0)).observe(hero);
  const sections = Object.keys(LINES).map((id) => document.getElementById(id)).filter(Boolean);
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { state.section = e.target.id; kick(); }
  }, { rootMargin: '-45% 0px -45% 0px' });
  sections.forEach((s) => io.observe(s));

  addEventListener('seed:token', () => { if (!state.writing) { state.writing = true; kick(); } });
  addEventListener('seed:done', () => { state.writing = false; kick(); });
  addEventListener('seed:view', ({ detail }) => { if (detail.name !== 'home') show(false); });

  btn.addEventListener('click', () => {
    const target = document.getElementById('land-try');
    target?.scrollIntoView({ behavior: reduce.matches ? 'auto' : 'smooth', block: 'start' });
    setTimeout(() => $('#try-prompt')?.focus({ preventScroll: true }), reduce.matches ? 0 : 600);
  });
}
