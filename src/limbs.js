// Arms and fingers from 3D directions instead of Euler angles.
//
// Each bone is aimed at the direction the matching body part points in, in the avatar's own bone frame, so it works
// the same for any rig, any rest pose (T or A) and any mirror setting. When the pose model can't see the elbow or
// wrist (the hand is raised into frame but the arm is not), the wrist is placed from where the hand is and how big
// it looks, and the elbow follows from a two-bone solve. Written from scratch for ChameleonVRM.
import * as THREE from 'three';

const V3 = THREE.Vector3;
const Q = THREE.Quaternion;
const M4 = THREE.Matrix4;

/** MediaPipe pose indices per person side: shoulder, elbow, wrist, pinky, index. */
const PI = {
  Left: { s: 11, e: 13, w: 15, p: 17, i: 19 },
  Right: { s: 12, e: 14, w: 16, p: 18, i: 20 },
};
/** MediaPipe hand landmark chains per finger (4 points = 3 bones). */
const FINGERS = {
  Thumb: [1, 2, 3, 4],
  Index: [5, 6, 7, 8],
  Middle: [9, 10, 11, 12],
  Ring: [13, 14, 15, 16],
  Little: [17, 18, 19, 20],
};
const THUMB_BONES = ['Metacarpal', 'Proximal', 'Distal'];
const BONES = ['Proximal', 'Intermediate', 'Distal'];
const HUMAN = { upper: 0.3, fore: 0.27 }; // metres, only the ratio matters
const FOCAL = 0.87; // focal length / image width, about a 60 degree webcam

const lowerFirst = (s) => s[0].toLowerCase() + s.slice(1);
const swap = (s) => (s === 'Left' ? 'Right' : 'Left');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** MediaPipe (x right, y down, z away from the camera) -> avatar world (x right, y up, z toward the camera). */
export function toAv(p, mirror, out = new V3()) {
  return out.set(mirror ? -p.x : p.x, -p.y, -p.z);
}
const diff = (a, b, mirror) => toAv({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }, mirror);
const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

const restDirs = new WeakMap();
/** The bone's own axis in its local frame: toward its child, or along its own offset for a tip bone. */
function restDir(bone) {
  let d = restDirs.get(bone);
  if (!d) {
    const child = bone.children.find((c) => c.position.lengthSq() > 1e-10);
    d = (child ?? bone).position.clone().normalize();
    if (d.lengthSq() < 0.5) d.set(1, 0, 0);
    restDirs.set(bone, d);
  }
  return d;
}

const _qp = new Q();
const _q = new Q();
const _v = new V3();

/** Turn `bone` so its axis points along the world direction `dir`. Keeps the parent's roll. */
function aimTarget(bone, dir, out) {
  bone.parent.updateWorldMatrix(true, false);
  bone.parent.getWorldQuaternion(_qp).invert();
  _v.copy(dir).applyQuaternion(_qp).normalize();
  return out.setFromUnitVectors(restDir(bone), _v);
}
function commit(bone, target, t) {
  bone.quaternion.slerp(target, t);
  bone.updateMatrix();
  bone.updateWorldMatrix(false, false);
}

// --- hand orientation -------------------------------------------------------
const _f = new V3();
const _s = new V3();
const _n = new V3();
const _m = new M4();
/** Orientation of a frame whose x-axis points along the fingers and whose y-axis runs index -> little. */
function basisQuat(f, s, out) {
  _f.copy(f).normalize();
  _s.copy(s).addScaledVector(_f, -s.dot(_f)).normalize();
  _n.crossVectors(_f, _s);
  _m.makeBasis(_f, _s, _n);
  return out.setFromRotationMatrix(_m);
}

const restFrames = new WeakMap();
function restFrame(vrm, handBone, A) {
  let q = restFrames.get(handBone);
  if (!q) {
    const get = (n) => vrm.humanoid?.getNormalizedBoneNode(lowerFirst(A + n));
    const mid = get('MiddleProximal');
    const idx = get('IndexProximal');
    const lit = get('LittleProximal');
    const f = mid ? mid.position.clone() : new V3(A === 'Left' ? 1 : -1, 0, 0);
    const s = idx && lit ? lit.position.clone().sub(idx.position) : new V3(0, 0, -1);
    q = basisQuat(f, s, new Q());
    restFrames.set(handBone, q);
  }
  return q;
}

/** Orientation (world, avatar frame) the tracked hand has, from hand landmarks or the coarse pose ones. */
function handTarget(c, hand, side, out) {
  const { mirror } = c;
  let f;
  let s;
  if (hand?.world) {
    const w = hand.world;
    f = diff(w[9], w[0], mirror);
    s = diff(w[17], w[5], mirror);
  } else {
    const w = c.pose.world;
    const k = PI[side];
    const mid = { x: (w[k.p].x + w[k.i].x) / 2, y: (w[k.p].y + w[k.i].y) / 2, z: (w[k.p].z + w[k.i].z) / 2 };
    f = diff(mid, w[k.w], mirror);
    s = diff(w[k.p], w[k.i], mirror);
  }
  if (f.lengthSq() < 1e-6 || s.lengthSq() < 1e-6 || f.clone().cross(s).lengthSq() < 1e-8) return null; // no usable hand
  c.smooth(out, `${side}f`, f);
  c.smooth(out, `${side}s`, s);
  return basisQuat(f, s, new Q());
}
// smoothing needs a stable owner object per side
const owners = {};
const ownerFor = (side) => (owners[side] ??= {});

// --- wrist from the hand when the arm is out of frame ------------------------
function wristFromHand(pose, side, hand, state) {
  const { lm, world, size } = pose;
  const k = PI[side];
  const L = lm[11];
  const R = lm[12];
  const shoulderPx = Math.hypot((L.x - R.x) * size.w, (L.y - R.y) * size.h);
  const shoulderM = dist3(world[11], world[12]);
  if (shoulderM < 0.05 || shoulderPx < 4) return null;
  const ppm = shoulderPx / shoulderM; // pixels per metre at the shoulders
  state.ppm = state.ppm ? state.ppm * 0.9 + ppm * 0.1 : ppm;

  // How big the hand looks, using the least foreshortened of a few known-length pairs.
  let hp = 0;
  for (const [a, b] of [[0, 9], [5, 17], [0, 5], [0, 17]]) {
    const px = Math.hypot((hand.img[a].x - hand.img[b].x) * size.w, (hand.img[a].y - hand.img[b].y) * size.h);
    const m = dist3(hand.world[a], hand.world[b]);
    if (m > 0.01) hp = Math.max(hp, px / m);
  }
  if (hp < 1) return null;

  const f = FOCAL * size.w;
  const Ds = f / state.ppm;
  const dz = clamp(f / hp - Ds, -0.8, 0.5); // metres behind (+) or in front of (-) the shoulder
  const Dh = Ds + dz;
  const sl = lm[k.s];
  const hw = hand.img[0];
  const X = (u, D) => ((u * size.w - size.w / 2) * D) / f;
  const Y = (v, D) => ((v * size.h - size.h / 2) * D) / f;
  const sw = world[k.s];
  return {
    x: sw.x + X(hw.x, Dh) - X(sl.x, Ds),
    y: sw.y + Y(hw.y, Dh) - Y(sl.y, Ds),
    z: sw.z + dz,
  };
}

/** Elbow of a two-bone arm that reaches `W` from `S`, bent toward `pole`. */
function elbowFor(S, W, pole) {
  const u = W.clone().sub(S);
  let d = u.length();
  const lo = Math.abs(HUMAN.upper - HUMAN.fore) + 0.01;
  const hi = HUMAN.upper + HUMAN.fore - 0.005;
  u.normalize();
  d = clamp(d, lo, hi);
  const a = (HUMAN.upper ** 2 - HUMAN.fore ** 2 + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, HUMAN.upper ** 2 - a * a));
  const p = pole.clone().addScaledVector(u, -pole.dot(u));
  if (p.lengthSq() < 1e-6) p.set(0, -1, 0).addScaledVector(u, u.y);
  p.normalize();
  return S.clone().addScaledVector(u, a).addScaledVector(p, h);
}

const _tU = new Q();
const _tL = new Q();
const _tw = new Q();
const _ax = new V3();

/**
 * Pose the arm of one person side. Returns { handQ } (target hand orientation, for the fingers) or null when
 * there was nothing to go on, in which case the caller rests the arm.
 * c: { vrm, pose, hand, mirror, smooth(owner,key,vec), t, state }
 */
export function solveArm(c, side) {
  const { vrm, pose, hand, mirror, t } = c;
  const k = PI[side];
  const A = mirror ? swap(side) : side;
  const get = (n) => vrm.humanoid?.getNormalizedBoneNode(lowerFirst(A + n));
  const upper = get('UpperArm');
  const lower = get('LowerArm');
  const handBone = get('Hand');
  if (!upper || !lower || !handBone) return null;

  const w = pose.world;
  const S = toAv(w[k.s], mirror);
  let E;
  let W;
  let fullArm = pose.vis[side];
  if (fullArm) {
    E = toAv(w[k.e], mirror);
    W = toAv(w[k.w], mirror);
  } else if (hand?.world && hand.img && pose.vis.shoulders) {
    const wp = wristFromHand(pose, side, hand, c.state);
    if (!wp) return null;
    W = toAv(wp, mirror);
    const out = Math.sign(S.x - toAv(w[side === 'Left' ? 12 : 11], mirror).x) || 1;
    E = elbowFor(S, W, new V3(out * 0.35, -1, -0.25));
  } else {
    return null;
  }

  const dU = E.clone().sub(S).normalize();
  const dF = W.clone().sub(E).normalize();
  const own = ownerFor(side);
  c.smooth(own, 'u', dU);
  c.smooth(own, 'l', dF);
  dU.normalize();
  dF.normalize();

  aimTarget(upper, dU, _tU);
  commit(upper, _tU, t);
  aimTarget(lower, dF, _tL);

  // Hand orientation, and its roll shared between forearm and wrist so the skin doesn't twist at the wrist.
  const haveHand = !!(hand?.world) || fullArm;
  let handQ = null;
  if (haveHand) {
    handQ = handTarget(c, hand, side, own);
  }
  if (handQ) {
    const Rw = handQ.clone().multiply(restFrame(vrm, handBone, A).clone().invert());
    // world rotation of lower if it reaches its target
    upper.updateWorldMatrix(true, false);
    const Pl = upper.getWorldQuaternion(new Q()).multiply(_tL);
    const qh = Pl.clone().invert().multiply(Rw);
    _ax.copy(restDir(lower));
    const dotv = qh.x * _ax.x + qh.y * _ax.y + qh.z * _ax.z;
    let phi = 2 * Math.atan2(dotv, qh.w);
    if (phi > Math.PI) phi -= 2 * Math.PI;
    if (phi < -Math.PI) phi += 2 * Math.PI;
    _tw.setFromAxisAngle(_ax, phi * 0.5);
    _tL.multiply(_tw);
    commit(lower, _tL, t);
    handBone.parent.updateWorldMatrix(true, false);
    handBone.parent.getWorldQuaternion(_qp).invert();
    commit(handBone, _q.copy(_qp).multiply(Rw), Math.min(1, t * 1.2));
  } else {
    commit(lower, _tL, t);
    commit(handBone, _q.identity(), t);
  }
  return { handQ, fullArm };
}

/** Fingers from the 3D hand landmarks. `handQ` is the target hand orientation `solveArm` or `handTarget` used. */
export function solveFingers(c, side, hand, handQ) {
  const { vrm, mirror, t } = c;
  const A = mirror ? swap(side) : side;
  const get = (n) => vrm.humanoid?.getNormalizedBoneNode(lowerFirst(A + n));
  const handBone = get('Hand');
  if (!handBone || !hand?.world) return;
  handBone.updateWorldMatrix(true, false);
  // Fingers follow the hand the avatar actually has, which may lag or differ from the tracked one.
  const target = handQ.clone().multiply(restFrame(vrm, handBone, A).clone().invert()); // world rotation the tracked hand wants
  const corr = handBone.getWorldQuaternion(new Q()).multiply(target.invert());
  const w = hand.world;
  const own = ownerFor(side);
  const d = new V3();
  const out = new Q();
  for (const [name, pts] of Object.entries(FINGERS)) {
    for (let j = 0; j < 3; j++) {
      const seg = name === 'Thumb' ? THUMB_BONES[j] : BONES[j];
      const bone = get(`${name}${seg}`);
      if (!bone) continue;
      d.copy(diff(w[pts[j + 1]], w[pts[j]], mirror)).applyQuaternion(corr).normalize();
      c.smooth(own, `${name}${j}`, d);
      d.normalize();
      aimTarget(bone, d, out);
      commit(bone, out, t);
    }
  }
}

export { handTarget };
