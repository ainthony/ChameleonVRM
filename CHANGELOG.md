# Changelog

## Unreleased

- Texture painting: **Textures → a texture → Paint on model** opens a workspace in the same page (no separate page): your Textures panel, the avatar, and the UV texture, with a draggable divider between the 3D view and the UV texture.
- GPU brush painting straight on the animated 3D model (picked through a UV pass) and on the UV panel, Krita brush bundles with preview pictures, vector paths that stroke with brushes, paint layers, pasted or uploaded images and SVGs.
- Tracking keeps running while you paint; Pause Animations, Camera, T-Pose and Reset Position buttons in the painter header.
- Vector paths are drawn on the animated avatar in the 3D view (white-edged line, anchors, handles) and follow it as it moves; a path or brush stroke that crosses a UV seam or reaches an island edge is cut there instead of jumping across the texture. The UV panel now shows the texture under the painting, and rectangles or ellipses dragged across a seam are dropped instead of covering the texture.
- Dragging a path anchor, handle or shape corner across a UV seam stops it at the seam instead of throwing it onto the other island. Anchors can be grabbed again where a path covers the model (the surface pick no longer sees the path overlay).
- Double-click an anchor with the Direct tool (or press C with it selected) to turn a sharp point into a curve, and again to make it sharp.
- Camera off in the painter keeps the avatar's pose (Reset Position or closing the painter lets it relax); double-click no longer resets the view while painting, so it only adds points.
- Fixed the lag when a path point or brush reaches the edge of a UV island: the nearest-surface search scanned the same bins over and over, and seam checks read the GPU once per sample instead of once per move.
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
