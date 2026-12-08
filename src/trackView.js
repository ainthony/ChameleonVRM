// A small corner box that draws what the trackers see: face mesh, body lines and hand skeletons on a dark panel, with
// no camera picture, so you can check your tracking without showing yourself. It is a separate canvas on the page, so
// it never ends up in the picture-in-picture window (which only carries the avatar canvas).
import { t } from './i18n/index.js';
import { FaceLandmarker, PoseLandmarker, HandLandmarker } from '@mediapipe/tasks-vision';

const FACE = FaceLandmarker.FACE_LANDMARKS_TESSELATION;
const CONTOURS = FaceLandmarker.FACE_LANDMARKS_CONTOURS; // face outline, brows, eyes, lips, irises
const POSE = PoseLandmarker.POSE_CONNECTIONS.filter((c) => c.start >= 11 && c.end >= 11 && c.start <= 24 && c.end <= 24); // shoulders, arms, hips
const HAND = HandLandmarker.HAND_CONNECTIONS;
const FRESH = 500;
const FACE_FRESH = 1500; // the face model runs less often when the body and hands are on, so its mesh stays up a little longer

export function createTrackView(canvas) {
  const ctx = canvas.getContext('2d');
  let w = 0;
  let h = 0;

  function fit(aspect) {
    const cssW = canvas.clientWidth || 260;
    const cssH = Math.round(cssW / aspect);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.height = `${cssH}px`;
    }
    w = canvas.width;
    h = canvas.height;
  }

  const lines = (pts, pairs, x, y, ok) => {
    ctx.beginPath();
    for (const c of pairs) {
      const a = pts[c.start];
      const b = pts[c.end];
      if (!a || !b || (ok && !(ok(a) && ok(b)))) continue;
      ctx.moveTo(x(a), y(a));
      ctx.lineTo(x(b), y(b));
    }
    ctx.stroke();
  };

  /** A head outline, neck and nose from the body model's face points (ears 7/8, nose 0, shoulders 11/12). */
  function headFromPose(lm, x, y, vis) {
    const nose = lm[0], l = lm[7], r = lm[8];
    ctx.fillStyle = 'rgba(120, 255, 240, 1)';
    if (!nose || !vis(nose)) return;
    const ear = l && r && vis(l) && vis(r) ? Math.hypot(x(l) - x(r), y(l) - y(r)) : null;
    const rx = ear ? ear * 0.62 : w * 0.07;
    const cy = ear ? (y(l) + y(r)) / 2 - rx * 0.25 : y(nose) - rx * 0.3;
    const cx = ear ? (x(l) + x(r)) / 2 : x(nose);
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, rx * 1.25, 0, 0, 6.283);
    ctx.stroke();
    const sh = [lm[11], lm[12]];
    if (sh.every((p) => p && vis(p))) {
      ctx.beginPath();
      ctx.moveTo(cx, cy + rx * 1.25);
      ctx.lineTo((x(sh[0]) + x(sh[1])) / 2, (y(sh[0]) + y(sh[1])) / 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x(nose), y(nose), Math.max(1.5, w / 190), 0, 6.283);
    ctx.fill();
  }

  /** Draw one frame. `tracker` supplies facePts / pose / hands; `on` shows or hides the box. */
  return function draw(tracker, on, now) {
    canvas.hidden = !on;
    if (!on || !tracker) return;
    const size = tracker.pose?.size;
    fit(size ? size.w / size.h : 16 / 9);
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(8, 18, 24, 0.72)';
    ctx.fillRect(0, 0, w, h);
    const x = (p) => (1 - p.x) * w; // mirrored, like looking in a mirror
    const y = (p) => p.y * h;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    const faceOn = tracker.facePts && now - tracker.facePtsAt < FACE_FRESH;
    if (faceOn) {
      const pts = tracker.facePts;
      // mesh like XR Animator: a fine light net, brighter outlines, a box around the face, red irises
      ctx.strokeStyle = 'rgba(190, 245, 235, 0.38)';
      ctx.lineWidth = Math.max(1, w / 300);
      lines(pts, FACE, x, y);
      ctx.strokeStyle = 'rgba(120, 255, 240, 1)';
      ctx.lineWidth = Math.max(1.5, w / 190);
      lines(pts, CONTOURS, x, y);
      let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
      for (const p of pts) {
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
        y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
      const padX = (x1 - x0) * 0.12, padY = (y1 - y0) * 0.12;
      const bx = (1 - (x1 + padX)) * w, by = (y0 - padY) * h, bw = (x1 - x0 + padX * 2) * w, bh = (y1 - y0 + padY * 2) * h;
      const k = Math.min(bw, bh) * 0.18;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
      ctx.lineWidth = Math.max(1.5, w / 200);
      ctx.beginPath();
      for (const [cx, cy, dx, dy] of [[bx, by, 1, 1], [bx + bw, by, -1, 1], [bx, by + bh, 1, -1], [bx + bw, by + bh, -1, -1]]) {
        ctx.moveTo(cx + dx * k, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy + dy * k);
      }
      ctx.stroke();
      if (pts.length > 473) {
        ctx.fillStyle = 'rgba(255, 60, 60, 1)';
        for (const i of [468, 473]) {
          ctx.beginPath();
          ctx.arc(x(pts[i]), y(pts[i]), Math.max(2, bw / 60), 0, 6.283);
          ctx.fill();
        }
      }
    } else {
      ctx.fillStyle = 'rgba(255, 210, 120, 0.95)';
      ctx.font = `${Math.max(11, Math.round(w / 22))}px system-ui, sans-serif`;
      ctx.textBaseline = 'bottom';
      ctx.fillText(t('No face found - face the camera, with light on your face'), 8, h - 8);
    }
    if (tracker.pose?.lm && now - tracker.poseAt < FRESH) {
      ctx.strokeStyle = 'rgba(64, 224, 208, 0.95)';
      ctx.lineWidth = Math.max(1.5, w / 160);
      const vis = (p) => (p.visibility ?? 1) > 0.5;
      if (!faceOn) headFromPose(tracker.pose.lm, x, y, vis); // no face mesh right now: at least show where the head is
      // body: shoulders, arms and hips only (the face points are covered by the mesh)
      lines(tracker.pose.lm, POSE, x, y, vis);
    }
    if (tracker.hands && now - tracker.handsAt < FRESH) {
      ctx.strokeStyle = 'rgba(255, 150, 190, 0.95)';
      ctx.fillStyle = 'rgba(255, 190, 215, 0.95)';
      ctx.lineWidth = Math.max(1, w / 260);
      for (const side of ['Left', 'Right']) {
        const pts = tracker.hands[side]?.img;
        if (!pts) continue;
        lines(pts, HAND, x, y);
        for (const p of pts) {
          ctx.beginPath();
          ctx.arc(x(p), y(p), Math.max(1.5, w / 190), 0, 6.283);
          ctx.fill();
        }
      }
    }
  };
}
