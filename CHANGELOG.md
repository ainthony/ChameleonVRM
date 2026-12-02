# Changelog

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
