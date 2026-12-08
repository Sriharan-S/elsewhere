// Shared motion helpers: text splits, headline entries, GPS-fix scrambles, counters, auto-fit.
import { gsap, ScrollTrigger, SplitText } from './gsap.js';
import { env } from './env.js';
import { ease, dur, text as TXT } from '../styles/tokens.js';

const DIGITS = '0123456789';
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const rand = (s) => s[(Math.random() * s.length) | 0];

/**
 * GPS-fix scramble: digits (and letters) flicker, then lock left to right.
 * Non-alphanumerics (. , · / spaces) never scramble. Deterministic end state.
 * @returns {gsap.core.Tween|null}
 */
export function scramble(el, finalText, { duration = dur.scramble, letters = true, delay = 0 } = {}) {
  if (!el) return null;
  el.__scr?.kill();
  if (env.reduced || duration <= 0) {
    el.textContent = finalText;
    return null;
  }
  const chars = [...finalText];
  const len = chars.length || 1;
  const state = { t: 0 };
  const tw = gsap.to(state, {
    t: 1,
    duration,
    delay,
    ease: 'none',
    onUpdate() {
      let out = '';
      for (let i = 0; i < chars.length; i++) {
        const c = chars[i];
        const lockAt = 0.45 + 0.55 * (i / len);
        if (state.t >= lockAt) out += c;
        else if (DIGITS.includes(c)) out += rand(DIGITS);
        else if (letters && LETTERS.includes(c)) out += rand(LETTERS);
        else out += c;
      }
      el.textContent = out;
    },
    onComplete() {
      el.textContent = finalText;
    },
  });
  el.__scr = tw;
  return tw;
}

/**
 * SplitText with house defaults. Create inside a gsap.matchMedia/context callback so it reverts.
 * @param {Element|string} el
 * @param {object} [o]  { type: 'chars'|'words'|'lines'|'lines,chars'..., mask: 'lines'|'chars'|'words'|false }
 */
export function split(el, o = {}) {
  return SplitText.create(el, {
    type: o.type || 'lines,words,chars',
    mask: o.mask === undefined ? 'lines' : o.mask,
    linesClass: 'splitline',
    wordsClass: 'splitword',
    charsClass: 'splitchar',
    aria: 'auto',
    ...o.vars,
  });
}

// ---------------------------------------------------------------- kinetic width, on the compositor
const ratios = new Map();
/**
 * How much narrower (or wider) text set at wdth `from` is than the same text at wdth `to`, measured
 * once per pair from the display font itself.
 */
export function wdthRatio(from, to, weight = 850) {
  if (from === to) return 1;
  const key = `${from}|${to}|${weight}`;
  let r = ratios.get(key);
  if (r) return r;
  const probe = document.createElement('span');
  probe.textContent = 'Hamburgefonstiv HAMBURGEFONSTIV 0123';
  probe.style.cssText =
    'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;font-family:var(--font-display);' +
    `font-size:100px;font-weight:${weight};letter-spacing:0`;
  document.body.appendChild(probe);
  const width = (w) => {
    probe.style.fontVariationSettings = `'wdth' ${w}`;
    return probe.getBoundingClientRect().width || 1;
  };
  r = width(from) / width(to);
  probe.remove();
  if (!(r > 0.2 && r < 5)) r = from / to; // font not ready: the axis value is close enough
  ratios.set(key, r);
  return r;
}

/**
 * Kinetic width for split chars without touching the font. Tweening the font's wdth axis re-shapes the
 * text, lays the line out again and re-rasterizes every glyph on every frame; on a phone that alone
 * costs more than a frame. Here every char stays laid out at its rest width and is squeezed with
 * scaleX from its left edge, and each char slides left by what the chars before it on its line have
 * given up. The line reads as type set narrower that widens into place, and the browser only moves
 * layers it has already drawn.
 *
 *   const k = fx.kinetic(split.chars, { from: 62, to: 85 });
 *   tl.fromTo(split.chars, { yPercent: 125, ...k.from }, { yPercent: 0, ...k.to, stagger: 0.035 });
 *
 * @param {Element[]} chars  SplitText chars (inline-blocks), in reading order
 * @param {object} [o]  { from, to: wdth axis values (to = the width the text is laid out at),
 *                        weight: font weight used to measure the ratio, align: 'left' | 'center' }
 * @returns {{ from: object, to: object, ratio: number, reflow: () => void }}
 */
export function kinetic(chars, { from = TXT.wdthFrom, to = TXT.wdthRest, weight = 850, align = 'left' } = {}) {
  const ratio = wdthRatio(from, to, weight);
  // chars grouped by line; each char moves through its mask when it has one (the mask clips the rise)
  const lines = new Map();
  for (const c of chars) {
    const line = c.closest('.splitline') || c.parentNode.closest('.splitword')?.parentNode || c.parentNode;
    if (!lines.has(line)) lines.set(line, []);
    const mask = c.parentNode.classList?.contains('splitchar-mask') ? c.parentNode : null;
    lines.get(line).push({ c, mover: mask || c, own: !mask, w: 0, x: NaN });
  }
  let measured = false;
  const measure = () => {
    for (const row of lines.values()) for (const it of row) it.w = it.c.offsetWidth; // layout width: transforms do not change it
    measured = true;
  };
  ScrollTrigger.addEventListener('refresh', () => (measured = false));
  const reflow = () => {
    if (!measured) measure();
    for (const row of lines.values()) {
      let lost = 0;
      if (align === 'center') {
        for (const it of row) lost += it.w * (1 - (gsap.getProperty(it.c, 'scaleX') || 1));
        lost = -lost / 2;
      } else lost = 0;
      let dx = -lost;
      for (const it of row) {
        const sx = gsap.getProperty(it.c, 'scaleX') || 1;
        const x = Math.round(dx * 100) / 100;
        if (x !== it.x) {
          it.x = x;
          gsap.set(it.mover, { x });
        }
        dx -= it.w * (1 - sx);
      }
    }
  };
  // once per frame, after every char's tween has rendered
  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      reflow();
    });
  };
  gsap.set(chars, { transformOrigin: '0% 50%' });
  return {
    ratio,
    reflow,
    from: { scaleX: ratio },
    to: { scaleX: 1, onUpdate: schedule, onComplete: reflow, onReverseComplete: reflow },
  };
}

/**
 * Standard headline entry: masked chars rise (yPercent 125 -> 0) and widen from the condensed cut
 * (wdth 62) to their rest width (85), see kinetic().
 * Returns a paused timeline you can add to a scrubbed timeline or play().
 * The element should be .h-scene (or any display text).
 */
export function headline(el, o = {}) {
  const tl = gsap.timeline({ paused: o.paused !== false });
  if (!el || env.reduced) return tl;
  const s = o.split || split(el, { type: 'lines,words,chars', mask: 'lines' });
  const k = kinetic(s.chars, { from: o.wdthFrom ?? TXT.wdthFrom, to: o.wdthTo ?? TXT.wdthRest });
  tl.fromTo(
    s.chars,
    { yPercent: o.yFrom ?? TXT.yFrom, ...k.from },
    {
      yPercent: 0,
      ...k.to,
      duration: o.duration ?? dur.text,
      ease: o.ease || ease.text,
      stagger: o.stagger ?? TXT.charStagger,
    },
  );
  // the start state (or the end state, when the timeline is jumped) lays the line out once
  k.reflow();
  tl.split = s;
  tl.kinetic = k;
  return tl;
}

/**
 * Scroll-triggered entry for a headline (+ optional sub lines): plays on enter, reverses when you scroll back above.
 * No-op under reduced motion.
 */
export function reveal(el, { trigger, start = 'top 70%', sub, ...o } = {}) {
  if (!el || env.reduced) return null;
  const tl = headline(el, o);
  if (sub) {
    const subs = gsap.utils.toArray(sub);
    tl.fromTo(subs, { y: 12, opacity: 0 }, { y: 0, opacity: 1, duration: 0.6, stagger: 0.06 }, 0.35);
  }
  ScrollTrigger.create({
    trigger: trigger || el,
    start,
    onEnter: () => (env.shots ? tl.progress(1) : tl.play()),
    onLeaveBack: () => (env.shots ? tl.progress(0) : tl.reverse()),
  });
  return tl;
}

/** "13.0827 N 80.2707 E": a folio's coordinate, the way every scene writes it. */
export const fmtFolio = (lat, lng) =>
  `${Math.abs(lat).toFixed(4)} ${lat < 0 ? 'S' : 'N'} ${Math.abs(lng).toFixed(4)} ${lng < 0 ? 'W' : 'E'}`;

/**
 * Folio: "02 / 09 · 13.0827 N 80.2707 E". Hidden until its stage takes the thread (stage top at the
 * 60% line), then it fades in and the [data-scramble] part settles like a GPS fix. On the way out it
 * fades as it reaches the top bar, so it never sits against the HUD row.
 * The coordinate a folio settles on is the one its scene opens on: pass text (a string, or a function read
 * on every entry, e.g. the HUD's live fix) when that is not the static (final-frame) text in the markup.
 * @param {object} [o]  { trigger (default: the folio's stage), start, scramble: false to skip the scramble, text }
 */
export function folio(el, { trigger, start = 'top 60%', scramble: scr = true, text } = {}) {
  if (!el || env.reduced) return null;
  const stage = trigger || el.closest('.stage') || el;
  const section = stage.closest('.scene') || stage;
  const target = el.querySelector('[data-scramble]') || el;
  const finalText = target.textContent;
  const textNow = () => (typeof text === 'function' ? text() : text) || finalText;
  if (text !== undefined) target.textContent = textNow();
  const run = () => scr && scramble(target, textNow(), { duration: env.shots ? 0 : dur.scramble });
  const state = { entered: false, under: false };
  const apply = () =>
    gsap.to(el, { autoAlpha: state.entered && !state.under ? 1 : 0, duration: env.shots ? 0 : 0.3, ease: 'none', overwrite: 'auto' });
  gsap.set(el, { autoAlpha: 0 });
  ScrollTrigger.create({
    trigger: stage,
    start,
    onEnter: () => {
      state.entered = true;
      apply();
      run();
    },
    onLeaveBack: () => {
      state.entered = false;
      apply();
    },
    onRefresh: (self) => {
      state.entered = self.progress > 0 || self.scroll() >= self.start;
      gsap.set(el, { autoAlpha: state.entered && !state.under ? 1 : 0 });
    },
  });
  // After the stage releases (it sits at the end of its section), the folio reaches the top bar when the
  // section's bottom is (topbar + stage height - folio offset) from the viewport top.
  const topbar = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--topbar-h')) || 64;
  const offset = () => {
    let y = 0;
    for (let n = el; n && n !== stage; n = n.offsetParent) y += n.offsetTop;
    return y;
  };
  ScrollTrigger.create({
    trigger: section,
    start: () => `bottom ${Math.round(topbar() + 4 + stage.offsetHeight - offset())}px`,
    refreshPriority: -1, // measure after the section's own pin has added its spacer
    onEnter: () => {
      state.under = true;
      apply();
    },
    onLeaveBack: () => {
      state.under = false;
      apply();
    },
  });
  return el;
}

/** Tween a number through real values into an element. Returns the tween. */
export function count(el, to, { from, decimals = 0, duration = 0.8, ease: e = 'power2.out', pad = 0, suffix = '' } = {}) {
  const o = { v: from ?? (parseFloat(el.textContent) || 0) };
  const fmt = (v) => {
    let s = v.toFixed(decimals);
    if (pad) s = s.padStart(pad, '0');
    return s + suffix;
  };
  if (env.reduced) {
    el.textContent = fmt(to);
    return null;
  }
  return gsap.to(o, { v: to, duration, ease: e, onUpdate: () => (el.textContent = fmt(o.v)) });
}

/**
 * Fit text to a width: measures `measure` (an unsplit twin) at 100px and sets
 * `--fit-size` on `el` so the text spans `width()` px, capped at `max()` px.
 */
export function fit(el, { measure, width, max = () => Infinity, min = 24 }) {
  const m = measure || el;
  const prev = m.style.fontSize;
  m.style.fontSize = '100px';
  const w100 = m.getBoundingClientRect().width || 1;
  m.style.fontSize = prev;
  const size = Math.max(min, Math.min(max(), (100 * width()) / w100));
  el.style.setProperty('--fit-size', `${size.toFixed(2)}px`);
  return size;
}

/** A punch that plays forward and reverses back, or finishes instantly in ?shots. */
export function punch(anim, forward) {
  if (!anim) return;
  if (env.shots) anim.progress(forward ? 1 : 0).pause();
  else if (forward) anim.play();
  else anim.reverse();
}
