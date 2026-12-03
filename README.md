# ChameleonVRM

![ChameleonVRM](public/preview.gif)

A webcam VTuber app that runs in your browser. Track your face, arms and hands, drive a VRM avatar, and restyle it on the fly. Version 1.0.0 ([changelog](CHANGELOG.md)).

## Texture Paint: adjustable symmetry and 3D surface painting

Texture Paint supports movable symmetry axes in UV pixel space. Enable **Mirror X** to show and drag the cyan vertical axis, or **Mirror Y** to show and drag the gold horizontal axis. The X/Y coordinate fields accept exact pixel positions. Symmetry settings are stored with each paint document and are used by live previews and exports.

**Paint on Model** enables direct painting on the avatar. Pointer positions are raycast against the selected texture group's meshes and converted to UV coordinates; the same editable Bézier paths, shape tools, and Krita-compatible brush strokes are then stored in the paint document. Brush and vector data remain editable in the UV canvas. Drawing across UV seams can create separate stroke segments because a 3D surface can map to discontinuous UV islands.

## Features

- **Webcam tracking:** head, face, eyes, shoulders, arms and fingers, with calibration, automatic expressions, 3D arm and finger solving (the arm reaches from the hand when your elbow is out of frame), blendshape-based mouth, and eye and mouth limit controls.
- **VRM 0.x and 1.0 avatars:** upload a file or paste a link. Avatars are saved in your browser, and example avatars ship with the site.
- **Textures:** hide, recolour, colorize, replace (image, GIF, video, SVG) and add effect layers to any texture. Save a texture or its UV guide as a PNG to paint on.
- **Props:** images, GIFs, videos and 3D models (`.glb`, `.gltf`) attached to any bone, with credit notes.
- **Look:** whole-model lighting, background colour, transparent checkered background or your own picture, performance modes, picture-in-picture, hide-UI, and a button to stop all animations.
- **Export:** a `.vrm` with your textures and props built in (effect layers flattened into the textures), or a zip that ships the current look as an example avatar.

Everything runs in the browser. Avatars and settings stay on your device.

## Run

```bash
npm install
npm run dev
npm run build
```

Run these inside the folder that contains `package.json`. The project explicitly allows the install script for the locked `esbuild@0.28.2` dependency because Vite needs its platform-specific binary; on npm versions that enforce install-script approvals, this is preconfigured in `package.json`, so no separate `npm install-scripts approve esbuild` command is needed. The approval is pinned to this version and should be reviewed again when esbuild is upgraded. Camera access needs HTTPS or `localhost`. To deploy on GitHub Pages, push to `main` with Pages set to "GitHub Actions".

## Adding examples and props

- **Example avatars:** set up the look, choose *Export as example (.zip)*, unzip into `public/avatars/` and push. Put `<name>.copyright.txt` beside an avatar to show its copyright notice.
- **Ready-made props:** drop files into `public/props/`, with an optional `<name>.copyright.txt` for attribution.

## Preparing your avatar

Bind `Blink` and the `A I U E O` mouth shapes, and bind stylised eyes to the `LookUp / LookDown / LookLeft / LookRight` presets with **Look At Type** set to **BlendShape**. `.vsfavatar` files can't run in a browser.

## Licence

Code is MIT ([LICENSE](LICENSE)). Example avatars and artwork belong to their creators (see `public/avatars/COPYRIGHT.md`).

Built with three.js, @pixiv/three-vrm, Kalidokit and MediaPipe.

## Bundled Krita brush starter library

The project automatically prepares a curated starter selection of 22 native Krita `.kpp` presets from David Revoy (Deevad)'s 2025-01 brush bundle. The brush resources are CC0 1.0; attribution and the source checksum are recorded in `public/resources/brushes/ATTRIBUTION.md`. The bundle is downloaded during `npm run dev` / `npm run build` asset preparation when the network is available, verified against the author's published SHA-256, checked for its embedded author/license metadata, and kept in `public/resources/brushes/`. The verified native bundle is included in the repository, so users do not need to download or manually install the starter pack. On first opening Texture Paint, ChameleonVRM installs the selected presets into its local IndexedDB brush library without overwriting imported brushes.

The starter selection includes basic and soft painting, oval/airbrush, pencil/detail, textured, bristle, and dry-texture presets. Only brush engines implemented by the current browser renderer are enabled; other included native Krita presets remain visible with an unsupported-engine explanation until their renderer is added. The bundled library is loaded automatically when Texture Paint opens. If the bundled resource is missing or invalid, restore it with `npm run prepare-brushes` and restart the application. The app still starts with its built-in brushes if the optional resource preparation fails.

To verify or restore the bundled starter resource:

```bash
npm run prepare-brushes
```

To force a refresh in Windows PowerShell, set `$env:FORCE_KRITA_BRUSH_REFRESH = "1"` before running `npm run prepare-brushes`.

The downloaded `.bundle` is under 100 MB and can be committed to GitHub with the project if you want the resource physically present in the repository after the first successful preparation. The app code remains MIT; the bundled brush resources retain their separate CC0 license.

## UV Texture Paint Editor

The Textures panel now includes **Open Texture Paint** for each texture and **Draw Mask** for each texture-effect layer.

The editor provides a split layout with the live avatar preview, an editable UV canvas, and a docked Textures panel. Use the **Texture: Base / Effects** control to preview the base texture or the active UV effect stack, and **UV Guide** to overlay the mesh UV wireframe.

Drawing tools include Select, Bézier Pen, Rectangle, Ellipse, Text, Brush, and Eraser. Vector layers support visibility, locking, reordering, and image imports. Horizontal and vertical mirror modes apply to new vector objects and brush strokes. Canvas navigation uses the mouse wheel to zoom toward the pointer and right-mouse dragging to pan. Stroke width updates live while dragging the slider or typing a value.

In **Draw Mask** mode, white artwork reveals the selected effect and black eraser strokes hide it. Vector paths, filled shapes, text, imported image alpha, brush strokes, and eraser strokes can all contribute to the grayscale mask. Closing the editor or switching effect layers keeps those source objects editable; rasterization only supplies the live mask preview and final texture/VRM output. Finish a Pen path with Enter, the Finish Path button, or by clicking its first anchor; in mask mode, finishing a path with at least three points closes it to make a filled region.

Painted artwork is saved with the avatar and included in texture PNG / VRM export. Each effect layer keeps a separate editable mask document in IndexedDB. The imported mask media remains untouched in its own source slot; a separate grayscale starting-frame snapshot is stored when editing begins, and a generated grayscale mask texture is used only for the live preview and raster exports.

To run locally:

```bash
npm install
npm run dev
```

The optional MediaPipe model downloads during asset preparation now have a 12-second timeout and run in parallel, so a slow or unavailable model host will not indefinitely block Vite startup. The app can fall back to hosted tracking models.


## Camera and tracking startup

Camera startup now brings up face tracking as soon as the webcam provides its first decoded frame. Optional pose and hand models load in the background, so a slow body/hand model download cannot block face tracking. MediaPipe's local WASM and model URLs are resolved against Vite's base path; if the local WASM runtime is missing or stale, the app retries with the matching MediaPipe CDN runtime. If no face is detected after startup, the app displays a separate camera-running/no-face hint.


### Texture Paint camera controls and editable documents

Texture Paint keeps its structured path, shape, text, image, and brush data as an editable document when the editor closes. The canvas texture shown on the avatar is a non-destructive runtime preview; closing the editor persists the document without baking it into or replacing the original source texture. VRM export may still rasterize artwork because standard VRM material textures are image-based.

The Texture Paint header includes **Camera: On/Off**. Turning it off stops the webcam and freezes the avatar at its current tracked pose. **Reset Position** stops tracking and restores the avatar's original resting pose and default view framing.


### Editable effect masks and T-pose

Each effect layer stores its mask artwork as a separate editable document in IndexedDB, including vector paths, image layers, and raster brush strokes. The grayscale mask PNG is only a generated runtime/export preview; the original imported mask is saved separately as the base. Reopening Draw Mask restores the document and its layers. The Texture Paint header also provides a T-Pose control that stops webcam tracking and holds the avatar in a horizontal-arm pose.

### Per-texture visibility and source-image painting

The Texture Paint group has a per-texture **Hide paint on this texture / Show paint on this texture** button directly under **Open Texture Paint**. It affects only the selected material texture; there is no global Texture Paint visibility switch.

Inside Texture Paint, the layer list includes **Original Texture** and **Replacement Texture** source targets. Both start locked. Unlock a source target to add vector paths, shapes, text, images, or brush strokes non-destructively over that source image. The editable document is stored separately from the source image and is recomposited for preview and export. Replacing the source image resets its source-specific paint document so artwork is not accidentally carried to an unrelated image.

Unlocking an animated replacement asks for confirmation because painting captures its current frame and makes the edited result static. If the replacement must remain animated, use a **Follow UV / UV Effect** layer instead. The captured still frame is persisted with the editable replacement artwork and included in avatar presets.


### Non-destructive Follow UV masks

Follow UV masks keep three separate pieces of state: the imported mask source, a saved grayscale starting-frame snapshot used when editing, and the editable Texture Paint document. The composited mask is a runtime preview only; it is not written over the imported source file. Imported masks are interpreted as linear-light grayscale luminance multiplied by source alpha. White reveals the effect, black hides it, and gray partially reveals it. Images added as Texture Paint layers in Draw Mask use their alpha as a white stencil.

Animated masks remain animated until Draw Mask is entered. The editor asks before capturing the current frame; the original animated source file remains preserved. Use **Clear mask artwork · Restore source mask** to discard the editable changes and return to the original animated or static source. Replacing or removing a mask with editable artwork also requires confirmation. Editable mask documents and their grayscale source snapshots are included in exported avatar presets. Only explicit raster exports (texture PNG or VRM) composite the mask into an output image; editor interaction never overwrites the imported source.

Brush strokes, erasers, vector shapes, paths, and image layers are composited in their creation order. This means an eraser hides earlier artwork, while later white artwork can reveal that area again. Imported grayscale masks preserve their linear-light luminance and source alpha; images added as paint layers use their alpha channel as a white stencil.


### Krita brush presets (experimental compatibility)

Texture Paint includes a local **Brush library · Krita**. Import native `.kpp` presets or `.bundle` collections; the importer retains the original KPP resource and resolves bundle brush-tip dependencies. PNG, GIMP GBR, and GIH tips can also be imported directly. GIH image hoses support constant, incremental, random, pressure-based, and stroke-direction frame selection. Brush resources are stored in the browser's IndexedDB library, and tip data used by a stroke is embedded in that paint document so the stroke remains renderable if a library preset is later removed.

The first browser renderer targets Krita's **Pixel Brush** engine, including procedural auto tips and predefined bitmap tips. It maps size, opacity, flow, spacing, pressure sensor curves, and supported rotation inputs. Unsupported Krita engines are shown as unavailable rather than silently approximated. Pixel Brush presets that enable unsupported features such as pattern modulation, dual brushes, time-based airbrush buildup, or scatter are marked as partial compatibility. This is not yet a replacement for Krita's complete native C++ brush engine, so not every preset will render identically.

Brush strokes use Pointer Events, including tablet pen pressure, tilt, twist, and coalesced pointer samples when the browser/device exposes them. Mouse input remains supported. In Draw Mask, the color picker is replaced with a black-to-white grayscale control: black hides the Follow UV effect, white reveals it, and gray partially reveals it. The same imported preset can be used in both Texture Paint and Draw Mask.

## Included Krita starter brushes

This build includes David Revoy's `Deevad_25.01.bundle` at `public/resources/brushes/deevad-bundle_25.01.bundle`. The bundle metadata identifies the author and CC-0 license. The app installs a curated 22-preset selection into the local brush library on first use; no separate brush download or manual import is needed. The original `.kpp` files and bundle dependencies are retained.

The browser renderer currently targets compatible Krita Pixel Brush presets. Presets that depend on unsupported Krita brush engines are not silently treated as supported.

## Non-destructive Krita-brushed vector paths

Texture Paint Pen paths can use the currently selected Krita-compatible brush. The editable Bézier anchors and handles remain the source geometry; brush stamps are regenerated at render time. Select a brushed path to edit its stored brush preset, size, hardness, flow, opacity, spacing, and supported pressure settings. These controls update the avatar preview and mask preview live without converting the path to raster strokes.

The same brushed paths are supported by normal texture painting and Follow UV mask painting. PNG/VRM output is rasterized at export time; SVG export keeps the path geometry as SVG and embeds a transparent raster pass for the brush appearance where the SVG format cannot represent the brush engine directly.


### Symmetry axes and direct 3D surface painting

Texture Paint now provides visible X and Y symmetry guides. Enable Mirror X to show and use the draggable vertical cyan axis, or Mirror Y to show and use the draggable horizontal gold axis. Drag a guide on the UV canvas or enter its pixel coordinate in the X/Y fields. Axis positions are saved with the editable document and scale with the texture. Pen, Rectangle, and Ellipse use a visible crosshair and an on-canvas cursor marker.

Use **Paint on Model** to draw directly on the live 3D avatar with the selected tool and Krita-compatible brush. The editor raycasts against the avatar and writes the hit UV coordinates into the same editable document used by the UV canvas. Brush strokes, Bézier paths, rectangles, ellipses, and existing vector objects therefore remain editable. Pen anchors and tangent handles are shown in a screen-space overlay above the 3D viewport while drawing. During a gesture, the live model/UV preview is intentionally rendered at a reduced resolution and bounded update rate for responsiveness; finishing a stroke restores the full-resolution texture. The raycaster uses a cached list of visible UV-capable meshes and respects the nearest visible surface so a foreground material blocks drawing through it. A stroke is split when the pointer leaves the selected surface or crosses a detected UV discontinuity.

Direct 3D painting is UV-projected, not a geodesic surface-stroke system. Brush size and vector geometry are measured in texture pixels; UV stretching affects their apparent size on the model, and overlapping UV islands share the same texture pixels. Symmetry axes are UV-space axes, not a world-space mirror plane. VRM textures are rasterized only when exporting the model; the working paint document stays editable.
