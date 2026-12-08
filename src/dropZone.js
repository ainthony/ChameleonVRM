// Drag and drop onto the page: a .vrm loads as the avatar, a .zip example bundle loads the avatar with its saved
// look, and images / GIFs / videos / 3D models become props (the Props panel opens and lights up as the target).

const EXT = (name) => (name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
const PROP_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'apng', 'webp', 'avif', 'bmp', 'svg', 'mp4', 'webm', 'glb', 'gltf']);

/** What a dropped file is for: 'vrm', 'zip', 'prop' or null. */
export function dropKind(file) {
  const e = EXT(file.name);
  if (e === 'vrm') return 'vrm';
  if (e === 'zip') return 'zip';
  if (e === 'cvrmpaint') return 'project';
  if (PROP_EXT.has(e) || /^(image|video)\//.test(file.type)) return 'prop';
  return null;
}

export function initDropZone({ overlay, propsPanel, openProps, onVrm, onZip, onProject, onProps, busy, toast }) {
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  const overProps = (e) => !!e.target?.closest?.('#panel-props');

  const show = (on, e) => {
    overlay.hidden = !on;
    propsPanel.classList.toggle('drop-target', on && !!e && overProps(e));
  };

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    // images can only be props: bring up the panel they will land in
    const items = [...(e.dataTransfer.items ?? [])];
    if (items.length && items.every((i) => /^(image|video)\//.test(i.type))) openProps();
    show(true, e);
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    show(true, e);
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth || e.relatedTarget === null) { depth = 0; show(false); }
  });
  window.addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // otherwise the browser would open the file in this tab
    depth = 0;
    show(false);
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    if (busy()) return toast('Close the painter before dropping files.', 4000);
    const by = { vrm: [], zip: [], project: [], prop: [] };
    const unknown = [];
    for (const f of files) (by[dropKind(f)] ?? unknown).push(f);
    if (by.vrm.length) await onVrm(by.vrm[0]);
    else if (by.zip.length) await onZip(by.zip[0]);
    else if (by.project.length) await onProject(by.project[0]);
    if (by.prop.length) {
      if (by.vrm.length || by.zip.length) toast('The avatar is loading. Drop the props again once it is on screen.', 5000);
      else await onProps(by.prop);
    }
    if (unknown.length && !by.vrm.length && !by.zip.length && !by.project.length && !by.prop.length) toast(`Can't use ${unknown[0].name}. Drop a .vrm, a .zip example, or an image, GIF, video or .glb for props.`, 6000);
  });
}
