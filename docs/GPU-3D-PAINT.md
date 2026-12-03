# GPU-first 3D Texture Paint

## Current architecture

`SurfacePaintEngine` is the direct-on-model paint path. It deliberately reuses ChameleonVRM's existing Three.js `WebGLRenderer`, scene camera, and selected texture group's mesh list.

1. Pointer positions are raycast against the selected texture group's meshes.
2. The hit's interpolated UV coordinate becomes the destination in the texture render target.
3. Pointer samples are interpolated into brush dabs. The brush dabs are sent as instanced quads in batches to a persistent `WebGLRenderTarget` for the active stroke.
4. The material shader samples that GPU target during the stroke. No canvas readback happens while the pointer is moving.
5. On pointer-up, the stroke is saved as editable stroke data. The existing document renderer generates the non-destructive material preview and the project/VRM export paths continue to use the stored document.

The active target is selected from the existing Texture Paint source rows:

- `overlay`: composited above Follow UV/effect layers.
- `base`: composited into the original texture stage, before recolour and Follow UV layers.
- `replace`: composited into the replacement texture stage, before Follow UV layers.

Original and replacement targets still obey their locked-by-default state. The live eraser on a source target reveals the immutable source image; it does not erase the source file.

## Surface vectors

Surface vector points store:

- the texture-space point (`x`, `y`),
- a variable brush width,
- sharp/smooth point mode,
- a triangle anchor (`meshUuid`, triangle vertex indices, barycentric weights, and UV).

The anchor is evaluated against the current mesh vertices, including skinned/morphed vertex positions, so control points follow the avatar as it moves. The 3D overlay projects the points and draws a smoothed, variable-width path. The UV document remains the editable/exportable source of truth.

Add Point appends to the selected surface vector. Dragging a node changes its surface anchor. Per-node widths are interpolated smoothly between nodes. Make Curved / Make Sharp switches the point's tangent behavior.

## Brush and Krita compatibility

The GPU renderer supports round/soft dabs and image-tip alpha masks. PNG, JPEG, and WebP brush-tip images can be loaded directly.

Krita `.kpp` import currently maps the common MyPaint, Paintbrush, and Airbrush settings that the GPU renderer can represent. MyPaint `.myb` files retain their raw settings and common pressure/speed/tilt curves are evaluated per dab for radius, opacity, hardness, and spacing. Embedded PNG brush tips are used when found in a `.kpp` resource.

This is not the full Krita C++ paint-op runtime. Specialized Krita engines such as Color Smudge, Clone, Filter, Spray, and engine-specific blending/pigment simulation are not executed. Krita's MyPaint engine is a distinct paint engine; Krita stores MyPaint presets in `.kpp`, while normal MyPaint presets use `.myb` files. See the [Krita brush preset documentation](https://docs.krita.org/en/reference_manual/resource_management/paintoppresets.html).

A future native MyPaint-compatible WASM backend can replace the current JS settings evaluator while continuing to feed the GPU stamp renderer. One candidate is [Hokusai](https://github.com/reearth/hokusai), a Rust/WASM-oriented libmypaint-compatible engine. It is not bundled in this build.

## Important limits of this first GPU pass

- The brush is GPU-rasterized in UV space after a CPU Three.js raycast. It is not yet a full world-space projector with ArmorPaint's UV-island dilation and seam-bleed pipeline.
- The brush diameter is stored in texture pixels; the cursor outline estimates its on-screen size from local UV-to-screen derivatives. Stretchy UVs can still change apparent brush shape/size.
- UV seam crossings are split rather than projected across both islands. UV island dilation/padding is not implemented.
- Direct 3D mask painting remains on the UV mask canvas in this first pass. Direct surface strokes are supported for Paint Overlay, Original Texture, and Replacement Texture.
- The existing document preview is still rebuilt after a completed stroke for compatibility with editable layers and export. Pointer movement itself does not do Canvas2D readback or per-dab CPU rasterization.

No ArmorPaint-equivalent performance claim is made until the build is run and profiled on the target hardware and representative VRM models. This implementation is a GPU-first foundation; the next performance milestone is adding UV seam dilation, persistent GPU document targets, and device-specific profiling.

## Persistence and renderer safety

Surface anchors store both the current runtime mesh UUID and a stable group mesh-order/name fallback. UUIDs are preferred during the current session; the fallback helps resolve points after reopening an avatar, when Three.js creates new runtime UUIDs. This assumes the VRM scene's traversal order and mesh topology remain the same for that avatar. If a different model revision changes mesh order/topology, anchors may need remapping.

The paint pass temporarily changes the shared renderer's clear colour to transparent black and restores the prior render target, viewport, scissor, clear colour/alpha, and `autoClear` flag in a `finally` block. Turning 3D painting off or closing the editor commits an in-progress stroke/point drag rather than discarding it. Asynchronous brush-tip loads are disposed if they finish after the editor has closed.
