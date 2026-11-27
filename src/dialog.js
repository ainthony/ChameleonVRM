/** A small modal: a message, optional "don't show again" box, OK / Cancel. Resolves { ok, checked }. */
export function confirmDialog({ title, body, okText = 'OK', cancelText = 'Cancel', checkLabel = '' }) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-back';
    const box = document.createElement('div');
    box.className = 'modal';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', title);
    const h = document.createElement('h2');
    h.textContent = title;
    const p = document.createElement('div');
    p.className = 'modal-body';
    for (const line of [].concat(body)) {
      const el = document.createElement('p');
      el.textContent = line;
      p.append(el);
    }
    let check = null;
    const row = document.createElement('div');
    row.className = 'modal-actions';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.textContent = okText;
    ok.className = 'primary';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = cancelText;
    row.append(cancel, ok);
    box.append(h, p);
    if (checkLabel) {
      const label = document.createElement('label');
      label.className = 'chk modal-check';
      check = document.createElement('input');
      check.type = 'checkbox';
      label.append(check, ` ${checkLabel}`);
      box.append(label);
    }
    box.append(row);
    back.append(box);

    const done = (result) => {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      resolve({ ok: result, checked: !!check?.checked });
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        done(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    ok.addEventListener('click', () => done(true));
    cancel.addEventListener('click', () => done(false));
    back.addEventListener('mousedown', (e) => e.target === back && done(false));
    document.body.append(back);
    ok.focus();
  });
}
