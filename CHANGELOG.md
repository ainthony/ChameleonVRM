# Changelog

## Texture Paint performance

- Painting no longer redraws the whole document on every pointer update. The finished artwork is cached and only the stroke in progress is redrawn, so lag no longer grows with each stroke (3D and UV painting, masks, and the UV canvas all share the cache).
- Copying paint documents (undo snapshots, saves) no longer re-parses imported images and brush tips.
- Brush stamps are looked up once per stroke instead of once per dab.
- Fixed shape and path previews drawing underneath existing artwork.

## Krita brush preset compatibility (experimental)

- Added native `.kpp` preset metadata import and `.bundle` resource-pack import while retaining the original preset files in the local brush library.
- Added browser rendering for Krita Pixel Brush auto tips and predefined bitmap tips, with GIMP GBR and GIH brush-tip dependencies. GIH constant, incremental, random, pressure, and angle frame-selection modes are mapped into brush dabs.
- Corrected GBR v1/v2 header parsing and resolved KPP `requiredBrushFile` / `requiredBrushFilesList` dependencies.
- Mapped Krita size, opacity, flow, spacing, pressure sensor curves, and supported rotation inputs. Unsupported brush engines are disabled with an explanation; Pixel Brush presets using unsupported features display partial-compatibility warnings.
- Added a brush preview, imported-resource removal, Pointer Events pen pressure/tilt/twist handling, and coalesced stylus samples.
- Draw Mask uses a grayscale-only brush palette from black to white while sharing the imported brush library.
- This browser renderer is an initial compatibility layer for common Pixel Brush presets, not the complete Krita C++ engine; specialized engines and some advanced settings are not yet reproduced.

## Follow UV mask inversion

- Added a per-effect-layer **Invert mask** control. It complements the effective grayscale mask without changing the imported source or editable mask document.
- Applied inversion consistently in the live material shader and the VRM texture-baking pipeline.
- Persisted the inversion flag in browser state, avatar snapshots, and undo/redo restoration.

## Camera tracking hotfix

- Start face tracking without waiting for optional pose/hand model downloads.
- Resolve MediaPipe assets against the app base path and retry the matching CDN WASM runtime if local WASM loading fails.
- Wait for a decoded webcam frame before initializing tracking and show clearer camera/runtime/no-face errors.


## 1.0.0

First release.

- Webcam tracking of face, shoulders, arms and fingers, with calibration, automatic expressions, a steadiness filter, adjustable eye movement and mouth limits, mouth read from face blendshapes, fingers and arms solved in 3D (arm reached from the hand when the elbow is out of frame), mouth floors and neutral hold; hands matched to the right arm by position; one "Hands" checkbox (off by default) drives arms and fingers; one two-handle slider per mouth shape.
- VRM 0.x and 1.0 avatars with flat shading; example avatars, saved avatars, upload and links.
- Textures: hide, recolour, colorize, replace (image, GIF, video, SVG), transparency and up to four effect layers; PNG export of a texture and its UV guide.
- Props: images, GIFs, videos and 3D models on any bone, with recolouring and credit notes.
- Whole-model lighting, background panel (colour, transparent checkered, custom picture), performance modes, picture-in-picture, hide-UI, stop animations.
- Export panel: `.vrm` with textures and props baked in, per-item checkboxes and renaming; export as example zip.
- Undo and redo.
- Chameleon-tail interface.

## Texture Paint source editing

- Removed the global Texture Paint visibility switch; visibility is now controlled per texture directly below Open Texture Paint.
- Added locked-by-default Original Texture and Replacement Texture source targets inside Texture Paint. Their artwork remains as editable vector/image/brush documents until export.
- Unlocking an animated replacement warns that the current frame will be captured and the edited result will become static; use a Follow UV layer to preserve animation.
- Persist the captured replacement frame alongside its editable artwork and include it in avatar presets.

## Non-destructive Follow UV masks

- Keep the imported mask source, editable mask document, and generated live mask preview as separate data.
- Preserve source-mask grayscale luminance and transparency when creating an editable starting snapshot.
- Warn before editing animated masks; capture one still frame for editing while keeping the original animated source recoverable.
- Confirm before replacing or removing a mask that has editable artwork.
- Keep brush, eraser, vector, and image operations in creation order so later white artwork can reveal areas hidden by earlier eraser strokes.
- Use the generated mask preview for live material display and bake the result only into final image/VRM exports; never overwrite the source mask during editor use.


## Krita starter brush library

- Added automatic preparation of a curated 22-preset native Krita `.kpp` starter collection from David Revoy's CC0 2025-01 brush bundle.
- The downloaded bundle is verified against the author's published SHA-256 and its internal author/license metadata is checked before it is kept.
- Added first-use installation into IndexedDB while preserving user-imported brushes and preventing duplicate installation.
- Added an attribution/license note and curated preset manifest under `public/resources/brushes/`.
- Added a force-refresh environment switch for maintainers.
- Offline startup remains available with the existing built-in brushes; `npm run prepare-brushes` retries the optional starter pack download.

## Krita starter brush discovery fix

- Added an explicit **Install 22 Starter Brushes** flow in the Texture Paint brush library.
- Added a direct link to David Revoy's official CC0 starter ZIP and browser-side SHA-256 plus embedded author/license verification.
- The importer now accepts the author's outer `.zip` and unwraps the nested Krita `.bundle` before reading presets and brush-tip dependencies.
- Fixed stale/partial IndexedDB install markers so a previous incomplete installation cannot suppress a full 22-preset repair.
- The UI now reports how many starter presets are installed and how many are supported by the current browser renderer.


## Krita starter bundle verification update
- Added the verified Deevad 25.01 native `.bundle` resource to `public/resources/brushes/`.
- Fixed XML 1.0-invalid control bytes embedded in some Krita preset PatternMD5 metadata before browser XML parsing; original `.kpp` resources remain preserved unchanged.
- Added `png_brush` to the supported Pixel Brush tip types.
- Bundle import now reports/skips an individual unreadable preset instead of aborting the entire pack.


## Brush Library usability update

- Removed the manual starter-pack install button and official download link from Texture Paint; the verified Krita bundle is prepared from the project and loaded automatically.
- Switching brush presets now retains the current brush size while applying the selected preset's tip, hardness, flow, opacity, spacing and supported dynamics.
- Removed the manual starter-brush install button and external download link; the embedded CC0 bundle is loaded automatically.
- Brush preset switching now preserves the current brush size while changing the selected preset's other supported settings.


## Texture Paint animation pause control

- Added a **Pause Animations / Resume Animations** control to the Texture Paint header.
- Reuses the existing global animation-freeze state for animated textures and props rather than creating a separate playback controller.
- Keeps the Texture Paint control synchronized with the main toolbar pause button, including when either control is used while the editor is open.
- The paused state is reflected when Texture Paint is opened and the control is removed from the shared event stream when the editor closes.

## Added – Krita-brushed vector paths

- Pen paths can use the selected Krita-compatible brush while retaining editable Bézier anchors and handles.
- Selected brush paths can be restyled live with the brush size, hardness, flow, opacity, spacing, pressure-size and pressure-opacity controls.
- The brush preset and its tip dependency reference are saved in the non-destructive paint document.
- Brush paths render in Texture Paint, Follow UV masks, PNG/VRM output, and SVG export (with the brush appearance embedded as a raster pass while path geometry stays vector).


## Editable symmetry axes and direct 3D surface painting

- Fixed vector-tool cursor visibility: Pen, Rectangle, and Ellipse now use a visible crosshair cursor plus an on-canvas cursor marker.
- Added visible, draggable X (vertical) and Y (horizontal) symmetry guides with numeric pixel-coordinate fields; symmetry coordinates are stored with each editable paint document and scaled with its texture.
- Added **Paint on Model** mode in Texture Paint. Brush strokes, Bézier paths, rectangles, ellipses, and existing vector-object editing use raycast UV coordinates from the 3D avatar and remain editable in the same paint document.
- Direct surface painting splits strokes/paths when the pointer leaves the selected mesh or crosses a detected UV discontinuity, avoiding long accidental joins between unrelated UV islands.
- Corrected the surface raycaster to handle the texture manager's Set-based mesh/material collections.
- Surface raycasts now test the nearest visible avatar surface before accepting the selected texture group, preventing paint from passing through foreground hair, clothing, glasses, or other material groups.
- Symmetry mirroring remains in UV space; 3D surface painting is UV-projected rather than a geodesic/topology-aware stroke engine. Overlapping UV islands still share texture pixels, as they do in ordinary UV painting.

## 3D surface painting performance and Pen overlay fix

- Cache the avatar's visible UV-capable mesh list when surface painting starts and refresh it when the avatar is replaced, removing a full scene-graph traversal from every pointer sample.
- Throttle live material and UV-canvas regeneration during direct 3D painting; render a 768px transient preview at a bounded cadence and restore full-resolution rendering on commit/export.
- Avoid reapplying every material and emitting full texture-panel updates for every in-progress mask sample; reuse the existing mask CanvasTexture and apply only when its runtime texture is first created or committed.
- Add a non-interactive screen-space overlay above the 3D viewport. It displays the active Pen path, Bézier anchors, tangent handles, shape previews, and a high-contrast cursor while keeping pointer events on the WebGL canvas.
- Store Pen overlay coordinates normalized to the model viewport so split-screen resizing does not immediately offset visible control points.
