import * as THREE from 'three';
import * as Kalidokit from 'kalidokit';
import { solveArm, solveFingers, handTarget } from './limbs.js';
import {
  FilesetResolver,
  FaceLandmarker,
  PoseLandmarker,
  HandLandmarker,
} from '@mediapipe/tasks-vision';

const HOSTED = 'https://storage.googleapis.com/mediapipe-models';
const MODELS = {
  face: {
    local: './models/face_landmarker.task',
    hosted: `${HOSTED}/face_landmarker/face_landmarker/float16/1/face_landmarker.task`,
  },
  pose: {
    local: './models/pose_landmarker_lite.task',
    hosted: `${HOSTED}/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`,
  },
  hand: {
    local: './models/hand_landmarker.task',
    hosted: `${HOSTED}/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`,
  },
};

export const settings = {
  body: true,        // upper-body tracking (shoulders lean/twist the torso)
  arms: true,        // also track arms
  arms3d: true,      // aim arm and finger bones at 3D directions; reach from the hand when the elbow is out of frame
  hands: false,      // arm and finger tracking (loads the hand model)
  mirror: false,     // swap left/right (true mirror view)
  swapBlink: false,  // swap which eye blinks
  flipEyeX: false,   // eyes look the wrong way horizontally
  flipEyeY: false,   // eyes look the wrong way vertically
  headDamp: 0.7,     // how much head rotation reaches the neck
  smoothing: 0.45,   // higher = snappier, lower = smoother
  eyeGain: 2,        // how far the eyes travel for a given pupil movement (webcam pupils barely move)
  trackView: false,  // draw the tracked landmarks (no camera picture) in a corner box; never part of picture-in-picture
  mouthBlend: true,  // mouth from MediaPipe's face blendshapes (jawOpen, mouthFunnel ...) instead of landmark ratios
  handWorld: true,   // fingers from MediaPipe's metric (world) hand landmarks instead of the stretched image ones
  mouthMax: 1,       // overall cap on the A/I/U/E/O shapes (1 = full), so wide mouths don't poke through the mesh
  limA: 1,           // per-vowel caps
  limI: 1,
  limU: 1,
  limE: 1,
  limO: 1,
  mouthDead: 0.08,   // neutral hold: shapes weaker than this count as a still mouth (0 = follow everything)
  minA: 0,           // per-vowel floors: the lowest value a shape takes while the mouth is moving
  minI: 0,
  minU: 0,
  minE: 0,
  minO: 0,
  steady: 0.6,       // 0 = raw, 1 = rock steady: damps the tiny tracker noise that jitters a still pose
  perf: 'auto',      // auto | quality | balanced | fast
  physics: true,     // hair/cloth spring bones
  expressions: true, // auto angry/sad/happy/surprised from the face
  exprGain: 1,       // expression strength
  exprBase: null,    // neutral-face baseline from calibration
  torsoGain: 1.4,    // how strongly shoulders lean/twist the upper body
  reactions: [],     // recorded faces: { id, expr, vec: {blendshape: score}, sens } -> drives a VRM expression
  exprEnabled: { happy: true, angry: true, sad: true, surprised: true }, // which emotions are auto-detected
  cameraId: '',      // chosen camera ('' = default front camera)
  headBase: null,    // face-position calibration: head rotation while looking at the screen
  pupilBase: null,   //   ... eye direction
  spineBase: null,   //   ... shoulder line
};

/** Minimum ms between runs of each model, and render cost. One heavy model runs per camera frame. */
export const PERF = {
  quality:  { face: 33,  pose: 66,  hands: 66,  ratio: 1.5,  physics: true },
  balanced: { face: 66,  pose: 150, hands: 150, ratio: 1.25, physics: true },
  fast:     { face: 100, pose: 300, hands: 300, ratio: 1,    physics: false },
};
export const LEVELS = ['quality', 'balanced', 'fast'];

/**
 * Which model runs on this camera frame? The one most overdue relative to its own interval
 * (ratio >= 1), so a fast model can never starve a slower one. (At "quality" the face was due
 * on every frame and always won, so the body model never ran and the torso never moved.)
 */
export function pickDue(ts, ranAt, intervals, enabled) {
  let best = null;
  let bestRatio = 0;
  for (const k of ['face', 'pose', 'hands']) {
    if (!enabled[k]) continue;
    const ratio = (ts - ranAt[k]) / intervals[k];
    if (ratio >= 1 && ratio > bestRatio) {
      best = k;
      bestRatio = ratio;
    }
  }
  return best;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const lowerFirst = (s) => s[0].toLowerCase() + s.slice(1);

async function createTask(Task, fileset, key, extra = {}) {
  const make = (modelAssetPath, delegate) =>
    Task.createFromOptions(fileset, {
      baseOptions: { modelAssetPath, delegate },
      runningMode: 'VIDEO',
      ...extra,
    });
  // Prefer the self-hosted model, then Google's copy; prefer GPU, then CPU.
  const attempts = [
    [MODELS[key].local, 'GPU'],
    [MODELS[key].hosted, 'GPU'],
    [MODELS[key].local, 'CPU'],
    [MODELS[key].hosted, 'CPU'],
  ];
  let lastError;
  for (const [path, delegate] of attempts) {
    try {
      const task = await make(path, delegate);
      console.info(`[tracking] ${key} ready (${delegate}, ${path})`);
      return task;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error(`Could not start ${key} tracking.`);
}

// ---------------------------------------------------------------------------
// Tracker: face every frame, pose and hands alternate frames to spare old GPUs.
// ---------------------------------------------------------------------------
/**
 * A, I, U, E, O (0..1) from MediaPipe's face blendshapes. The jaw says how open the mouth is, funnel / pucker say how
 * round it is, and smile / stretch say how wide it is: A = open and neutral, O = open and round, U = closed and round,
 * E = open and wide, I = closed and wide. Much closer to what the mouth is doing than Kalidokit's landmark ratios.
 */
export function vowelsFromBlend(m) {
  const g = (n) => m[n] ?? 0;
  const c = (v) => Math.min(1, Math.max(0, v));
  const jaw = c(g('jawOpen') / 0.6); // 0.6 is about as wide as people open in front of a webcam
  const funnel = c(g('mouthFunnel') / 0.6);
  const pucker = c(g('mouthPucker') / 0.7);
  const wide = c(Math.max((g('mouthSmileLeft') + g('mouthSmileRight')) / 2, (g('mouthStretchLeft') + g('mouthStretchRight')) / 2) / 0.6);
  const round = Math.max(funnel, pucker);
  let A = jaw * (1 - 0.7 * round) * (1 - 0.8 * wide);
  let O = funnel * (0.3 + 0.7 * jaw);
  let U = pucker * (1 - 0.6 * jaw);
  let E = wide * jaw;
  let I = wide * (1 - jaw);
  const total = A + I + U + E + O;
  if (total > 1) {
    A /= total;
    I /= total;
    U /= total;
    E /= total;
    O /= total;
  }
  return { A, I, U, E, O };
}

export class Tracker {
  static async create() {
    const fileset = await FilesetResolver.forVisionTasks('./mediapipe/wasm');
    const face = await createTask(FaceLandmarker, fileset, 'face', {
      numFaces: 1,
      outputFaceBlendshapes: true, // emotions, the mouth and recorded face reactions use them
      minFaceDetectionConfidence: 0.3, // a face far from the camera (full-body framing) is still found
      minFacePresenceConfidence: 0.3,
      minTrackingConfidence: 0.3,
      outputFacialTransformationMatrixes: false,
    });
    return new Tracker(fileset, face);
  }

  constructor(fileset, faceLm) {
    this.fileset = fileset;
    this.faceLm = faceLm;
    this.poseLm = null;
    this.handLm = null;
    this.level = 'balanced';
    this.ranAt = { face: -Infinity, pose: -Infinity, hands: -Infinity };
    this.ms = { face: 0, pose: 0, hands: 0 };
    this.blend = null;
    this.blendAt = -Infinity;
    this.lastTime = -1;
    this.face = null;
    this.faceAt = -Infinity;
    this.pose = null; // { rig, vis }
    this.poseAt = -Infinity;
    this.hands = { Left: null, Right: null };
    this.handsAt = -Infinity;
    this.handSeen = {};
  }

  async enablePose() {
    this.poseLm ??= await createTask(PoseLandmarker, this.fileset, 'pose', { numPoses: 1 });
  }
  disablePose() {
    this.poseLm?.close();
    this.poseLm = null;
    this.pose = null;
  }
  async enableHands() {
    this.handLm ??= await createTask(HandLandmarker, this.fileset, 'hand', {
      numHands: 2,
      // stricter than the defaults (0.5): a face, a fist-sized shape or a patch of skin is not a hand
      minHandDetectionConfidence: 0.7,
      minHandPresenceConfidence: 0.7,
      minTrackingConfidence: 0.6,
    });
  }
  disableHands() {
    this.handLm?.close();
    this.handLm = null;
    this.hands = { Left: null, Right: null };
    this.handSeen = {};
  }

  setLevel(level) {
    if (PERF[level]) this.level = level;
  }
  /** Call after changing settings.expressions or settings.mouthBlend. */
  setExpressions(on) {
    this.faceLm.setOptions({ outputFaceBlendshapes: true });
    if (!on && !settings.reactions?.length) this.blend = null;
  }

  /** Call once per render frame. At most ONE model runs per camera frame so work never stacks into a long stall. */
  update(video) {
    if (video.readyState < 2 || video.currentTime === this.lastTime) return;
    this.lastTime = video.currentTime;
    const ts = performance.now();
    const P = PERF[this.level];
    const which = pickDue(ts, this.ranAt, P, { face: true, pose: !!this.poseLm, hands: !!this.handLm });
    const timed = (k, fn) => {
      this.ranAt[k] = ts;
      fn();
      this.ms[k] = this.ms[k] * 0.8 + (performance.now() - ts) * 0.2;
    };

    if (which === 'face') {
      timed('face', () => {
        const res = this.faceLm.detectForVideo(video, ts);
        const fl = res.faceLandmarks?.[0];
        const allCats = res.faceBlendshapes?.[0]?.categories;
        if (fl) {
          this.facePts = fl;
          this.facePtsAt = ts;
          const rig = Kalidokit.Face.solve(fl, { runtime: 'mediapipe', video, smoothBlink: true });
          if (rig) {
            rig.eye = Kalidokit.Face.stabilizeBlink(rig.eye, rig.head.y);
            if (settings.mouthBlend && allCats) {
              const m = {};
              for (const c of allCats) m[c.categoryName] = c.score;
              rig.mouth.shape = vowelsFromBlend(m);
            }
            this.face = rig;
            this.faceAt = ts;
          }
        }
        const cats = settings.expressions || settings.reactions?.length || reactCapture ? res.faceBlendshapes?.[0]?.categories : null;
        if (cats) {
          const m = {};
          for (const c of cats) m[c.categoryName] = c.score;
          this.blend = m;
          this.blendAt = ts;
        }
      });
      return;
    }

    if (which === 'pose') {
      timed('pose', () => {
        const r = this.poseLm.detectForVideo(video, ts);
        const lm = r.landmarks?.[0];
        const world = r.worldLandmarks?.[0];
        if (!lm || !world) return;
        const rig = Kalidokit.Pose.solve(world, lm, { runtime: 'mediapipe', video, enableLegs: false });
        if (!rig) return;
        const avg = (...i) => i.reduce((s, k) => s + (lm[k].visibility ?? 0), 0) / i.length;
        this.pose = {
          rig,
          world,
          lm,
          size: { w: video.videoWidth || 1280, h: video.videoHeight || 720 },
          vis: {
            // pose landmark indices: 11/12 shoulders, 13/14 elbows, 15/16 wrists, 23/24 hips
            Left: avg(11, 13, 15) > 0.5,
            Right: avg(12, 14, 16) > 0.5,
            shoulders: avg(11, 12) > 0.5, // enough to lean/twist the upper body
            torso: avg(11, 12, 23, 24) > 0.6, // hips are often off-camera at a desk
          },
        };
        this.poseAt = ts;
      });
      return;
    }

    if (which === 'hands') {
      timed('hands', () => {
        const r = this.handLm.detectForVideo(video, ts);
        const out = { Left: null, Right: null };
        // The metric (world) landmarks have the same scale on every axis. The image ones are stretched by the video's
        // aspect ratio, which bends the finger angles, so they are only the fallback.
        const pts = settings.handWorld && r.worldLandmarks?.length === r.landmarks?.length ? r.worldLandmarks : r.landmarks;
        // Which hand is which: MediaPipe's label is unreliable on an unmirrored frame, so when the pose model has a
        // recent fix, each hand goes to the side whose wrist (or shoulder, if the wrist is out of frame) it is nearest.
        const sides = this.handSides(r, ts);
        pts?.forEach((lm, i) => {
          if (!this.plausibleHand(r, i, ts)) return;
          const side = sides[i];
          // a new hand must show up on a couple of detections in a row before it is believed: a one-frame ghost
          // (a face, a patch of skin) never moves the avatar's fingers
          const seen = (this.handSeen[side] ??= { n: 0, at: -Infinity });
          seen.n = ts - seen.at < 450 ? seen.n + 1 : 1;
          seen.at = ts;
          if (seen.n < 3) return;
          out[side] = Kalidokit.Hand.solve(lm, side === 'Left' ? 'Right' : 'Left');
          out[side].world = r.worldLandmarks?.[i] ?? null; // metric, for the 3D arm and finger solver
          out[side].img = r.landmarks?.[i] ?? null;
        });
        this.hands = out;
        this.handsAt = ts;
      });
    }
  }

  /** Rejects detections that are unlikely to be a real hand. */
  plausibleHand(r, i, ts) {
    const score = r.handedness?.[i]?.[0]?.score ?? 1;
    if (score < 0.75) return false;
    const img = r.landmarks?.[i];
    if (!img) return false;
    let x0 = 1, x1 = 0, y0 = 1, y1 = 0;
    for (const p of img) { x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x); y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y); }
    if (Math.max(x1 - x0, y1 - y0) < 0.04) return false; // a speck
    // the body model's view: a hand has to be somewhere near an arm. Far from both wrists and shoulders is a ghost.
    const pose = this.pose;
    if (pose?.lm && ts - this.poseAt < 600 && pose.vis.shoulders) {
      const asp = (pose.size?.w || 16) / (pose.size?.h || 9);
      const w = img[0];
      const near = [11, 12, 15, 16].some((k) => Math.hypot((w.x - pose.lm[k].x) * asp, w.y - pose.lm[k].y) < 0.55);
      if (!near) return false;
    }
    return true;
  }

  /** 'Left' / 'Right' (the person's own side) for each detected hand. */
  handSides(r, ts) {
    const n = r.landmarks?.length ?? 0;
    // MediaPipe labels assume a mirrored selfie image; our frames are not mirrored, so invert.
    const byLabel = Array.from({ length: n }, (_, i) => {
      return r.handedness?.[i]?.[0]?.categoryName === 'Left' ? 'Right' : 'Left';
    });
    const pose = this.pose;
    if (!n || !pose?.lm || ts - this.poseAt > 600 || !pose.vis.shoulders) return byLabel;
    const { lm } = pose;
    const asp = (pose.size?.w || 16) / (pose.size?.h || 9);
    const anchor = (side) => {
      const k = side === 'Left' ? [11, 15] : [12, 16];
      const p = (lm[k[1]].visibility ?? 0) > 0.5 ? lm[k[1]] : lm[k[0]];
      return p;
    };
    const A = { Left: anchor('Left'), Right: anchor('Right') };
    const d = (i, side) => Math.hypot((r.landmarks[i][0].x - A[side].x) * asp, r.landmarks[i][0].y - A[side].y);
    if (n === 1) return [d(0, 'Left') <= d(0, 'Right') ? 'Left' : 'Right'];
    return d(0, 'Left') + d(1, 'Right') <= d(0, 'Right') + d(1, 'Left') ? ['Left', 'Right'] : ['Right', 'Left'];
  }

  close() {
    this.faceLm.close();
    this.poseLm?.close();
    this.handLm?.close();
  }
}

// ---------------------------------------------------------------------------
// Rotations. Kalidokit outputs Euler angles in the VRM 0.x bone frame. three-vrm's
// normalized bones for a VRM 1.0 model sit in a frame turned 180 deg about Y, which
// flips x and z. "Mirror" swaps left/right and reflects y/z (a true mirror view).
// ---------------------------------------------------------------------------
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();
const _ident = new THREE.Quaternion();
const isV1 = (vrm) => vrm.meta?.metaVersion === '1';

// ---------------------------------------------------------------------------
// Steadiness. Camera landmarks wobble by a fraction of a degree even when you sit still. Plain smoothing passes
// that wobble through, so every tracked value first goes through a "One Euro" filter: when the value moves slowly
// it is smoothed hard (that's noise), when it moves fast the smoothing relaxes so real movement keeps up.
// ---------------------------------------------------------------------------
const lowPass = (fc, dt) => 1 / (1 + 1 / (2 * Math.PI * fc * dt));

export class OneEuro {
  /** unitsPerRad: how big a "radian" is for this signal (1 for angles/expressions, ~57 for degrees). */
  constructor(unitsPerRad = 1) {
    this.k = unitsPerRad;
    this.t = 0;
    this.x = null;
    this.raw = 0;
    this.dx = 0;
  }
  filter(raw, now) {
    const s = settings.steady;
    if (s <= 0 || this.x === null) {
      this.x = raw;
      this.raw = raw;
      this.t = now;
      this.dx = 0;
      return raw;
    }
    const dt = Math.max((now - this.t) / 1000, 1 / 240);
    this.t = now;
    this.dx += lowPass(0.7, dt) * ((raw - this.raw) / dt / this.k - this.dx);
    this.raw = raw;
    const cutoff = 0.3 + 4 * (1 - s) * (1 - s) + 5 * Math.abs(this.dx);
    this.x += lowPass(cutoff, dt) * (raw - this.x);
    return this.x;
  }
}

const filters = new WeakMap(); // owner (bone node / expression manager / look-at) -> { key: OneEuro }
function filterFor(owner, key, unitsPerRad) {
  let f = filters.get(owner);
  if (!f) filters.set(owner, (f = {}));
  return (f[key] ??= new OneEuro(unitsPerRad));
}

/** Slerp a normalized bone toward a Kalidokit rotation (model-frame and mirror aware). */
function setBone(vrm, name, rot, damp, t) {
  const bone = vrm.humanoid?.getNormalizedBoneNode(name);
  if (!bone || !rot) return;
  const f = isV1(vrm) ? -1 : 1;
  const m = settings.mirror ? -1 : 1;
  const now = performance.now();
  _euler.set(
    filterFor(bone, 'x').filter((rot.x ?? 0) * damp * f, now),
    filterFor(bone, 'y').filter((rot.y ?? 0) * damp * m, now),
    filterFor(bone, 'z').filter((rot.z ?? 0) * damp * f * m, now)
  );
  _quat.setFromEuler(_euler);
  bone.quaternion.slerp(_quat, t);
}

/** Kalidokit name ("LeftUpperArm") -> three-vrm bone name, swapping sides when mirrored. */
function boneFor(name) {
  const n = settings.mirror ? name.replace(/^(Left|Right)/, (x) => (x === 'Left' ? 'Right' : 'Left')) : name;
  return lowerFirst(n);
}

function relaxBone(vrm, name, t) {
  vrm.humanoid?.getNormalizedBoneNode(name)?.quaternion.slerp(_ident, t);
}

/** rot - base (per axis); used to cancel a calibrated camera angle. */
const minus = (r, b) => (b ? { x: (r.x ?? 0) - b.x, y: (r.y ?? 0) - b.y, z: (r.z ?? 0) - b.z } : r);

const lookNames = new WeakMap(); // expression manager -> { lookUp: actual name, ... }
/** The model's real name for a look expression: "lookUp", "LookUp", "look_up", "eyeLookUp" ... all count. */
function lookName(em, name) {
  let map = lookNames.get(em);
  if (!map) {
    map = {};
    const norm = (s) => s.toLowerCase().replace(/[^a-z]/g, '').replace(/^eye/, '');
    const all = Object.keys(em.expressionMap ?? {});
    for (const want of ['lookUp', 'lookDown', 'lookLeft', 'lookRight']) {
      map[want] = em.getExpression(want) ? want : all.find((n) => norm(n) === want.toLowerCase());
    }
    lookNames.set(em, map);
  }
  return map[name];
}

function setExpr(em, name, target, t, filter = true) {
  if (name.startsWith('look')) name = lookName(em, name);
  if (!name || !em.getExpression(name)) return;
  const raw = clamp(target, 0, 1);
  const v = filter ? clamp(filterFor(em, name, 1).filter(raw, performance.now()), 0, 1) : raw;
  em.setValue(name, lerp(em.getValue(name) ?? 0, v, t));
}

// ---------------------------------------------------------------------------
// Face
// ---------------------------------------------------------------------------
export function applyFaceRig(vrm, rig) {
  if (!vrm || !rig) return;
  const em = vrm.expressionManager;
  const t = settings.smoothing;

  const head = minus(rig.head, settings.headBase);
  setBone(vrm, 'neck', head, settings.headDamp * 0.6, t);
  setBone(vrm, 'head', head, settings.headDamp * 0.4, t);

  if (!em) return;

  // Blink. Kalidokit: 1 = open. Use L/R if the model has them, else the combined preset.
  const hasLR = em.getExpression('blinkLeft') && em.getExpression('blinkRight');
  let l = 1 - rig.eye.l;
  let r = 1 - rig.eye.r;
  if (!settings.mirror !== settings.swapBlink) [l, r] = [r, l];
  if (hasLR) {
    setExpr(em, 'blinkLeft', l, 0.6, false);
    setExpr(em, 'blinkRight', r, 0.6, false);
  } else {
    setExpr(em, 'blink', (l + r) / 2, 0.6, false);
  }

  // Mouth. VRM 0.x A/I/U/E/O are exposed as aa/ih/ou/ee/oh.
  const s = rig.mouth.shape;
  const cap = settings.mouthMax;
  const dead = settings.mouthDead;
  const vow = (v, lim, min) => {
    const x = Math.max(0, (v - dead) / (1 - dead)); // below the neutral hold the mouth stays still
    if (x <= 0) return 0;
    const hi = lim * cap;
    const lo = Math.min(min, hi);
    return lo * Math.min(1, x / 0.1) + x * (hi - lo); // the floor fades in so it doesn't snap on
  };
  setExpr(em, 'aa', vow(s.A, settings.limA, settings.minA), t);
  setExpr(em, 'ih', vow(s.I, settings.limI, settings.minI), t);
  setExpr(em, 'ou', vow(s.U, settings.limU, settings.minU), t);
  setExpr(em, 'ee', vow(s.E, settings.limE, settings.minE), t);
  setExpr(em, 'oh', vow(s.O, settings.limO, settings.minO), t);

  // Eyes. The lookUp / lookDown / lookLeft / lookRight expressions are always driven, so shape keys bound to them
  // (special eye deformations, for example) play whether or not the model also has eye bones. Models with eye bones
  // additionally have those bones turned through three-vrm's look-at (yaw / pitch, in degrees).
  const look = vrm.lookAt;
  const mx = settings.mirror ? 1 : -1;
  const pb = settings.pupilBase;
  const gain = settings.eyeGain;
  const nx = clamp(clamp(rig.pupil.x - (pb?.x ?? 0), -1, 1) * mx * (settings.flipEyeX ? -1 : 1) * gain, -1, 1); // + = looks right
  const ny = clamp(clamp(rig.pupil.y - (pb?.y ?? 0), -1, 1) * (settings.flipEyeY ? -1 : 1) * gain, -1, 1); // + = looks up
  if (usesEyeBones(vrm)) {
    const a = look.applier;
    const maxYaw = a?.rangeMapHorizontalOuter?.inputMaxValue ?? 30;
    const maxUp = a?.rangeMapVerticalUp?.inputMaxValue ?? 20;
    const maxDown = a?.rangeMapVerticalDown?.inputMaxValue ?? 20;
    const ty = -nx * maxYaw;
    const tp = ny > 0 ? -ny * maxUp : -ny * maxDown;
    // Pupil position is the noisiest signal; these are in degrees.
    const now = performance.now();
    look.yaw = lerp(look.yaw, filterFor(look, 'yaw', 57).filter(ty, now), t);
    look.pitch = lerp(look.pitch, filterFor(look, 'pitch', 57).filter(tp, now), t);
  }
  setExpr(em, 'lookRight', Math.max(nx, 0), t);
  setExpr(em, 'lookLeft', Math.max(-nx, 0), t);
  setExpr(em, 'lookUp', Math.max(ny, 0), t);
  setExpr(em, 'lookDown', Math.max(-ny, 0), t);
}

/** True when three-vrm's bone look-at has eye bones to turn. */
function usesEyeBones(vrm) {
  const look = vrm.lookAt;
  if (!look) return false;
  const bone = look.applier?.constructor?.type === 'bone';
  return bone && !!(vrm.humanoid?.getNormalizedBoneNode('leftEye') || vrm.humanoid?.getNormalizedBoneNode('rightEye'));
}

export function relaxFace(vrm) {
  if (!vrm) return;
  relaxBone(vrm, 'neck', 0.05);
  relaxBone(vrm, 'head', 0.05);
  if (usesEyeBones(vrm)) {
    vrm.lookAt.yaw = lerp(vrm.lookAt.yaw, 0, 0.1);
    vrm.lookAt.pitch = lerp(vrm.lookAt.pitch, 0, 0.1);
  }
  const em = vrm.expressionManager;
  for (const w of ['lookUp', 'lookDown', 'lookLeft', 'lookRight']) {
    const n = em && lookName(em, w);
    if (n) em.setValue(n, lerp(em.getValue(n) ?? 0, 0, 0.1));
  }
}

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------
// Arms hanging down (radians, Kalidokit/VRM 0.x frame). Without this a VRM sits in a T-pose.
const REST_ARM = { z: 1.2 }; // Left; Right is the mirror image (-1.2)

function restArm(vrm, side, t) {
  const sign = side === 'Left' ? 1 : -1;
  setBone(vrm, boneFor(`${side}UpperArm`), { x: 0, y: 0, z: REST_ARM.z * sign }, 1, t);
  setBone(vrm, boneFor(`${side}LowerArm`), { x: 0, y: 0, z: 0 }, 1, t);
  setBone(vrm, boneFor(`${side}Hand`), { x: 0, y: 0, z: 0 }, 1, t);
}

/** Idle posture: arms down, torso upright. Safe to call every frame. */
export function restBody(vrm, t = 0.12) {
  if (!vrm) return;
  armsDone.Left = armsDone.Right = null;
  restArm(vrm, 'Left', t);
  restArm(vrm, 'Right', t);
  for (const b of ['hips', 'spine', 'chest', 'upperChest']) relaxBone(vrm, b, t);
}

/** Which sides the 3D solver posed this frame (it also sets the wrist). Reset every frame. */
const armsDone = { Left: null, Right: null };
const handOwner = { Left: {}, Right: {} };
const armState = { Left: {}, Right: {} };
const smoothVec = (owner, key, v) => {
  const now = performance.now();
  v.set(
    filterFor(owner, `${key}x`, 1).filter(v.x, now),
    filterFor(owner, `${key}y`, 1).filter(v.y, now),
    filterFor(owner, `${key}z`, 1).filter(v.z, now)
  );
};

export function applyPoseRig(vrm, pose, hands) {
  if (!vrm) return;
  armsDone.Left = armsDone.Right = null;
  if (!pose) return restBody(vrm);
  const { rig, vis } = pose;
  const t = 0.3;

  // Torso first: the arms are aimed in world space, so they need the spine's final lean.
  if (vis.shoulders) {
    const g = settings.torsoGain;
    const spine = minus(rig.Spine, settings.spineBase);
    setBone(vrm, 'spine', spine, 0.4 * g, t);
    setBone(vrm, 'chest', spine, 0.3 * g, t);
    setBone(vrm, 'upperChest', spine, 0.2 * g, t);
  } else {
    for (const b of ['spine', 'chest', 'upperChest']) relaxBone(vrm, b, 0.08);
  }
  if (vis.torso) setBone(vrm, 'hips', rig.Hips?.rotation, 0.5, t);
  else relaxBone(vrm, 'hips', 0.08);

  for (const side of ['Left', 'Right']) {
    if (!settings.hands) {
      restArm(vrm, side, 0.1);
      continue;
    }
    if (settings.arms3d && pose.world) {
      vrm.scene.updateMatrixWorld(true);
      const c = { vrm, pose, hand: hands?.[side] ?? null, mirror: !settings.mirror, smooth: smoothVec, t: 0.45, state: armState[side] };
      const res = solveArm(c, side);
      if (res) {
        armsDone[side] = res;
        continue;
      }
    } else if (vis[side]) {
      setBone(vrm, boneFor(`${side}UpperArm`), rig[`${side}UpperArm`], 1, t);
      setBone(vrm, boneFor(`${side}LowerArm`), rig[`${side}LowerArm`], 1, t);
      setBone(vrm, boneFor(`${side}Hand`), { x: 0, y: 0, z: rig[`${side}Hand`]?.z ?? 0 }, 1, t);
      continue;
    }
    restArm(vrm, side, 0.1);
  }
}

// ---------------------------------------------------------------------------
// Hands / fingers
// ---------------------------------------------------------------------------
const FINGERS = ['Ring', 'Index', 'Middle', 'Little'];
const SEGMENTS = ['Proximal', 'Intermediate', 'Distal'];
// Kalidokit uses the VRM 0.x thumb names; VRM 1.0 (and three-vrm) renamed them.
const THUMB = { Proximal: 'Metacarpal', Intermediate: 'Proximal', Distal: 'Distal' };

export function applyHandRigs(vrm, hands, pose) {
  if (!vrm || !hands) return;
  for (const side of ['Left', 'Right']) {
    const h = hands[side];
    if (!h) continue;
    const handled = armsDone[side];
    const ks = side === 'Left' ? 'Right' : 'Left'; // Kalidokit calls the person's left hand "Right" (it assumes a mirror)
    if (!handled) {
      const wrist = h[`${ks}Wrist`];
      // Wrist twist from the hand model, tilt from the pose model when available.
      setBone(vrm, boneFor(`${ks}Hand`), {
        x: wrist?.x ?? 0,
        y: wrist?.y ?? 0,
        z: pose?.rig?.[`${ks}Hand`]?.z ?? wrist?.z ?? 0,
      }, 1, 0.4);
    }

    if (settings.arms3d && h.world && h.world.length >= 21) {
      vrm.scene.updateMatrixWorld(true);
      const c = { vrm, pose, mirror: !settings.mirror, smooth: smoothVec, t: 0.5 };
      const handQ = handled?.handQ ?? handTarget(c, h, side, handOwner[side]);
      solveFingers(c, side, h, handQ);
      continue;
    }

    for (const f of FINGERS) {
      for (const s of SEGMENTS) {
        setBone(vrm, boneFor(`${ks}${f}${s}`), h[`${ks}${f}${s}`], 1, 0.4);
      }
    }
    for (const s of SEGMENTS) {
      setBone(vrm, boneFor(`${ks}Thumb${THUMB[s]}`), h[`${ks}Thumb${s}`], 1, 0.4);
    }
  }
}

export function relaxHands(vrm, t = 0.15) {
  if (!vrm) return;
  for (const side of ['Left', 'Right']) {
    for (const f of FINGERS) for (const s of SEGMENTS) relaxBone(vrm, boneFor(`${side}${f}${s}`), t);
    for (const s of SEGMENTS) relaxBone(vrm, boneFor(`${side}Thumb${THUMB[s]}`), t);
  }
}

// ---------------------------------------------------------------------------
// Emotions from MediaPipe's face blendshapes: angry / sad (sorrow) / happy (joy) / surprised.
// VRM 0.x Joy, Sorrow, Angry map to happy, sad, angry in three-vrm; surprised needs a VRM 1.0 model.
// ---------------------------------------------------------------------------
const EMOTIONS = ['happy', 'angry', 'sad', 'surprised'];
const SCALE = { happy: 1.6, angry: 1.5, sad: 1.7, surprised: 1.3 }; // raw scores have different ranges
const THRESHOLD = 0.25; // ignore faint signals so a resting face stays neutral
const emo = { happy: 0, angry: 0, sad: 0, surprised: 0 };
const emoTarget = { happy: 0, angry: 0, sad: 0, surprised: 0 };
let lastBlendAt = -1;
let calib = null;

const pair = (m, a, b) => ((m[a] ?? 0) + (m[b] ?? 0)) / 2;

function rawEmotions(m) {
  const smile = pair(m, 'mouthSmileLeft', 'mouthSmileRight');
  const frown = pair(m, 'mouthFrownLeft', 'mouthFrownRight');
  const browDown = pair(m, 'browDownLeft', 'browDownRight');
  const browOuter = pair(m, 'browOuterUpLeft', 'browOuterUpRight');
  const inner = m.browInnerUp ?? 0;
  return {
    happy: smile + 0.3 * pair(m, 'cheekSquintLeft', 'cheekSquintRight'),
    angry:
      browDown + 0.5 * pair(m, 'noseSneerLeft', 'noseSneerRight') +
      0.3 * pair(m, 'eyeSquintLeft', 'eyeSquintRight') + 0.3 * pair(m, 'mouthPressLeft', 'mouthPressRight') -
      0.5 * smile,
    sad: 0.6 * inner + 1.2 * frown - 0.4 * smile,
    surprised: 0.6 * browOuter + 0.4 * inner + 0.5 * pair(m, 'eyeWideLeft', 'eyeWideRight'),
  };
}

/** Record ~1.5 s of your resting face as the "zero" point. */
export function startExpressionCalibration(onDone) {
  calib = { n: 0, sum: { happy: 0, angry: 0, sad: 0, surprised: 0 }, onDone };
}

// ---------------------------------------------------------------------------
// Face reactions: record a face once, and whenever your face matches it, a chosen VRM expression turns on.
// ---------------------------------------------------------------------------
const SKIP_KEY = /^(_neutral|eyeBlink|eyeLook)/; // blinking and gaze are tracked on their own
let reactCapture = null;
const reactLevel = new Map(); // reaction id -> 0..1, smoothed
const reactWrote = new Map(); // expression name -> the value a reaction last wrote to it
let lastReactAt = -1;

/** Average ~1 s of blendshapes, then call back with { blendshape: score } (the strong ones only). */
export function recordReaction(onDone) {
  reactCapture = { n: 0, sum: {}, onDone, at: -1 };
}
export const isRecordingReaction = () => !!reactCapture;
export const reactionLevel = (id) => reactLevel.get(id) ?? 0;

/** How well the live face `m` matches a recorded vector `r`: 0 (not at all) .. 1 (the same face). */
export function matchReaction(m, r) {
  let want = 0;
  let got = 0;
  let extra = 0;
  for (const k of Object.keys(m)) {
    if (SKIP_KEY.test(k)) continue;
    const l = m[k] ?? 0;
    const v = r[k] ?? 0;
    if (v > 0) {
      want += v;
      got += Math.min(l, v) * (l > v * 1.6 ? 0.8 : 1); // far past the recording is a different face
    } else if (l > 0.2) extra += l - 0.2; // a strong shape that was not in the recording
  }
  if (want <= 0) return 0;
  return clamp(got / want - extra * 0.6, 0, 1);
}

function stepReactions(vrm, tracker, fresh) {
  const em = vrm?.expressionManager;
  const list = settings.reactions ?? [];
  if (reactCapture && fresh && tracker?.blend && tracker.blendAt !== reactCapture.at) {
    const c = reactCapture;
    c.at = tracker.blendAt;
    for (const [k, v] of Object.entries(tracker.blend)) if (!SKIP_KEY.test(k)) c.sum[k] = (c.sum[k] ?? 0) + v;
    if (++c.n >= 20) {
      const vec = {};
      for (const [k, v] of Object.entries(c.sum)) if (v / c.n >= 0.06) vec[k] = +(v / c.n).toFixed(3);
      reactCapture = null;
      c.onDone?.(vec);
    }
  }
  const newData = tracker && tracker.blendAt !== lastReactAt;
  if (newData) lastReactAt = tracker.blendAt;
  // One smoothed level per reaction, then one write per expression (the strongest reaction on it wins).
  const want = new Map(); // expression name -> level
  for (const r of list) {
    let target = 0;
    if (fresh && tracker?.blend && r.vec && Object.keys(r.vec).length && !reactCapture) {
      const score = matchReaction(tracker.blend, r.vec);
      const lo = 0.82 - (r.sens ?? 0.5) * 0.4; // sensitivity 0..1 -> start at 0.82 .. 0.42
      target = clamp((score - lo) / 0.15, 0, 1);
    }
    const cur = reactLevel.get(r.id) ?? 0;
    const next = lerp(cur, target, target > cur ? 0.35 : 0.15);
    reactLevel.set(r.id, next);
    if (em && r.expr && em.getExpression(r.expr)) want.set(r.expr, Math.max(want.get(r.expr) ?? 0, next));
  }
  if (!em) return;
  // An expression value stays where it was last set. If something else (the automatic emotions, the mouth) moved it
  // since we wrote it, that value is a floor; if it is still exactly what we wrote, it is ours and may fall again.
  // Expressions a reaction used to drive (row removed, or pointed elsewhere) are released the same way.
  for (const name of new Set([...want.keys(), ...reactWrote.keys()])) {
    const cur = em.getValue(name) ?? 0;
    const base = reactWrote.has(name) && cur === reactWrote.get(name) ? 0 : cur;
    const v = Math.max(want.get(name) ?? 0, base);
    em.setValue(name, v);
    if (want.has(name)) reactWrote.set(name, em.getValue(name) ?? v);
    else reactWrote.delete(name);
  }
}

export function applyExpressions(vrm, tracker, fresh) {
  const em = vrm?.expressionManager;
  if (!em) return;

  if (!settings.expressions || !fresh || !tracker?.blend) {
    for (const k of EMOTIONS) emoTarget[k] = 0;
  } else if (tracker.blendAt !== lastBlendAt) {
    lastBlendAt = tracker.blendAt;
    const raw = rawEmotions(tracker.blend);

    if (calib) {
      for (const k of EMOTIONS) calib.sum[k] += raw[k];
      if (++calib.n >= 20) {
        settings.exprBase = Object.fromEntries(EMOTIONS.map((k) => [k, calib.sum[k] / calib.n]));
        const done = calib.onDone;
        calib = null;
        done?.();
      }
    }

    // Only the strongest emotion shows, so happy and angry never blend into a mush.
    const base = settings.exprBase ?? {};
    let best = null;
    let bestV = 0;
    for (const k of EMOTIONS) {
      if (settings.exprEnabled?.[k] === false) {
        emoTarget[k] = 0; // switched off in the dropdown: never auto-detected
        continue;
      }
      const v = clamp((raw[k] - (base[k] ?? 0)) * SCALE[k] * settings.exprGain, 0, 1);
      const x = v < THRESHOLD ? 0 : (v - THRESHOLD) / (1 - THRESHOLD);
      emoTarget[k] = 0;
      if (x > bestV) {
        bestV = x;
        best = k;
      }
    }
    if (best) emoTarget[best] = bestV;
  }

  for (const k of EMOTIONS) {
    emo[k] = lerp(emo[k], emoTarget[k], emoTarget[k] > emo[k] ? 0.25 : 0.12); // quick on, slower off
    if (em.getExpression(k)) em.setValue(k, emo[k]);
  }
  stepReactions(vrm, tracker, fresh); // after the automatic emotions, so a recorded face wins
}

// ---------------------------------------------------------------------------
// Face-position calibration for cameras that aren't straight ahead (a webcam above or beside
// the screen). While you look at your screen like you normally do, the average head rotation,
// eye direction and shoulder line are recorded, then subtracted so that pose reads as "neutral".
// ---------------------------------------------------------------------------
let posCalib = null;
const CALIB_SAMPLES = 20;

export function isPositionCalibrated() {
  return !!settings.headBase;
}

/** Waits `delayMs` so you can settle after pressing the button, then records ~1 s of samples. */
export function startPositionCalibration(onDone, delayMs = 1500) {
  posCalib = {
    startAt: performance.now() + delayMs,
    n: 0,
    lastFace: -1,
    head: { x: 0, y: 0, z: 0 },
    pupil: { x: 0, y: 0 },
    spineN: 0,
    lastPose: -1,
    spine: { x: 0, y: 0, z: 0 },
    onDone,
  };
}

export function resetPositionCalibration() {
  posCalib = null;
  settings.headBase = settings.pupilBase = settings.spineBase = null;
}

/** Call every frame while tracking with fresh data; `faceFresh` = the face result is current. */
export function updatePositionCalibration(tracker, faceFresh) {
  const c = posCalib;
  if (!c || !faceFresh || !tracker.face || performance.now() < c.startAt) return;

  if (tracker.faceAt !== c.lastFace) {
    c.lastFace = tracker.faceAt;
    const h = tracker.face.head;
    c.head.x += h.x; c.head.y += h.y; c.head.z += h.z;
    c.pupil.x += tracker.face.pupil.x; c.pupil.y += tracker.face.pupil.y;
    c.n++;
  }
  if (tracker.pose?.vis.shoulders && tracker.poseAt !== c.lastPose) {
    c.lastPose = tracker.poseAt;
    const sp = tracker.pose.rig.Spine;
    c.spine.x += sp.x; c.spine.y += sp.y; c.spine.z += sp.z;
    c.spineN++;
  }

  if (c.n >= CALIB_SAMPLES) {
    const n = c.n;
    settings.headBase = { x: c.head.x / n, y: c.head.y / n, z: c.head.z / n };
    settings.pupilBase = { x: c.pupil.x / n, y: c.pupil.y / n };
    settings.spineBase = c.spineN ? { x: c.spine.x / c.spineN, y: c.spine.y / c.spineN, z: c.spine.z / c.spineN } : null;
    posCalib = null;
    c.onDone?.();
  }
}
