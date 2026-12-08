# ChameleonVRM

![ChameleonVRM](public/preview.gif)

A webcam VTuber app that runs in your browser. Track your face, arms and hands, drive a VRM avatar, and restyle it on the fly. Version 1.0.0 ([changelog](CHANGELOG.md)).

## Features

- **Webcam tracking:** head, face, eyes, shoulders, arms and fingers, with calibration, automatic expressions, 3D arm and finger solving (the arm reaches from the hand when your elbow is out of frame), blendshape-based mouth, and eye and mouth limit controls.
- **VRM 0.x and 1.0 avatars:** upload a file or paste a link. Avatars are saved in your browser, and example avatars ship with the site.
- **Textures:** hide, recolour, colorize, replace (image, GIF, video, SVG) and add effect layers to any texture. Save a texture or its UV guide as a PNG to paint on.
- **Props:** images, GIFs, videos and 3D models (`.glb`, `.gltf`) attached to any bone, with credit notes.
- **Look:** whole-model lighting, background colour, transparent checkered background or your own picture, performance modes, picture-in-picture, a landmarks-only tracking view, hide-UI, and a button to stop all animations.
- **Export:** a `.vrm` with your textures and props built in (effect layers flattened into the textures), or a zip that ships the current look as an example avatar.

Everything runs in the browser. Avatars and settings stay on your device.

## Texture painting

Open the Textures panel, expand a texture and choose **Paint on model**. The painter opens as a workspace in the same page: the Textures panel on the left (collapsible), your avatar in the middle, the UV texture on the right. Drag the bar between the 3D view and the UV texture to resize them. Brush (GPU, Krita `.bundle` / `.kpp` brushes with preview pictures), vector pen / rectangle / ellipse paths that can stroke with those brushes, paint layers, pasted or uploaded images and SVGs, move, undo. The header has **Pause Animations**, **Camera**, **T-Pose** and **Reset Position**, and face tracking keeps driving the avatar while you paint. The symmetry axes are coloured lines in the UV texture with labelled handles; drag them or use the X / Y buttons.

Props can be painted too: each prop with a picture is listed as "Prop · name". **Draw mask** (header, or the button on each effect layer in the Textures panel) paints where that effect shows; black hides, white shows.

Where it lives: `src/studio/` (TypeScript, `npm run typecheck:studio`) is loaded the first time the painter opens. `src/paintStudio.js` hosts it on the app's own renderer, scene and camera; the model is picked with the GPU (UV pass), so it works on the animated avatar. The painter paints into one transparent GPU texture per texture, drawn straight over the original (`uPaint` in `src/flatMaterial.js`); when you stop, a picture of it is kept (`setPaintCanvas` in `src/textures.js`) for saving and for export (`bakeLayered` / `exportVrm`). Prop paintings are saved per prop.

Notes: the painter paints the original texture (recolour / replace / effect layers still show on the model but not on the UV picture). Props without a picture (colour only) cannot be painted. Resolution of new paint layers is chosen in the painter header (default 2048). Vector handles are shown on the UV texture only, since the avatar can move.

### Project files

*Save project* (painter header) writes a `.cvrmpaint` file: a zip with `project.json` and one PNG per paint layer. Opening it (button or drag and drop) restores every layer, vector path and painter setting, so the work stays editable. It stores the paint only and is matched to your model by hash; tick *Include the model* to embed the `.vrm`. Put a `.cvrmpaint` in an example zip next to the `.vrm` to ship painted layers without duplicating the model.

## Run

```bash
npm install
npm run dev
npm run build
```

Run these inside the folder that contains `package.json`. Camera access needs HTTPS or `localhost`. To deploy on GitHub Pages, push to `main` with Pages set to "GitHub Actions".

## Adding examples and props

- **Example avatars:** set up the look, choose *Export as example (.zip)*, unzip into `public/avatars/` and push. Put `<name>.copyright.txt` beside an avatar to show its copyright notice.
- **Ready-made props:** drop files into `public/props/`, with an optional `<name>.copyright.txt` for attribution.

## Preparing your avatar

Bind `Blink` and the `A I U E O` mouth shapes, and bind stylised eyes to the `LookUp / LookDown / LookLeft / LookRight` presets with **Look At Type** set to **BlendShape**. `.vsfavatar` files can't run in a browser.

## Licence

Code is MIT ([LICENSE](LICENSE)). Example avatars and artwork belong to their creators (see `public/avatars/COPYRIGHT.md`).

Built with three.js, @pixiv/three-vrm, Kalidokit and MediaPipe.

## Languages

The interface is available in English, 日本語, Español and 简体中文 (Settings > Language). The text is written in English in the code; each other language is a file in `src/i18n/` (`ja.js`, `es.js`, `zh.js`) that maps the English text to its translation, and a small translator swaps it on the page, so new screens work without extra calls. To add a language:

1. Copy `src/i18n/es.js` to `src/i18n/xx.js` and translate the values. `{0}`, `{1}` stand for names or numbers that change.
2. Add `{ code: 'xx', name: 'Name', load: () => import('./xx.js') }` to `LANGS` in `src/i18n/index.js`.
3. Run `npm run i18n:check` to see what is still missing.

New interface text goes into `src/i18n/keys.json` so the check can see it. Text without an entry simply stays English.

## Sharing an example as a zip

Open an avatar, set up its look, then **Avatars > Export example**. Share the zip (a video description, a Word tutorial). Anyone can drag it onto ChameleonVRM to load the avatar with the look already applied. This also works for models whose licence does not allow hosting them with the app. A `.vrm` dropped on its own loads the avatar; images, GIFs, videos and `.glb` files dropped on the page become props.
