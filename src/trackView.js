// A small corner box that draws what the trackers see: face mesh, body lines and hand skeletons on a dark panel, with
// no camera picture, so you can check your tracking without showing yourself. It is a separate canvas on the page, so
// it never ends up in the picture-in-picture window (which only carries the avatar canvas).
import { FaceLandmarker, PoseLandmarker, HandLandmarker } from '@mediapipe/tasks-vision';

const FACE = FaceLandmarker.FACE_LANDMARKS_TESSELATION;
const CONTOURS = FaceLandmarker.FACE_LANDMARKS_CONTOURS; // face outline, brows, eyes, lips, irises
const POSE = PoseLandmarker.POSE_CONNECTIONS.filter((c) => c.start >= 11 && c.end >= 11 && c.start <= 24 && c.end <= 24); // shoulders, arms, hips
const HAND = HandLandmarker.HAND_CONNECTIONS;
const FRESH = 500;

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

    if (tracker.facePts && now - tracker.facePtsAt < FRESH) {
      // faint mesh underneath, bright outline on top so the face is easy to read at this size
      ctx.strokeStyle = 'rgba(64, 224, 208, 0.32)';
      ctx.lineWidth = Math.max(1, w / 280);
      lines(tracker.facePts, FACE, x, y);
      ctx.strokeStyle = 'rgba(120, 255, 240, 1)';
      ctx.lineWidth = Math.max(1.5, w / 190);
      lines(tracker.facePts, CONTOURS, x, y);
    }
    if (tracker.pose?.lm && now - tracker.poseAt < FRESH) {
      ctx.strokeStyle = 'rgba(64, 224, 208, 0.95)';
      ctx.lineWidth = Math.max(1.5, w / 160);
      const vis = (p) => (p.visibility ?? 1) > 0.5;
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
