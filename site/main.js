import { counted, skills } from './skills.js';

const $ = id => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// ---- Copy buttons

for (const button of document.querySelectorAll('[data-copy]')) {
  const label = button.textContent;
  let timer;
  button.addEventListener('click', async () => {
    const code = $(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      // No clipboard access: select the command so it can be copied by hand.
      getSelection().selectAllChildren(code);
      button.textContent = 'Selected, now copy';
    }
    clearTimeout(timer);
    timer = setTimeout(() => { button.textContent = label; }, 2000);
  });
}

// ---- The switch. Yours runs at double speed until it matches the author's
// frame, then both share one clock.

const [author] = document.querySelector('.hero__author .horse').getAnimations();
const [mine] = $('yours').getAnimations();
const held = mine?.currentTime;
// Each starts partway through the gallop, so its own delay counts too.
const into = horse => horse.currentTime - horse.effect.getTiming().delay;
const match = () => { mine.currentTime = into(author) + mine.effect.getTiming().delay; };
let chase;

function catchUp() {
  const length = author.effect.getTiming().duration;
  const gap = (((into(author) - into(mine)) % length) + length) % length;
  if (gap < 40 || length - gap < 40) {
    mine.playbackRate = 1;
    match();
  } else {
    chase = requestAnimationFrame(catchUp);
  }
}

$('switch').addEventListener('click', event => {
  const on = event.currentTarget.getAttribute('aria-checked') !== 'true';
  event.currentTarget.setAttribute('aria-checked', String(on));
  $('yours-text').textContent = on ? 'Your copy, in step' : 'Your copy, the day you installed it';
  if (!author || !mine) return;
  cancelAnimationFrame(chase);
  if (!on) {
    mine.pause();
    mine.playbackRate = 1;
    mine.currentTime = held;
  } else if (calm.matches) {
    match();
  } else {
    mine.playbackRate = 2;
    mine.play();
    catchUp();
  }
});

// ---- The wall: one frame for your copy, one for every update after it

const wall = $('wall');
const list = $('skills');
const days = $('days');
const [RATIO, start] = [663 / 484, new Date(`${counted}T12:00:00Z`)];
const dated = ago => new Date(start - ago * 86_400_000).toLocaleDateString('en', { day: 'numeric', month: 'long', timeZone: 'UTC' });
let current = skills.find(({ name }) => name === 'remotion-best-practices');
let shown = [];
let steps = [];
let telling;

for (const skill of skills) {
  const row = document.createElement('label');
  row.className = 'row';
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'skill', value: skill.name, checked: skill === current });
  const [name, owner] = [skill.name, skill.source.split('/')[0]].map(text => Object.assign(document.createElement('span'), { textContent: text }));
  row.append(input, name, ' ', owner);
  input.addEventListener('change', () => { current = skill; draw(); });
  list.append(row);
}

// The largest frames that fit, whatever the shape of the wall.
function fit(count, width, height) {
  const gap = count > 100 ? 2 : count > 40 ? 3 : count > 12 ? 5 : 8;
  let best = { w: 0 };
  for (let cols = 1; cols <= count; cols += 1) {
    const rows = Math.ceil(count / cols);
    const w = Math.min((width - gap * (cols - 1)) / cols, ((height - gap * (rows - 1)) / rows) * RATIO);
    if (w > best.w) best = { w, cols, rows, gap };
  }
  return best;
}

function draw(fresh = true) {
  const box = wall.getBoundingClientRect();
  const ago = Number(days.value);
  shown = current.updates.filter(([when]) => when <= ago).reverse();
  const count = shown.length + 1;
  const { w, cols, rows, gap } = fit(count, box.width, box.height);
  const h = w / RATIO;
  const cells = [];
  for (let i = 0; i < cols * rows; i += 1) {
    const cell = document.createElement('div');
    cell.className = i >= count ? 'horse blank' : `horse f${((i + 2) % 16) + 1}${i ? '' : ' mine'}`;
    Object.assign(cell.style, { left: `${(i % cols) * (w + gap)}px`, top: `${Math.floor(i / cols) * (h + gap)}px`, width: `${w}px` });
    if (i > 0 && i < count) cell.dataset.update = i - 1;
    cells.push(cell);
  }
  wall.replaceChildren(...cells);
  steps.forEach(clearTimeout);
  steps = [];
  if (fresh && !calm.matches) {
    // The frames arrive in order, and never take longer than a second.
    const pace = Math.min(60, 900 / count);
    cells.slice(1).forEach((cell, i) => cell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120, delay: i * pace, fill: 'backwards' }));
    const from = Number($('count').textContent);
    const change = shown.length - from;
    for (let i = 1; i <= 12; i += 1) steps.push(setTimeout(() => { $('count').textContent = Math.round(from + (change * i) / 12); }, i * 40));
  } else {
    $('count').textContent = shown.length;
  }
  $('count-label').textContent = shown.length === 1 ? 'update since your copy' : 'updates since your copy';
  $('days-text').textContent = ago === 1 ? 'yesterday' : `${ago} days ago`;
  rest();
  clearTimeout(telling);
  telling = setTimeout(() => { $('said').textContent = `${current.name}, installed ${$('days-text').textContent}: ${shown.length} ${$('count-label').textContent}`; }, 700);
}

function rest() {
  $('note').textContent = shown.length
    ? `Your copy is the green frame. The newest one: ${shown.at(-1)[1]}, ${dated(shown.at(-1)[0])}.`
    : 'Its author has not changed it since. Nothing to do.';
}

wall.addEventListener('pointerover', ({ target }) => {
  const update = shown[target.dataset?.update];
  if (update) $('note').textContent = `${dated(update[0])}: ${update[1]}`;
});
wall.addEventListener('pointerleave', rest);
days.addEventListener('input', () => draw());
new ResizeObserver(() => draw(false)).observe(wall);

// ---- Questions: one answer open at a time

const questions = [...document.querySelectorAll('.qa')];
const wide = matchMedia('(min-width: 1000px)');
function open(chosen, keep = true) {
  for (const qa of questions) {
    const on = qa === chosen && (keep || !qa.classList.contains('is-open'));
    qa.classList.toggle('is-open', on);
    qa.querySelector('button').setAttribute('aria-expanded', String(on));
  }
}
for (const qa of questions) {
  const button = qa.querySelector('button');
  button.addEventListener('click', () => open(qa, wide.matches));
  button.addEventListener('focus', () => { if (wide.matches) open(qa); });
}

// ---- Arrivals. Everything is on the page from the start; these only add the
// way it comes in, once, as it scrolls into view.

const OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
const rise = [{ opacity: 0, transform: 'translateY(28px)' }, { opacity: 1, transform: 'none' }];
const arrivals = [
  ['section h2, .questions__board h2', [{ clipPath: 'inset(0 0 100% 0)', transform: 'translateY(0.5em)' }, { clipPath: 'inset(-20% -5% -30% -5%)', transform: 'none' }], 900, 0],
  ['.behind__title p, .steps__title p, .waits__why > p, .commands__title p, .start__main p, .start .copy', rise, 800, 80],
  ['.steps__fields .horse', [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0)' }], 1100, 110],
  ['.steps__fields .card', [{ opacity: 0, transform: 'translateY(48px)' }, { opacity: 1, transform: 'none' }], 800, 110],
  ['.steps__fields .lead', rise, 700, 110],
  ['.split__bar i', [{ transform: 'scaleX(0)', transformOrigin: 'left' }, { transform: 'none', transformOrigin: 'left' }], 1100, 120],
  ['.waits__rows li > *', [{ opacity: 0, transform: 'translateX(-24px)' }, { opacity: 1, transform: 'none' }], 700, 60],
  ['.cell .frag, .cell .figure', [{ transform: 'translateY(40px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 800, 70],
  ['.cell > div', rise, 700, 70],
  // Moving a whole bar would drag its output along, which sits in the other half.
  ['.commands__bars details', [{ opacity: 0 }, { opacity: 1 }], 600, 40],
  ['.commands__bars summary', [{ transform: 'translateX(32px)' }, { transform: 'none' }], 600, 40],
  ['.qa', rise, 600, 50],
  ['.foot__word span', [{ transform: 'translateY(100%)' }, { transform: 'none' }], 900, 70],
];
if (!calm.matches && 'IntersectionObserver' in window) {
  const plans = new Map();
  const seen = new IntersectionObserver(entries => {
    const arriving = entries.filter(({ isIntersecting }) => isIntersecting);
    const turn = new Map();
    for (const { target } of arriving) {
      seen.unobserve(target);
      const [, frames, duration, stagger] = plans.get(target);
      const place = turn.get(frames) ?? 0;
      turn.set(frames, place + 1);
      target.animate(frames, { duration, delay: place * stagger, easing: OUT, fill: 'backwards' });
    }
  });
  for (const plan of arrivals) {
    for (const target of document.querySelectorAll(plan[0])) {
      if (target.getBoundingClientRect().top < innerHeight) continue;
      plans.set(target, plan);
      seen.observe(target);
    }
  }
}
