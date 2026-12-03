# Changelog

## GPU 3D Paint engine foundation

- Added batched instanced brush dabs rendered into a WebGL render target during direct 3D strokes.
- Added mesh raycast-to-UV mapping and triangle/barycentric surface anchors for vector nodes.
- Added surface-vector point insertion, direct node dragging, per-node width, and sharp/smooth point modes.
- Added local UV-to-screen width estimation for on-model brush and vector point outlines.
- Routed live GPU strokes into the selected Paint Overlay, Original Texture, or Replacement Texture shader stage.
- Added source-target live erase behavior that reveals the immutable source image.
- Added PNG/JPEG/WebP brush tips and better parsing/mapping of common Krita `.kpp` Paintbrush, Airbrush, and MyPaint presets.
- Added per-dab pressure/speed/tilt curve evaluation for common MyPaint brush settings.
- Fixed 3D eraser tool dispatch and renderer-state restoration around offscreen paint passes.

See `docs/GPU-3D-PAINT.md` for known limitations. This is a GPU-first foundation, not a benchmarked claim of ArmorPaint parity or a complete port of all Krita paint engines.
- Preserved the shared renderer's clear colour and render state while painting; the GPU target is always cleared transparent, preventing app background colours from contaminating strokes.
- Surface anchors now save a stable mesh-order/name fallback in addition to the runtime UUID, allowing vector control points to resolve when an avatar is reopened and Three.js assigns new UUIDs.
- Toggling 3D paint off or closing Texture Paint now commits an in-progress brush stroke or point drag instead of silently cancelling it.
- Brush-tip textures are disposed when cleared/replaced, and late async brush-tip loads are discarded safely if the editor closes.
