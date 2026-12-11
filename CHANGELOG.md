# Changelog

## Unreleased

- Fixed: exporting a VRM with a blend mode on a texture effect layer failed (missing import).
- Fixed: hiding every texture of a mesh could export a VRM that does not load (expression binds pointed at the removed mesh).
- Fixed: undo/redo with an edit still pending, a slow model load replacing a newer one, a failed load leaving the wrong avatar active, two face reactions on one expression fighting, a frame-loop error freezing rendering, and a truncated .vrm giving an unclear error.
- Node-side regression tests in `tests/node` (see `run.sh`).
- **Chowder: Follow a bone** (effect layer in Chowder mode, off by default): pins the layer to a bone (the same list as Props, plus “Other bones…” to search every bone in the skeleton) so it moves with the avatar. *Bone*, *Size* (share of the window height), *Left / right*, *Up / down*, *Tilt*, *Turn* and *Roll* sliders (a flat picture in space, so tilt and turn show in perspective; it rolls with the bone but ignores the bone's own tilt and turn). Saved with the look and shared bundles. Still can't be baked into an exported VRM.
- **Fill tool** (G): click to fill the area of similar colour on the active layer. Options: Tolerance, Grow, *Only touching pixels*, *Sample all layers*. Respects "Keep paint inside the UV island".
- **Eyedropper** (I) takes the colour you see; a **Recent** swatch row under Colour remembers the last 14 colours.
- **Layer masks** (◐+ on a paint layer): paint reveals, erase hides, ◐ switches between painting the layer and its mask, ◐× deletes it. Saved with the session and `.cvrmpaint` files.
- **Compare**: hold the Compare button (or `\`) to see the original texture without your paint.
- **Undo** is now limited by memory rather than a fixed 5 steps (5 to 60), and **raster redo** works (Ctrl+Y).
- **Layer groups**: put any layer in a folder from its Group menu (or *New group…*). A folder can be folded (click its name), renamed (double-click), moved, hidden, given an opacity and a blend mode, and dissolved with × (the layers stay). At 100% Normal a folder only organises; otherwise it is drawn on its own and laid over as one picture. Saved with the session and `.cvrmpaint` files.
- **Clipping layers** (⤵ on a layer): the layer only shows where the layer below it (the nearest one that is not clipped) has paint. Hiding that layer hides the clipped ones.
- **Alpha lock** (α on a paint layer): strokes only recolour pixels that are already painted; the erase tool does nothing on a locked layer.
- **Brush rotation** (Brush panel → Rotation): *Fixed*, *Follow stroke direction* (smoothed so a shaky hand does not spin the tip) or *Stylus rotation* (the pen's barrel twist, on pens that report it). The *Angle* slider is added to the tip's angle in every mode.
- Paint layers have up/down buttons.
- **Blend modes**: every paint layer now has a blend mode (Normal, Multiply, Screen, Overlay, Darken, Lighten, Color Dodge, Color Burn, Hard Light, Soft Light, Difference, Exclusion, Add) and an opacity slider in the Layers panel. Texture effect layers got the same blend modes next to their existing opacity slider. Blends see the texture under the paint, are saved with the layers, presets and `.cvrmpaint` files, and are baked into exported VRMs (UV-mode effect layers).
- Fixed: the X chip of the symmetry panel was clipped; the painter's tip line moved from the toolbar to the bottom left; Ctrl+Z in the painter no longer also undoes texture hide/unhide in the app.
- Fixed: paint with transparency (a soft or low-opacity brush) turned dark after reloading the model; the saved picture is straight-alpha and is now converted back correctly.
- **Keep paint inside the UV island** (Brush panel, on by default): a brush no longer bleeds past the edge of the island it is on, into the gaps or a neighbouring island. Strokes still carry across seams.
- **Project files (`.cvrmpaint`)**: *Save project* in the painter header asks where to save (the browser's save dialog; a normal download where that is unsupported) and *Open project* / drag and drop brings every layer, its name, opacity and visibility, the vector paths and the painter settings back, nondestructively. By default only the paint is stored (the file stays small and is matched to your model by its SHA-256); *Include the model* adds the .vrm. A `.cvrmpaint` placed in an example zip is applied after the avatar loads, so the zip needs no model-sized duplicate.
- Face tracking: the face model finds smaller / farther faces (lower detection thresholds); the tracking view looks like XR Animator (mesh, face box, red irises, hands) and says when it cannot find a face.
- **Face reactions** (Settings → Expressions): pull a face, press Record, choose which VRM expression it triggers; a live meter and a sensitivity slider per reaction. Recordings are saved with your settings.
- Texture painting: **Textures → a texture → Paint on model** opens a workspace in the same page (no separate page): your Textures panel, the avatar, and the UV texture, with a draggable divider between the 3D view and the UV texture.
- GPU brush painting straight on the animated 3D model (picked through a UV pass) and on the UV panel, Krita brush bundles with preview pictures, vector paths that stroke with brushes, paint layers, pasted or uploaded images and SVGs.
- Tracking keeps running while you paint; Pause Animations, Camera, T-Pose and Reset Position buttons in the painter header.
- Vector paths are drawn on the animated avatar in the 3D view (white-edged line, anchors, handles) and follow it as it moves; a path or brush stroke that crosses a UV seam or reaches an island edge is cut there instead of jumping across the texture. The UV panel now shows the texture under the painting, and rectangles or ellipses dragged across a seam are dropped instead of covering the texture.
- Dragging a path anchor, handle or shape corner across a UV seam stops it at the seam instead of throwing it onto the other island. Anchors can be grabbed again where a path covers the model (the surface pick no longer sees the path overlay).
- Double-click an anchor with the Direct tool (or press C with it selected) to turn a sharp point into a curve, and again to make it sharp.
- Camera off in the painter keeps the avatar's pose (Reset Position or closing the painter lets it relax); double-click no longer resets the view while painting, so it only adds points.
- Fixed the lag when a path point or brush reaches the edge of a UV island: the nearest-surface search scanned the same bins over and over, and seam checks read the GPU once per sample instead of once per move.
- Drag and drop onto the page: a `.vrm` loads as the avatar; a `.zip` example bundle (the same zip the Avatars panel's export makes: a .vrm, its `.preset.json` and the images/GIFs/videos it uses) loads the avatar with its look already on, so a bundle can be shared without putting the model in the project; images, GIFs, videos and `.glb` files become props (the Props panel opens as the target). Zips made by the operating system (deflated) work too.
- Painting across a UV seam is seamless: a stroke near the edge of an island is also painted on the other side of the seam, so there is no gap or step.
- Hand tracking no longer invents hands: stricter detection, a hand must be seen on a few frames in a row, be sure of itself, be big enough and sit near an arm. The tracking view shows the head (face mesh stays up longer, with a head outline from the body model when the mesh is missing), and its note about picture-in-picture is gone.
- The painter: collapsing the UV panel gives its space to the 3D view; the hint above the 3D view is gone; the status line at the bottom wraps instead of being cut off. The Textures panel tags (painted, spray...) and the detected-expressions summary are translated.
- Language support: English, 日本語, Español and 简体中文, chosen in Settings (the browser language is the first guess; the choice is remembered). The whole interface, including the Texture Studio painter, switches live. Add a language with one file in `src/i18n/` and check it with `npm run i18n:check`.
- Textures panel filter chips: All, Edited, Hidden and Props, with counts.
- Props are now textures: each prop part is listed as "Prop · name" and takes every texture edit and effect (recolour, colorize, replace, opacity, effect layers, painting, hide). Edits are baked into the exported `.vrm`. Recolouring moved from the Props panel to the Textures panel.
- Fixes: Textures panel no longer cropped in the painter; Move image button no longer overlaps; a selected path no longer shows on the next model.
- Draw masks for effect layers on the model or the UV texture. Draggable, coloured, labelled symmetry axes.
- Paint is a transparent overlay per texture (Show painting switch, saved per model, baked into the exported `.vrm`, listed in the Export panel).
- Build target raised to ES2022 (the painter uses top-level await). `package.json` allows esbuild's install script (`allowScripts`).

## 1.0.0

First release.

- Webcam tracking of face, shoulders, arms and fingers, with calibration, automatic expressions, a steadiness filter, adjustable eye movement and mouth limits, mouth read from face blendshapes, fingers and arms solved in 3D (arm reached from the hand when the elbow is out of frame), mouth floors and neutral hold; hands matched to the right arm by position; one "Hands" checkbox (off by default) drives arms and fingers; one two-handle slider per mouth shape; tracking view (landmarks only, never in picture-in-picture).
- VRM 0.x and 1.0 avatars with flat shading; example avatars, saved avatars, upload and links.
- Textures: hide, recolour, colorize, replace (image, GIF, video, SVG), transparency and up to four effect layers; PNG export of a texture and its UV guide.
- Props: images, GIFs, videos and 3D models on any bone, with recolouring and credit notes.
- Whole-model lighting, background panel (colour, transparent checkered, custom picture), performance modes, picture-in-picture, hide-UI, stop animations.
- Export panel: `.vrm` with textures and props baked in, per-item checkboxes and renaming; export as example zip.
- Undo and redo.
- Chameleon-tail interface.
