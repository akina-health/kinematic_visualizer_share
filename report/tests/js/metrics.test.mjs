// node --test report/tests/js/metrics.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { makeHelpers, makeContext } = require(path.join(here, '../../src/kinviz_report/template/helpers.js'));
const { computeMetrics, T, ITEM_ORDER, elevationPoints } = require(path.join(here, '../../src/kinviz_report/template/metrics.js'));

// ---------------------------------------------------------------------------
// Synthetic subject: a stick figure in the dataset frame (+X image-right,
// +Y down, +Z away from camera, pelvis at the origin) posed frame by frame.
// ---------------------------------------------------------------------------
const SK = ['sacroiliac_joint', 'suprasternal_notch', 'nose', 'left_ear', 'right_ear', 'left_shoulder', 'right_shoulder', 'left_elbow', 'right_elbow',
  'left_wrist', 'right_wrist', 'left_hip', 'right_hip', 'left_knee', 'right_knee', 'left_ankle', 'right_ankle', 'left_foot_index', 'right_foot_index'];
const NAMED = {
  left_hip: 2, right_hip: 18, right_shoulder: 39, right_elbow: 40, right_wrist: 41, right_hand_root: 42, right_hand_first: 42, right_hand_last: 64,
  right_thumb_tip: 47, right_index_tip: 51, right_middle_tip: 55, right_ring_tip: 59, right_little_tip: 64,
  left_shoulder: 75, left_elbow: 76, left_wrist: 77, left_hand_root: 78, left_hand_first: 78, left_hand_last: 100,
  left_thumb_tip: 83, left_index_tip: 87, left_middle_tip: 91, left_ring_tip: 95, left_little_tip: 100,
  neck: 110, head_center: 114, nose: 121, head_vertex: 126,
};
const KP = { left_shoulder: 5, right_shoulder: 6, left_elbow: 7, right_elbow: 8, left_hip: 9, right_hip: 10 };
const FPS = 30, F = 800, CX = 640, CY = 360, CAM_Z = 3.0;

/** Body geometry: shoulders 0.50 m above the hips, upper arm 0.30, forearm 0.26, head centre 0.62 above hips, vertex 0.174 above that. */
function pose(spec, view) {
  // spec: { side, elevation (deg from hanging, 0..180), plane (0 = abduction lateral, 90 = forward), elbowFlex (deg), forearmDir: 'along'|[x,y,z], handOffset:[x,y,z] (metres, added to wrist for the palm) }
  const S = { x: 0, y: -0.50, z: 0 };                    // suprasternal notch
  const hipL = { x: 0.10, y: 0, z: 0 }, hipR = { x: -0.10, y: 0, z: 0 };
  const shL = { x: 0.18, y: -0.50, z: 0 }, shR = { x: -0.18, y: -0.50, z: 0 };
  const hc = { x: 0, y: -0.62, z: 0 }, vertex = { x: 0, y: -0.62 - 0.174, z: 0 }, nose = { x: 0, y: -0.66, z: -0.10 };
  const joints = {}, sk = {};
  for (const side of ['left', 'right']) {
    const sh = side === 'left' ? shL : shR;
    const lateral = side === 'left' ? 1 : -1;
    const isTested = spec.side === side;
    const el = isTested ? spec.elevation : 8, pl = isTested ? spec.plane : 0, ef = isTested ? spec.elbowFlex : 5;
    // humerus direction: rotate "down" (+Y) by elevation about an axis in the transverse plane set by the plane angle
    const e = el * Math.PI / 180, p = pl * Math.PI / 180;
    const hum = { x: lateral * Math.sin(e) * Math.cos(p), y: Math.cos(e), z: -Math.sin(e) * Math.sin(p) };   // forward = toward camera = -Z
    const elb = { x: sh.x + 0.30 * hum.x, y: sh.y + 0.30 * hum.y, z: sh.z + 0.30 * hum.z };
    let fore;
    if (isTested && Array.isArray(spec.forearmDir)) fore = { x: spec.forearmDir[0], y: spec.forearmDir[1], z: spec.forearmDir[2] };
    else {
      // flex the elbow toward the head/midline in the plane of the humerus and the medial axis
      const f = ef * Math.PI / 180;
      const medial = { x: -lateral, y: 0, z: 0 };
      fore = { x: hum.x * Math.cos(f) + medial.x * Math.sin(f), y: hum.y * Math.cos(f) + medial.y * Math.sin(f), z: hum.z * Math.cos(f) + medial.z * Math.sin(f) };
    }
    const n = Math.hypot(fore.x, fore.y, fore.z);
    const wr = { x: elb.x + 0.26 * fore.x / n, y: elb.y + 0.26 * fore.y / n, z: elb.z + 0.26 * fore.z / n };
    const off = isTested && spec.handOffset ? spec.handOffset : [0.08 * fore.x / n, 0.08 * fore.y / n, 0.08 * fore.z / n];
    const palm = { x: wr.x + off[0], y: wr.y + off[1], z: wr.z + off[2] };
    const tipOff = isTested && spec.tipOffset ? spec.tipOffset : [0.07 * fore.x / n, 0.07 * fore.y / n, 0.07 * fore.z / n];
    sk[side + '_shoulder'] = sh; sk[side + '_elbow'] = elb; sk[side + '_wrist'] = wr;
    joints[NAMED[side + '_shoulder']] = sh; joints[NAMED[side + '_elbow']] = elb; joints[NAMED[side + '_wrist']] = wr;
    for (let j = NAMED[side + '_hand_first']; j <= NAMED[side + '_hand_last']; j++) joints[j] = palm;
    for (const t of ['thumb', 'index', 'middle', 'ring', 'little']) joints[NAMED[side + '_' + t + '_tip']] = { x: palm.x + tipOff[0], y: palm.y + tipOff[1], z: palm.z + tipOff[2] };
  }
  sk.sacroiliac_joint = { x: 0, y: 0, z: 0 }; sk.suprasternal_notch = S; sk.left_hip = hipL; sk.right_hip = hipR;
  sk.nose = { x: 0, y: 0, z: 0 }; sk.left_ear = sk.nose; sk.right_ear = sk.nose;
  for (const k of ['left_knee', 'right_knee', 'left_ankle', 'right_ankle', 'left_foot_index', 'right_foot_index']) sk[k] = { x: k.startsWith('left') ? 0.1 : -0.1, y: k.includes('knee') ? 0.45 : 0.9, z: 0 };
  joints[NAMED.left_hip] = hipL; joints[NAMED.right_hip] = hipR; joints[NAMED.head_center] = hc; joints[NAMED.head_vertex] = vertex; joints[NAMED.nose] = nose; joints[NAMED.neck] = { x: 0, y: -0.55, z: 0 };
  // The dataset frame is the camera frame (+X image-right, +Y down, +Z away). A sagittal camera
  // stands on the tested arm's side (the arm of interest faces the camera), so rotate the body
  // about Y into that camera's frame: camera on the subject's left (+X body) or right (-X body).
  const camSign = spec.side === 'right' ? -1 : 1;
  const toCam = view === 'sagittal' ? (p) => ({ x: camSign * p.z, y: p.y, z: -camSign * p.x }) : (p) => p;
  for (const k of Object.keys(sk)) sk[k] = toCam(sk[k]);
  for (const k of Object.keys(joints)) joints[k] = toCam(joints[k]);
  const input = new Array(127 * 3).fill(0);
  for (const [j, p] of Object.entries(joints)) { input[j * 3] = p.x; input[j * 3 + 1] = p.y; input[j * 3 + 2] = p.z; }
  const skeleton = SK.flatMap(n => [sk[n].x, sk[n].y, sk[n].z]);
  const kp = new Array(140).fill(0);
  const proj = (p) => [CX + F * p.x / (p.z + CAM_Z), CY + F * (p.y + 0.7) / (p.z + CAM_Z)];
  for (const [name, idx] of Object.entries(KP)) { const [u, v] = proj(sk[name]); kp[idx * 2] = u; kp[idx * 2 + 1] = v; }
  const elevationDeg = spec.elevation, side = spec.side, plane = spec.plane, elbowFlex = spec.elbowFlex;
  return { input, skeleton, kp, angles: { side, elevationDeg, plane, elbowFlex } };
}

function dataset(specs, view) {
  const N = specs.length;
  const frames = {
    frame_index: [...Array(N).keys()], time_s: [...Array(N).keys()].map(i => +(i / FPS).toFixed(4)), valid: Array(N).fill(true), ik_ok: Array(N).fill(true),
    isb_deg: {}, shoulder_singular: { right: Array(N).fill(false), left: Array(N).fill(false) }, body_q: Array(N).fill(null),
    skeleton_xyz: [], input_xyz: [], keypoints_2d: [], bbox_xyxy: Array(N).fill([100, 50, 500, 700]), pred_cam_t: Array(N).fill([0, 0, 3]),
    focal_length_px: Array(N).fill(F), bone_lengths_m: Array(N).fill(Array(10).fill(0.3)), ik_residual_mean_m: Array(N).fill(0.01), ik_residual_max_m: Array(N).fill(0.02), solve_ms: Array(N).fill(1),
  };
  const ISB = ['thorax_lateral_bend', 'thorax_axial_rotation', 'neck_flexion', 'neck_lateral_bend', 'neck_axial_rotation', 'right_shoulder_plane_of_elevation', 'right_shoulder_elevation',
    'left_shoulder_plane_of_elevation', 'left_shoulder_elevation', 'right_elbow_flexion', 'left_elbow_flexion', 'right_hip_flexion', 'right_hip_adduction', 'right_hip_internal_rotation',
    'left_hip_flexion', 'left_hip_adduction', 'left_hip_internal_rotation', 'right_knee_flexion', 'left_knee_flexion', 'right_ankle_dorsiflexion', 'left_ankle_dorsiflexion'];
  for (const a of ISB) frames.isb_deg[a] = Array(N).fill(0);
  specs.forEach((spec, i) => {
    const p = pose(spec, view);
    frames.skeleton_xyz.push(p.skeleton); frames.input_xyz.push(p.input); frames.keypoints_2d.push(p.kp);
    const s = spec.side, o = s === 'left' ? 'right' : 'left';
    frames.isb_deg[s + '_shoulder_elevation'][i] = spec.elevation; frames.isb_deg[o + '_shoulder_elevation'][i] = 8;
    frames.isb_deg[s + '_shoulder_plane_of_elevation'][i] = spec.plane; frames.isb_deg[o + '_shoulder_plane_of_elevation'][i] = 0;
    frames.isb_deg[s + '_elbow_flexion'][i] = spec.elbowFlex; frames.isb_deg[o + '_elbow_flexion'][i] = 5;
  });
  return {
    schema_version: '1.0.0',
    meta: { sampling: { fps: FPS, n_frames: N, duration_s: N / FPS }, image: { width: 1280, height: 720 }, source: { trial_id: 'synthetic', npz: 'synthetic.npz' }, kanji: {}, tool: {}, coordinate_frame: {} },
    names: { isb_angles: ISB, body_joints: [], skeleton_landmarks: SK, skeleton_bones: [], bone_lengths: [], input_landmarks: { count: 127, named: NAMED, parents: [] }, keypoints_2d: { count: 70 } },
    frames,
    quality: { n_frames: N, n_valid: N },
  };
}
const hold = (spec, seconds) => Array(Math.round(seconds * FPS)).fill(spec);
/** A 5-frame synthetic trial with no recognised movement. */
const mini = dataset(Array(5).fill({ side: 'right', elevation: 20, plane: 0, elbowFlex: 5 }), 'frontal');
const ramp = (from, to, seconds, side, plane) => Array.from({ length: Math.round(seconds * FPS) }, (_, i) => ({ side, plane, elbowFlex: 5, elevation: from + (to - from) * i / (seconds * FPS - 1) }));
const trial = (index, movement, role, specs) => ({
  index, stem: `S_${movement}_${role}`, dataset: dataset(specs, movement === 'Flexion' ? 'sagittal' : 'frontal'),
  clip: { movement, role, items: movement === 'Flexion' ? ['elevation_forward'] : movement === 'Abduction' ? ['elevation_lateral'] : movement === 'External_Rotation' ? ITEM_ORDER.filter(i => i.startsWith('er_')) : ['internal_rotation'] },
});
const byId = (m, role) => Object.fromEntries(m.score.items.filter(i => i.role === role).map(i => [i.id, i]));

test('helpers: held maximum, runs, mode filter, percentile', () => {
  const H = makeHelpers(mini);
  const x = new Float64Array([0, 5, 9, 9, 9, 2, 12, 1, 1]);
  assert.deepEqual(H.heldMax(x, 3), { value: 9, frame: 2 });
  assert.equal(H.heldMax(new Float64Array([1, NaN, 1]), 2).frame, -1);
  assert.deepEqual(H.runs(['a', 'a', 'b', 'a', 'a', 'a'], 2, ['b']), [{ label: 'a', start: 0, end: 1, length: 2 }, { label: 'a', start: 3, end: 5, length: 3 }]);
  assert.deepEqual(H.modeFilter(['a', 'b', 'a', 'a', 'c', 'a'], 3), ['a', 'a', 'a', 'a', 'a', 'a']);
  assert.equal(H.percentile(new Float64Array([1, 2, 3, 4, NaN]), 0.5), 2.5);
});

test('helpers: trunk frame axes are right-handed and hand landmarks resolve', () => {
  const d = dataset(hold({ side: 'right', elevation: 90, plane: 0, elbowFlex: 5 }, 0.5), 'frontal');
  const H = makeHelpers(d);
  const tf = H.trunkFrame('right');
  assert.ok(tf.up.y[0] < -0.99, 'up points to image-up (-Y)');
  assert.ok(tf.ant.z[0] < -0.99, 'anterior points toward the camera (-Z) for a camera-facing subject');
  assert.ok(tf.lat.x[0] < -0.99, 'lateral for the right arm is image-left (-X)');
  assert.ok(Math.abs(tf.length[0] - 0.5) < 1e-9);
  const hand = H.hand('right');
  assert.ok(hand && hand.tips.length === 5);
  // abduction at 90°: the elbow is lateral of the shoulder, and the in-image angle reads 90°
  const el = H.joint('right_elbow');
  assert.ok(tf.l(el)[0] > 0.29);
  assert.ok(Math.abs(H.elevation2d('right_shoulder', 'right_elbow')[0] - 90) < 1);
  // side view: the body is rotated into the camera frame, the tested shoulder is nearer (smaller z)
  const ds = dataset(hold({ side: 'right', elevation: 90, plane: 90, elbowFlex: 5 }, 0.5), 'sagittal');
  const Hs = makeHelpers(ds);
  assert.equal(Hs.cameraView(Hs.usable()).view, 'sagittal');
  assert.ok(Hs.joint('right_shoulder').z[0] < Hs.joint('left_shoulder').z[0], 'tested shoulder faces the camera');
  const e2 = Hs.elevation2d('right_shoulder', 'right_elbow');
  assert.ok(Math.abs(e2[0] - 90) < 1, `2-D elevation ${e2[0]}`);
});

test('elevation bands follow Constant & Murley', () => {
  assert.deepEqual([0, 30, 31, 60, 61, 90, 91, 120, 121, 150, 151, 180].map(elevationPoints), [0, 0, 2, 2, 4, 4, 6, 6, 8, 8, 10, 10]);
  assert.ok(Number.isNaN(elevationPoints(NaN)));
});

test('forward and lateral elevation are scored on the held 2-D peak with plane and elbow flags', () => {
  const flex = [...ramp(10, 165, 2, 'right', 90), ...hold({ side: 'right', elevation: 165, plane: 90, elbowFlex: 5 }, 1), ...hold({ side: 'right', elevation: 178, plane: 90, elbowFlex: 5 }, 0.1), ...ramp(165, 10, 2, 'right', 90)];
  const abd = [...ramp(10, 100, 2, 'left', 0), ...hold({ side: 'left', elevation: 100, plane: 0, elbowFlex: 60 }, 1), ...ramp(100, 10, 2, 'left', 0)];
  const wrongPlane = [...ramp(10, 120, 2, 'left', 80), ...hold({ side: 'left', elevation: 120, plane: 80, elbowFlex: 5 }, 1)];
  const ctx = makeContext({ report: {}, trials: [trial(0, 'Flexion', 'Affected', flex), trial(1, 'Abduction', 'Contralateral', abd), trial(2, 'Abduction', 'Affected', wrongPlane)] });
  const m = computeMetrics(ctx);
  const aff = byId(m, 'Affected'), con = byId(m, 'Contralateral');
  assert.equal(aff.elevation_forward.points, 10);
  assert.equal(aff.elevation_forward.side, 'right');
  assert.ok(aff.elevation_forward.value > 160 && aff.elevation_forward.value < 170, `held peak ignores the 0.1 s spike: ${aff.elevation_forward.value}`);
  assert.equal(aff.elevation_forward.status, 'ok');
  assert.equal(con.elevation_lateral.points, 6);
  assert.equal(con.elevation_lateral.side, 'left');
  assert.ok(con.elevation_lateral.flags.some(f => /elbow flexed/.test(f)), con.elevation_lateral.flags.join(';'));
  assert.equal(aff.elevation_lateral.points, 6);
  assert.ok(aff.elevation_lateral.flags.some(f => /plane of elevation/.test(f)), aff.elevation_lateral.flags.join(';'));
  assert.equal(aff.internal_rotation.status, 'not_available');
  assert.equal(m.score.totals.Affected.missingItems, 6);
  assert.equal(m.score.totals.Affected.points, 16);
  assert.equal(m.trials[0].panels.length, 1);
  assert.equal(m.trials[0].panels[0].series[0].values.length, flex.length);

  // a forward elevation filmed from the front cannot use the in-image angle: 3-D fallback + flag
  const wrongView = makeContext({ report: {}, trials: [{ index: 0, stem: 'f', dataset: dataset(flex, 'frontal'), clip: { movement: 'Flexion', role: 'Affected', items: ['elevation_forward'] } }] });
  const fv = byId(computeMetrics(wrongView), 'Affected').elevation_forward;
  assert.ok(fv.flags.some(f => /frontal view/.test(f)), fv.flags.join(';'));
  assert.ok(fv.value > 150 && fv.value < 175, `3-D fallback value ${fv.value}`);
});

test('external rotation: five held poses in one clip give 10 points; a skipped pose costs 2', () => {
  // hand-on-head / behind-head geometry: humerus at 120° elevation, elbow flexed, palm placed explicitly relative to the head
  // (head centre at y=-0.62 relative to the hips, vertex 0.174 above it; forearm direction is given explicitly)
  const onHead = (az) => ({ side: 'right', elevation: 120, plane: az, elbowFlex: 120, forearmDir: [0.5, -0.3, 0], handOffset: [0, 0, 0], palmAt: 'vertex' });
  const behind = (az) => ({ side: 'right', elevation: 110, plane: az, elbowFlex: 120, forearmDir: [0.5, 0, 0.6], handOffset: [0, 0, 0] });
  const seq = [
    ...hold({ side: 'right', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5),
    ...hold(behind(20), 1.0),      // hand behind head, elbow back
    ...hold(behind(80), 1.0),      // hand behind head, elbow forward
    ...hold(onHead(20), 1.0),      // hand on top of head, elbow back
    ...hold(onHead(80), 0.3),      // too short to count
    ...hold({ side: 'right', elevation: 168, plane: 60, elbowFlex: 8 }, 1.0),   // full elevation
    ...hold({ side: 'right', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5),
  ];
  const d = dataset(seq);
  // place the palm centre and fingertips on the head for the on-head/behind frames
  const H0 = makeHelpers(d);
  const hc = H0.inputJoint('head_center'), vx = H0.inputJoint('head_vertex');
  seq.forEach((s, i) => {
    if (!s.forearmDir) return;
    const f = d.frames.input_xyz[i];
    const behindHead = s.forearmDir[2] > 0;
    const p = behindHead ? { x: hc.x[i], y: hc.y[i] - 0.05, z: hc.z[i] + 0.12 } : { x: vx.x[i], y: vx.y[i] - 0.01, z: vx.z[i] - 0.01 };
    for (let j = NAMED.right_hand_first; j <= NAMED.right_hand_last; j++) { f[j * 3] = p.x; f[j * 3 + 1] = p.y; f[j * 3 + 2] = p.z; }
  });
  const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'ER', dataset: d, clip: { movement: 'External_Rotation', role: 'Affected', items: ITEM_ORDER.filter(i => i.startsWith('er_')) } }] });
  const m = computeMetrics(ctx);
  const a = byId(m, 'Affected');
  assert.equal(a.er_neck_back.points, 2, a.er_neck_back.text);
  assert.equal(a.er_neck_front.points, 2, a.er_neck_front.text);
  assert.equal(a.er_vertex_back.points, 2, a.er_vertex_back.text);
  assert.equal(a.er_vertex_front.points, 0, 'a 0.3 s pose is not held long enough');
  assert.equal(a.er_full_elevation.points, 2, a.er_full_elevation.text);
  assert.equal(m.score.components.find(c => c.name === 'External rotation').byRole.Affected.points, 8);
  const strip = m.trials[0].strips.find(s => s.id === 'er_poses');
  assert.equal(strip.labels.length, seq.length);
  assert.ok(a.er_neck_back.frame >= 15 && a.er_neck_back.frame < 45, `neck_back frame ${a.er_neck_back.frame}`);
});

test('internal rotation: fingertip reach behind the back maps to the Constant levels', () => {
  const reach = (frac) => {
    // hand behind the back: elbow posterior, palm on the midline at height frac of the trunk (fingertips 3 cm higher)
    const y = -0.5 * frac;
    return { side: 'left', elevation: 60, plane: -90, elbowFlex: 130, forearmDir: [-0.6, -0.2, 0.2], handOffset: [0, 0, 0], reach: y };
  };
  const build = (frac) => {
    const seq = [...hold({ side: 'left', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5), ...hold(reach(frac), 1.0), ...hold({ side: 'left', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5)];
    const d = dataset(seq);
    seq.forEach((s, i) => {
      if (s.reach === undefined) return;
      const f = d.frames.input_xyz[i];
      for (let j = NAMED.left_hand_first; j <= NAMED.left_hand_last; j++) { f[j * 3] = 0.02; f[j * 3 + 1] = s.reach; f[j * 3 + 2] = 0.10; }
      for (const t of ['thumb', 'index', 'middle', 'ring', 'little']) { const j = NAMED['left_' + t + '_tip']; f[j * 3 + 1] = s.reach - 0.03; }
      // elbow posterior of the trunk plane
      const e = NAMED.left_elbow; f[e * 3 + 2] = 0.15;
      const skIdx = SK.indexOf('left_elbow'); d.frames.skeleton_xyz[i][skIdx * 3 + 2] = 0.15;
    });
    return d;
  };
  for (const [frac, pts, level] of [[0.75, 10, 'T7'], [0.5, 8, 'T12'], [0.3, 6, 'L3'], [0.12, 4, 'lumbosacral'], [-0.1, 2, 'buttock']]) {
    const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'IR', dataset: build(frac), clip: { movement: 'Internal_Rotation', role: 'Contralateral', items: ['internal_rotation'] } }] });
    const it = byId(computeMetrics(ctx), 'Contralateral').internal_rotation;
    assert.equal(it.points, pts, `frac ${frac}: ${it.text}`);
    assert.ok(it.text.startsWith(level), `frac ${frac}: ${it.text}`);
    assert.equal(it.side, 'left');
  }
  // hand never behind the back -> lateral thigh, 0 points but still scored
  const ctx0 = makeContext({ report: {}, trials: [{ index: 0, stem: 'IR', dataset: dataset(hold({ side: 'left', elevation: 30, plane: 0, elbowFlex: 5 }, 1)), clip: { movement: 'Internal_Rotation', role: 'Contralateral', items: ['internal_rotation'] } }] });
  const it0 = byId(computeMetrics(ctx0), 'Contralateral').internal_rotation;
  assert.equal(it0.points, 0);
  assert.notEqual(it0.status, 'not_available');
});

test('full elevation counts with a bent elbow when the hand is clearly above the head', () => {
  const seq = [...hold({ side: 'right', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5), ...hold({ side: 'right', elevation: 150, plane: 60, elbowFlex: 45 }, 1.0), ...hold({ side: 'right', elevation: 10, plane: 0, elbowFlex: 5 }, 0.5)];
  const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'ER', dataset: dataset(seq), clip: { movement: 'External_Rotation', role: 'Affected', items: ITEM_ORDER.filter(i => i.startsWith('er_')) } }] });
  const a = byId(computeMetrics(ctx), 'Affected');
  assert.equal(a.er_full_elevation.points, 2, a.er_full_elevation.text);
});

test('a clip whose arms never rise is scored as measured and flagged; a far too small tracked box yields not-available items', () => {
  // severely restricted shoulder (or tracking failure): scored, not hidden, and marked for review
  const flat = hold({ side: 'right', elevation: 15, plane: 0, elbowFlex: 5 }, 3);
  const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'ER', dataset: dataset(flat), clip: { movement: 'External_Rotation', role: 'Affected', items: ITEM_ORDER.filter(i => i.startsWith('er_')) } }] });
  const a = byId(computeMetrics(ctx), 'Affected');
  assert.equal(a.er_neck_back.status, 'warn');
  assert.equal(a.er_neck_back.points, 0);
  assert.ok(a.er_neck_back.flags.some(f => /no arm rises above 45° .* scored as measured/.test(f)));

  for (const [elev, pts] of [[25, 0], [40, 2]]) {
    const low = dataset([...ramp(10, elev, 1, 'left', 0), ...hold({ side: 'left', elevation: elev, plane: 0, elbowFlex: 5 }, 1), ...ramp(elev, 10, 1, 'left', 0)]);
    const m = computeMetrics(makeContext({ report: {}, trials: [{ index: 0, stem: 'L', dataset: low, clip: { movement: 'Abduction', role: 'Affected', items: ['elevation_lateral'] } }] }));
    const it = byId(m, 'Affected').elevation_lateral;
    assert.equal(it.status, 'warn', `${elev}°: ${it.reason}`);
    assert.equal(it.points, pts, `${elev}° -> ${it.text}`);
    assert.ok(it.flags.some(f => /no arm rises above 45°/.test(f)));
  }

  // small tracked box (therapist at the frame edge) on an otherwise fine elevation clip
  const good = dataset([...ramp(10, 160, 2, 'right', 0), ...hold({ side: 'right', elevation: 160, plane: 0, elbowFlex: 5 }, 1)]);
  const small = dataset([...ramp(10, 160, 2, 'right', 0), ...hold({ side: 'right', elevation: 160, plane: 0, elbowFlex: 5 }, 1)]);
  small.frames.bbox_xyxy = small.frames.bbox_xyxy.map(() => [100, 50, 200, 350]);   // 300 px vs 650 px
  const ctx2 = makeContext({ report: {}, trials: [
    { index: 0, stem: 'A', dataset: good, clip: { movement: 'Abduction', role: 'Contralateral', items: ['elevation_lateral'] } },
    { index: 1, stem: 'B', dataset: small, clip: { movement: 'Abduction', role: 'Affected', items: ['elevation_lateral'] } },
    { index: 2, stem: 'C', dataset: good, clip: { movement: 'Flexion', role: 'Contralateral', items: ['elevation_forward'] } },
  ] });
  const m2 = computeMetrics(ctx2);
  assert.equal(byId(m2, 'Affected').elevation_lateral.status, 'not_available');
  assert.match(byId(m2, 'Affected').elevation_lateral.reason, /followed someone else/);
  assert.equal(byId(m2, 'Contralateral').elevation_lateral.points, 10);
});

test('side view: the arm facing the camera is scored even when the rear arm is reconstructed higher', () => {
  // the synthetic side camera stands on the tested (right) arm's side; the rear (left) arm is reconstructed higher
  const seq = Array.from({ length: 60 }, () => ({ side: 'right', elevation: 120, plane: 90, elbowFlex: 5 }));
  const d = dataset(seq, 'sagittal');
  for (let i = 0; i < d.frames.time_s.length; i++) d.frames.isb_deg.left_shoulder_elevation[i] = 140;
  const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'F', dataset: d, clip: { movement: 'Flexion', role: 'Affected', items: ['elevation_forward'] } }] });
  const f = byId(computeMetrics(ctx), 'Affected').elevation_forward;
  assert.equal(f.side, 'right', 'nearer shoulder wins over the higher rear arm');
  assert.ok(f.notes.some(n => /faces the camera/.test(n)), f.notes.join(';'));
  assert.ok(!f.flags.some(n => /tested arm uncertain/.test(n)), f.flags.join(';'));
});

test('a frontal clip with ambiguous arms takes the arm the other clips of its role agree on', () => {
  const both = Array.from({ length: 60 }, () => ({ side: 'right', elevation: 120, plane: 0, elbowFlex: 5 }));
  const d = dataset(both, 'frontal');
  for (let i = 0; i < d.frames.time_s.length; i++) d.frames.isb_deg.left_shoulder_elevation[i] = 110;
  const clear = dataset([...ramp(10, 150, 2, 'left', 0), ...hold({ side: 'left', elevation: 150, plane: 0, elbowFlex: 5 }, 1)]);
  const ctx = makeContext({ report: {}, trials: [
    { index: 0, stem: 'A1', dataset: d, clip: { movement: 'Abduction', role: 'Affected', items: ['elevation_lateral'] } },
    { index: 1, stem: 'A2', dataset: clear, clip: { movement: 'Abduction', role: 'Affected', items: ['elevation_lateral'] } },
  ] });
  const m = computeMetrics(ctx);
  const a = m.score.items.find(i => i.role === 'Affected' && i.trial === 0);
  assert.equal(a.side, 'left', 'forced to the role-consistent arm');
  assert.ok(a.notes.some(n => /taken from the other/.test(n)), a.notes.join(';'));
  assert.deepEqual(m.score.arms.Affected.sides, ['left']);
});

test('missing clips are reported as not available with the manifest reason, never as 0 points', () => {
  const ctx = makeContext({
    report: { manifest: { subject: 's', items: {}, clips: [
      { stem: 'a', movement: 'Flexion', role: 'Affected', items: ['elevation_forward'], status: 'ready' },
      { stem: 'b', movement: 'Internal_Rotation', role: 'Affected', items: ['internal_rotation'], status: 'missing', reason: 'no .landmarks.json' },
      { stem: 'c', movement: 'Flexion', role: 'Affected', mode: 'Passive', items: [], status: 'skipped', reason: 'passive clip (not part of the Constant score)' },
    ] } },
    trials: [{ index: 0, stem: 'a', dataset: dataset([...ramp(10, 150, 2, 'right', 90), ...hold({ side: 'right', elevation: 150, plane: 90, elbowFlex: 5 }, 1)], 'sagittal'), clip: { movement: 'Flexion', role: 'Affected', items: ['elevation_forward'] } }],
  });
  const m = computeMetrics(ctx);
  const aff = byId(m, 'Affected');
  assert.equal(aff.internal_rotation.status, 'not_available');
  assert.match(aff.internal_rotation.reason, /no \.landmarks\.json/);
  assert.ok(Number.isNaN(aff.internal_rotation.points));
  assert.equal(aff.er_neck_back.reason, 'no recording for this item');
  assert.equal(m.score.totals.Affected.points, 8);
  assert.equal(m.score.totals.Affected.missingMax, 30);
  assert.equal(m.score.totals.Contralateral.missingItems, 8);
});

test('a trial without a recognised movement still gets generic panels and no score', () => {
  const ctx = makeContext({ report: {}, trials: [{ index: 0, stem: 'mini', dataset: mini, clip: {} }] });
  const m = computeMetrics(ctx);
  assert.equal(m.score.available, false);
  assert.ok(m.trials[0].panels.length >= 2);
  for (const p of m.trials[0].panels) for (const s of p.series) assert.equal(s.values.length, 5);
});

// Real subject, when its datasets from the former SAM 3D Body pipeline (<stem>.base.json, with 2-D
// keypoints) are present locally (patient data, not in git): a regression check of the scoring layer.
const outDir = path.join(here, '../../../sample_data/out');
const realFiles = existsSync(outDir) ? readdirSync(outDir).filter(f => f.endsWith('.base.json')) : [];
test('real subject: every item resolves and both arms score 40/40 on the healthy volunteer', { skip: realFiles.length < 8 ? 'sample_data/out not present' : false }, () => {
  const re = /^(?:\w+?_)?(Flexion|Abduction|External_Rotation|Internal_Rotation)_(Affected|Contralateral)(?:_(Active|Passive))?_/;
  const trials = realFiles.sort().map((f, i) => {
    const m = f.match(re);
    const items = m[1] === 'Flexion' ? ['elevation_forward'] : m[1] === 'Abduction' ? ['elevation_lateral'] : m[1] === 'External_Rotation' ? ITEM_ORDER.filter(x => x.startsWith('er_')) : ['internal_rotation'];
    return { index: i, stem: f, dataset: JSON.parse(readFileSync(path.join(outDir, f), 'utf8')), clip: { movement: m[1], role: m[2], items } };
  });
  const m = computeMetrics(makeContext({ report: {}, trials }));
  for (const it of m.score.items) assert.equal(it.status === 'not_available', false, `${it.role} ${it.id}: ${it.reason}`);
  assert.equal(m.score.totals.Affected.points, 40);
  assert.equal(m.score.totals.Contralateral.points, 40);
  assert.deepEqual(m.score.arms.Affected.sides, ['right']);
  assert.deepEqual(m.score.arms.Contralateral.sides, ['left']);
  assert.equal(m.score.flags.length, 0);
});

test('without 2-D keypoints or bounding boxes (Akina Labs exports) elevation is scored in 3-D and nothing is flagged for the view', () => {
  const flex = [...ramp(10, 165, 2, 'right', 90), ...hold({ side: 'right', elevation: 165, plane: 90, elbowFlex: 5 }, 1), ...ramp(165, 10, 2, 'right', 90)];
  const abd = [...ramp(10, 100, 2, 'right', 0), ...hold({ side: 'right', elevation: 100, plane: 0, elbowFlex: 5 }, 1), ...ramp(100, 10, 2, 'right', 0)];
  const labs = (t) => { for (const k of ['keypoints_2d', 'bbox_xyxy', 'pred_cam_t', 'focal_length_px']) delete t.dataset.frames[k]; delete t.dataset.meta.image; return t; };
  const ctx = makeContext({ report: {}, trials: [labs(trial(0, 'Flexion', 'Affected', flex)), labs(trial(1, 'Abduction', 'Affected', abd))] });
  const aff = byId(computeMetrics(ctx), 'Affected');
  assert.equal(aff.elevation_forward.points, 10);
  assert.equal(aff.elevation_forward.side, 'right');
  assert.ok(aff.elevation_forward.value > 160 && aff.elevation_forward.value < 170, `3-D value ${aff.elevation_forward.value}`);
  assert.equal(aff.elevation_lateral.points, 6);
  for (const it of [aff.elevation_forward, aff.elevation_lateral]) assert.ok(!it.flags.some(f => /view|tracked/.test(f)), it.flags.join(';'));
});

test('side-named clips: the arm in the file name is scored, a contradicting clip is flagged, er0 stays outside the total', () => {
  const up = (side) => [...ramp(10, 160, 2, side, 0), ...hold({ side, elevation: 160, plane: 0, elbowFlex: 5 }, 1)];
  // er0: humerus hanging, elbow at 90°, forearm swung from straight forward to 60° lateral and 40° medial
  const rot = (deg) => { const r = deg * Math.PI / 180; return [-Math.sin(r), 0, -Math.cos(r)]; };   // right arm: lateral = -X, forward = -Z
  const er0Spec = (deg) => ({ side: 'right', elevation: 0, plane: 0, elbowFlex: 90, forearmDir: rot(deg) });
  const er0 = [...hold(er0Spec(0), 1), ...Array.from({ length: 30 }, (_, i) => er0Spec(60 * i / 29)), ...hold(er0Spec(60), 1),
    ...Array.from({ length: 45 }, (_, i) => er0Spec(60 - 100 * i / 44)), ...hold(er0Spec(-40), 1), ...hold(er0Spec(0), 1)];
  const clips = [
    { stem: 'abd_l', movement: 'Abduction', role: 'Left', items: ['elevation_lateral'], status: 'ready' },
    { stem: 'abd_r', movement: 'Abduction', role: 'Right', items: ['elevation_lateral'], status: 'ready', override: 'abd → Abduction: test' },
    { stem: 'er0_r', movement: 'External_Rotation_0', role: 'Right', items: ['er0_rotation'], status: 'ready' },
  ];
  const ctx = makeContext({
    report: { manifest: { subject: 'p1', items: {}, extra_items: { er0_rotation: { label: 'x' } }, clips } },
    trials: [
      { index: 0, stem: 'abd_l', dataset: dataset(up('left'), 'frontal'), clip: clips[0] },
      { index: 1, stem: 'abd_r', dataset: dataset(up('left'), 'frontal'), clip: clips[1] },   // named right, but the left arm moves
      { index: 2, stem: 'er0_r', dataset: dataset(er0, 'frontal'), clip: clips[2] },
    ],
  });
  const m = computeMetrics(ctx);
  assert.deepEqual(m.score.roles, ['Right', 'Left']);
  const left = byId(m, 'Left'), right = byId(m, 'Right');
  assert.equal(left.elevation_lateral.side, 'left');
  assert.equal(left.elevation_lateral.points, 10);
  assert.equal(left.elevation_lateral.flags.length, 0);
  assert.ok(!left.elevation_lateral.notes.some(n => /other .* clips/.test(n)));
  assert.equal(right.elevation_lateral.side, 'right');
  assert.ok(right.elevation_lateral.flags.some(f => /left arm moves more .* file/.test(f)), right.elevation_lateral.flags.join(' | '));
  assert.ok(right.elevation_lateral.notes.some(n => /reassigned/.test(n)));
  const x = m.score.extras.find(i => i.role === 'Right');
  assert.equal(x.side, 'right');
  assert.ok(Math.abs(x.value - 60) < 3, `ER ${x.value}`);
  assert.match(x.text, /ER 6\d° · IR (39|4\d)° · arc (99|10\d)°/);
  assert.ok(Number.isNaN(x.points));
  assert.equal(m.score.extras.find(i => i.role === 'Left').status, 'not_available');
  assert.equal(m.score.totals.Right.max, 40);
  assert.equal(m.score.totals.Right.scoredMax, 10);   // er0 adds nothing
});
