# ChameleonVRM bundled Krita brushes

The verified Deevad 2025-01 CC0 Krita resource bundle is included in this repository as `deevad-bundle_25.01.bundle`.

During `npm run dev` or `npm run build`, the preparation script verifies the bundled resource. If the file is missing, it attempts to download the official archive and extract the bundle automatically.

When Texture Paint opens, ChameleonVRM imports the curated 22 native `.kpp` presets into the browser's local IndexedDB brush library. No manual starter-pack download or installation step is required. User-imported brushes are preserved when the starter library is repaired.

To repair a missing or invalid bundled resource, run `npm run prepare-brushes`, then restart the application.

See `ATTRIBUTION.md` for author, source, license and redistribution information.
