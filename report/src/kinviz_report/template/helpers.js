/* helpers.js — stable helper library for the output layer (metrics.js).
 *
 * makeHelpers(data) -> H. Every per-frame series is a Float64Array of length N
 * with NaN marking "no data" (JSON null). Vectors are {x, y, z} of Float64Arrays.
 * All functions are pure and NaN-aware.
 *
 * Coordinate frame of the base dataset: +X right, +Y down, +Z away from camera,
 * origin at the recording's median hip centre (see meta.coordinate_frame).
 * "up" therefore is -Y; H.up(v) returns -v.y.
 */
(function (root) {
  'use strict';

  function toSeries(col, n) {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const v = col ? col[i] : null;
      out[i] = (v === null || v === undefined) ? NaN : +v;
    }
    return out;
  }

  /** Column k of an array of per-frame flat arrays (or null). */
  function pickColumn(perFrame, n, offset) {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const f = perFrame ? perFrame[i] : null;
      out[i] = (f && f[offset] !== null && f[offset] !== undefined) ? +f[offset] : NaN;
    }
    return out;
  }

  function makeHelpers(data) {
    const frames = data.frames;
    const N = frames.time_s.length;
    const time = toSeries(frames.time_s, N);
    const valid = new Uint8Array(N);
    for (let i = 0; i < N; i++) valid[i] = frames.valid[i] ? 1 : 0;
    const fps = (data.meta && data.meta.sampling && data.meta.sampling.fps) || 30;
    const dt = 1 / fps;

    const landmarkNames = data.names.skeleton_landmarks;
    const angleCache = new Map();
    const jointCache = new Map();

    const H = {
      N, fps, dt, time, valid,
      frameData: frames,
      frameIndex: frames.frame_index,
      names: data.names,

      // ---- accessors -----------------------------------------------------------
      hasAngle(name) { return !!(frames.isb_deg && frames.isb_deg[name]); },
      angle(name) {
        if (!angleCache.has(name)) {
          if (!H.hasAngle(name)) throw new Error('unknown ISB angle: ' + name);
          angleCache.set(name, toSeries(frames.isb_deg[name], N));
        }
        return angleCache.get(name);
      },
      hasJoint(name) { return landmarkNames.indexOf(name) >= 0; },
      /** IK joint centre {x,y,z} for a skeleton landmark name. */
      joint(name) {
        if (!jointCache.has(name)) {
          const j = landmarkNames.indexOf(name);
          if (j < 0) throw new Error('unknown skeleton landmark: ' + name);
          jointCache.set(name, {
            x: pickColumn(frames.skeleton_xyz, N, j * 3),
            y: pickColumn(frames.skeleton_xyz, N, j * 3 + 1),
            z: pickColumn(frames.skeleton_xyz, N, j * 3 + 2),
          });
        }
        return jointCache.get(name);
      },
      /** Raw landmark {x,y,z} by index or by name in names.input_landmarks.named. */
      inputJoint(idxOrName) {
        if (!frames.input_xyz) return null;
        let idx = idxOrName;
        if (typeof idxOrName === 'string') {
          idx = data.names.input_landmarks.named[idxOrName];
          if (idx === undefined) throw new Error('unknown input landmark: ' + idxOrName);
        }
        return {
          x: pickColumn(frames.input_xyz, N, idx * 3),
          y: pickColumn(frames.input_xyz, N, idx * 3 + 1),
          z: pickColumn(frames.input_xyz, N, idx * 3 + 2),
        };
      },
      /** 2-D keypoint {u,v} (pixels) by index. */
      kp2d(idx) {
        if (!frames.keypoints_2d) return null;
        return { u: pickColumn(frames.keypoints_2d, N, idx * 2), v: pickColumn(frames.keypoints_2d, N, idx * 2 + 1) };
      },
      /** Body quaternion {w,x,y,z} for a body joint name. */
      quat(name) {
        const j = data.names.body_joints.indexOf(name);
        if (j < 0) throw new Error('unknown body joint: ' + name);
        return {
          w: pickColumn(frames.body_q, N, j * 4), x: pickColumn(frames.body_q, N, j * 4 + 1),
          y: pickColumn(frames.body_q, N, j * 4 + 2), z: pickColumn(frames.body_q, N, j * 4 + 3),
        };
      },
      /** Camera-space root translation {x,y,z} (metres) or null. */
      rootTranslation() {
        if (!frames.pred_cam_t) return null;
        return { x: pickColumn(frames.pred_cam_t, N, 0), y: pickColumn(frames.pred_cam_t, N, 1), z: pickColumn(frames.pred_cam_t, N, 2) };
      },
      boneLength(name) {
        const b = data.names.bone_lengths.indexOf(name);
        if (b < 0) throw new Error('unknown bone: ' + name);
        return pickColumn(frames.bone_lengths_m, N, b);
      },
      series(name) { return toSeries(frames[name], N); },

      // ---- vector algebra (per frame) ---------------------------------------------
      vec(x, y, z) { return { x, y, z }; },
      map3(a, f) { return { x: a.x.map(f), y: a.y.map(f), z: a.z.map(f) }; },
      zip3(a, b, f) {
        const n = a.x.length, x = new Float64Array(n), y = new Float64Array(n), z = new Float64Array(n);
        for (let i = 0; i < n; i++) { x[i] = f(a.x[i], b.x[i]); y[i] = f(a.y[i], b.y[i]); z[i] = f(a.z[i], b.z[i]); }
        return { x, y, z };
      },
      sub(a, b) { return H.zip3(a, b, (p, q) => p - q); },
      add(a, b) { return H.zip3(a, b, (p, q) => p + q); },
      mid(a, b) { return H.zip3(a, b, (p, q) => 0.5 * (p + q)); },
      scale(a, k) { return H.map3(a, v => v * k); },
      dot(a, b) {
        const n = a.x.length, out = new Float64Array(n);
        for (let i = 0; i < n; i++) out[i] = a.x[i] * b.x[i] + a.y[i] * b.y[i] + a.z[i] * b.z[i];
        return out;
      },
      cross(a, b) {
        const n = a.x.length, x = new Float64Array(n), y = new Float64Array(n), z = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          x[i] = a.y[i] * b.z[i] - a.z[i] * b.y[i];
          y[i] = a.z[i] * b.x[i] - a.x[i] * b.z[i];
          z[i] = a.x[i] * b.y[i] - a.y[i] * b.x[i];
        }
        return { x, y, z };
      },
      norm(a) {
        const n = a.x.length, out = new Float64Array(n);
        for (let i = 0; i < n; i++) out[i] = Math.hypot(a.x[i], a.y[i], a.z[i]);
        return out;
      },
      distance(a, b) { return H.norm(H.sub(a, b)); },
      /** Height above the floor plane (metres): -y in this frame. */
      up(a) { return a.y.map(v => -v); },
      col(a, axis) { return a[axis]; },
      /** Zero the axis orthogonal to a plane: 'xy' (frontal), 'yz' (sagittal), 'xz' (transverse). */
      project(a, plane) {
        const zero = new Float64Array(a.x.length);
        if (plane === 'xy') return { x: a.x, y: a.y, z: zero };
        if (plane === 'yz') return { x: zero, y: a.y, z: a.z };
        if (plane === 'xz') return { x: a.x, y: zero, z: a.z };
        throw new Error('plane must be xy, yz or xz');
      },
      /** Unsigned angle between two vectors, degrees. */
      vecAngle(a, b) {
        const d = H.dot(a, b), na = H.norm(a), nb = H.norm(b), out = new Float64Array(d.length);
        for (let i = 0; i < d.length; i++) {
          const c = d[i] / (na[i] * nb[i]);
          out[i] = Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
        }
        return out;
      },
      /**
       * Signed angle from a to b within a plane, degrees. Sign follows the
       * right-hand rule about the plane normal (+z for 'xy', +x for 'yz', +y for 'xz').
       */
      signedAngleInPlane(a, b, plane) {
        const pa = H.project(a, plane), pb = H.project(b, plane);
        const c = H.cross(pa, pb), d = H.dot(pa, pb);
        const normal = plane === 'xy' ? c.z : plane === 'yz' ? c.x : c.y;
        const out = new Float64Array(d.length);
        for (let i = 0; i < d.length; i++) out[i] = Math.atan2(normal[i], d[i]) * 180 / Math.PI;
        return out;
      },

      // ---- signal processing -----------------------------------------------------------
      /** Central-difference derivative per second; one-sided at edges; NaN-aware. */
      velocity(x, step) {
        const h = step || dt, n = x.length, out = new Float64Array(n).fill(NaN);
        for (let i = 0; i < n; i++) {
          const p = i > 0 ? x[i - 1] : NaN, q = i < n - 1 ? x[i + 1] : NaN;
          if (!isNaN(p) && !isNaN(q)) out[i] = (q - p) / (2 * h);
          else if (!isNaN(q) && !isNaN(x[i])) out[i] = (q - x[i]) / h;
          else if (!isNaN(p) && !isNaN(x[i])) out[i] = (x[i] - p) / h;
        }
        return out;
      },
      acceleration(x, step) { return H.velocity(H.velocity(x, step), step); },
      /** Centred moving average over an odd window; NaN entries are skipped, NaN input stays NaN. */
      smooth(x, win) {
        const w = Math.max(1, win | 0), half = w >> 1, n = x.length, out = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          if (isNaN(x[i])) { out[i] = NaN; continue; }
          let s = 0, c = 0;
          for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) if (!isNaN(x[j])) { s += x[j]; c++; }
          out[i] = c ? s / c : NaN;
        }
        return out;
      },
      /** Centred running median over an odd window. */
      medianFilter(x, win) {
        const w = Math.max(1, win | 0), half = w >> 1, n = x.length, out = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          if (isNaN(x[i])) { out[i] = NaN; continue; }
          const buf = [];
          for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) if (!isNaN(x[j])) buf.push(x[j]);
          out[i] = H.median(buf);
        }
        return out;
      },
      finite(x) { return Array.from(x).filter(v => !isNaN(v)); },
      mean(x) { const f = H.finite(x); return f.length ? f.reduce((a, b) => a + b, 0) / f.length : NaN; },
      median(x) {
        const f = H.finite(x).sort((a, b) => a - b);
        if (!f.length) return NaN;
        const m = f.length >> 1;
        return f.length % 2 ? f[m] : 0.5 * (f[m - 1] + f[m]);
      },
      min(x) { let m = Infinity; for (const v of x) if (!isNaN(v) && v < m) m = v; return m === Infinity ? NaN : m; },
      max(x) { let m = -Infinity; for (const v of x) if (!isNaN(v) && v > m) m = v; return m === -Infinity ? NaN : m; },
      argmin(x) { let m = Infinity, k = -1; for (let i = 0; i < x.length; i++) if (!isNaN(x[i]) && x[i] < m) { m = x[i]; k = i; } return k; },
      argmax(x) { let m = -Infinity, k = -1; for (let i = 0; i < x.length; i++) if (!isNaN(x[i]) && x[i] > m) { m = x[i]; k = i; } return k; },
      range(x) { return H.max(x) - H.min(x); },
      /** Slice [i0, i1] inclusive, NaN elsewhere (keeps length N for plotting). */
      windowed(x, i0, i1) { const out = new Float64Array(x.length).fill(NaN); for (let i = Math.max(0, i0); i <= Math.min(x.length - 1, i1); i++) out[i] = x[i]; return out; },
      /** Value relative to a baseline (median of the first `frames` valid samples). */
      relativeToStart(x, nFrames) {
        const head = [];
        for (let i = 0; i < x.length && head.length < (nFrames || 30); i++) if (!isNaN(x[i])) head.push(x[i]);
        const base = H.median(head);
        return x.map(v => v - base);
      },
      neg(x) { return x.map(v => -v); },
      /** Symmetry index in percent: 2(R-L)/(R+L)*100. */
      symmetryIndex(r, l) { return 200 * (r - l) / (r + l); },

      // ---- events -------------------------------------------------------------------------
      toEvent(name, frame, side, extra) {
        return Object.assign({ name, frame, time_s: time[frame], side: side || 'none' }, extra || {});
      },
      /**
       * Threshold/zero crossings. opts: {crossing: value, direction: 'up'|'down'|'both', minGap: frames}.
       * Returns frames where x crosses the level in the given direction.
       */
      findEvents(x, opts) {
        const level = opts.crossing !== undefined ? opts.crossing : (opts.threshold || 0);
        const dir = opts.direction || 'both', gap = opts.minGap || 0, out = [];
        let last = -Infinity;
        for (let i = 1; i < x.length; i++) {
          if (isNaN(x[i - 1]) || isNaN(x[i])) continue;
          const upCross = x[i - 1] < level && x[i] >= level, downCross = x[i - 1] > level && x[i] <= level;
          if ((dir === 'up' && upCross) || (dir === 'down' && downCross) || (dir === 'both' && (upCross || downCross))) {
            if (i - last >= gap) { out.push(i); last = i; }
          }
        }
        return out;
      },
      /** Local maxima with prominence >= minProminence and spacing >= minGap frames. */
      peaks(x, opts) {
        const prom = (opts && opts.minProminence) || 0, gap = (opts && opts.minGap) || 1, out = [];
        for (let i = 1; i < x.length - 1; i++) {
          if (isNaN(x[i]) || !(x[i] >= x[i - 1] && x[i] > x[i + 1])) continue;
          let lo = x[i], hi = x[i];
          for (let j = Math.max(0, i - gap); j <= Math.min(x.length - 1, i + gap); j++) if (!isNaN(x[j])) { lo = Math.min(lo, x[j]); }
          if (x[i] - lo < prom) continue;
          if (out.length && i - out[out.length - 1] < gap) { if (x[i] > x[out[out.length - 1]]) out[out.length - 1] = i; continue; }
          out.push(i);
          void hi;
        }
        return out;
      },
      troughs(x, opts) { return H.peaks(H.neg(x), opts); },
      lr(key) { return { right: H.angle('right_' + key), left: H.angle('left_' + key) }; },
      nearestFrame(t) {
        let lo = 0, hi = N - 1;
        while (lo < hi) { const m = (lo + hi) >> 1; if (time[m] < t) lo = m + 1; else hi = m; }
        if (lo > 0 && Math.abs(time[lo - 1] - t) < Math.abs(time[lo] - t)) lo--;
        return lo;
      },

      // ---- statistics / runs ------------------------------------------------------------
      percentile(x, p) {
        const f = H.finite(x).sort((a, b) => a - b);
        if (!f.length) return NaN;
        const k = (f.length - 1) * Math.max(0, Math.min(1, p));
        const i = Math.floor(k), r = k - i;
        return i + 1 < f.length ? f[i] * (1 - r) + f[i + 1] * r : f[i];
      },
      /**
       * Largest value that is *held* for `win` consecutive finite samples: the maximum
       * over windows of the window minimum. Returns {value, frame} with frame = the
       * sample of the best window closest to that value. NaN inside a window disqualifies it.
       */
      heldMax(x, win) {
        const w = Math.max(1, win | 0), n = x.length;
        let best = -Infinity, bestFrame = -1;
        for (let i = 0; i + w <= n; i++) {
          let lo = Infinity, ok = true;
          for (let j = i; j < i + w; j++) { const v = x[j]; if (isNaN(v)) { ok = false; break; } if (v < lo) lo = v; }
          if (ok && lo > best) {
            best = lo;
            let k = i; for (let j = i; j < i + w; j++) if (Math.abs(x[j] - lo) < Math.abs(x[k] - lo)) k = j;
            bestFrame = k;
          }
        }
        return { value: best === -Infinity ? NaN : best, frame: bestFrame };
      },
      /** Contiguous runs of identical labels with length >= minLen; labels in `skip` are ignored. */
      runs(labels, minLen, skip) {
        const out = [], ignore = new Set(skip || []), n = labels.length;
        let i = 0;
        while (i < n) {
          const l = labels[i];
          let j = i + 1;
          while (j < n && labels[j] === l) j++;
          if (!ignore.has(l) && j - i >= (minLen || 1)) out.push({ label: l, start: i, end: j - 1, length: j - i });
          i = j;
        }
        return out;
      },
      /** Majority vote over an odd window (de-flickers a categorical per-frame label). */
      modeFilter(labels, win) {
        const w = Math.max(1, win | 0), half = w >> 1, n = labels.length, out = new Array(n);
        for (let i = 0; i < n; i++) {
          const counts = new Map();
          for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) counts.set(labels[j], (counts.get(labels[j]) || 0) + 1);
          let best = labels[i], bc = -1;
          for (const [k, c] of counts) if (c > bc || (c === bc && k === labels[i])) { best = k; bc = c; }
          out[i] = best;
        }
        return out;
      },
      /** Element-wise: values where mask is truthy, NaN elsewhere. */
      maskNaN(x, mask) { const out = new Float64Array(x.length); for (let i = 0; i < x.length; i++) out[i] = mask[i] ? x[i] : NaN; return out; },

      // ---- data hygiene ---------------------------------------------------------------------
      /** Frames where the bounding box centre jumps > 25 % of its median width or the height changes > 20 %. */
      bboxJumps() {
        const boxes = frames.bbox_xyxy;
        if (!boxes) return [];
        const widths = boxes.filter(b => b).map(b => b[2] - b[0]).sort((a, b) => a - b);
        if (!widths.length) return [];
        const medW = widths[widths.length >> 1], out = [];
        let prev = null;
        for (let i = 0; i < boxes.length; i++) {
          const b = boxes[i]; if (!b) continue;
          if (prev) {
            const cx = (b[0] + b[2]) / 2, pcx = (prev[0] + prev[2]) / 2, h = b[3] - b[1], ph = prev[3] - prev[1];
            if (Math.abs(cx - pcx) > 0.25 * medW || (ph > 0 && Math.abs(h - ph) / ph > 0.2)) out.push(i);
          }
          prev = b;
        }
        return out;
      },
      /**
       * Frames safe to score: valid, IK ok and not within `guardS` seconds (default 0.25)
       * of a bounding-box jump (another person may have been tracked there).
       */
      usable(guardS) {
        const g = Math.round((guardS === undefined ? 0.25 : guardS) * fps), out = new Uint8Array(N);
        for (let i = 0; i < N; i++) out[i] = (valid[i] && (!frames.ik_ok || frames.ik_ok[i])) ? 1 : 0;
        for (const j of H.bboxJumps()) for (let i = Math.max(0, j - g); i <= Math.min(N - 1, j + g); i++) out[i] = 0;
        return out;
      },
      hasInput(name) { return !!(frames.input_xyz && data.names.input_landmarks && data.names.input_landmarks.named && data.names.input_landmarks.named[name] !== undefined); },

      // ---- body frames ------------------------------------------------------------------------
      unit(a) { const n = H.norm(a); return { x: a.x.map((v, i) => v / n[i]), y: a.y.map((v, i) => v / n[i]), z: a.z.map((v, i) => v / n[i]) }; },
      /**
       * Per-frame trunk frame from the IK joint centres (same construction as kanji's thorax
       * frame): up = suprasternal notch − sacroiliac joint, right = right − left shoulder
       * (orthogonalised), anterior = up × right. `side` flips the lateral axis so that
       * positive = toward that side. Returns coordinate functions u/a/l (metres, origin at
       * the sacroiliac joint) plus the unit axes and the trunk length.
       */
      trunkFrame(side) {
        const sac = H.joint('sacroiliac_joint'), sup = H.joint('suprasternal_notch');
        const up = H.unit(H.sub(sup, sac));
        const r0 = H.sub(H.joint('right_shoulder'), H.joint('left_shoulder'));
        const d = H.dot(r0, up);   // orthogonalise: right -= (right·up) up
        const rightO = H.unit({
          x: r0.x.map((v, i) => v - d[i] * up.x[i]), y: r0.y.map((v, i) => v - d[i] * up.y[i]), z: r0.z.map((v, i) => v - d[i] * up.z[i]),
        });
        const ant = H.cross(up, rightO);
        const sign = side === 'left' ? -1 : 1;
        const lat = H.scale(rightO, sign);
        return {
          origin: sac, up, ant, lat, length: H.norm(H.sub(sup, sac)),
          u: (P) => H.dot(H.sub(P, sac), up),
          a: (P) => H.dot(H.sub(P, sac), ant),
          l: (P) => H.dot(H.sub(P, sac), lat),
        };
      },
      /** Raw MHR hand of one side: palm centre (mean of the 23 hand joints), fingertips, root. */
      hand(side) {
        const named = data.names.input_landmarks && data.names.input_landmarks.named;
        if (!frames.input_xyz || !named || named[side + '_hand_first'] === undefined) return null;
        const first = named[side + '_hand_first'], last = named[side + '_hand_last'];
        const palm = { x: new Float64Array(N), y: new Float64Array(N), z: new Float64Array(N) };
        for (let i = 0; i < N; i++) {
          const f = frames.input_xyz[i];
          if (!f) { palm.x[i] = palm.y[i] = palm.z[i] = NaN; continue; }
          let sx = 0, sy = 0, sz = 0, c = 0;
          for (let j = first; j <= last; j++) { sx += f[j * 3]; sy += f[j * 3 + 1]; sz += f[j * 3 + 2]; c++; }
          palm.x[i] = sx / c; palm.y[i] = sy / c; palm.z[i] = sz / c;
        }
        const tips = ['thumb', 'index', 'middle', 'ring', 'little'].map(t => H.inputJoint(side + '_' + t + '_tip'));
        return { palm, tips, root: H.inputJoint(side + '_hand_root'), wrist: H.inputJoint(side + '_wrist') };
      },
      /** Elevation of a segment (from→to) against gravity (+Y is image-down): 0 = hanging, 180 = overhead. */
      elevationVsGravity(from, to) {
        const seg = H.sub(to, from), n = H.norm(seg), out = new Float64Array(N);
        for (let i = 0; i < N; i++) out[i] = Math.acos(Math.max(-1, Math.min(1, seg.y[i] / n[i]))) * 180 / Math.PI;
        return out;
      },
      /** 2-D keypoint indices of the SAM 3D Body 70-keypoint set (decoded from the data). */
      KP2D: { left_shoulder: 5, right_shoulder: 6, left_elbow: 7, right_elbow: 8, left_hip: 9, right_hip: 10, left_knee: 11, right_knee: 12, left_ankle: 13, right_ankle: 14, right_wrist: 41, left_wrist: 62 },
      /**
       * Camera view estimated from the 2-D keypoints: ratio of the shoulder width to the trunk
       * length in the image (median over usable frames). Frontal/posterior views spread the
       * shoulders (ratio > 0.45); a sagittal view stacks them (< 0.25). Returns
       * {view: 'frontal'|'sagittal'|'oblique'|'unknown', ratio}.
       */
      cameraView(usable) {
        const ls = H.kp2d(H.KP2D.left_shoulder), rs = H.kp2d(H.KP2D.right_shoulder), lh = H.kp2d(H.KP2D.left_hip), rh = H.kp2d(H.KP2D.right_hip);
        if (!ls || !lh) return { view: 'unknown', ratio: NaN };
        const ratios = [];
        for (let i = 0; i < N; i++) {
          if (usable && !usable[i]) continue;
          const sw = Math.hypot(ls.u[i] - rs.u[i], ls.v[i] - rs.v[i]);
          const tl = Math.hypot((ls.u[i] + rs.u[i]) / 2 - (lh.u[i] + rh.u[i]) / 2, (ls.v[i] + rs.v[i]) / 2 - (lh.v[i] + rh.v[i]) / 2);
          if (tl > 0 && !isNaN(sw)) ratios.push(sw / tl);
        }
        const ratio = H.median(ratios);
        // a ceiling camera foreshortens the trunk to a fraction of the shoulder width
        return { view: isNaN(ratio) ? 'unknown' : ratio > 1.5 ? 'overhead' : ratio > 0.45 ? 'frontal' : ratio < 0.25 ? 'sagittal' : 'oblique', ratio };
      },
      /**
       * Humeral axial rotation with the forearm as the pointer (goniometer analogue for external /
       * internal rotation with the elbow flexed): the forearm (elbow→wrist) and the trunk's anterior
       * axis are both projected onto the plane perpendicular to the humerus; the signed angle between
       * them is 0 when the forearm points straight forward, positive toward the lateral side (external
       * rotation), negative across the body (internal rotation). NaN where the forearm lies within
       * `minPointerDeg` of the humerus axis (straight elbow: the pointer is undefined).
       */
      humeralRotation(side, minPointerDeg) {
        const tf = H.trunkFrame(side);
        const sh = H.joint(side + '_shoulder'), el = H.joint(side + '_elbow'), wr = H.joint(side + '_wrist');
        const h = H.unit(H.sub(el, sh)), f = H.sub(wr, el);
        const minSin = Math.sin((minPointerDeg === undefined ? 10 : minPointerDeg) * Math.PI / 180);
        const out = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          const hx = h.x[i], hy = h.y[i], hz = h.z[i];
          const fl = Math.hypot(f.x[i], f.y[i], f.z[i]);
          const fd = f.x[i] * hx + f.y[i] * hy + f.z[i] * hz;
          let fx = f.x[i] - fd * hx, fy = f.y[i] - fd * hy, fz = f.z[i] - fd * hz;
          const ad = tf.ant.x[i] * hx + tf.ant.y[i] * hy + tf.ant.z[i] * hz;
          let ax = tf.ant.x[i] - ad * hx, ay = tf.ant.y[i] - ad * hy, az = tf.ant.z[i] - ad * hz;
          const fn = Math.hypot(fx, fy, fz), an = Math.hypot(ax, ay, az);
          if (!(fl > 0) || fn / fl < minSin || an < 1e-6) { out[i] = NaN; continue; }
          fx /= fn; fy /= fn; fz /= fn; ax /= an; ay /= an; az /= an;
          const ang = Math.acos(Math.max(-1, Math.min(1, fx * ax + fy * ay + fz * az))) * 180 / Math.PI;
          const lateral = fx * tf.lat.x[i] + fy * tf.lat.y[i] + fz * tf.lat.z[i];
          out[i] = lateral >= 0 ? ang : -ang;
        }
        return out;
      },
      /** Angle between the humerus (shoulder→elbow) and the trunk's downward axis: 0 = hanging along the trunk. */
      humerusVsTrunk(side) {
        const tf = H.trunkFrame(side);
        const hum = H.unit(H.sub(H.joint(side + '_elbow'), H.joint(side + '_shoulder')));
        const d = H.dot(hum, tf.up), out = new Float64Array(N);
        for (let i = 0; i < N; i++) out[i] = Math.acos(Math.max(-1, Math.min(1, -d[i]))) * 180 / Math.PI;
        return out;
      },
      /** In-image angle of the 2-D segment from→to against image-down: 0 = hanging, 180 = overhead. */
      elevation2d(fromName, toName) {
        const a = H.kp2d(H.KP2D[fromName]), b = H.kp2d(H.KP2D[toName]);
        if (!a || !b) return null;
        const out = new Float64Array(N);
        for (let i = 0; i < N; i++) {
          const du = b.u[i] - a.u[i], dv = b.v[i] - a.v[i], n = Math.hypot(du, dv);
          out[i] = n > 0 ? Math.acos(Math.max(-1, Math.min(1, dv / n))) * 180 / Math.PI : NaN;
        }
        return out;
      },
    };
    return H;
  }

  /**
   * makeContext(document) -> ctx for computeMetrics: one entry per embedded trial with its
   * manifest clip, helpers and checks. Works for the classic single-trial document as well
   * (clip = {} and no manifest).
   */
  function makeContext(doc) {
    const trials = (doc.trials || []).map(t => ({
      index: t.index, stem: t.stem, clip: t.clip || {}, data: t.dataset, H: makeHelpers(t.dataset),
      checks: t.checks || [], worstLevel: t.worst_level || 'pass', video: t.video, sizes: t.sizes_bytes, inputs: t.inputs,
    }));
    const manifest = (doc.report && doc.report.manifest) || null;
    return {
      report: doc.report || {},
      manifest,
      trials,
      items: (manifest && manifest.items) || {},
      extraItems: (manifest && manifest.extra_items) || {},
      clips: (manifest && manifest.clips) || trials.map(t => t.clip),
      /** Ready trials whose clip feeds `item` for `role`. */
      trialsFor(item, role) { return trials.filter(t => (t.clip.items || []).includes(item) && (!role || t.clip.role === role)); },
      byStem(stem) { return trials.find(t => t.stem === stem) || null; },
    };
  }

  root.makeHelpers = makeHelpers;
  root.makeContext = makeContext;
  if (typeof module !== 'undefined' && module.exports) module.exports = { makeHelpers, makeContext };
})(typeof window !== 'undefined' ? window : globalThis);
