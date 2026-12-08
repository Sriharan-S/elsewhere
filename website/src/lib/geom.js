// Per-frame geometry without layout reads.
//
// Reading layout (getBoundingClientRect, offsetTop, even window.scrollY or innerHeight) after a style
// write forces the browser to lay the page out on the spot. Scenes write styles every frame, so a single
// read in the middle of a frame costs a full layout. Everything here is measured when layout is clean
// (once per ScrollTrigger refresh, or in the scroll event, which the browser fires before the frame's
// animation callbacks) and answered from memory after that.
import { ScrollTrigger } from './gsap.js';

const state = { y: 0, w: 1, h: 1 };
const boxes = new Map();

function readViewport() {
  state.w = window.innerWidth;
  state.h = window.innerHeight;
}

function readScroll() {
  state.y = window.scrollY;
}

/** The page's scroll position, as of the last scroll event (read then, while layout was clean). */
export const scrollY = () => state.y;

/** Viewport size (re-read on resize and on every refresh). */
export const vw = () => state.w;
export const vh = () => state.h;

function measure(el, rec) {
  const y = window.scrollY;
  const r = el.getBoundingClientRect();
  rec.width = r.width;
  rec.height = r.height;
  rec.left = r.left;
  if (rec.spacer) {
    // A sticky stage: where it sits when it is not stuck is just above its spacer (the next box in
    // flow), which sticking never moves.
    const s = rec.spacer.getBoundingClientRect();
    rec.top = s.top + y - r.height;
    rec.pin = s.height;
  } else {
    rec.top = r.top + y;
    rec.pin = 0;
  }
  rec.fresh = true;
}

function measureAll() {
  readViewport();
  readScroll();
  for (const [el, rec] of boxes) {
    if (!el.isConnected) boxes.delete(el);
    else measure(el, rec);
  }
}

/**
 * Track an element (a .stage, usually). Its box is measured in document space once per refresh.
 * @param {Element} el
 * @param {{ spacer?: Element }} [o]  spacer: the pin spacer that follows a sticky stage
 */
export function track(el, o = {}) {
  let rec = boxes.get(el);
  if (!rec) {
    rec = { top: 0, left: 0, width: 1, height: 1, pin: 0, spacer: null, fresh: false };
    boxes.set(el, rec);
  }
  if (o.spacer) {
    rec.spacer = o.spacer;
    rec.fresh = false;
  }
  return rec;
}

/** The tracked box of el: { top, left, width, height, pin } with top in document space (unstuck). */
export function box(el) {
  const rec = boxes.get(el) || track(el);
  if (!rec.fresh) measure(el, rec);
  return rec;
}

/**
 * Where el's top edge is in the viewport right now, by arithmetic: it scrolls in, sticks at the top for
 * its pin length (if it is a sticky stage), then scrolls on.
 */
export function viewTop(el) {
  const b = box(el);
  const y = scrollY();
  if (!b.pin || y <= b.top) return b.top - y;
  if (y <= b.top + b.pin) return 0;
  return b.top + b.pin - y;
}

/** Mark every box stale (a layout change outside a refresh, e.g. a spacer resized). */
export function invalidate() {
  for (const rec of boxes.values()) rec.fresh = false;
}

if (typeof window !== 'undefined') {
  readViewport();
  readScroll();
  window.addEventListener('resize', readViewport, { passive: true });
  // capture: before ScrollTrigger's own scroll listener, so every callback of the frame sees this value
  window.addEventListener('scroll', readScroll, { passive: true, capture: true });
  ScrollTrigger.addEventListener('refresh', measureAll);
}

/**
 * el's viewport rect right now, from its cached box and the scroll position (see viewTop): the answer
 * getBoundingClientRect() would give for an untransformed stage or section, without the layout read.
 */
export function rect(el) {
  const b = box(el);
  const top = viewTop(el);
  return { left: b.left, top, right: b.left + b.width, bottom: top + b.height, width: b.width, height: b.height };
}

const mappers = [];

/**
 * A cached replacement for svg.getScreenCTM(): maps a point in an svg's user space to viewport px.
 * The svg must not move inside its stage (the stage itself may scroll and stick); the matrix is measured
 * once per refresh, relative to the stage, and the stage's cached box places it.
 * @returns {(x: number, y: number) => { x: number, y: number }} with .scale (px per user unit)
 */
export function svgMapper(svg, stage) {
  const m = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, fresh: false };
  const measureIt = () => {
    const ctm = svg.getScreenCTM();
    if (!ctm) return;
    const r = stage.getBoundingClientRect();
    m.a = ctm.a;
    m.b = ctm.b;
    m.c = ctm.c;
    m.d = ctm.d;
    m.e = ctm.e - r.left;
    m.f = ctm.f - r.top;
    m.fresh = true;
  };
  mappers.push(() => (m.fresh = false));
  const map = (x, y) => {
    if (!m.fresh) measureIt();
    return { x: box(stage).left + m.a * x + m.c * y + m.e, y: viewTop(stage) + m.b * x + m.d * y + m.f };
  };
  Object.defineProperty(map, 'scale', {
    get() {
      if (!m.fresh) measureIt();
      return m.a || 1;
    },
  });
  return map;
}

/**
 * A cached replacement for el.getBoundingClientRect() for an element that does not move inside its
 * stage: measured once per refresh relative to the stage, placed by the stage's cached box.
 * Pass { live: true } when a transform moves the element with the stage standing still (e.g. a device
 * sliding in): the cache is then only valid while it is at rest, so call .refresh() when it has settled.
 * @returns {() => {left, top, right, bottom, width, height}} with .refresh()
 */
export function relRect(el, stage) {
  const r = { x: 0, y: 0, w: 0, h: 0, fresh: false };
  const measureIt = () => {
    const a = el.getBoundingClientRect();
    const s = stage.getBoundingClientRect();
    r.x = a.left - s.left;
    r.y = a.top - s.top;
    r.w = a.width;
    r.h = a.height;
    r.fresh = true;
  };
  mappers.push(() => (r.fresh = false));
  const get = () => {
    if (!r.fresh) measureIt();
    const left = box(stage).left + r.x;
    const top = viewTop(stage) + r.y;
    return { left, top, right: left + r.w, bottom: top + r.h, width: r.w, height: r.h };
  };
  get.refresh = () => (r.fresh = false);
  return get;
}

if (typeof window !== 'undefined') {
  ScrollTrigger.addEventListener('refresh', () => mappers.forEach((f) => f()));
}

const cssVars = new Map();
/** A length custom property on :root in px (e.g. '--topbar-h'), read once per refresh. */
export function cssPx(name, fallback = 0) {
  let v = cssVars.get(name);
  if (v === undefined) {
    v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
    cssVars.set(name, v);
  }
  return Number.isFinite(v) ? v : fallback;
}
if (typeof window !== 'undefined') {
  ScrollTrigger.addEventListener('refreshInit', () => cssVars.clear());
}

/**
 * An element's layout box relative to its stage, from offsets (transforms do not change them), cached
 * per refresh. For elements that move by transform (a device sliding in): add the transform yourself.
 * @returns {() => { x: number, y: number, w: number, h: number }}
 */
export function offsetBox(el, stage) {
  const r = { x: 0, y: 0, w: 0, h: 0, fresh: false };
  const measureIt = () => {
    let x = 0;
    let y = 0;
    for (let n = el; n && n !== stage; n = n.offsetParent) {
      x += n.offsetLeft;
      y += n.offsetTop;
    }
    r.x = x;
    r.y = y;
    r.w = el.offsetWidth;
    r.h = el.offsetHeight;
    r.fresh = true;
  };
  mappers.push(() => (r.fresh = false));
  return () => {
    if (!r.fresh) measureIt();
    return r;
  };
}
