#!/usr/bin/env node
// Scroll performance profiler. Serves a built dir, opens it in a real browser (motion on, no ?shots),
// scrolls the whole page at a fixed number of px per frame, and reports per scene:
//   - frame pacing (avg / p95 / max ms, share of frames over 20 ms and 34 ms)
//   - where the time goes per frame, from a devtools trace: script, forced style/layout inside script,
//     style recalc, layout, pre-paint, paint, layerize + commit (main thread) and raster (worker threads)
//   - the worst long animation frames, with the scripts the browser blames
//
//   node scripts/perf.mjs [--dist dist] [--viewport 1440x900] [--dpr 1] [--throttle 1] [--speed 24]
//                         [--mobile] [--json out.json] [--trace out.trace.json] [--scene <id>] [--top 12]
//                         [--css "<rules>"]
//
//   --throttle n   CPU slowdown factor (4 is a mid-range phone)
//   --speed n      px scrolled per frame (24 at 60 fps is 1440 px/s, a steady read)
//   --mobile       touch + mobile emulation
//   --scene id     only scroll that scene's window
//   --css rules    extra CSS injected before the page's own (what-if experiments, e.g. hide a layer)
//   --headed       show the browser window (GPU raster as a visitor gets it; headless may fall back to
//                  software raster, which inflates the raster column)
import fs from 'node:fs';
import path from 'node:path';
import { serve } from './lib/static-server.mjs';
import { launchBrowser } from './lib/browser.mjs';

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    o[k] = v;
  }
  return o;
}
const a = args(process.argv.slice(2));
const dist = path.resolve(a.dist || 'dist');
const [vw, vh] = String(a.viewport || '1440x900').split('x').map((n) => parseInt(n, 10));
const dpr = parseFloat(a.dpr || '1');
const throttle = parseFloat(a.throttle || '1');
const speed = parseFloat(a.speed || '24');
const mobile = !!a.mobile;
const onlyScene = typeof a.scene === 'string' ? a.scene : null;
const top = parseInt(a.top || '12', 10);

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error(`perf: ${dist}/index.html not found. Build first (npm run build).`);
  process.exit(2);
}

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const r1 = (n) => Math.round(n * 10) / 10;

const server = await serve(dist);
const browser = await launchBrowser({
  headless: !a.headed,
  args: ['--enable-gpu-rasterization', '--ignore-gpu-blocklist', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
let exit = 0;
try {
  const context = await browser.newContext({
    viewport: { width: vw, height: vh },
    deviceScaleFactor: dpr,
    isMobile: mobile,
    hasTouch: mobile,
  });
  if (typeof a.css === 'string') {
    await context.addInitScript((css) => {
      const add = () => {
        const st = document.createElement('style');
        st.textContent = css;
        (document.head || document.documentElement).appendChild(st);
      };
      if (document.head) add();
      else document.addEventListener('DOMContentLoaded', add);
    }, a.css);
  }
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  const cdp = await context.newCDPSession(page);
  if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });

  const t0 = Date.now();
  await page.goto(server.url + '/', { waitUntil: 'load' });
  await page.waitForFunction(() => window.__siteReady === true, null, { timeout: 120000 });
  const bootMs = Date.now() - t0;
  await page.waitForTimeout(1500); // intros settle

  // Scene windows in document coordinates (pin spacers included).
  const scenes = await page.evaluate(() => {
    const y0 = window.scrollY;
    return [...document.querySelectorAll('main > .scene, #footer')].map((el) => {
      const r = el.getBoundingClientRect();
      return { id: el.id.replace(/^scene-/, ''), top: r.top + y0, bottom: r.bottom + y0 };
    });
  });
  const info = await page.evaluate(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    return {
      gpu: gl && ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'no webgl',
      height: document.documentElement.scrollHeight,
      nodes: document.querySelectorAll('*').length,
      svgNodes: document.querySelectorAll('svg *').length,
      triggers: window.__site?.ScrollTrigger?.getAll().length ?? -1,
    };
  });

  let from = 0;
  let to = info.height - vh;
  if (onlyScene) {
    const s = scenes.find((x) => x.id === onlyScene);
    if (!s) throw new Error(`no scene "${onlyScene}"`);
    from = Math.max(0, s.top - vh);
    to = Math.min(to, s.bottom);
  }

  await browser.startTracing(page, {
    categories: (typeof a.cats === 'string' ? a.cats.split(',') : ['-*', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'toplevel', 'blink.user_timing']),
  });

  const run = await page.evaluate(
    ({ from, to, speed, scenes, vh }) =>
      new Promise((resolve) => {
        const frames = [];
        const loaf = [];
        try {
          new PerformanceObserver((list) => {
            for (const e of list.getEntries()) {
              loaf.push({
                start: e.startTime,
                dur: e.duration,
                block: e.blockingDuration,
                render: e.renderStart ? e.startTime + e.duration - e.renderStart : 0,
                layout: e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0,
                scripts: (e.scripts || []).map((s) => ({
                  fn: s.sourceFunctionName || s.invoker || s.invokerType,
                  src: (s.sourceURL || '').split('/').pop(),
                  dur: s.duration,
                  forced: s.forcedStyleAndLayoutDuration,
                })),
              });
            }
          }).observe({ type: 'long-animation-frame', buffered: false });
        } catch {}
        const sceneAt = (y) => {
          const line = y + vh * 0.5;
          for (const s of scenes) if (line >= s.top && line < s.bottom) return s.id;
          return scenes[scenes.length - 1].id;
        };
        let y = from;
        let cur = '';
        window.scrollTo(0, y);
        const step = (t) => {
          const id = sceneAt(y);
          if (id !== cur) {
            cur = id;
            performance.mark('perf-scene:' + id);
          }
          frames.push([t, y, id]);
          if (y >= to) {
            performance.mark('perf-scene:__end');
            return setTimeout(() => resolve({ frames, loaf }), 400);
          }
          y = Math.min(to, y + speed);
          window.scrollTo(0, y);
          requestAnimationFrame(step);
        };
        requestAnimationFrame(() => requestAnimationFrame(step));
      }),
    { from, to, speed, scenes, vh },
  );

  const traceBuf = await browser.stopTracing();
  if (typeof a.trace === 'string') fs.writeFileSync(path.resolve(a.trace), traceBuf);
  const trace = JSON.parse(traceBuf.toString('utf8'));
  const events = trace.traceEvents || trace;

  // ---- frame pacing per scene
  const by = new Map();
  const order = [];
  for (let i = 1; i < run.frames.length; i++) {
    const [t, , id] = run.frames[i];
    const dt = t - run.frames[i - 1][0];
    if (!by.has(id)) {
      by.set(id, []);
      order.push(id);
    }
    by.get(id).push(dt);
  }

  // ---- trace: main thread of the renderer that ran our marks
  const marks = events
    .filter((e) => e.cat && e.cat.includes('blink.user_timing') && typeof e.name === 'string' && e.name.startsWith('perf-scene:'))
    .sort((x, y) => x.ts - y.ts);
  const pid = marks[0]?.pid;
  const mainTid = marks[0]?.tid;
  const spans = [];
  for (let i = 0; i < marks.length - 1; i++) spans.push({ id: marks[i].name.slice('perf-scene:'.length), a: marks[i].ts, b: marks[i + 1].ts });
  const spanOf = (ts) => {
    for (const s of spans) if (ts >= s.a && ts < s.b) return s;
    return null;
  };
  const KEYS = ['script', 'forced', 'style', 'layout', 'prepaint', 'paint', 'commit', 'raster', 'gpu', 'other'];
  const agg = new Map();
  const bucket = (id) => {
    if (!agg.has(id)) agg.set(id, Object.fromEntries(KEYS.map((k) => [k, 0])));
    return agg.get(id);
  };
  const X = events.filter((e) => e.ph === 'X' && e.pid === pid && typeof e.dur === 'number');
  const main = X.filter((e) => e.tid === mainTid).sort((x, y) => x.ts - y.ts);
  const scriptEvents = main.filter((e) => e.name === 'FunctionCall' || e.name === 'EvaluateScript' || e.name === 'v8.callFunction');
  // top-level script intervals only (FunctionCall can nest under FireAnimationFrame/EventDispatch, which we skip)
  const scriptTop = [];
  let end = -1;
  for (const e of scriptEvents) {
    if (e.ts >= end) {
      scriptTop.push(e);
      end = e.ts + e.dur;
    }
  }
  const inScript = (e) => {
    // binary search over scriptTop
    let lo = 0;
    let hi = scriptTop.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = scriptTop[mid];
      if (e.ts < s.ts) hi = mid - 1;
      else if (e.ts >= s.ts + s.dur) lo = mid + 1;
      else return true;
    }
    return false;
  };
  const NAME = {
    UpdateLayoutTree: 'style',
    Layout: 'layout',
    PrePaint: 'prepaint',
    Paint: 'paint',
    PaintImage: 'paint',
    Layerize: 'commit',
    Commit: 'commit',
    UpdateLayer: 'commit',
    CompositeLayers: 'commit',
  };
  for (const e of scriptTop) {
    const s = spanOf(e.ts);
    if (s) bucket(s.id).script += e.dur;
  }
  for (const e of main) {
    const k = NAME[e.name];
    if (!k) continue;
    const s = spanOf(e.ts);
    if (!s) continue;
    const b = bucket(s.id);
    if ((k === 'style' || k === 'layout') && inScript(e)) {
      b.forced += e.dur;
      b.script -= e.dur;
    } else b[k] += e.dur;
  }
  // GPU process: with GPU raster on, this is where tiles are actually drawn
  for (const e of events) {
    if (e.ph !== 'X' || e.name !== 'GPUTask' || typeof e.dur !== 'number') continue;
    const s = spanOf(e.ts);
    if (s) bucket(s.id).gpu += e.dur;
  }
  for (const e of X) {
    if (e.tid === mainTid) continue;
    if (e.name !== 'RasterTask' && e.name !== 'ImageDecodeTask' && e.name !== 'Decode Image') continue;
    const s = spanOf(e.ts);
    if (s) bucket(s.id).raster += e.dur;
  }
  // total main-thread task time per span (RunTask), to show what the named buckets miss
  for (const e of main) {
    if (e.name !== 'RunTask' && e.name !== 'ThreadControllerImpl::RunTask') continue;
    const s = spanOf(e.ts);
    if (s) bucket(s.id).other += e.dur;
  }

  const rows = [];
  for (const id of order) {
    const d = by.get(id);
    const n = d.length;
    const b = agg.get(id) || Object.fromEntries(KEYS.map((k) => [k, 0]));
    const per = (k) => r1(b[k] / 1000 / n);
    const named = b.script + b.forced + b.style + b.layout + b.prepaint + b.paint + b.commit;
    rows.push({
      scene: id,
      frames: n,
      avg: r1(d.reduce((x, y) => x + y, 0) / n),
      p95: r1(pct(d, 95)),
      max: r1(Math.max(...d)),
      over20: Math.round((100 * d.filter((x) => x > 20).length) / n),
      over34: Math.round((100 * d.filter((x) => x > 34).length) / n),
      script: per('script'),
      forced: per('forced'),
      style: per('style'),
      layout: per('layout'),
      prepaint: per('prepaint'),
      paint: per('paint'),
      commit: per('commit'),
      raster: per('raster'),
      gpu: per('gpu'),
      mainTotal: r1(Math.max(b.other, named) / 1000 / n),
    });
  }
  const all = run.frames.slice(1).map((f, i) => f[0] - run.frames[i][0]);
  const summary = {
    viewport: `${vw}x${vh}@${dpr}`,
    throttle,
    speed,
    mobile,
    gpu: info.gpu,
    bootMs,
    pageHeight: info.height,
    screens: r1(info.height / vh),
    domNodes: info.nodes,
    svgNodes: info.svgNodes,
    scrollTriggers: info.triggers,
    frames: all.length,
    seconds: r1((run.frames[run.frames.length - 1][0] - run.frames[0][0]) / 1000),
    ideal: r1((all.length * 1000) / 60 / 1000),
    avg: r1(all.reduce((x, y) => x + y, 0) / all.length),
    p50: r1(pct(all, 50)),
    p95: r1(pct(all, 95)),
    p99: r1(pct(all, 99)),
    max: r1(Math.max(...all)),
    over20: Math.round((100 * all.filter((x) => x > 20).length) / all.length),
    over34: Math.round((100 * all.filter((x) => x > 34).length) / all.length),
    over50: Math.round((100 * all.filter((x) => x > 50).length) / all.length),
  };

  console.log(`\nperf ${summary.viewport} cpu x${throttle} ${mobile ? 'mobile ' : ''}speed ${speed}px/frame  gpu: ${summary.gpu}`);
  console.log(
    `boot ${bootMs} ms · page ${summary.pageHeight}px (${summary.screens} screens) · ${summary.domNodes} nodes (${summary.svgNodes} in svg) · ${summary.scrollTriggers} ScrollTriggers`,
  );
  console.log(
    `frames ${summary.frames} in ${summary.seconds}s (ideal ${summary.ideal}s) · avg ${summary.avg} p50 ${summary.p50} p95 ${summary.p95} p99 ${summary.p99} max ${summary.max} ms · >20ms ${summary.over20}% >34ms ${summary.over34}% >50ms ${summary.over50}%\n`,
  );
  const head = ['scene', 'frames', 'avg', 'p95', 'max', '>20%', '>34%', '|', 'script', 'forced', 'style', 'layout', 'prepnt', 'paint', 'commit', 'raster', 'gpu', 'main'];
  const line = (c) => c.map((v, i) => String(v).padStart(i === 0 ? 14 : 7)).join('');
  console.log(line(head));
  for (const r of rows)
    console.log(line([r.scene, r.frames, r.avg, r.p95, r.max, r.over20, r.over34, '|', r.script, r.forced, r.style, r.layout, r.prepaint, r.paint, r.commit, r.raster, r.gpu, r.mainTotal]));
  console.log('\n(ms per frame; "forced" = style/layout forced from inside script; "raster" = renderer worker threads; "gpu" = GPU process; "main" = all main-thread task time)');

  const worst = run.loaf.sort((x, y) => y.dur - x.dur).slice(0, top);
  if (worst.length) {
    console.log(`\nworst long animation frames (${run.loaf.length} over 50 ms):`);
    for (const l of worst) {
      const y = run.frames.find((f) => f[0] >= l.start);
      const scripts = l.scripts
        .sort((x, y2) => y2.dur - x.dur)
        .slice(0, 3)
        .map((s) => `${s.fn || '?'}@${s.src} ${Math.round(s.dur)}ms${s.forced > 1 ? ` (forced layout ${Math.round(s.forced)}ms)` : ''}`)
        .join('; ');
      console.log(`  ${Math.round(l.dur)}ms in ${y ? y[2] : '?'} · render ${Math.round(l.render)}ms (style+layout ${Math.round(l.layout)}ms) · ${scripts || 'no script'}`);
    }
  }
  if (errors.length) {
    console.log('\npage errors:', errors);
    exit = 1;
  }
  if (typeof a.json === 'string') fs.writeFileSync(path.resolve(a.json), JSON.stringify({ summary, rows, loaf: run.loaf }, null, 1));
  await context.close();
} catch (e) {
  console.error('perf failed:', e);
  exit = 1;
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
}
process.exit(exit);
