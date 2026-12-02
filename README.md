# ChameleonVRM

![ChameleonVRM](public/preview.gif)

A webcam VTuber app that runs in your browser. Track your face, arms and hands, drive a VRM avatar, and restyle it on the fly. Version 1.0.0 ([changelog](CHANGELOG.md)).

## Features

- **Webcam tracking:** head, face, eyes, shoulders, arms and fingers, with calibration, automatic expressions, blendshape-based mouth, metric hand landmarks for fingers, and eye and mouth limit controls.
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

Run these inside the folder that contains `package.json`. Camera access needs HTTPS or `localhost`. To deploy on GitHub Pages, push to `main` with Pages set to "GitHub Actions".

## Adding examples and props

- **Example avatars:** set up the look, choose *Export as example (.zip)*, unzip into `public/avatars/` and push. Put `<name>.copyright.txt` beside an avatar to show its copyright notice.
- **Ready-made props:** drop files into `public/props/`, with an optional `<name>.copyright.txt` for attribution.

## Preparing your avatar

Bind `Blink` and the `A I U E O` mouth shapes, and bind stylised eyes to the `LookUp / LookDown / LookLeft / LookRight` presets with **Look At Type** set to **BlendShape**. `.vsfavatar` files can't run in a browser.

## Licence

Code is MIT ([LICENSE](LICENSE)). Example avatars and artwork belong to their creators (see `public/avatars/COPYRIGHT.md`).

Built with three.js, @pixiv/three-vrm, Kalidokit and MediaPipe.
