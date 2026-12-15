const VERSION = '1.4.0';
const SYNC_STORAGE = 'murrays-app-launcher-sync';
const search = document.querySelector('#search');
const main = document.querySelector('main');
const sectionNodes = new Map([...main.querySelectorAll('section')].map(node => [node.getAttribute('aria-labelledby'), node]));
const defaults = [...sectionNodes].map(([id, node]) => ({ id, title: node.querySelector('h2').textContent }));
let layout = { sections: defaults, redirects: {} };
let sections = [...sectionNodes.values()];
let sectionSync = false;
const sectionsDialog = document.querySelector('#sections-dialog');
const sectionsForm = document.querySelector('#sections-form');
const syncDialog = document.querySelector('#sync-dialog');
const editDialog = document.querySelector('#edit-dialog');
const editForm = document.querySelector('#edit-form');
const builtInLinks = new Map([...document.querySelectorAll('[data-app-id]')]
  .map(link => ['built-in:' + link.dataset.appId, { link, originalUrl: link.href, originalTitle: link.textContent, originalIcon: link.closest('.tile').querySelector('.tile-icon')?.getAttribute('src') || '', tile: link.closest('.tile'), section: link.closest('section').getAttribute('aria-labelledby') }]));
let editingAppId = null;
let appEditing = false;
const addDialog = document.querySelector('#add-dialog');
const syncForm = document.querySelector('#sync-form');
const addForm = document.querySelector('#add-form');
const syncButton = document.querySelector('#app-sync');
const status = document.querySelector('#sync-status');
let connection = null;
let requestNumber = 0;
let pendingApp = null;

document.querySelector('#version').textContent = 'Version ' + VERSION;

function filterApps() {
  const words = search.value.trim().toLocaleLowerCase().split(/\s+/);
  for (const section of sections) {
    const tiles = [...section.querySelectorAll('.tile')];
    for (const tile of tiles) {
      const text = [...tile.childNodes].filter(node => node.nodeName !== 'BUTTON')
        .map(node => node.textContent).join(' ').toLocaleLowerCase();
      tile.hidden = !words.every(word => text.includes(word));
    }
    section.hidden = (Boolean(search.value.trim()) || section.id === 'custom-apps') && tiles.every(tile => tile.hidden);
  }
  document.querySelector('#empty').hidden = !search.value.trim() || !sections.every(section => section.hidden);
}

function resolveSection(id) {
  return layout.redirects[id] || id;
}

function fillSections(select, selected, excluded) {
  select.replaceChildren(...layout.sections.filter(({ id }) => id !== excluded)
    .map(({ id, title }) => new Option(title, id)));
  if (selected) select.value = selected;
}

function requireSectionSync() {
  if (!sectionSync) throw new Error('Update the app sync Worker to save section changes.');
}

function addEditButton(link, id) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'edit-link';
  button.textContent = 'Edit';
  button.setAttribute('aria-label', 'Edit ' + link.textContent);
  button.addEventListener('click', () => {
    if (!connection) {
      showSync();
      return;
    }
    editingAppId = id;
    editForm.reset();
    const fields = editForm.elements;
    fields.title.value = link.textContent;
    const preview = document.querySelector('#edit-icon-preview');
    const icon = link.closest('.tile').querySelector('.tile-icon');
    preview.hidden = !icon;
    if (icon) preview.src = icon.src;
    else preview.removeAttribute('src');
    const webLink = /^https?:/.test(link.href || '');
    fields.url.closest('label').hidden = !webLink;
    fields.url.disabled = !webLink;
    fields.url.required = webLink;
    fields.url.value = webLink ? link.href : '';
    fillSections(fields.section, link.closest('section').getAttribute('aria-labelledby'));
    editForm.querySelector('.form-error').textContent = '';
    document.querySelector('#edit-title').textContent = 'Edit ' + link.textContent;
    editDialog.showModal();
  });
  link.closest('.tile').append(button);
}

for (const [id, { link }] of builtInLinks) addEditButton(link, id);

function renderApps(snapshot) {
  const { apps } = snapshot;
  sectionSync = Boolean(snapshot.layout);
  appEditing = snapshot.appEditing === true;
  layout = snapshot.layout || { sections: defaults, redirects: {} };
  for (const node of sectionNodes.values()) {
    node.querySelector('.tiles').replaceChildren();
    node.remove();
  }
  sections = layout.sections.map(({ id, title }) => {
    if (!sectionNodes.has(id)) {
      const node = document.createElement('section');
      const heading = document.createElement('h2');
      const tiles = document.createElement('ul');
      node.setAttribute('aria-labelledby', id);
      heading.id = id;
      tiles.className = 'tiles';
      node.append(heading, tiles);
      sectionNodes.set(id, node);
    }
    const node = sectionNodes.get(id);
    node.querySelector('h2').textContent = title;
    main.append(node);
    return node;
  });
  function place(tile, id) {
    sectionNodes.get(resolveSection(id)).querySelector('.tiles').append(tile);
  }
  const overrides = new Map(apps.map(app => [app.id, app]));
  for (const [id, { link, originalUrl, originalTitle, originalIcon, tile, section }] of builtInLinks) {
    const override = overrides.get(id);
    if (override?.deleted) continue;
    link.textContent = override?.title || originalTitle;
    tile.querySelector('.edit-link').setAttribute('aria-label', 'Edit ' + link.textContent);
    setIcon(tile, override?.icon ?? originalIcon);
    if (originalUrl) link.href = override?.url || originalUrl;
    place(tile, override?.section || section);
  }
  for (const app of apps) {
    if (app.id.startsWith('built-in:')) continue;
    const url = new URL(app.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
    const tile = document.createElement('li');
    tile.className = 'tile';
    const link = document.createElement('a');
    link.className = 'app';
    link.href = url.href;
    link.textContent = app.title;
    const iconPath = /^paddle\s*pack$/i.test(app.title.trim())
      ? './icons/paddle-pack.png'
      : url.hostname === 'paddling-workout-library.chalmersfamily.workers.dev'
        ? './icons/paddling-workout-library.png'
        : null;
    if (app.icon || (app.icon === undefined && iconPath)) {
      const icon = document.createElement('img');
      icon.className = 'tile-icon';
      icon.src = app.icon ?? iconPath;
      icon.width = 40;
      icon.height = 40;
      icon.alt = '';
      tile.append(icon);
    }
    tile.append(link);
    addEditButton(link, app.id);
    place(tile, app.section || 'custom-title');
  }
  filterApps();
}

async function syncApps(config, app, method = app ? 'POST' : 'GET') {
  const response = await fetch(new URL('/apps?include=overrides&layout=1', config.endpoint), {
    method,
    headers: { Authorization: 'Bearer ' + config.key, 'Content-Type': 'application/json' },
    body: app ? JSON.stringify(app) : undefined,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 401) throw new Error('Check your pairing key.');
  if (response.status === 413) throw new Error('Choose a smaller icon image.');
  if (method === 'PATCH' && response.status === 405) throw new Error('Update the app sync Worker to enable link editing.');
  if (method === 'PATCH' && response.status === 404) throw new Error('This app could not be found. Refresh the launcher and try again.');
  if (method === 'PUT' && response.status === 409) throw new Error('That section name is already in use.');
  if (response.status === 422) throw new Error('Check the selected section and refresh the launcher.');
  if (response.status === 409) throw new Error('That app link already exists.');
  if (!response.ok) throw new Error('App sync is unavailable. Check your connection and try again.');
  const apps = await response.json();
  if (Array.isArray(apps)) return { apps };
  if (!Array.isArray(apps.apps) || !apps.layout) throw new Error('Check the sync URL.');
  return apps;
}

async function refreshApps() {
  if (!connection) return;
  const request = ++requestNumber;
  try {
    const apps = await syncApps(connection);
    if (request === requestNumber) {
      renderApps(apps);
      status.textContent = '';
    }
  } catch {
    if (request === requestNumber) status.textContent = 'Could not refresh added apps.';
  }
}

function showSync() {
  syncForm.elements.endpoint.value = connection?.endpoint || '';
  syncForm.elements.key.value = '';
  syncForm.querySelector('.form-error').textContent = '';
  syncDialog.showModal();
}

function bindSubmit(form, submit) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const error = form.querySelector('.form-error');
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    error.textContent = '';
    try {
      await submit(form.elements);
    } catch (failure) {
      error.textContent = failure.message;
    } finally {
      button.disabled = false;
    }
  });
  const dialog = form.closest('dialog');
  dialog.addEventListener('cancel', event => {
    if (form.querySelector('button[type="submit"]').disabled) event.preventDefault();
  });
  form.querySelector('[data-close]').addEventListener('click', () => {
    if (!form.querySelector('button[type="submit"]').disabled) dialog.close();
  });
}

bindSubmit(syncForm, async fields => {
  const url = new URL(fields.endpoint.value);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Enter your HTTPS sync URL.');
  }
  const config = { endpoint: url.origin, key: fields.key.value.toLowerCase() };
  const apps = await syncApps(config);
  localStorage.setItem(SYNC_STORAGE, JSON.stringify(config));
  ++requestNumber;
  connection = config;
  renderApps(apps);
  status.textContent = '';
  syncButton.textContent = 'App sync settings';
  syncForm.reset();
  syncDialog.close();
});

bindSubmit(addForm, async fields => {
  const title = fields.title.value.trim();
  const url = new URL(fields.url.value.trim());
  if (!title || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Enter an app name and a valid web link.');
  }
  requireSectionSync();
  const section = fields.section.value;
  if (pendingApp?.title !== title || pendingApp?.url !== url.href || pendingApp?.section !== section) {
    pendingApp = { id: crypto.randomUUID(), title, url: url.href, section };
  }
  ++requestNumber;
  const apps = await syncApps(connection, pendingApp);
  ++requestNumber;
  search.value = '';
  renderApps(apps);
  status.textContent = 'App saved.';
  pendingApp = null;
  addForm.reset();
  addDialog.close();
});

bindSubmit(editForm, async fields => {
  requireAppEditing();
  const title = fields.title.value.trim();
  if (!title) throw new Error('Enter an app name.');
  const app = { id: editingAppId, title, section: fields.section.value };
  if (fields.removeIcon.checked) app.icon = '';
  else if (fields.icon.files.length) app.icon = await readIcon(fields.icon.files[0]);
  if (!fields.url.disabled) {
    const url = new URL(fields.url.value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2048) {
      throw new Error('Enter a valid web link.');
    }
    app.url = url.href;
  }
  ++requestNumber;
  const apps = await syncApps(connection, app, 'PATCH');
  ++requestNumber;
  renderApps(apps);
  status.textContent = 'App saved.';
  editDialog.close();
});

function requireAppEditing() {
  if (!appEditing) throw new Error('Update the app sync Worker to enable title editing, icons and deletion.');
}

function setIcon(tile, source) {
  let icon = tile.querySelector('.tile-icon');
  if (!source) {
    icon?.remove();
    return;
  }
  if (!icon) {
    icon = document.createElement('img');
    icon.className = 'tile-icon';
    icon.width = 40;
    icon.height = 40;
    icon.alt = '';
    tile.prepend(icon);
  }
  icon.src = source;
}

async function readIcon(file) {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error('Choose a PNG, JPG, WebP or GIF image under 10 MB.');
  }
  let image;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error('This image could not be opened. Choose another icon.');
  }
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 128 / Math.max(image.width, image.height));
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    const icon = canvas.toDataURL('image/png');
    if (icon.length > 90000) throw new Error('Choose a simpler or smaller icon image.');
    return icon;
  } finally {
    image.close();
  }
}

let iconSelection = 0;
editForm.elements.icon.addEventListener('change', async () => {
  const selection = ++iconSelection;
  const file = editForm.elements.icon.files[0];
  const error = editForm.querySelector('.form-error');
  error.textContent = '';
  if (!file) return;
  try {
    const source = await readIcon(file);
    if (selection !== iconSelection || editForm.elements.icon.files[0] !== file) return;
    const preview = document.querySelector('#edit-icon-preview');
    preview.src = source;
    preview.hidden = false;
    editForm.elements.removeIcon.checked = false;
  } catch (failure) {
    if (selection !== iconSelection || editForm.elements.icon.files[0] !== file) return;
    editForm.elements.icon.value = '';
    error.textContent = failure.message;
  }
});

editForm.elements.removeIcon.addEventListener('change', () => {
  if (editForm.elements.removeIcon.checked) {
    ++iconSelection;
    editForm.elements.icon.value = '';
    document.querySelector('#edit-icon-preview').hidden = true;
  }
});

document.querySelector('#delete-app').addEventListener('click', async event => {
  const save = editForm.querySelector('button[type="submit"]');
  const button = event.currentTarget;
  if (save.disabled || button.disabled) return;
  const error = editForm.querySelector('.form-error');
  error.textContent = '';
  try {
    requireAppEditing();
    if (!confirm('Delete ' + editForm.elements.title.value + ' from the launcher on all synced devices?')) return;
    button.disabled = save.disabled = true;
    ++requestNumber;
    const snapshot = await syncApps(connection, { id: editingAppId, deleted: true }, 'PATCH');
    ++requestNumber;
    renderApps(snapshot);
    status.textContent = 'App deleted from launcher.';
    editDialog.close();
  } catch (failure) {
    error.textContent = failure.message;
  } finally {
    button.disabled = save.disabled = false;
  }
});

function updateSectionForm() {
  const fields = sectionsForm.elements;
  const operation = fields.operation.value;
  const deleting = operation === 'delete';
  fields.section.closest('label').hidden = operation === 'add';
  fields.title.closest('label').hidden = deleting;
  fields.title.required = !deleting;
  fields.destination.closest('label').hidden = !deleting;
  fields.destination.required = deleting;
  fields.title.value = operation === 'rename'
    ? layout.sections.find(({ id }) => id === fields.section.value)?.title || ''
    : '';
  fillSections(fields.destination, '', fields.section.value);
  fields.destination.prepend(new Option('Choose a destination', ''));
  fields.destination.value = '';
  sectionsForm.querySelector('button[type="submit"]').textContent = {
    add: 'Add section', rename: 'Rename section', delete: 'Delete and move apps',
  }[operation];
}

sectionsForm.elements.operation.addEventListener('change', updateSectionForm);
sectionsForm.elements.section.addEventListener('change', updateSectionForm);
bindSubmit(sectionsForm, async fields => {
  requireSectionSync();
  const operation = fields.operation.value;
  ++requestNumber;
  const snapshot = await syncApps(connection, {
    operation, id: fields.section.value, title: fields.title.value.trim(), destination: fields.destination.value,
  }, 'PUT');
  ++requestNumber;
  renderApps(snapshot);
  status.textContent = { add: 'Section added.', rename: 'Section renamed.', delete: 'Section deleted and apps moved.' }[operation];
  sectionsDialog.close();
});

document.querySelector('#manage-sections').addEventListener('click', () => {
  if (!connection) return showSync();
  sectionsForm.reset();
  fillSections(sectionsForm.elements.section);
  updateSectionForm();
  sectionsForm.querySelector('.form-error').textContent = '';
  sectionsDialog.showModal();
});

search.addEventListener('input', filterApps);
syncButton.addEventListener('click', showSync);
document.querySelector('#add-app').addEventListener('click', () => {
  if (!connection) {
    showSync();
    return;
  }
  fillSections(addForm.elements.section, resolveSection('custom-title'));
  addForm.querySelector('.form-error').textContent = '';
  addDialog.showModal();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshApps();
});
window.addEventListener('online', refreshApps);
try {
  connection = JSON.parse(localStorage.getItem(SYNC_STORAGE));
} catch {
  connection = null;
}
if (connection) syncButton.textContent = 'App sync settings';
refreshApps();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(console.warn);

