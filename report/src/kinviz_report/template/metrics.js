/* metrics.js — THE OUTPUT LAYER: the range-of-motion component of the
 * Constant-Murley shoulder score (40 points) computed from the ISB angles and
 * 3-D landmarks of an Akina Labs export. app.js renders whatever this returns.
 *
 * Contract:
 *   computeMetrics(ctx) -> {
 *     trials: { [trialIndex]: { panels: Panel[], summary: Summary[], events: Event[], strips: Strip[] } },
 *     score:  { available, roles, items: Item[], components: Component[], totals: {[role]: Total}, arms, flags, extras: Item[] }
 *   }
 *   Panel   = { id, title, unit, group?, description?, yRange?, series: [{ name, values: Float64Array(N), side?, digits?, dashed? }], events? }
 *   Strip   = { id, title, labels: string[N], palette: {label: cssVar}, names: {label: text}, description? }
 *   Summary = { label, value, unit?, side?, frame?, digits?, text? }
 *   Event   = { name, frame, time_s, side? }
 *   Item    = { id, label, component, role, max, points, value, unit, text, status: 'ok'|'warn'|'not_available',
 *               reason, flags: string[] (affect status), notes: string[] (informational), trial: index|null, side, frame, runs }
 *
 * Roles are Affected / Contralateral (August 2026 recorder) or Right / Left (shoulder-exam
 * recorder, which names the side in the file name: that arm is scored, the detection only checks it).
 * `extras` are measured alongside but never counted in the 40 points (external rotation at 0° abduction).
 *
 * All thresholds live in T below so they can be calibrated in one place.
 * ctx comes from helpers.makeContext(document); see helpers.js for H.
 */
(function (root) {
  'use strict';

  const T = {
    medianWin: 5,             // frames, spike rejection before any peak/threshold
    holdS: 0.3,               // an elevation peak must be held this long
    poseHoldS: 0.5,           // a rotation pose must be held this long
    minElevationDeg: 45,      // an elevation / external-rotation clip whose arms never exceed this is flagged (severe restriction or tracking failure) and scored as measured
    trackingHeightRatio: 0.7, // bbox height below this fraction of the subject's median: another object was tracked
    armRatio: 1.5,            // tested-arm detection: dominant side must exceed the other by this factor (angles)
    armHandGapM: 0.15,        // tested-arm detection for hand height: dominant hand at least this much higher (m)
    elevationBands: [[30, 0], [60, 2], [90, 4], [120, 6], [150, 8], [180, 10]],   // upper bound (deg, rounded) -> points
    planeTolDeg: 45,          // plane of elevation must be within this of 90 (flexion) / 0 (abduction)
    planeMidRange: [60, 120], // deg humerothoracic elevation over which the plane of elevation is judged
    elbowStraightDeg: 40,     // elbow flexion above this at the peak: arm not straight
    trunkBendDeg: 15,         // thorax lateral bend above this at the peak: trunk compensation
    cameraTiltDeg: 10,        // trunk tilt in the image during the neutral start above this: camera or posture tilted
    agreeDeg: 15,             // 2-D vs humerothoracic peak disagreement worth mentioning
    er: {
      nearDist: 0.36,         // m, palm centre to head centre
      aboveHead: -0.03,       // m, palm may be at most this far below the head centre
      lateralTol: 0.16,       // m, palm within this of the head midline
      onHeadTheta: -30,       // deg, palm angle around the head (0 = straight above, negative = behind): >= is on top
      behindTheta: -40,       // deg, <= is behind the head
      elbowForwardAz: 50,     // deg, elbow azimuth (0 = lateral, 90 = forward): > is forward
      elbowBackAz: 40,        // deg, < is back/lateral
      fullElevDeg: 140,       // deg, humerus vs gravity for "full elevation" (with the palm ≥ nearDist from the head)
      neckFlexDeg: 20,        // deg, head should look straight ahead during the poses
    },
    ir: {
      elbowBehind: -0.05,     // m, elbow posterior of the trunk plane
      palmLateral: 0.12,      // m, palm within this of the midline
      palmAnterior: 0.03,     // m, palm not in front of the trunk plane
      // trunk fraction of the highest fingertip (hip-centre level 0, shoulder-centre level 1) -> Constant level
      bands: [[0.68, 'T7 (interscapular)', 10], [0.44, 'T12', 8], [0.24, 'L3 (waist)', 6], [0.08, 'lumbosacral junction', 4], [-Infinity, 'buttock', 2]],
    },
    er0: {                    // external rotation at 0° abduction (elbow at the trunk, forearm as the pointer); not scored
      minElbowDeg: 20,        // deg, elbow flexion below this: the forearm no longer points (rotation undefined)
      minPointerDeg: 10,      // deg, forearm within this of the humerus axis: rotation undefined
      maxAbductionDeg: 45,    // deg, humerothoracic elevation above this: the arm has left the trunk, not the test posture
      smoothS: 0.2,           // s, moving-average window applied after the median filter
      holdS: 0.3,             // s, a rotation peak must be held this long
      peakProminenceDeg: 20,  // deg, cycle peaks / troughs must stand out this much
      peakGapS: 1.0,          // s, minimum spacing of cycle peaks
      abductionTolDeg: 30,    // deg, humerothoracic elevation above this at the ER peak: not a 0°-abduction test any more
    },
  };

  const ITEM_ORDER = ['elevation_forward', 'elevation_lateral', 'er_neck_back', 'er_neck_front', 'er_vertex_back', 'er_vertex_front', 'er_full_elevation', 'internal_rotation'];
  const ITEM_INFO = {
    elevation_forward: { label: 'Forward elevation', component: 'Forward elevation', max: 10 },
    elevation_lateral: { label: 'Lateral elevation', component: 'Lateral elevation', max: 10 },
    er_neck_back: { label: 'Hand behind head, elbow back', component: 'External rotation', max: 2, pose: 'neck_back' },
    er_neck_front: { label: 'Hand behind head, elbow forward', component: 'External rotation', max: 2, pose: 'neck_front' },
    er_vertex_back: { label: 'Hand on top of head, elbow back', component: 'External rotation', max: 2, pose: 'vertex_back' },
    er_vertex_front: { label: 'Hand on top of head, elbow forward', component: 'External rotation', max: 2, pose: 'vertex_front' },
    er_full_elevation: { label: 'Full elevation', component: 'External rotation', max: 2, pose: 'full_elevation' },
    internal_rotation: { label: 'Internal rotation', component: 'Internal rotation', max: 10 },
  };
  const COMPONENTS = ['Forward elevation', 'Lateral elevation', 'External rotation', 'Internal rotation'];
  const SIDE_ROLES = { Right: 'right', Left: 'left' };   // roles that name the tested arm
  const EXTRA_ORDER = ['er0_rotation'];
  const EXTRA_INFO = { er0_rotation: { label: 'External rotation at 0° abduction', component: 'Extra (not scored)', max: 0 } };
  const POSE_NAMES = {
    neck_back: 'hand behind head · elbow back', neck_front: 'hand behind head · elbow forward',
    vertex_back: 'hand on head · elbow back', vertex_front: 'hand on head · elbow forward',
    full_elevation: 'full elevation', uncertain: 'uncertain', none: 'no pose', gap: 'no data',
  };
  const POSE_PALETTE = {
    neck_back: '--series-1', neck_front: '--series-2', vertex_back: '--series-3', vertex_front: '--series-4',
    full_elevation: '--status-good', uncertain: '--status-warning', none: '--tl-valid', gap: '--status-critical',
  };

  const deg = (rad) => rad * 180 / Math.PI;
  const wrap180 = (d) => ((d + 180) % 360 + 360) % 360 - 180;
  const r1 = (v) => Math.round(v * 10) / 10;

  function elevationPoints(value) {
    if (isNaN(value)) return NaN;
    const d = Math.round(value);
    for (const [hi, pts] of T.elevationBands) if (d <= hi) return pts;
    return 10;
  }
  function elevationBand(value) {
    if (isNaN(value)) return '—';
    const d = Math.round(value);
    let lo = 0;
    for (const [hi] of T.elevationBands) { if (d <= hi) return `${lo}–${hi}°`; lo = hi + 1; }
    return '151–180°';
  }

  /**
   * Which arm is being tested: the side with the larger sustained (p95) signal. `force` overrides
   * the choice (taken from the other clips of the same role when this clip is ambiguous).
   */
  function detectArm(H, usable, kind, force, fromName) {
    // Side view: the arm of interest always faces the camera, so take the nearer shoulder
    // (+Z is away from the camera) and disregard the rear arm, whose depth is unreliable.
    if (H.cameraView(usable).view === 'sagittal' && (!force || fromName)) {
      const zr = H.median(H.maskNaN(H.joint('right_shoulder').z, usable)), zl = H.median(H.maskNaN(H.joint('left_shoulder').z, usable));
      if (!isNaN(zr) && !isNaN(zl)) {
        const near = zr < zl ? 'right' : 'left';
        const side = fromName ? force : near, other = side === 'right' ? 'left' : 'right';
        const score = { right: H.percentile(H.maskNaN(H.angle('right_shoulder_elevation'), usable), 0.95), left: H.percentile(H.maskNaN(H.angle('left_shoulder_elevation'), usable), 0.95) };
        return { side, other, detected: near, ratio: NaN, score, confident: true, forced: !!fromName, fromName: !!fromName, ownConfidence: true, byProximity: !fromName || near === side, depthGapM: Math.abs(zr - zl), mismatch: !!fromName && near !== side ? `side view: the ${near} arm faces the camera but the file name says ${side} — the ${side} arm is scored; check the recording` : null };
      }
    }
    const score = {};
    for (const side of ['right', 'left']) {
      let x;
      if (kind === 'hand') {
        const hand = H.hand(side);
        x = hand ? H.trunkFrame(side).u(hand.palm) : H.trunkFrame(side).u(H.joint(side + '_wrist'));
      } else {
        x = H.angle(side + '_shoulder_elevation');
      }
      score[side] = H.percentile(H.maskNaN(x, usable), 0.95);
    }
    const detected = score.right >= score.left ? 'right' : 'left';
    const side = force || detected;
    const other = side === 'right' ? 'left' : 'right';
    const ratio = Math.abs(score[other]) > 1e-9 ? score[side] / score[other] : Infinity;
    // hand heights are signed trunk coordinates (a hanging hand is below the hips), so use the gap
    const ownConfidence = isNaN(score[other]) || (kind === 'hand' ? score[detected] - score[detected === 'right' ? 'left' : 'right'] >= T.armHandGapM : Math.max(score.right, score.left) / Math.min(score.right, score.left) >= T.armRatio);
    const mismatch = fromName && ownConfidence && detected !== side ? `the ${detected} arm moves more than the ${side} arm named in the file (p95 ${kind === 'hand' ? 'hand height' : 'elevation'} right ${r1(score.right)} / left ${r1(score.left)}) — the ${side} arm is scored; check the recording` : null;
    return { side, other, detected, ratio, score, confident: !!force || ownConfidence, forced: !!force, fromName: !!fromName, ownConfidence, mismatch };
  }

  /** Notes/flags every analysis adds about how its arm was chosen. */
  function armRemarks(trial, arm, flags, notes, uncertainText) {
    if (arm.mismatch) flags.push(arm.mismatch);
    if (!arm.confident) flags.push(uncertainText);
    if (arm.forced && !arm.fromName) notes.push(`arm taken from the other ${trial.clip.role || ''} clips: this clip alone is ambiguous`);
  }

  /** Clip-level sanity: did the tracker follow a person of plausible size? (Makes the item not available.) */
  function trackingProblem(trial) {
    if (trial.tracking && trial.tracking.ratio < T.trackingHeightRatio) {
      return `tracked person is ${Math.round(trial.tracking.ratio * 100)} % of the subject's usual height in the image — the tracker followed someone else (e.g. the therapist at the frame edge) and kept that position`;
    }
    return null;
  }

  /**
   * Flag (not a failure) for an elevation / external-rotation clip in which no arm gets above
   * T.minElevationDeg: a patient with a severely restricted shoulder looks exactly like a tracking
   * failure here, so the item is scored as measured (usually 0) and the clip is marked for review.
   */
  function lowElevationFlag(trial) {
    const H = trial.H, usable = H.usable();
    const peak = Math.max(H.percentile(H.maskNaN(H.angle('right_shoulder_elevation'), usable), 0.95), H.percentile(H.maskNaN(H.angle('left_shoulder_elevation'), usable), 0.95));
    if (peak >= T.minElevationDeg) return null;
    return `no arm rises above ${T.minElevationDeg}° in this clip (p95 ${isNaN(peak) ? '—' : peak.toFixed(0)}°) — scored as measured; check the video: severe restriction, or tracking failure / wrong clip`;
  }

  /** Trunk tilt in the image (deg from image-up) during the neutral start, from 2-D keypoints. */
  function startTrunkTilt2d(H, usable) {
    const ls = H.kp2d(H.KP2D.left_shoulder), rs = H.kp2d(H.KP2D.right_shoulder), lh = H.kp2d(H.KP2D.left_hip), rh = H.kp2d(H.KP2D.right_hip);
    if (!ls || !lh) return NaN;
    const vals = [];
    for (let i = 0; i < H.N && vals.length < 30; i++) {
      if (!usable[i]) continue;
      const du = (ls.u[i] + rs.u[i]) / 2 - (lh.u[i] + rh.u[i]) / 2, dv = (ls.v[i] + rs.v[i]) / 2 - (lh.v[i] + rh.v[i]) / 2;
      if (!isNaN(du) && !isNaN(dv)) vals.push(deg(Math.atan2(Math.abs(du), -dv)));
    }
    return H.median(vals);
  }

  // ---------------------------------------------------------------------------
  // Forward / lateral elevation (one clip = one item)
  // ---------------------------------------------------------------------------
  function analyzeElevation(trial, itemId, forceSide, fromName) {
    const H = trial.H, out = trial.out, usable = H.usable();
    const problem = trackingProblem(trial);
    if (problem) return { points: NaN, max: 10, status: 'not_available', reason: problem, flags: [], notes: [], value: NaN, text: '—', frame: -1, side: null, arm: null };
    const arm = detectArm(H, usable, 'elevation', forceSide, fromName), side = arm.side;
    const hold = Math.max(1, Math.round(T.holdS * H.fps));
    const ht = H.maskNaN(H.medianFilter(H.angle(side + '_shoulder_elevation'), T.medianWin), usable);
    // The in-image angle is a goniometer analogue only when the camera looks along the plane of
    // movement (from the side for forward elevation, from the front for lateral elevation) AND the
    // arm actually moves in that plane. The ISB plane of elevation is ill-conditioned near full
    // elevation, so it is judged where the humerus passes through the mid range.
    const expectedView = itemId === 'elevation_forward' ? 'sagittal' : 'frontal';
    const expectedPlane = itemId === 'elevation_forward' ? 90 : 0;
    const cam = H.cameraView(usable);
    const viewOk = cam.view === expectedView;
    const planeAll = H.angle(side + '_shoulder_plane_of_elevation');
    const mid = [];
    for (let i = 0; i < H.N; i++) if (usable[i] && ht[i] >= T.planeMidRange[0] && ht[i] <= T.planeMidRange[1] && !isNaN(planeAll[i])) mid.push(planeAll[i]);
    const plane = mid.length ? H.median(mid) : NaN;
    const planeOk = isNaN(plane) || Math.abs(wrap180(plane - expectedPlane)) <= T.planeTolDeg;
    const e2raw = viewOk && planeOk ? H.elevation2d(side + '_shoulder', side + '_elbow') : null;
    const e2 = e2raw ? H.maskNaN(H.medianFilter(e2raw, T.medianWin), usable) : null;
    const eg = H.maskNaN(H.medianFilter(H.elevationVsGravity(H.joint(side + '_shoulder'), H.joint(side + '_wrist')), T.medianWin), usable);
    const primary = e2 || eg;
    const primaryName = e2 ? 'humerus in the image (2-D)' : 'shoulder→wrist vs gravity (3-D)';
    const peak = H.heldMax(primary, hold), peakHt = H.heldMax(ht, hold);
    const flags = [];
    const low = lowElevationFlag(trial);
    if (low) flags.push(low);
    const f = peak.frame;
    const notes = [];
    let elbow = NaN, bend = NaN;
    if (!planeOk) flags.push(`plane of elevation ${r1(plane)}° through the mid range (expected ≈ ${expectedPlane}° ± ${T.planeTolDeg}) — scored on the 3-D fallback`);
    if (f >= 0) {
      // posture flags are judged over the frames at the peak (within 5° of it, at most ±1 s), not a single frame
      const win = (x) => {
        const vals = [];
        for (let i = Math.max(0, f - H.fps); i <= Math.min(H.N - 1, f + H.fps); i++) if (usable[i] && primary[i] >= peak.value - 5 && !isNaN(x[i])) vals.push(x[i]);
        return vals.length ? H.median(vals) : x[f];
      };
      elbow = win(H.angle(side + '_elbow_flexion'));
      bend = win(H.angle('thorax_lateral_bend'));
      if (!isNaN(elbow) && elbow > T.elbowStraightDeg) flags.push(`elbow flexed ${r1(elbow)}° at the peak`);
      if (!isNaN(bend) && Math.abs(bend) > T.trunkBendDeg) flags.push(`trunk lateral bend ${r1(bend)}° at the peak`);
      if (!isNaN(peakHt.value) && Math.abs(peak.value - peakHt.value) > T.agreeDeg) notes.push(`2-D angle exceeds the humerothoracic angle by ${r1(peak.value - peakHt.value)}° (expected: monocular reconstruction compresses extreme poses)`);
    }
    const tilt = startTrunkTilt2d(H, usable);
    if (!isNaN(tilt) && tilt > T.cameraTiltDeg) notes.push(`trunk tilted ${r1(tilt)}° in the image at the start (camera or posture)`);
    armRemarks(trial, arm, flags, notes, `tested arm uncertain (right/left p95 elevation ${r1(arm.score.right)}° / ${r1(arm.score.left)}°)`);
    if (arm.byProximity) notes.push(`side view: the ${side} arm faces the camera (${(arm.depthGapM * 100).toFixed(0)} cm nearer) and is scored; the rear arm is disregarded`);
    if (f < 0) flags.push('no elevation held for ' + T.holdS + ' s on usable frames');
    if (cam.view !== 'unknown' && !viewOk) flags.push(`recorded from a ${cam.view} view (shoulder/trunk ratio ${cam.ratio.toFixed(2)}); ${itemId === 'elevation_forward' ? 'forward' : 'lateral'} elevation should be filmed from the ${expectedView === 'sagittal' ? 'side' : 'front'} — scored on the 3-D fallback`);

    const title = (itemId === 'elevation_forward' ? 'Forward elevation' : 'Lateral elevation') + ` — ${side} arm`;
    const series = [{ name: primaryName + ' (scored)', values: primary, side, digits: 1 }, { name: 'humerothoracic (ISB)', values: ht, side: 'none', digits: 1, dashed: true }];
    const otherHt = H.maskNaN(H.medianFilter(H.angle(arm.other + '_shoulder_elevation'), T.medianWin), usable);
    series.push({ name: `${arm.other} arm humerothoracic`, values: otherHt, side: arm.other, digits: 1, dashed: true });
    const events = f >= 0 ? [H.toEvent('peak', f, side)] : [];
    out.panels.push({
      id: itemId, title, unit: 'deg', group: 'Constant score', yRange: [0, 180], events,
      description: `Scored on the ${primaryName}, held ≥ ${T.holdS} s (median-${T.medianWin} filtered). Bands: ≤30° 0 · ≤60° 2 · ≤90° 4 · ≤120° 6 · ≤150° 8 · >150° 10 points.`,
      series,
    });
    out.events.push(...events);
    const points = elevationPoints(peak.value);
    out.summary.push({ label: 'Elevation peak (scored)', value: peak.value, unit: 'deg', side, frame: f, digits: 1 });
    out.summary.push({ label: 'Humerothoracic peak (ISB)', value: peakHt.value, unit: 'deg', side, frame: peakHt.frame, digits: 1 });
    out.summary.push({ label: 'Plane of elevation at peak', value: plane, unit: 'deg', side, frame: f, digits: 1 });
    out.summary.push({ label: 'Elbow flexion at peak', value: elbow, unit: 'deg', side, frame: f, digits: 1 });
    out.summary.push({ label: 'Constant points', value: points, unit: 'pts', side, frame: f, digits: 0 });
    return {
      side, arm, value: peak.value, unit: 'deg', frame: f, points, max: 10, flags, notes,
      text: isNaN(peak.value) ? '—' : `${r1(peak.value)}° (${elevationBand(peak.value)})`,
      status: f < 0 ? 'not_available' : flags.length ? 'warn' : 'ok',
      reason: f < 0 ? 'no usable elevation peak' : '',
      secondary: { humerothoracic: peakHt.value, plane, elbow, trunkBend: bend, tilt2d: tilt, cameraView: cam.view },
    };
  }

  // ---------------------------------------------------------------------------
  // External rotation: one clip, five poses in sequence -> per-frame labels
  // ---------------------------------------------------------------------------
  function analyzeExternalRotation(trial, forceSide, fromName) {
    const H = trial.H, out = trial.out, usable = H.usable();
    const items = {};
    const fail = (reason, side, arm) => { for (const id of ITEM_ORDER) if (ITEM_INFO[id].pose) items[id] = { points: NaN, max: 2, status: 'not_available', reason, flags: [], notes: [], value: NaN, text: '—', frame: -1, side: side || null }; return { items, side: side || null, arm: arm || null }; };
    const problem = trackingProblem(trial);
    if (problem) return fail(problem);
    const arm = detectArm(H, usable, 'elevation', forceSide, fromName), side = arm.side;
    const hand = H.hand(side);
    if (!hand) return fail('hand landmarks missing in the export', side, arm);
    if (!H.hasInput('head_center')) return fail('head landmarks missing in the export', side, arm);
    const tf = H.trunkFrame(side);
    const hc = H.inputJoint('head_center');
    const pu = tf.u(hand.palm), pa = tf.a(hand.palm), pl = tf.l(hand.palm);
    const hu = tf.u(hc), ha = tf.a(hc), hl = tf.l(hc);
    const sh = H.joint(side + '_shoulder'), el = H.joint(side + '_elbow');
    const su = tf.a(sh), sl = tf.l(sh), eu = tf.a(el), ell = tf.l(el);
    const N = H.N;
    const theta = new Float64Array(N), az = new Float64Array(N), dist = H.distance(hand.palm, hc);
    for (let i = 0; i < N; i++) {
      theta[i] = deg(Math.atan2(pa[i] - ha[i], pu[i] - hu[i]));
      az[i] = deg(Math.atan2(eu[i] - su[i], ell[i] - sl[i]));
    }
    const elevG = H.medianFilter(H.elevationVsGravity(sh, el), T.medianWin);
    const elbow = H.medianFilter(H.angle(side + '_elbow_flexion'), T.medianWin);
    const neck = H.hasAngle('neck_flexion') ? H.angle('neck_flexion') : null;
    const E = T.er;
    let labels = new Array(N);
    for (let i = 0; i < N; i++) {
      if (!usable[i]) { labels[i] = 'gap'; continue; }
      // full elevation: humerus well up AND the hand clearly above the head (robust to a bent elbow)
      if (elevG[i] >= E.fullElevDeg && dist[i] >= E.nearDist) { labels[i] = 'full_elevation'; continue; }
      const near = dist[i] < E.nearDist && pu[i] >= hu[i] + E.aboveHead && Math.abs(pl[i] - hl[i]) < E.lateralTol;
      if (!near) { labels[i] = 'none'; continue; }
      const where = theta[i] >= E.onHeadTheta ? 'vertex' : theta[i] <= E.behindTheta ? 'neck' : null;
      const elbowPos = az[i] > E.elbowForwardAz ? 'front' : az[i] < E.elbowBackAz ? 'back' : null;
      labels[i] = where && elbowPos ? where + '_' + elbowPos : 'uncertain';
    }
    labels = H.modeFilter(labels, T.medianWin);
    const minRun = Math.max(1, Math.round(T.poseHoldS * H.fps));
    const runs = H.runs(labels, minRun, ['none', 'gap', 'uncertain']);
    const uncertainRuns = H.runs(labels, minRun, ['none', 'gap', 'full_elevation', 'neck_back', 'neck_front', 'vertex_back', 'vertex_front']);
    const flagsCommon = [], notesCommon = [];
    const low = lowElevationFlag(trial);
    if (low) flagsCommon.push(low);
    armRemarks(trial, arm, flagsCommon, notesCommon, `tested arm uncertain (right/left p95 elevation ${r1(arm.score.right)}° / ${r1(arm.score.left)}°)`);

    let total = 0;
    for (const id of ITEM_ORDER) {
      const pose = ITEM_INFO[id].pose;
      if (!pose) continue;
      const mine = runs.filter(r => r.label === pose).sort((a, b) => b.length - a.length);
      const best = mine[0] || null;
      const flags = flagsCommon.slice(), notes = notesCommon.slice();
      let frame = -1, text = 'not detected', value = NaN, unit = '';
      if (!best && pose !== 'full_elevation') {
        // surface held-but-ambiguous poses so a reviewer can decide; they are not scored
        const want = pose.split('_');   // [where, elbowPos]
        const near = uncertainRuns.filter(r => {
          const th = H.mean(theta.slice(r.start, r.end + 1)), a = H.mean(az.slice(r.start, r.end + 1));
          const whereOk = want[0] === 'vertex' ? th > E.behindTheta : th < E.onHeadTheta;
          const elbowOk = want[1] === 'front' ? a > E.elbowBackAz : a < E.elbowForwardAz;
          return whereOk && elbowOk;
        }).sort((a, b) => b.length - a.length);
        if (near.length) {
          const r = near[0];
          frame = Math.round((r.start + r.end) / 2);
          text = `borderline, not counted: ${(r.length / H.fps).toFixed(1)} s with palm ${r1(H.mean(theta.slice(r.start, r.end + 1)))}° around head, elbow azimuth ${r1(H.mean(az.slice(r.start, r.end + 1)))}°`;
          flags.push('pose held but between the on-head / behind-head or elbow-forward / elbow-back thresholds — review the clip');
        }
      }
      if (best) {
        frame = Math.round((best.start + best.end) / 2);
        const seg = (x) => H.mean(x.slice(best.start, best.end + 1));
        if (pose === 'full_elevation') { value = H.max(elevG.slice(best.start, best.end + 1)); unit = 'deg'; text = `held ${(best.length / H.fps).toFixed(1)} s · ${r1(value)}° vs gravity`; }
        else {
          value = best.length / H.fps; unit = 's';
          text = `held ${value.toFixed(1)} s · palm ${r1(seg(theta))}° around head, ${(seg(dist) * 100).toFixed(0)} cm from centre · elbow azimuth ${r1(seg(az))}°`;
          if (neck && pose.startsWith('neck')) {
            let ok = 0, n = 0;
            for (let i = best.start; i <= best.end; i++) if (!isNaN(neck[i])) { n++; if (Math.abs(neck[i]) < E.neckFlexDeg) ok++; }
            if (n && ok / n < 0.5) flags.push(`head not looking straight ahead (neck flexion beyond ${E.neckFlexDeg}° in ${Math.round(100 - 100 * ok / n)} % of the pose)`);
          }
        }
        total += 2;
      }
      items[id] = {
        points: best ? 2 : 0, max: 2, status: flags.length ? 'warn' : 'ok', reason: best ? '' : 'pose not held for ' + T.poseHoldS + ' s',
        value, unit, text, frame, side, flags, notes, runs: mine.map(r => ({ start: r.start, end: r.end })),
      };
      out.summary.push({ label: ITEM_INFO[id].label, value: best ? 2 : 0, unit: 'pts', side, frame, digits: 0, text: best ? 'yes' : 'no' });
    }
    out.summary.push({ label: 'External rotation points', value: total, unit: 'pts', side, digits: 0 });
    for (const r of runs) out.events.push(H.toEvent(POSE_NAMES[r.label] || r.label, r.start, side));

    out.strips.push({
      id: 'er_poses', title: 'Detected pose (external rotation)', labels, palette: POSE_PALETTE, names: POSE_NAMES,
      description: `Per-frame pose class; a pose counts when held ≥ ${T.poseHoldS} s. Click to seek.`,
    });
    out.panels.push({
      id: 'er_elevation', title: `Arm elevation & elbow — ${side} arm`, unit: 'deg', group: 'Constant score', yRange: [0, 180],
      description: `Humerus vs gravity (full elevation ≥ ${E.fullElevDeg}° with the palm ≥ ${E.nearDist} m from the head centre) and elbow flexion.`,
      series: [{ name: 'humerus vs gravity', values: H.maskNaN(elevG, usable), side, digits: 1 }, { name: 'elbow flexion', values: H.maskNaN(elbow, usable), side: 'none', digits: 1, dashed: true }],
    });
    out.panels.push({
      id: 'er_geometry', title: 'Hand-to-head geometry', unit: 'deg', group: 'Constant score', yRange: [-180, 180],
      description: `Palm angle around the head centre (0 = straight above, negative = behind; on head ≥ ${E.onHeadTheta}°, behind ≤ ${E.behindTheta}°) and elbow azimuth (0 = lateral, 90 = forward; forward > ${E.elbowForwardAz}°, back < ${E.elbowBackAz}°).`,
      series: [{ name: 'palm angle around head', values: H.maskNaN(theta, usable), digits: 0 }, { name: 'elbow azimuth', values: H.maskNaN(az, usable), digits: 0 }],
    });
    out.panels.push({
      id: 'er_distance', title: 'Palm centre to head centre', unit: 'm', group: 'Constant score',
      description: `Near the head when < ${E.nearDist} m.`,
      series: [{ name: 'distance', values: H.maskNaN(dist, usable), digits: 2 }],
    });
    return { items, side, arm, labels, runs };
  }

  // ---------------------------------------------------------------------------
  // Internal rotation: fingertip reach behind the back
  // ---------------------------------------------------------------------------
  function analyzeInternalRotation(trial, forceSide, fromName) {
    const H = trial.H, out = trial.out, usable = H.usable();
    const problem = trackingProblem(trial);
    if (problem) return { side: null, arm: null, points: NaN, max: 10, status: 'not_available', reason: problem, flags: [], notes: [], value: NaN, text: '—', frame: -1 };
    const arm = detectArm(H, usable, 'hand', forceSide, fromName), side = arm.side;
    const hand = H.hand(side);
    if (!hand) return { side, arm, points: NaN, max: 10, status: 'not_available', reason: 'hand landmarks missing in the export', flags: [], notes: [], value: NaN, text: '—', frame: -1 };
    const tf = H.trunkFrame(side), I = T.ir, N = H.N;
    const pa = tf.a(hand.palm), pl = tf.l(hand.palm);
    const ea = tf.a(H.joint(side + '_elbow'));
    const shU = tf.u(H.joint(side + '_shoulder'));
    const tipU = new Float64Array(N).fill(-Infinity);
    for (const tip of hand.tips) { const u = tf.u(tip); for (let i = 0; i < N; i++) if (u[i] > tipU[i]) tipU[i] = u[i]; }
    for (let i = 0; i < N; i++) if (!isFinite(tipU[i])) tipU[i] = NaN;
    const gate = new Uint8Array(N), labels = new Array(N);
    for (let i = 0; i < N; i++) {
      gate[i] = usable[i] && ea[i] < I.elbowBehind && Math.abs(pl[i]) < I.palmLateral && pa[i] < I.palmAnterior ? 1 : 0;
      labels[i] = !usable[i] ? 'gap' : gate[i] ? 'behind' : 'none';
    }
    const frac = new Float64Array(N), below = new Float64Array(N);
    for (let i = 0; i < N; i++) { frac[i] = tipU[i] / tf.length[i]; below[i] = shU[i] - tipU[i]; }
    const fracF = H.medianFilter(frac, T.medianWin);
    const held = H.heldMax(H.maskNaN(fracF, gate), Math.max(1, Math.round(T.poseHoldS * H.fps)));
    const flags = [], notes = [];
    armRemarks(trial, arm, flags, notes, `tested arm uncertain (right/left p95 hand height ${r1(arm.score.right)} / ${r1(arm.score.left)} m)`);
    let level = 'lateral thigh', points = 0, text = 'hand not held behind the back for ' + T.poseHoldS + ' s';
    if (held.frame >= 0) {
      for (const [lo, name, pts] of I.bands) if (held.value >= lo) { level = name; points = pts; break; }
      text = `${level} · fingertip ${(below[held.frame] * 100).toFixed(0)} cm below the shoulder centre (${held.value.toFixed(2)} of trunk length)`;
    }
    out.strips.push({
      id: 'ir_gate', title: 'Hand behind the back', labels, names: { behind: 'hand behind back', none: 'hand elsewhere', gap: 'no data' },
      palette: { behind: '--series-1', none: '--tl-valid', gap: '--status-critical' },
      description: `Elbow behind the trunk plane (< ${I.elbowBehind} m), palm within ${I.palmLateral} m of the midline and not anterior.`,
    });
    out.panels.push({
      id: 'ir_reach', title: `Fingertip reach behind the back — ${side} arm`, unit: 'trunk fraction', group: 'Constant score', yRange: [-0.4, 1.1],
      description: `Highest fingertip as a fraction of trunk length (hip-centre level 0, shoulder-centre level 1), only while the hand is behind the back. Levels: ≥ ${I.bands[0][0]} T7 (10) · ≥ ${I.bands[1][0]} T12 (8) · ≥ ${I.bands[2][0]} L3 (6) · ≥ ${I.bands[3][0]} lumbosacral (4) · below: buttock (2).`,
      events: held.frame >= 0 ? [H.toEvent('reach', held.frame, side)] : [],
      series: [{ name: 'reach (behind back)', values: H.maskNaN(fracF, gate), side, digits: 2 }, { name: 'reach (all frames)', values: H.maskNaN(fracF, usable), side: 'none', digits: 2, dashed: true }],
    });
    if (held.frame >= 0) out.events.push(H.toEvent('reach', held.frame, side));
    out.summary.push({ label: 'Reach level', value: held.value, unit: 'trunk fraction', side, frame: held.frame, digits: 2, text: level });
    out.summary.push({ label: 'Fingertip below shoulder centre', value: held.frame >= 0 ? below[held.frame] : NaN, unit: 'm', side, frame: held.frame, digits: 2 });
    out.summary.push({ label: 'Constant points', value: points, unit: 'pts', side, frame: held.frame, digits: 0 });
    return { side, arm, points, max: 10, status: flags.length ? 'warn' : 'ok', reason: '', flags, notes, value: held.value, unit: 'trunk fraction', text, frame: held.frame, level };
  }

  // ---------------------------------------------------------------------------
  // External rotation at 0° abduction (elbow at the trunk, flexed ~90°): the forearm is the
  // pointer. Measured alongside the Constant score, never counted in its 40 points.
  // ---------------------------------------------------------------------------
  function analyzeExternalRotationZero(trial, forceSide, fromName) {
    const H = trial.H, out = trial.out, usable = H.usable(), E = T.er0;
    const na = (reason, side, arm) => ({ side: side || null, arm: arm || null, points: NaN, max: 0, status: 'not_available', reason, flags: [], notes: [], value: NaN, unit: 'deg', text: '—', frame: -1 });
    const problem = trackingProblem(trial);
    if (problem) return na(problem);
    const arm = detectArm(H, usable, 'elevation', forceSide, fromName), side = arm.side;
    if (!H.hasAngle(side + '_elbow_flexion')) return na('elbow angles missing in the export', side, arm);
    const sm = Math.max(1, Math.round(E.smoothS * H.fps)) | 1;
    const filt = (x) => H.smooth(H.medianFilter(x, T.medianWin), sm);   // spike rejection, then light smoothing
    const abduction = H.maskNaN(filt(H.angle(side + '_shoulder_elevation')), usable);
    const elbow = H.maskNaN(filt(H.angle(side + '_elbow_flexion')), usable);
    // test posture: the pointer needs a flexed elbow and the humerus must stay at the trunk
    const gate = new Uint8Array(H.N);
    let nPosture = 0, nUsable = 0;
    for (let i = 0; i < H.N; i++) {
      if (!usable[i]) continue;
      nUsable++;
      if ((isNaN(elbow[i]) || elbow[i] >= E.minElbowDeg) && (isNaN(abduction[i]) || abduction[i] <= E.maxAbductionDeg)) { gate[i] = 1; nPosture++; }
    }
    const rotationAll = H.maskNaN(filt(H.humeralRotation(side, E.minPointerDeg)), usable);
    const rotation = H.maskNaN(rotationAll, gate);
    const hold = Math.max(1, Math.round(E.holdS * H.fps));
    const er = H.heldMax(rotation, hold);
    const irNeg = H.heldMax(H.neg(rotation), hold);
    const ir = { value: -irNeg.value, frame: irNeg.frame };
    const gapFrames = Math.max(1, Math.round(E.peakGapS * H.fps));
    const peaks = H.peaks(rotation, { minProminence: E.peakProminenceDeg, minGap: gapFrames }).filter(f => rotation[f] > 0);
    const around = (x, f) => {
      if (f < 0) return NaN;
      const vals = [];
      for (let i = Math.max(0, f - hold); i <= Math.min(H.N - 1, f + hold); i++) if (!isNaN(x[i])) vals.push(x[i]);
      return H.median(vals);
    };
    const abdAtEr = around(abduction, er.frame), elbowAtEr = around(elbow, er.frame);
    const flags = [], notes = [];
    armRemarks(trial, arm, flags, notes, `tested arm uncertain (right/left p95 elevation ${r1(arm.score.right)}° / ${r1(arm.score.left)}°)`);
    if (!isNaN(abdAtEr) && abdAtEr > E.abductionTolDeg) flags.push(`humerus elevated ${r1(abdAtEr)}° at the ER peak (expected ≤ ${E.abductionTolDeg}° for a 0°-abduction test)`);
    const postureFrac = nPosture / Math.max(1, nUsable);
    if (nUsable && postureFrac < 0.7) flags.push(`test posture (elbow ≥ ${E.minElbowDeg}°, humerus ≤ ${E.maxAbductionDeg}° elevated) held in only ${Math.round(100 * postureFrac)} % of the usable frames`);
    notes.push('not part of the Constant score; thresholds provisional (one healthy volunteer, front view read ≈ 11° high against a multi-camera reference)');
    const arc = er.value - ir.value;

    out.panels.push({
      id: 'er0_rotation', title: `External (+) / internal (−) rotation at 0° abduction — ${side} arm`, unit: 'deg', group: 'Extra (not scored)', yRange: [-150, 150],
      events: er.frame >= 0 ? [H.toEvent('ER peak', er.frame, side)] : [],
      description: `Forearm pointer against the trunk's anterior axis in the plane perpendicular to the humerus; 0° = forearm straight forward. Median-${T.medianWin} filtered and smoothed over ${E.smoothS} s; solid only where the elbow is flexed ≥ ${E.minElbowDeg}° and the humerus elevated ≤ ${E.maxAbductionDeg}°.`,
      series: [{ name: 'rotation (test posture)', values: rotation, side, digits: 1 }, { name: 'rotation (all frames)', values: rotationAll, side: 'none', digits: 1, dashed: true }],
    });
    out.panels.push({
      id: 'er0_posture', title: `Posture during the test — ${side} arm`, unit: 'deg', group: 'Extra (not scored)', yRange: [0, 160],
      description: 'Humerothoracic elevation (should stay near 0°) and elbow flexion (should stay near 90°).',
      series: [{ name: 'humerothoracic elevation', values: abduction, side, digits: 1 }, { name: 'elbow flexion', values: elbow, side: 'none', digits: 1, dashed: true }],
    });
    if (er.frame >= 0) out.events.push(H.toEvent('ER peak', er.frame, side));
    if (ir.frame >= 0) out.events.push(H.toEvent('IR peak', ir.frame, side));
    out.summary.push({ label: `External rotation (held ${E.holdS} s)`, value: er.value, unit: 'deg', side, frame: er.frame, digits: 0 });
    out.summary.push({ label: `Internal rotation (held ${E.holdS} s)`, value: -ir.value, unit: 'deg', side, frame: ir.frame, digits: 0 });
    out.summary.push({ label: 'Rotation arc', value: arc, unit: 'deg', side, digits: 0 });
    out.summary.push({ label: 'External rotation per repetition', value: peaks.length ? H.mean(peaks.map(f => rotation[f])) : NaN, unit: 'deg', side, frame: peaks.length ? peaks[0] : -1, digits: 0, text: `${peaks.length} rep.` });
    out.summary.push({ label: 'Humerus elevation at ER peak', value: abdAtEr, unit: 'deg', side, frame: er.frame, digits: 0 });
    out.summary.push({ label: 'Elbow flexion at ER peak', value: elbowAtEr, unit: 'deg', side, frame: er.frame, digits: 0 });
    const fmt0 = (v) => isNaN(v) ? '—' : `${Math.round(v)}°`;
    return {
      side, arm, points: NaN, max: 0, value: er.value, unit: 'deg', frame: er.frame, flags, notes,
      text: er.frame < 0 ? 'no rotation held' : `ER ${fmt0(er.value)} · IR ${fmt0(-ir.value)} · arc ${fmt0(arc)}`,
      status: er.frame < 0 ? 'not_available' : flags.length ? 'warn' : 'ok',
      reason: er.frame < 0 ? `no rotation held for ${E.holdS} s in the test posture` : '',
    };
  }

  // ---------------------------------------------------------------------------
  // Generic upper-limb panels for trials without a recognised movement
  // ---------------------------------------------------------------------------
  function genericPanels(trial) {
    const H = trial.H, out = trial.out;
    const lr = (key, title, id) => {
      if (!H.hasAngle('right_' + key) || !H.hasAngle('left_' + key)) return;
      const r = H.angle('right_' + key), l = H.angle('left_' + key);
      out.panels.push({ id, title, unit: 'deg', group: 'Joint angles', series: [{ name: 'right', values: r, side: 'right' }, { name: 'left', values: l, side: 'left' }] });
      out.summary.push({ label: title + ' peak', value: H.max(r), unit: 'deg', side: 'right', frame: H.argmax(r), digits: 1 });
      out.summary.push({ label: title + ' peak', value: H.max(l), unit: 'deg', side: 'left', frame: H.argmax(l), digits: 1 });
    };
    lr('shoulder_elevation', 'Shoulder elevation', 'shoulder_elevation');
    lr('elbow_flexion', 'Elbow flexion', 'elbow_flexion');
    lr('hip_flexion', 'Hip flexion', 'hip_flexion');
    lr('knee_flexion', 'Knee flexion', 'knee_flexion');
  }

  // ---------------------------------------------------------------------------
  // Assemble the score
  // ---------------------------------------------------------------------------
  /** Median bounding-box height of a trial in pixels (NaN without boxes). */
  function medianBboxHeight(H) {
    const boxes = H.frameData && H.frameData.bbox_xyxy;
    if (!boxes) return NaN;
    return H.median(boxes.filter(b => b).map(b => b[3] - b[1]));
  }

  function runAnalysis(t, forceSide) {
    t.out = { panels: [], summary: [], events: [], strips: [] };
    try {
      const mv = t.clip && t.clip.movement;
      // side-named clips: the file name says which arm is tested
      const named = t.clip && SIDE_ROLES[t.clip.role];
      const fromName = !!named && !forceSide;
      const side = forceSide || named || undefined;
      if (mv === 'Flexion' || mv === 'Abduction') return analyzeElevation(t, mv === 'Flexion' ? 'elevation_forward' : 'elevation_lateral', side, fromName);
      if (mv === 'External_Rotation') return analyzeExternalRotation(t, side, fromName);
      if (mv === 'Internal_Rotation') return analyzeInternalRotation(t, side, fromName);
      if (mv === 'External_Rotation_0') return analyzeExternalRotationZero(t, side, fromName);
      genericPanels(t);
    } catch (e) {
      console.error('metrics for trial ' + t.stem + ' failed:', e);
      t.out.error = String(e && e.message || e);
    }
    return null;
  }

  function computeMetrics(ctx) {
    // roles present among the recordings (Affected/Contralateral or Right/Left), in a fixed order
    const present = new Set((ctx.clips || ctx.trials.map(t => t.clip)).filter(c => c && c.movement).map(c => c.role));
    // roles come in pairs, so a side without any recording still shows as "not available"
    const pairs = [['Affected', 'Contralateral'], ['Right', 'Left']];
    let ROLES = pairs.filter(pr => pr.some(r => present.has(r))).flat();
    if (!ROLES.length) ROLES = pairs[0].slice();
    const result = { trials: {}, score: { available: false, roles: ROLES, items: [], components: [], totals: {}, arms: {}, flags: [], extras: [] } };
    // tracked-person size relative to the subject's other clips (a therapist at the frame edge, or a stale track, is smaller)
    const heights = ctx.trials.map(t => medianBboxHeight(t.H));
    const finiteH = heights.filter(h => !isNaN(h));
    const medH = finiteH.length >= 2 ? finiteH.slice().sort((a, b) => a - b)[finiteH.length >> 1] : NaN;
    ctx.trials.forEach((t, i) => { t.tracking = { heightPx: heights[i], ratio: isNaN(medH) || isNaN(heights[i]) ? 1 : heights[i] / medH }; });

    // pass 1: analyse every trial with its own arm detection
    const analyses = new Map();   // trial index -> analysis result
    for (const t of ctx.trials) analyses.set(t.index, runAnalysis(t));
    // pass 2: clips whose arm detection is ambiguous take the arm the other clips of the same role agree on
    for (const role of ROLES) {
      if (SIDE_ROLES[role]) continue;   // the file name already fixes the arm
      const votes = {};
      for (const t of ctx.trials) {
        const a = analyses.get(t.index);
        if (t.clip.role === role && a && a.arm && a.arm.ownConfidence && a.side) votes[a.side] = (votes[a.side] || 0) + 1;
      }
      const sides = Object.keys(votes);
      if (sides.length !== 1) continue;
      for (const t of ctx.trials) {
        const a = analyses.get(t.index);
        if (t.clip.role === role && a && a.arm && !a.arm.ownConfidence && a.side !== sides[0]) analyses.set(t.index, runAnalysis(t, sides[0]));
        else if (t.clip.role === role && a && a.arm && !a.arm.ownConfidence) analyses.set(t.index, runAnalysis(t, sides[0]));
      }
    }
    for (const t of ctx.trials) result.trials[t.index] = t.out;
    const scored = ctx.trials.some(t => t.clip && t.clip.movement);
    if (!scored) return result;
    result.score.available = true;

    const reasonFor = (item, role) => {
      const clips = (ctx.clips || []).filter(c => c.role === role && (c.items || []).includes(item));
      if (!clips.length) return 'no recording for this item';
      return clips.map(c => c.reason || c.status).join('; ');
    };
    for (const role of ROLES) {
      let points = 0, max = 0, missingMax = 0;
      for (const id of ITEM_ORDER) {
        const info = ITEM_INFO[id];
        const trials = ctx.trialsFor(id, role);
        const item = { id, label: info.label, component: info.component, role, max: info.max, points: NaN, value: NaN, unit: '', text: '—', status: 'not_available', reason: '', flags: [], notes: [], trial: null, side: null, frame: -1, runs: [] };
        const t = trials[0];
        const a = t ? analyses.get(t.index) : null;
        if (!a) {
          item.reason = t ? (t.out.error ? 'analysis failed: ' + t.out.error : 'analysis unavailable') : reasonFor(id, role);
        } else {
          const r = info.pose ? a.items[id] : a;
          Object.assign(item, { points: r.points, value: r.value, unit: r.unit || '', text: r.text, status: r.status, reason: r.reason || '', flags: (r.flags || []).slice(), notes: (r.notes || []).slice(), trial: t.index, side: r.side || a.side, frame: r.frame, runs: r.runs || [] });
          if (trials.length > 1) item.flags.push(`${trials.length} clips feed this item; the first (${t.stem}) was used`);
          if (t.clip.override) item.notes.push('clip reassigned by video content — ' + t.clip.override);
          if (t.clip.trim) {
            if (t.clip.trim.flag) item.flags.push('therapist in frame: ' + t.clip.trim.flag);
            if (t.clip.trim.trimmed) item.notes.push(`video trimmed to ${t.clip.trim.start_s}–${t.clip.trim.end_s} s of the ${t.clip.trim.source_duration_s} s recording` + (t.clip.trim.note ? ` (${t.clip.trim.note})` : ''));
          }
        }
        if (item.status === 'not_available') missingMax += info.max; else { points += item.points; max += info.max; }
        result.score.items.push(item);
      }
      result.score.totals[role] = { points, max: 40, scoredMax: max, missingMax, missingItems: result.score.items.filter(i => i.role === role && i.status === 'not_available').length };
      const sides = new Set(result.score.items.filter(i => i.role === role && i.side).map(i => i.side));
      result.score.arms[role] = { sides: Array.from(sides), consistent: sides.size <= 1 };
      if (sides.size > 1) result.score.flags.push(`${role} clips resolve to different arms (${Array.from(sides).join(', ')}) — check the recordings`);
    }
    // extras: measured per role, never part of the totals
    for (const role of ROLES) {
      for (const id of EXTRA_ORDER) {
        const info = EXTRA_INFO[id];
        const trials = ctx.trialsFor(id, role);
        if (!trials.length && !(ctx.clips || []).some(c => (c.items || []).includes(id))) continue;
        const item = { id, label: info.label, component: info.component, role, max: 0, points: NaN, value: NaN, unit: '', text: '—', status: 'not_available', reason: '', flags: [], notes: [], trial: null, side: null, frame: -1, runs: [], extra: true };
        const t = trials[0];
        const a = t ? analyses.get(t.index) : null;
        if (!a) item.reason = t ? (t.out.error ? 'analysis failed: ' + t.out.error : 'analysis unavailable') : reasonFor(id, role);
        else {
          Object.assign(item, { value: a.value, unit: a.unit || '', text: a.text, status: a.status, reason: a.reason || '', flags: (a.flags || []).slice(), notes: (a.notes || []).slice(), trial: t.index, side: a.side, frame: a.frame });
          if (trials.length > 1) item.flags.push(`${trials.length} clips feed this measure; the first (${t.stem}) was used`);
          if (t.clip.override) item.notes.push('clip reassigned by video content — ' + t.clip.override);
          if (t.clip.trim) {
            if (t.clip.trim.flag) item.flags.push('therapist in frame: ' + t.clip.trim.flag);
            if (t.clip.trim.trimmed) item.notes.push(`video trimmed to ${t.clip.trim.start_s}–${t.clip.trim.end_s} s of the ${t.clip.trim.source_duration_s} s recording` + (t.clip.trim.note ? ` (${t.clip.trim.note})` : ''));
          }
        }
        result.score.extras.push(item);
      }
    }
    const aff = result.score.arms.Affected, con = result.score.arms.Contralateral;
    if (aff && con && aff.sides.length && con.sides.length && aff.sides[0] === con.sides[0]) result.score.flags.push(`affected and contralateral clips resolve to the same arm (${aff.sides[0]})`);
    for (const name of COMPONENTS) {
      const comp = { name, max: 0, byRole: {} };
      for (const role of ROLES) {
        const its = result.score.items.filter(i => i.component === name && i.role === role);
        comp.max = its.reduce((s, i) => s + i.max, 0);
        const avail = its.filter(i => i.status !== 'not_available');
        comp.byRole[role] = { points: avail.reduce((s, i) => s + i.points, 0), scoredMax: avail.reduce((s, i) => s + i.max, 0), missing: its.length - avail.length, items: its };
      }
      result.score.components.push(comp);
    }
    return result;
  }

  root.computeMetrics = computeMetrics;
  root.METRIC_THRESHOLDS = T;
  if (typeof module !== 'undefined' && module.exports) module.exports = { computeMetrics, T, ITEM_INFO, ITEM_ORDER, EXTRA_ORDER, elevationPoints };
})(typeof window !== 'undefined' ? window : globalThis);
