/* ui.js — shared browser UI for the kinviz reports: error reporting, payload decoding,
 * theme, the playback clock (one clock, any number of videos), lifecycle scope, the 2-D
 * keypoint overlay and the chart / strip panels. app.js builds the subject dashboard from
 * these pieces. Exposed as window.KinvizUI. */
(function (root) {
  'use strict';

  const errorsEl = document.getElementById('errors');

  function reportError(msg) {
    errorsEl.hidden = false;
    errorsEl.textContent += (errorsEl.textContent ? '\n' : '') + msg;
    document.body.dataset.status = 'error';
    console.error(msg);
  }
  window.addEventListener('error', (e) => reportError('Error: ' + (e.message || e)));
  window.addEventListener('unhandledrejection', (e) => reportError('Unhandled: ' + (e.reason && e.reason.stack || e.reason)));

  // ---------------------------------------------------------------------------
  // Payload decoding (lazy, cached per trial)
  // ---------------------------------------------------------------------------
  async function base64ToBuffer(text) {
    const clean = text.replace(/\s+/g, '');
    if (!clean) return null;
    try {
      const res = await fetch('data:application/octet-stream;base64,' + clean);
      return await res.arrayBuffer();
    } catch (_) {
      const bin = atob(clean), out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out.buffer;
    }
  }
  const payloadCache = new Map();
  async function payload(id) {
    if (payloadCache.has(id)) return payloadCache.get(id);
    const script = document.getElementById(id);
    const buf = script ? await base64ToBuffer(script.textContent) : null;
    const mime = script ? (script.dataset.mime || '') : '';
    if (script) script.textContent = '';   // free the base64 text; the decoded buffer stays cached
    const entry = { buf, mime };
    payloadCache.set(id, entry);
    return entry;
  }

  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const fmt = (v, d) => (v === null || v === undefined || Number.isNaN(v)) ? '—' : (+v).toFixed(d === undefined ? 2 : d);
  const humanBytes = (b) => b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b > 1e3 ? (b / 1e3).toFixed(0) + ' kB' : b + ' B';
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const clear = (node) => { while (node.firstChild) node.removeChild(node.firstChild); return node; };

  function seriesVar(series, index) {
    if (series.color) return series.color;   // explicit CSS variable (e.g. one colour per camera)
    if (series.side === 'right') return '--series-right';
    if (series.side === 'left') return '--series-left';
    const order = ['--series-1', '--series-2', '--series-3', '--series-4'];
    return order[index % order.length];
  }
  function seriesColor(series, index) { return css(seriesVar(series, index)); }
  function seriesCssVar(series, index) { return 'var(' + seriesVar(series, index) + ')'; }

  // ---------------------------------------------------------------------------
  // Theme
  // ---------------------------------------------------------------------------
  function effectiveTheme() {
    const t = document.documentElement.dataset.theme;
    if (t === 'light' || t === 'dark') return t;
    return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('kinviz-theme', theme); } catch (_) { /* private mode */ }
    document.dispatchEvent(new CustomEvent('theme-changed'));
  }

  // ---------------------------------------------------------------------------
  // Playback controller: single source of truth for the current time of one trial
  // ---------------------------------------------------------------------------
  class Playback {
    constructor(H) {
      this.H = H;
      this.t = 0;
      this.tMax = H.time[H.N - 1];
      this.playing = false;
      this.rate = 1;
      this.loop = true;
      this.subs = [];
      this.video = null;    // the first attached video drives the clock while playing
      this.videos = [];     // every attached video follows the clock
      this._last = null;
      this._raf = null;
      this._kick = 0;       // last time (ms) the watchdog restarted a stalled video
      this.frame = 0;
    }
    subscribe(fn) { this.subs.push(fn); }
    attachVideo(video) {
      this.videos.push(video);
      if (!this.video) this.video = video;
      // A seek issued before the metadata is known cannot set currentTime; apply it once it can.
      const sync = () => { if (Math.abs(video.currentTime - this.t) > 0.5 / this.H.fps) video.currentTime = this.t; };
      video.addEventListener('loadedmetadata', sync, { once: true });
      if (video.readyState >= 1) sync();
    }
    seek(t, fromVideo) {
      const clamped = Math.max(0, Math.min(this.tMax, t));
      this.t = clamped;
      this.frame = this.H.nearestFrame(clamped);
      for (const v of this.videos) {
        // the driving video is left alone only while it actually plays (a paused one must follow the clock)
        if (v.readyState < 1 || (fromVideo && v === this.video && !v.paused)) continue;
        // while the driving video plays, followers are only nudged when they drift noticeably
        const tol = fromVideo ? 0.15 : 0.5 / this.H.fps;
        if (Math.abs(v.currentTime - clamped) > tol) v.currentTime = clamped;
      }
      for (const fn of this.subs) fn(this.t, this.frame);
    }
    seekFrame(i) { this.seek(this.H.time[Math.max(0, Math.min(this.H.N - 1, i))]); }
    step(n) { this.pause(); this.seekFrame(this.frame + n); }
    /** Starts a video; safe while it is still seeking or loading (it then starts once it can). */
    _start(v) {
      v.playbackRate = this.rate;
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    }
    /**
     * While playing, restart any video that stopped on its own: after a seek it may not have been
     * ready when play() was called, and an ended video stays paused when the clock loops. A video
     * that ended because the pose runs a few frames longer is left on its last frame.
     */
    _watchdog(now) {
      if (now - this._kick < 250) return;
      for (const v of this.videos) {
        if (!v.paused || v.ended || v.readyState < 1) continue;
        if (Number.isFinite(v.duration) && this.t >= v.duration - 0.05) continue;
        this._kick = now;
        if (Math.abs(v.currentTime - this.t) > 0.5 / this.H.fps) v.currentTime = this.t;
        this._start(v);
      }
    }
    play() {
      if (this.playing) return;
      if (this.t >= this.tMax - 1e-6) this.seek(0);
      this.playing = true;
      this._last = null;
      for (const v of this.videos) this._start(v);
      const tick = (now) => {
        if (!this.playing) return;
        this._watchdog(now);
        let t;
        if (this.video && this.video.readyState >= 2 && !this.video.paused) {
          t = this.video.currentTime;
        } else {
          if (this._last === null) this._last = now;
          t = this.t + (now - this._last) / 1000 * this.rate;
          this._last = now;
        }
        if (t >= this.tMax) {
          if (this.loop) {
            this.seek(0);
            this._last = null;
            for (const v of this.videos) { if (v.readyState >= 1) v.currentTime = 0; this._start(v); }
          }
          else { this.seek(this.tMax); this.pause(); return; }
        } else {
          this.seek(t, true);
        }
        this._raf = requestAnimationFrame(tick);
      };
      this._raf = requestAnimationFrame(tick);
      document.dispatchEvent(new CustomEvent('playback-state'));
    }
    pause() {
      this.playing = false;
      if (this._raf) cancelAnimationFrame(this._raf);
      for (const v of this.videos) v.pause();
      document.dispatchEvent(new CustomEvent('playback-state'));
    }
    toggle() { this.playing ? this.pause() : this.play(); }
    setRate(r) { this.rate = r; for (const v of this.videos) v.playbackRate = r; }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle helper: everything a trial view registers is torn down on switch
  // ---------------------------------------------------------------------------
  class Scope {
    constructor() { this.cleanups = []; }
    on(target, type, fn, opts) { target.addEventListener(type, fn, opts); this.cleanups.push(() => target.removeEventListener(type, fn, opts)); return fn; }
    observe(elm, fn) { const ro = new ResizeObserver(fn); ro.observe(elm); this.cleanups.push(() => ro.disconnect()); return ro; }
    add(fn) { this.cleanups.push(fn); }
    dispose() { for (const fn of this.cleanups.reverse()) { try { fn(); } catch (e) { console.warn(e); } } this.cleanups = []; }
  }

  // ---------------------------------------------------------------------------
  // 2-D keypoint overlay on the video
  // ---------------------------------------------------------------------------
  class Kp2dOverlay {
    constructor(canvas, video, data, scope) {
      this.canvas = canvas; this.video = video; this.data = data;
      this.enabled = true;
      this.image = data.meta.image || { width: 1920, height: 1080 };
      scope.observe(canvas.parentElement, () => this.resize());
      scope.on(document, 'theme-changed', () => this.draw(this.lastFrame || 0));
      this.resize();
    }
    resize() {
      const p = this.canvas.parentElement;
      this.canvas.width = p.clientWidth * (window.devicePixelRatio || 1);
      this.canvas.height = p.clientHeight * (window.devicePixelRatio || 1);
      this.draw(this.lastFrame || 0);
    }
    contentRect() {
      const W = this.canvas.width, Hh = this.canvas.height;
      const vw = this.video.videoWidth || this.image.width, vh = this.video.videoHeight || this.image.height;
      const s = Math.min(W / vw, Hh / vh);
      const w = vw * s, h = vh * s;
      return { x: (W - w) / 2, y: (Hh - h) / 2, w, h, sx: w / this.image.width, sy: h / this.image.height };
    }
    draw(frame) {
      this.lastFrame = frame;
      const ctx = this.canvas.getContext('2d');
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      if (!this.enabled || !this.data.frames.keypoints_2d) return;
      const kp = this.data.frames.keypoints_2d[frame];
      if (!kp) return;
      const r = this.contentRect();
      const dpr = window.devicePixelRatio || 1;
      ctx.fillStyle = css('--series-1');
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 1 * dpr;
      for (let i = 0; i < kp.length; i += 2) {
        const x = r.x + kp[i] * r.sx, y = r.y + kp[i + 1] * r.sy;
        ctx.beginPath(); ctx.arc(x, y, 3 * dpr, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
      const bb = this.data.frames.bbox_xyxy && this.data.frames.bbox_xyxy[frame];
      if (bb) {
        ctx.strokeStyle = 'rgba(255,255,255,0.5)';
        ctx.setLineDash([4 * dpr, 4 * dpr]);
        ctx.strokeRect(r.x + bb[0] * r.sx, r.y + bb[1] * r.sy, (bb[2] - bb[0]) * r.sx, (bb[3] - bb[1]) * r.sy);
        ctx.setLineDash([]);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Charts
  // ---------------------------------------------------------------------------
  function toPlotArray(values) {
    const out = new Array(values.length);
    for (let i = 0; i < values.length; i++) out[i] = Number.isNaN(values[i]) ? null : values[i];
    return out;
  }

  function panelHead(root, panel) {
    const head = el('div', 'panel-head');
    head.appendChild(el('span', 'panel-title', panel.title));
    head.appendChild(el('span', 'panel-unit', panel.unit || ''));
    root.appendChild(head);
    if (panel.description) root.appendChild(el('div', 'panel-desc', panel.description));
  }

  class LinePanel {
    constructor(container, panel, H, playback, scope) {
      this.panel = panel; this.H = H; this.playback = playback;
      this.root = el('div', 'panel');
      panelHead(this.root, panel);
      this.legend = el('div', 'panel-legend');
      this.valueEls = [];
      panel.series.forEach((s, i) => {
        const item = el('span');
        const sw = el('i', 'sw'); sw.style.background = seriesCssVar(s, i);
        if (s.dashed) sw.style.opacity = '0.6';
        item.appendChild(sw);
        item.appendChild(document.createTextNode(s.name));
        const val = el('span', 'val', '—');
        item.appendChild(val);
        this.valueEls.push(val);
        this.legend.appendChild(item);
      });
      this.root.appendChild(this.legend);
      this.chartEl = el('div', 'chart');
      this.root.appendChild(this.chartEl);
      container.appendChild(this.root);

      const data = [Array.from(H.time)].concat(panel.series.map(s => toPlotArray(s.values)));
      const ink2 = () => css('--ink-2'), grid = () => css('--grid');
      const opts = {
        width: this.chartEl.clientWidth || 400, height: 190,
        legend: { show: false },
        cursor: { sync: { key: 'kinviz' }, y: false, drag: { x: false, y: false }, points: { size: 7 } },
        scales: { x: { time: false }, y: panel.yRange ? { range: panel.yRange } : {} },
        axes: [
          { stroke: ink2, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid }, font: '11px system-ui', values: (u, vals) => vals.map(v => v.toFixed(1) + ' s') },
          { stroke: ink2, grid: { stroke: grid, width: 1 }, ticks: { stroke: grid }, font: '11px system-ui', size: 52 },
        ],
        series: [{}].concat(panel.series.map((s, i) => ({
          label: s.name, stroke: () => seriesColor(s, i), width: s.dashed ? 1.5 : 2, dash: s.dashed ? [6, 4] : undefined, spanGaps: false, points: { show: false },
        }))),
        hooks: { setCursor: [(u) => this.onHover(u)] },
      };
      this.u = new uPlot(opts, data, this.chartEl);
      scope.add(() => this.u.destroy());
      this.cursorEl = el('div', 'play-cursor');
      this.u.over.appendChild(this.cursorEl);
      this.eventEls = [];
      for (const ev of (panel.events || [])) {
        const line = el('div', 'event-line');
        line.appendChild(el('span', null, ev.name));
        line.dataset.t = ev.time_s;
        this.u.over.appendChild(line);
        this.eventEls.push(line);
      }
      this.u.over.addEventListener('click', () => {
        if (this.u.cursor.left >= 0) playback.seek(this.u.posToVal(this.u.cursor.left, 'x'));
      });
      scope.observe(this.chartEl, () => {
        const w = this.chartEl.clientWidth; if (w) { this.u.setSize({ width: w, height: 190 }); this.setTime(this.lastT, this.lastFrame); }
      });
      scope.on(document, 'theme-changed', () => this.u.redraw(false));
      this.setTime(0, 0);
    }
    onHover(u) {
      const idx = u.cursor.idx;
      if (idx === null || idx === undefined) { this.showValues(this.lastFrame); return; }
      this.showValues(idx);
    }
    showValues(frame) {
      this.panel.series.forEach((s, i) => {
        const v = s.values[frame];
        this.valueEls[i].textContent = Number.isNaN(v) ? '—' : v.toFixed(s.digits !== undefined ? s.digits : (this.panel.unit === 'm' ? 3 : 1));
      });
    }
    setTime(t, frame) {
      this.lastT = t; this.lastFrame = frame;
      const x = this.u.valToPos(t, 'x');
      this.cursorEl.style.left = x + 'px';
      for (const line of this.eventEls) line.style.left = this.u.valToPos(+line.dataset.t, 'x') + 'px';
      if (this.u.cursor.idx === null || this.u.cursor.idx === undefined) this.showValues(frame);
    }
  }

  class TrajectoryPanel {
    constructor(container, panel, H, playback, scope) {
      this.panel = panel; this.H = H;
      this.root = el('div', 'panel');
      panelHead(this.root, panel);
      const legend = el('div', 'panel-legend');
      panel.series.forEach((s, i) => {
        const item = el('span'); const sw = el('i', 'sw'); sw.style.background = seriesCssVar(s, i);
        item.appendChild(sw); item.appendChild(document.createTextNode(s.name)); legend.appendChild(item);
      });
      this.root.appendChild(legend);
      this.canvas = el('canvas', 'traj');
      scope.on(document, 'theme-changed', () => this.draw(this.lastFrame || 0));
      this.root.appendChild(this.canvas);
      container.appendChild(this.root);
      let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
      for (const s of panel.series) for (let i = 0; i < s.x.length; i++) {
        if (isNaN(s.x[i]) || isNaN(s.y[i])) continue;
        xmin = Math.min(xmin, s.x[i]); xmax = Math.max(xmax, s.x[i]); ymin = Math.min(ymin, s.y[i]); ymax = Math.max(ymax, s.y[i]);
      }
      const pad = 0.05 * Math.max(xmax - xmin, ymax - ymin, 0.1);
      this.bounds = { xmin: xmin - pad, xmax: xmax + pad, ymin: ymin - pad, ymax: ymax + pad };
      scope.observe(this.canvas, () => this.draw(this.lastFrame || 0));
      this.canvas.addEventListener('click', (e) => {
        const r = this.canvas.getBoundingClientRect();
        const px = (e.clientX - r.left) * (this.canvas.width / r.width), py = (e.clientY - r.top) * (this.canvas.height / r.height);
        let best = -1, bd = Infinity;
        for (const s of panel.series) for (let i = 0; i < s.x.length; i++) {
          const p = this.toPx(s.x[i], s.y[i]); if (!p) continue;
          const d = (p[0] - px) ** 2 + (p[1] - py) ** 2; if (d < bd) { bd = d; best = i; }
        }
        if (best >= 0) playback.seekFrame(best);
      });
      this.draw(0);
    }
    toPx(x, y) {
      if (isNaN(x) || isNaN(y)) return null;
      const b = this.bounds, W = this.canvas.width, Hh = this.canvas.height;
      const sx = W / (b.xmax - b.xmin), sy = Hh / (b.ymax - b.ymin), s = Math.min(sx, sy);
      const ox = (W - (b.xmax - b.xmin) * s) / 2, oy = (Hh - (b.ymax - b.ymin) * s) / 2;
      return [ox + (x - b.xmin) * s, Hh - (oy + (y - b.ymin) * s)];
    }
    setTime(t, frame) { this.draw(frame); }
    draw(frame) {
      this.lastFrame = frame;
      const dpr = window.devicePixelRatio || 1;
      const w = this.canvas.clientWidth || 400, h = this.canvas.clientHeight || 260;
      if (this.canvas.width !== w * dpr || this.canvas.height !== h * dpr) { this.canvas.width = w * dpr; this.canvas.height = h * dpr; }
      const ctx = this.canvas.getContext('2d');
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      ctx.strokeStyle = css('--grid'); ctx.lineWidth = 1 * dpr;
      ctx.fillStyle = css('--ink-3'); ctx.font = (10 * dpr) + 'px system-ui';
      const b = this.bounds;
      for (let gx = Math.ceil(b.xmin * 10) / 10; gx <= b.xmax; gx = +(gx + 0.1).toFixed(3)) {
        const p0 = this.toPx(gx, b.ymin), p1 = this.toPx(gx, b.ymax);
        ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke();
        ctx.fillText(gx.toFixed(1), p0[0] + 2 * dpr, p0[1] - 2 * dpr);
      }
      for (let gy = Math.ceil(b.ymin * 10) / 10; gy <= b.ymax; gy = +(gy + 0.1).toFixed(3)) {
        const p0 = this.toPx(b.xmin, gy), p1 = this.toPx(b.xmax, gy);
        ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]); ctx.stroke();
        ctx.fillText(gy.toFixed(1), p0[0] + 2 * dpr, p0[1] - 2 * dpr);
      }
      this.panel.series.forEach((s, i) => {
        const color = seriesColor(s, i);
        ctx.strokeStyle = color; ctx.lineWidth = 1.5 * dpr; ctx.globalAlpha = 0.6;
        ctx.beginPath(); let pen = false;
        for (let k = 0; k < s.x.length; k++) {
          const p = this.toPx(s.x[k], s.y[k]);
          if (!p) { pen = false; continue; }
          if (pen) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]);
          pen = true;
        }
        ctx.stroke(); ctx.globalAlpha = 1;
        const p = this.toPx(s.x[frame], s.y[frame]);
        if (p) { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(p[0], p[1], 5 * dpr, 0, Math.PI * 2); ctx.fill(); ctx.strokeStyle = css('--surface'); ctx.lineWidth = 2 * dpr; ctx.stroke(); }
      });
    }
  }

  /** Categorical per-frame labels as a coloured strip with legend and click-to-seek. */
  class StripPanel {
    constructor(container, strip, H, playback, scope) {
      this.strip = strip; this.H = H;
      this.root = el('div', 'strip');
      panelHead(this.root, { title: strip.title, unit: '', description: strip.description });
      const present = Array.from(new Set(strip.labels));
      const legend = el('div', 'panel-legend');
      const order = Object.keys(strip.palette || {});
      for (const l of order.concat(present.filter(p => !order.includes(p)))) {
        if (!present.includes(l)) continue;
        const item = el('span'); const sw = el('i', 'sw'); sw.style.background = strip.palette && strip.palette[l] ? `var(${strip.palette[l]})` : 'var(--series-1)';
        item.appendChild(sw); item.appendChild(document.createTextNode((strip.names && strip.names[l]) || l)); legend.appendChild(item);
      }
      this.current = el('span', 'val', '—');
      const cur = el('span'); cur.appendChild(document.createTextNode('now:')); cur.appendChild(this.current); legend.appendChild(cur);
      this.root.appendChild(legend);
      this.canvas = el('canvas');
      this.root.appendChild(this.canvas);
      container.appendChild(this.root);
      this.canvas.addEventListener('click', (e) => {
        const r = this.canvas.getBoundingClientRect();
        playback.pause(); playback.seekFrame(Math.floor((e.clientX - r.left) / r.width * H.N));
      });
      scope.observe(this.canvas, () => this.draw(this.lastFrame || 0));
      scope.on(document, 'theme-changed', () => this.draw(this.lastFrame || 0));
      this.draw(0);
    }
    setTime(t, frame) { this.draw(frame); }
    draw(frame) {
      this.lastFrame = frame;
      const dpr = window.devicePixelRatio || 1, N = this.H.N;
      const w = this.canvas.clientWidth || 400, h = this.canvas.clientHeight || 22;
      if (this.canvas.width !== w * dpr || this.canvas.height !== h * dpr) { this.canvas.width = w * dpr; this.canvas.height = h * dpr; }
      const ctx = this.canvas.getContext('2d'), cw = this.canvas.width / N;
      const colors = new Map();
      for (let i = 0; i < N; i++) {
        const l = this.strip.labels[i];
        if (!colors.has(l)) colors.set(l, this.strip.palette && this.strip.palette[l] ? css(this.strip.palette[l]) : css('--series-1'));
        ctx.fillStyle = colors.get(l);
        ctx.fillRect(i * cw, 0, Math.max(1, cw), this.canvas.height);
      }
      ctx.fillStyle = css('--cursor');
      ctx.fillRect(frame * cw, 0, Math.max(2 * dpr, cw), this.canvas.height);
      const l = this.strip.labels[frame];
      this.current.textContent = (this.strip.names && this.strip.names[l]) || l || '—';
    }
  }

  const icons = { pass: '✓', info: 'i', warn: '!', fail: '✕' };

  root.KinvizUI = {
    reportError, base64ToBuffer, payload, css, fmt, humanBytes, el, clear, seriesVar, seriesColor, seriesCssVar,
    effectiveTheme, setTheme, Playback, Scope, Kp2dOverlay, toPlotArray, panelHead, LinePanel, TrajectoryPanel, StripPanel, icons,
  };
})(typeof window !== 'undefined' ? window : globalThis);
