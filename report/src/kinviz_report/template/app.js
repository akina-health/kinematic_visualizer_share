/* app.js — the subject dashboard: reads the embedded document (one subject, one or several
 * trials), drives video + 3D + charts of the selected trial from one playback clock, and
 * renders whatever metrics.js returns (per-trial panels and the Constant score). The shared
 * UI pieces live in ui.js; nothing here knows which parameters are shown. */
(function () {
  'use strict';

  const { reportError, payload, css, fmt, humanBytes, el, clear, effectiveTheme, setTheme, Playback, Scope, Kp2dOverlay, LinePanel, TrajectoryPanel, StripPanel, icons } = window.KinvizUI;
  const $ = (sel) => document.querySelector(sel);

  // ---------------------------------------------------------------------------
  // 3D viewer
  // ---------------------------------------------------------------------------
  class Viewer {
    constructor(canvas, data, H, scope) {
      this.data = data; this.H = H;
      this.canvas = canvas;
      this.alive = true;
      this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
      this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 100);
      this.controls = new THREE.OrbitControls(this.camera, canvas);
      this.controls.enableDamping = true;
      this.controls.target.set(0, 0.9, 0);

      // The dataset is Y-down / +Z away from camera.
      // One 180° rotation about X makes it Y-up with the subject facing +Z, where the camera sits.
      this.worldGroup = new THREE.Group();
      this.worldGroup.rotation.x = Math.PI;
      this.scene.add(this.worldGroup);
      this.bodyGroup = new THREE.Group();
      this.worldGroup.add(this.bodyGroup);

      const grid = new THREE.GridHelper(6, 30, 0x888888, 0xcccccc);
      grid.material.opacity = 0.5; grid.material.transparent = true;
      this.scene.add(grid);
      this.scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 1.1));
      const sun = new THREE.DirectionalLight(0xffffff, 1.4);
      sun.position.set(2, 4, 3);
      this.scene.add(sun);
      const back = new THREE.DirectionalLight(0xffffff, 0.5);
      back.position.set(-2, 2, -3);
      this.scene.add(back);

      this.buildSkeletonOverlay();
      this.buildRawOverlay();
      this.setCamera('frontal');
      this.useWorldTranslation = false;
      this.rootT = H.rootTranslation();
      this.rootT0 = null;
      if (this.rootT) {
        const f0 = Array.from(H.valid).indexOf(1);
        if (f0 >= 0) this.rootT0 = [this.rootT.x[f0], this.rootT.y[f0], this.rootT.z[f0]];
      }

      scope.observe(canvas.parentElement, () => this.resize());
      this.resize();
      const loop = () => { if (!this.alive) return; this.controls.update(); this.renderer.render(this.scene, this.camera); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      scope.add(() => this.dispose());
    }
    dispose() {
      this.alive = false;
      this.controls.dispose();
      this.renderer.dispose();
      try { this.renderer.forceContextLoss(); } catch (_) { /* context already gone */ }
    }
    resize() {
      const w = this.canvas.parentElement.clientWidth || 640, h = this.canvas.parentElement.clientHeight || 360;
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }
    setCamera(preset) {
      const c = this.camera, tgt = new THREE.Vector3(0, 0.9, 0);
      if (preset === 'frontal') c.position.set(0, 1.1, 3.6);
      else if (preset === 'sagittal') c.position.set(3.6, 1.1, 0);   // views the subject's left side (+x)
      else if (preset === 'top') c.position.set(0, 4.5, 0.01);
      this.controls.target.copy(tgt);
      c.lookAt(tgt);
      this.controls.update();
    }
    buildSkeletonOverlay() {
      const n = this.data.names.skeleton_landmarks.length;
      const geo = new THREE.SphereGeometry(0.02, 12, 10);
      const mat = new THREE.MeshStandardMaterial({ color: 0xd95926, roughness: 0.4 });
      this.joints = new THREE.InstancedMesh(geo, mat, n);
      this.joints.frustumCulled = false;
      this.bodyGroup.add(this.joints);
      const bones = this.data.names.skeleton_bones;
      const pos = new Float32Array(bones.length * 6);
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      this.bones = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0xd95926, transparent: true, opacity: 0.9 }));
      this.bones.frustumCulled = false;
      this.bodyGroup.add(this.bones);
      this._dummy = new THREE.Object3D();
      this._hidden = new THREE.Matrix4().makeScale(0, 0, 0);
    }
    buildRawOverlay() {
      const inp = this.data.names.input_landmarks;
      const parents = inp && inp.parents;
      this.raw = null;
      if (!this.data.frames.input_xyz || !parents) return;
      const links = [];
      for (let i = 0; i < parents.length; i++) if (parents[i] >= 0) links.push([i, parents[i]]);
      this.rawLinks = links;
      const pos = new Float32Array(links.length * 6);
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      this.raw = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x3987e5, transparent: true, opacity: 0.8 }));
      this.raw.frustumCulled = false;
      this.raw.visible = false;
      this.bodyGroup.add(this.raw);
      const pg = new THREE.BufferGeometry();
      pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(parents.length * 3), 3));
      this.rawPoints = new THREE.Points(pg, new THREE.PointsMaterial({ color: 0x3987e5, size: 0.015 }));
      this.rawPoints.frustumCulled = false;
      this.rawPoints.visible = false;
      this.bodyGroup.add(this.rawPoints);
    }
    setFrame(t, frame) {
      const xyz = this.data.frames.skeleton_xyz[frame];
      if (xyz) {
        const n = this.data.names.skeleton_landmarks.length;
        for (let i = 0; i < n; i++) {
          // landmarks kanji leaves unresolved sit exactly at the origin: hide them
          if (xyz[i * 3] === 0 && xyz[i * 3 + 1] === 0 && xyz[i * 3 + 2] === 0) { this.joints.setMatrixAt(i, this._hidden); continue; }
          this._dummy.position.set(xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]);
          this._dummy.updateMatrix();
          this.joints.setMatrixAt(i, this._dummy.matrix);
        }
        this.joints.instanceMatrix.needsUpdate = true;
        const bones = this.data.names.skeleton_bones, arr = this.bones.geometry.attributes.position.array;
        for (let b = 0; b < bones.length; b++) {
          const f = bones[b].from * 3, to = bones[b].to * 3;
          const unresolved = (xyz[f] === 0 && xyz[f + 1] === 0 && xyz[f + 2] === 0) || (xyz[to] === 0 && xyz[to + 1] === 0 && xyz[to + 2] === 0);
          for (let k = 0; k < 3; k++) { arr[b * 6 + k] = xyz[f + k]; arr[b * 6 + 3 + k] = unresolved ? xyz[f + k] : xyz[to + k]; }   // collapse bones to unresolved landmarks
        }
        this.bones.geometry.attributes.position.needsUpdate = true;
        this.joints.visible = this.showSkeleton; this.bones.visible = this.showSkeleton;
      } else {
        this.joints.visible = false; this.bones.visible = false;
      }
      if (this.raw) {
        const raw = this.data.frames.input_xyz[frame];
        if (raw && this.showRaw) {
          const arr = this.raw.geometry.attributes.position.array;
          this.rawLinks.forEach(([a, b], k) => {
            arr[k * 6] = raw[a * 3]; arr[k * 6 + 1] = raw[a * 3 + 1]; arr[k * 6 + 2] = raw[a * 3 + 2];
            arr[k * 6 + 3] = raw[b * 3]; arr[k * 6 + 4] = raw[b * 3 + 1]; arr[k * 6 + 5] = raw[b * 3 + 2];
          });
          this.raw.geometry.attributes.position.needsUpdate = true;
          this.rawPoints.geometry.attributes.position.array.set(raw);
          this.rawPoints.geometry.attributes.position.needsUpdate = true;
          this.raw.visible = true; this.rawPoints.visible = true;
        } else { this.raw.visible = false; this.rawPoints.visible = false; }
      }
      if (this.useWorldTranslation && this.rootT && this.rootT0 && !isNaN(this.rootT.x[frame])) {
        this.bodyGroup.position.set(this.rootT.x[frame] - this.rootT0[0], this.rootT.y[frame] - this.rootT0[1], this.rootT.z[frame] - this.rootT0[2]);
      } else {
        this.bodyGroup.position.set(0, 0, 0);
      }
    }
  }
  Viewer.prototype.showSkeleton = true;
  Viewer.prototype.showRaw = false;

  // ---------------------------------------------------------------------------
  // Status section (per selected trial) + recordings table (whole subject)

  function renderManifest(ctx, openTrial) {
    const table = clear($('#manifest'));
    const clips = ctx.clips || [];
    if (!clips.length || !ctx.manifest) { $('#manifest-wrap').hidden = true; return; }
    const head = el('tr');
    for (const h of ['Recording', 'Status', 'Feeds', 'Files', 'Note']) head.appendChild(el('th', null, h));
    table.appendChild(head);
    for (const c of clips) {
      const tr = el('tr', c.status);
      tr.dataset.stem = c.stem;
      tr.appendChild(el('td', null, c.label || c.stem));
      const st = el('td'); st.appendChild(el('span', 'badge ' + c.status, c.status)); tr.appendChild(st);
      const itemInfo = (i) => ctx.items[i] || (ctx.extraItems || {})[i];
      tr.appendChild(el('td', 'small', (c.items || []).map(i => (itemInfo(i) && itemInfo(i).label) || i).join(', ') || '—'));
      tr.appendChild(el('td', 'small mono', ['json', 'landmarks', 'video'].filter(k => c[k]).join(' ') || '—'));
      const trim = c.trim ? (c.trim.trimmed ? `trimmed ${c.trim.start_s}–${c.trim.end_s} s` : '') + (c.trim.flag ? (c.trim.trimmed ? '; ' : '') + '⚠ ' + c.trim.flag : '') : '';
      const note = [c.override ? 'reassigned: ' + c.override : '', trim, c.reason || (c.status === 'ready' ? 'click to open' : '')].filter(Boolean).join(' · ');
      tr.appendChild(el('td', 'small muted', note));
      const trial = ctx.byStem(c.stem);
      if (trial) tr.addEventListener('click', () => openTrial(trial.index));
      table.appendChild(tr);
    }
  }

  function renderStatus(trial, playback, scope) {
    const data = trial.data, q = data.quality, meta = data.meta, H = trial.H;
    const checks = clear($('#checks'));
    const brief = clear($('#status-brief'));
    $('#clip-status-title').textContent = 'Selected clip: ' + (trial.clip.label || trial.stem);
    const problems = (trial.checks || []).filter(c => c.level === 'warn' || c.level === 'fail');
    if (!problems.length) {
      brief.appendChild(el('span', 'badge pass', '✓ all checks passed'));
      brief.appendChild(el('span', 'muted', `${q.n_valid}/${q.n_frames} frames · ${meta.sampling.fps} fps`));
    } else {
      for (const c of problems) {
        const b = el('span', 'badge ' + c.level, `${icons[c.level]} ${c.title}`);
        b.title = c.message;
        brief.appendChild(b);
      }
      brief.appendChild(el('span', 'muted', `${problems.length} of ${trial.checks.length} checks need attention · expand for details`));
    }
    if (problems.some(c => c.level === 'fail')) $('#status-details').open = true;
    for (const c of (trial.checks || [])) {
      const li = el('li');
      li.appendChild(el('span', 'badge ' + c.level, icons[c.level] + ' ' + c.level));
      const body = el('div');
      body.appendChild(el('div', 'title', c.title));
      body.appendChild(el('div', 'msg', c.message));
      li.appendChild(body);
      checks.appendChild(li);
    }
    const kv = (table, rows) => {
      clear(table);
      for (const [k, v] of rows) {
        if (v === undefined || v === null) continue;
        const tr = el('tr'); tr.appendChild(el('td', null, k)); tr.appendChild(el('td', null, String(v))); table.appendChild(tr);
      }
    };
    const vid = trial.video || {}, sizes = trial.sizes || {}, src = meta.source || {};
    kv($('#meta-table'), [
      ['Clip', trial.clip.label || trial.stem],
      ['Input', [src.json, src.landmarks].filter(Boolean).join(', ')],
      ['Pose frames / valid', `${q.n_frames} / ${q.n_valid} (${q.coverage_pct} %)`],
      ['Pose frame rate', `${meta.sampling.fps} fps (${meta.sampling.timestamps_source})`],
      ['Pose duration', `${meta.sampling.duration_s} s`],
      ['Video', vid.available ? `${vid.width}×${vid.height}, ${fmt(vid.fps, 2)} fps, ${vid.n_frames} frames, ${fmt(vid.duration_s, 3)} s, ${vid.codec}${vid.transcoded ? ` → transcoded ${vid.transcoded.height}p` : ''}` : (trial.inputs && trial.inputs.video ? 'metadata unavailable' : 'not embedded')],
      ['IK solver', [`kanji ${meta.kanji.version}`, src.mira_version && `mira ${src.mira_version}`, src.task_version && `task ${src.task_version}`].filter(Boolean).join(', ')],
      ['Coordinate frame', `${meta.coordinate_frame.axes}; up = ${meta.coordinate_frame.up_axis}`],
      ['Generated', `${meta.generated_at} (${meta.tool.name} ${meta.tool.version})`],
      ['Embedded sizes', sizes.json !== undefined ? `video ${humanBytes(sizes.video)}, data ${humanBytes(sizes.json)}` : null],
    ]);
    const r = q.ik_residual_m || {};
    const jumps = H.bboxJumps();
    kv($('#quality-table'), [
      ['Invalid frames', `${q.n_invalid} (leading ${q.leading_invalid_frames}, trailing ${q.trailing_invalid_frames})`],
      ['Gaps', q.gaps.map(g => `${g.start}–${g.end} (${g.length})`).join(', ') || 'none'],
      ['IK failed frames', q.ik_failed_frames.join(', ') || 'none'],
      ['Bbox at image edge', q.out_of_frame.bbox_edge_frames.length ? q.out_of_frame.bbox_edge_frames.join(', ') : 'none'],
      ['Bbox jumps (person switch?)', jumps.length ? jumps.join(', ') : 'none'],
      ['2-D keypoints outside image', q.out_of_frame.keypoints_2d_outside_frames.length || 0],
      ['IK residual mean / p95 / max', `${fmt(r.trial_mean * 100, 1)} / ${fmt(r.trial_p95 * 100, 1)} / ${fmt(r.trial_max * 100, 1)} cm`],
      ['Shoulder singular frames (R / L)', `${q.shoulder_singular_counts.right} / ${q.shoulder_singular_counts.left}`],
      ['Angles unobserved (frames)', Object.entries(q.isb_null_counts).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none'],
      ['Timing', `${q.timing.fps_estimated} fps est., dt ${fmt(q.timing.dt_mean_s * 1000, 2)} ± ${fmt(q.timing.dt_std_s * 1000, 2)} ms, outliers ${q.timing.n_dt_outliers}`],
      ['Solver warnings', q.kanji_warnings && q.kanji_warnings.total],
      ['Runtime', `${q.runtime.total_ms} ms total` + (q.runtime.solve_ms_mean != null ? `, ${q.runtime.solve_ms_mean} ms/frame` : '')],
    ]);
    const bl = q.bone_lengths;
    kv($('#bones-table'), Object.entries(bl.final_m).map(([k, v]) => [
      `Bone ${k}`, `${fmt(v, 3)} m` + (bl.convergence.std_last_window_m[k] != null ? ` (std last ${bl.convergence.window_frames}: ${fmt(bl.convergence.std_last_window_m[k] * 1000, 1)} mm)` : ''),
    ]));
    $('#quality-json').textContent = JSON.stringify({ quality: q, video: trial.video }, null, 1);

    // timeline strip
    const tl = $('#timeline');
    const edge = new Set(q.out_of_frame.bbox_edge_frames), failed = new Set(q.ik_failed_frames), jumpSet = new Set(jumps);
    const draw = (frame) => {
      const dpr = window.devicePixelRatio || 1;
      tl.width = tl.clientWidth * dpr; tl.height = 28 * dpr;
      const c2 = tl.getContext('2d'), w = tl.width / H.N;
      for (let i = 0; i < H.N; i++) {
        c2.fillStyle = !H.valid[i] ? css('--status-critical') : failed.has(i) ? css('--status-serious') : jumpSet.has(i) ? css('--status-info') : edge.has(i) ? css('--status-warning') : css('--tl-valid');
        c2.fillRect(i * w, 0, Math.max(1, w), tl.height);
      }
      c2.fillStyle = css('--cursor');
      c2.fillRect(frame * w, 0, Math.max(2, w), tl.height);
    };
    scope.on(tl, 'click', (e) => {
      const r = tl.getBoundingClientRect();
      playback.seekFrame(Math.floor((e.clientX - r.left) / r.width * H.N));
    });
    scope.observe(tl, () => draw(playback.frame));
    scope.on(document, 'theme-changed', () => draw(playback.frame));
    playback.subscribe((t, f) => draw(f));
    draw(0);
  }

  // ---------------------------------------------------------------------------
  // Results section (per selected trial)
  // ---------------------------------------------------------------------------
  function renderResults(trial, metrics, playback, scope) {
    const H = trial.H;
    $('#results-clip').textContent = '— ' + (trial.clip.label || trial.stem);
    const panels = clear($('#panels')), stripsEl = clear($('#strips'));
    const views = [];
    for (const s of (metrics.strips || [])) {
      try { views.push(new StripPanel(stripsEl, s, H, playback, scope)); } catch (e) { reportError(`strip ${s.id}: ${e.message}`); }
    }
    const groups = new Map();
    for (const p of metrics.panels) {
      const g = p.group || 'Metrics';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(p);
    }
    for (const [g, list] of groups) {
      panels.appendChild(el('h3', 'group-title', g));
      for (const p of list) {
        try {
          views.push(p.kind === 'trajectory' ? new TrajectoryPanel(panels, p, H, playback, scope) : new LinePanel(panels, p, H, playback, scope));
        } catch (e) { reportError(`panel ${p.id}: ${e.message}`); }
      }
    }
    if (metrics.error) panels.appendChild(el('div', 'muted', 'Metrics failed for this clip: ' + metrics.error));
    playback.subscribe((t, f) => { for (const v of views) v.setTime(t, f); });

    const table = clear($('#summary'));
    const head = el('tr');
    head.appendChild(el('th', null, 'Metric'));
    const thR = el('th', 'num'); const swR = el('i', 'sw'); swR.style.background = 'var(--series-right)'; thR.appendChild(swR); thR.appendChild(document.createTextNode('Right'));
    const thL = el('th', 'num'); const swL = el('i', 'sw'); swL.style.background = 'var(--series-left)'; thL.appendChild(swL); thL.appendChild(document.createTextNode('Left'));
    head.appendChild(thR); head.appendChild(thL);
    head.appendChild(el('th', null, 'Unit'));
    table.appendChild(head);
    const rows = new Map();
    for (const s of metrics.summary) {
      if (!rows.has(s.label)) rows.set(s.label, { label: s.label, unit: s.unit, right: null, left: null, value: null });
      const row = rows.get(s.label);
      if (s.side === 'right') row.right = s; else if (s.side === 'left') row.left = s; else row.value = s;
    }
    const cell = (s) => {
      let text = '';
      if (s) {
        const num = fmt(s.value, s.digits !== undefined ? s.digits : 2);
        text = s.text ? (Number.isNaN(s.value) || s.value === undefined ? s.text : `${s.text} (${num})`) : num;
      }
      const td = el('td', 'num', text);
      if (s && s.frame !== undefined && s.frame >= 0) {
        td.classList.add('seek');
        td.title = `frame ${s.frame} · ${H.time[s.frame].toFixed(3)} s — click to seek`;
        td.addEventListener('click', () => { playback.pause(); playback.seekFrame(s.frame); });
      }
      return td;
    };
    for (const row of rows.values()) {
      const tr = el('tr');
      tr.appendChild(el('td', null, row.label));
      if (row.value && !row.right && !row.left) {
        const td = cell(row.value); td.colSpan = 2; td.classList.add('span'); tr.appendChild(td);
      } else {
        tr.appendChild(cell(row.right)); tr.appendChild(cell(row.left));
      }
      tr.appendChild(el('td', null, row.unit || ''));
      table.appendChild(tr);
    }
    const ev = clear($('#events'));
    if (metrics.events.length) ev.appendChild(el('span', 'muted small', 'Events: '));
    for (const e of metrics.events) {
      const chip = el('span', 'event-chip', `${e.name} · f${e.frame} · ${e.time_s.toFixed(2)} s`);
      chip.addEventListener('click', () => { playback.pause(); playback.seekFrame(e.frame); });
      ev.appendChild(chip);
    }
  }

  // ---------------------------------------------------------------------------
  // Constant score section (whole subject)
  // ---------------------------------------------------------------------------
  function renderScore(ctx, score, openTrial) {
    const card = $('#score');
    if (!score || !score.available) { card.hidden = true; $('#jump-score').hidden = true; return; }
    card.hidden = false;
    const totals = clear($('#score-totals'));
    for (const role of score.roles) {
      const t = score.totals[role] || { points: NaN, max: 40, missingItems: 0, missingMax: 0 };
      const box = el('div', 'total');
      box.appendChild(el('div', 'role', role + ' side'));
      const big = el('div', 'big', String(Number.isNaN(t.points) ? '—' : t.points));
      const small = el('small', null, t.missingItems ? ` / ${t.scoredMax} scored (${t.missingMax} pts not available)` : ` / ${t.max}`);
      big.appendChild(small);
      box.appendChild(big);
      const arm = score.arms[role];
      box.appendChild(el('div', 'arm', arm && arm.sides.length ? `${arm.sides.join(' / ')} arm` + (arm.consistent ? '' : ' — inconsistent') : 'arm not determined'));
      totals.appendChild(box);
    }
    const flags = clear($('#score-flags'));
    for (const f of score.flags) flags.appendChild(el('li', null, '⚠ ' + f));

    const table = clear($('#score-table'));
    const head = el('tr');
    head.appendChild(el('th', null, 'Component / item'));
    for (const role of score.roles) head.appendChild(el('th', 'role', role));
    table.appendChild(head);
    const cell = (item) => {
      const td = el('td', 'cell');
      if (!item || item.status === 'not_available') {
        td.classList.add('na');
        td.appendChild(el('span', 'pts-big', 'n/a'));
        td.appendChild(el('span', 'cell-text', item && item.reason ? item.reason : 'not available'));
        return td;
      }
      if (!item.extra) {
        const pts = el('span', 'pts-big', String(item.points));
        pts.appendChild(el('small', null, ` / ${item.max}`));
        td.appendChild(pts);
      }
      td.appendChild(el('span', 'cell-text', item.text));
      for (const f of item.flags) td.appendChild(el('span', 'cell-flag', '⚠ ' + f));
      for (const n of (item.notes || [])) td.appendChild(el('span', 'cell-note', 'ⓘ ' + n));
      if (item.trial !== null && item.trial !== undefined) {
        td.classList.add('seek');
        td.title = 'open the clip at this moment';
        td.addEventListener('click', () => openTrial(item.trial, item.frame));
      }
      return td;
    };
    for (const comp of score.components) {
      const tr = el('tr', 'component');
      tr.appendChild(el('td', null, comp.name));
      for (const role of score.roles) {
        const b = comp.byRole[role];
        const txt = b.missing === comp.items ? 'n/a' : `${b.points} / ${b.scoredMax}` + (b.missing ? ` (${b.missing} item${b.missing > 1 ? 's' : ''} n/a)` : '');
        tr.appendChild(el('td', 'pts', txt));
      }
      table.appendChild(tr);
      const itemsOf = (role) => comp.byRole[role].items;
      const n = itemsOf(score.roles[0]).length;
      if (n <= 1) {
        // single-item component: the item cell carries the detail
        const tr2 = el('tr');
        tr2.appendChild(el('td', 'item-label', 'measurement'));
        for (const role of score.roles) tr2.appendChild(cell(itemsOf(role)[0]));
        table.appendChild(tr2);
      } else {
        for (let i = 0; i < n; i++) {
          const tr2 = el('tr');
          tr2.appendChild(el('td', 'item-label', itemsOf(score.roles[0])[i].label));
          for (const role of score.roles) tr2.appendChild(cell(itemsOf(role)[i]));
          table.appendChild(tr2);
        }
      }
    }
    // measured alongside, never part of the 40 points
    const extras = score.extras || [];
    const extraIds = Array.from(new Set(extras.map(i => i.id)));
    if (extraIds.length) {
      const tr = el('tr', 'component extra');
      tr.appendChild(el('td', null, 'Extra · not part of the Constant score'));
      for (let k = 0; k < score.roles.length; k++) tr.appendChild(el('td', 'pts', ''));
      table.appendChild(tr);
      for (const id of extraIds) {
        const tr2 = el('tr');
        const first = extras.find(i => i.id === id);
        tr2.appendChild(el('td', 'item-label', first.label));
        for (const role of score.roles) tr2.appendChild(cell(extras.find(i => i.id === id && i.role === role)));
        table.appendChild(tr2);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Trial view: video + 3D + status + results of one trial
  // ---------------------------------------------------------------------------
  class TrialView {
    constructor(trial, metrics) {
      this.trial = trial; this.metrics = metrics;
      this.H = trial.H;
      this.scope = new Scope();
      this.playback = new Playback(this.H);
      this.viewer = null; this.overlay = null; this.video = null;
    }
    async load(loadingText) {
      const trial = this.trial, H = this.H, playback = this.playback, scope = this.scope;
      renderStatus(trial, playback, scope);
      renderResults(trial, this.metrics, playback, scope);

      // video: a fresh element per trial so the old blob and decoder are released
      if (loadingText) loadingText.textContent = 'Decoding video…';
      const oldVideo = $('#video');
      const video = el('video'); video.id = 'video'; video.muted = true; video.playsInline = true; video.preload = 'auto';
      oldVideo.replaceWith(video);
      this.video = video;
      const vp = await payload('video-b64-' + trial.index);
      if (vp.buf && vp.buf.byteLength) {
        const blob = new Blob([vp.buf], { type: vp.mime || 'video/mp4' });
        const url = URL.createObjectURL(blob);
        video.src = url;
        scope.add(() => { video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url); });
        playback.attachVideo(video);
        this.overlay = new Kp2dOverlay($('#kp2d'), video, trial.data, scope);
        scope.on(video, 'loadedmetadata', () => this.overlay.resize());
        playback.subscribe((t, f) => this.overlay.draw(f));
        $('#no-video').hidden = true;
      } else {
        $('#no-video').hidden = false;
        video.hidden = true;
        $('#kp2d').getContext('2d').clearRect(0, 0, 1e4, 1e4);
      }

      // 3D: a fresh canvas per trial so the WebGL context of the previous one can be released
      if (loadingText) loadingText.textContent = 'Building 3D view…';
      const oldCanvas = $('#viewer');
      const canvas = el('canvas'); canvas.id = 'viewer';
      oldCanvas.replaceWith(canvas);
      this.viewer = new Viewer(canvas, trial.data, H, scope);
      const viewer = this.viewer;
      playback.subscribe((t, f) => viewer.setFrame(t, f));
      viewer.showSkeleton = $('#skel-toggle').checked;
      viewer.showRaw = $('#raw-toggle').checked;
      viewer.useWorldTranslation = $('#world-toggle').checked;
      $('#world-toggle').disabled = !viewer.rootT;
      $('#raw-toggle').disabled = !viewer.raw;
      $('#kp2d-toggle').disabled = !trial.data.frames.keypoints_2d;
      this.overlay && (this.overlay.enabled = $('#kp2d-toggle').checked);

      // transport readouts
      const scrub = $('#scrubber');
      scrub.max = String(H.N - 1);
      const timeLabel = $('#time-label'), frameStatus = $('#frame-status');
      const data = trial.data;
      playback.subscribe((t, f) => {
        if (document.activeElement !== scrub) scrub.value = String(f);
        timeLabel.textContent = `${t.toFixed(3)} s · f ${f}`;
        const ok = H.valid[f] && data.frames.ik_ok[f];
        frameStatus.textContent = !H.valid[f] ? 'no pose' : !data.frames.ik_ok[f] ? 'IK failed' : 'pose ok';
        frameStatus.className = 'pill' + (ok ? '' : ' bad');
      });
      const first = Array.from(H.valid).indexOf(1);
      playback.seekFrame(first >= 0 ? first : 0);
    }
    dispose() {
      this.playback.pause();
      this.scope.dispose();
    }
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function boot() {
    const loadingText = $('#loading-text');
    const doc = JSON.parse($('#dataset').textContent);
    if (!doc.trials) throw new Error('embedded document has no trials (old single-trial format?)');
    const ctx = makeContext(doc);
    if (!ctx.trials.length) throw new Error('embedded document holds no trial');
    const rep = doc.report || {};
    document.title = rep.title || document.title;
    $('#title').textContent = rep.title || document.title;

    $('#theme-toggle').addEventListener('click', () => setTheme(effectiveTheme() === 'dark' ? 'light' : 'dark'));

    loadingText.textContent = 'Computing metrics…';
    const metrics = computeMetrics(ctx);

    let current = null;
    const select = $('#trial-select');
    for (const t of ctx.trials) {
      const o = el('option', null, t.clip.label || t.stem);
      o.value = String(t.index);
      select.appendChild(o);
    }
    const trialBar = $('.trial-bar');
    if (ctx.trials.length === 1) trialBar.hidden = true;

    let loading = Promise.resolve();
    async function openTrial(index, frame) {
      const trial = ctx.trials.find(t => t.index === index);
      if (!trial) return;
      await loading;
      if (current && current.trial.index === index) {
        if (frame !== undefined && frame >= 0) { current.playback.pause(); current.playback.seekFrame(frame); }
        $('#playback').scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      loading = (async () => {
        if (current) current.dispose();
        current = new TrialView(trial, metrics.trials[index] || { panels: [], summary: [], events: [], strips: [] });
        select.value = String(index);
        $('#trial-status').textContent = trial.worstLevel === 'pass' ? 'checks ok' : `checks: ${trial.worstLevel}`;
        $('#trial-status').className = 'pill' + (trial.worstLevel === 'fail' || trial.worstLevel === 'warn' ? ' bad' : '');
        document.querySelectorAll('#manifest tr').forEach(tr => tr.classList.toggle('current', tr.dataset.stem === trial.stem));
        await current.load(document.body.dataset.status === 'ready' ? null : loadingText);
        if (frame !== undefined && frame >= 0) { current.playback.pause(); current.playback.seekFrame(frame); }
        window.__kinviz.current = current;
      })();
      await loading;
      if (frame !== undefined) $('#playback').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    renderScore(ctx, metrics.score, openTrial);
    renderManifest(ctx, openTrial);
    const nReady = ctx.trials.length, nClips = (ctx.clips || []).length;
    $('#subtitle').textContent = (rep.subject ? `subject ${rep.subject} · ` : '') + `${nReady} clip${nReady === 1 ? '' : 's'} embedded` + (nClips > nReady ? ` of ${nClips} recorded` : '') + ` · generated ${rep.generated_at || ''}`;
    const meta0 = ctx.trials[0].data.meta;
    $('#footer').textContent = `kinviz-report ${rep.tool ? rep.tool.version : ''} · kanji ${meta0.kanji.version} · ${(rep.vendor || []).join(' · ')} · schema ${ctx.trials[0].data.schema_version}`;

    // global controls act on the current trial
    const cur = () => current;
    select.addEventListener('change', () => openTrial(+select.value));
    const stepTrial = (d) => { const i = ctx.trials.findIndex(t => current && t.index === current.trial.index); const n = ctx.trials.length; openTrial(ctx.trials[((i + d) % n + n) % n].index); };
    $('#trial-prev').addEventListener('click', () => stepTrial(-1));
    $('#trial-next').addEventListener('click', () => stepTrial(1));
    document.querySelectorAll('[data-cam]').forEach(b => b.addEventListener('click', () => cur() && cur().viewer.setCamera(b.dataset.cam)));
    const refresh = () => { const c = cur(); if (c && c.viewer) c.viewer.setFrame(c.playback.t, c.playback.frame); };
    $('#skel-toggle').addEventListener('change', (e) => { const c = cur(); if (c && c.viewer) { c.viewer.showSkeleton = e.target.checked; refresh(); } });
    $('#raw-toggle').addEventListener('change', (e) => { const c = cur(); if (c && c.viewer) { c.viewer.showRaw = e.target.checked; refresh(); } });
    $('#world-toggle').addEventListener('change', (e) => { const c = cur(); if (c && c.viewer) { c.viewer.useWorldTranslation = e.target.checked; refresh(); } });
    $('#kp2d-toggle').addEventListener('change', (e) => { const c = cur(); if (c && c.overlay) { c.overlay.enabled = e.target.checked; c.overlay.draw(c.playback.frame); } });
    const scrub = $('#scrubber');
    scrub.addEventListener('input', () => { const c = cur(); if (c) { c.playback.pause(); c.playback.seekFrame(+scrub.value); } });
    const playBtn = $('#play');
    playBtn.addEventListener('click', () => cur() && cur().playback.toggle());
    document.addEventListener('playback-state', () => { playBtn.textContent = cur() && cur().playback.playing ? '❚❚' : '▶'; });
    $('#step-back').addEventListener('click', () => cur() && cur().playback.step(-1));
    $('#step-fwd').addEventListener('click', () => cur() && cur().playback.step(1));
    const speed = $('#speed');
    speed.addEventListener('change', (e) => cur() && cur().playback.setRate(+e.target.value));
    $('#loop-toggle').addEventListener('change', (e) => { if (cur()) cur().playback.loop = e.target.checked; });
    document.addEventListener('keydown', (e) => {
      if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
      const c = cur(); if (!c) return;
      const pb = c.playback, big = e.shiftKey ? 10 : 1;
      switch (e.key) {
        case ' ': e.preventDefault(); pb.toggle(); break;
        case 'ArrowLeft': e.preventDefault(); pb.step(-big); break;
        case 'ArrowRight': e.preventDefault(); pb.step(big); break;
        case 'Home': pb.pause(); pb.seekFrame(0); break;
        case 'End': pb.pause(); pb.seekFrame(c.H.N - 1); break;
        case '[': speed.selectedIndex = Math.max(0, speed.selectedIndex - 1); pb.setRate(+speed.value); break;
        case ']': speed.selectedIndex = Math.min(speed.options.length - 1, speed.selectedIndex + 1); pb.setRate(+speed.value); break;
        case 'l': case 'L': $('#loop-toggle').click(); break;
        case 's': case 'S': $('#skel-toggle').click(); break;
        case 'r': case 'R': $('#raw-toggle').click(); break;
        case 'k': case 'K': $('#kp2d-toggle').click(); break;
        case 'w': case 'W': $('#world-toggle').click(); break;
        case 'n': case 'N': stepTrial(1); break;
        case 'p': case 'P': stepTrial(-1); break;
        case '1': c.viewer && c.viewer.setCamera('frontal'); break;
        case '2': c.viewer && c.viewer.setCamera('sagittal'); break;
        case '3': c.viewer && c.viewer.setCamera('top'); break;
        default: return;
      }
    });

    window.__kinviz = { doc, ctx, metrics, openTrial, current: null, get playback() { return current && current.playback; }, get viewer() { return current && current.viewer; } };
    // start with the first scored trial of the first role (affected / right), else the first trial
    const firstItem = metrics.score.available ? metrics.score.items.find(i => i.role === metrics.score.roles[0] && i.trial !== null) : null;
    await openTrial(firstItem ? firstItem.trial : ctx.trials[0].index);
    document.body.dataset.status = 'ready';
  }

  boot().catch((e) => reportError('Boot failed: ' + (e && e.stack || e)));
})();
