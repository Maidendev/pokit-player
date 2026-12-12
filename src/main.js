const { app, BrowserWindow, ipcMain, dialog, Menu, shell, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
ipcMain.handle('read-picture-notes', async (_event, mediaPath) => {
  const filename = mediaPath + '.maiden-notes.json';
  try {
    const stat = await fs.promises.stat(filename);
    if (stat.size > 16 * 1024 * 1024) throw new Error('Picture notes exceed 16 MB.');
    const data = await fs.promises.readFile(filename, 'utf8');
    return { data, revision: require('crypto').createHash('sha256').update(data).digest('hex') };
  } catch (error) {
    if (error.code === 'ENOENT') return { revision: 'local' };
    throw error;
  }
});
const transcoder = require('./transcoder');
const inspector = require('./inspector');
const loudness = require('./loudness');
const captions = require('./captions');
const { StreamDecoder } = require('./stream-decoder');
const braw = require('./braw');
const sdi = require('./sdi');
const dcp = require('./dcp');
const playlists = require('./playlists');
const editor = require('./editor');
const { autoUpdater } = require('electron-updater');

let mainWindow = null;
let streamDecoder = null; // Singleton stream decoder instance
let streamProbeCache = null; // { filePath, mtimeMs, size, probe } for the last stream start

// ─── DCP playback ────────────────────────────────────────────────────────────
// A DCP is opened by its CPL: that XML's path is "the file" everywhere else in
// the player, and src/dcp.js turns it into reels for the stream decoder.
//
// JPEG 2000 can be decoded at a fraction of its size for a fraction of the
// cost, and in software that is the difference between realtime and not.
// 'auto' starts at dcp.defaultLowres() and drops a level, for the rest of the
// session, the first time the decoder reports it cannot keep up; a number
// (0 full, 1 half, 2 quarter) is the operator overriding that.
let dcpResolution = 'auto';
let dcpAutoStep = 0;           // extra levels 'auto' has had to drop this session

/** Is this path a DCP's Composition Playlist? */
function isDcpPath(filePath) {
  return typeof filePath === 'string' && path.extname(filePath).toLowerCase() === '.xml' && dcp.isCplFile(filePath);
}

function dcpLowresFor(probe) {
  const max = dcp.maxLowres(probe);
  if (dcpResolution === 'auto') return Math.min(max, dcp.defaultLowres(probe) + dcpAutoStep);
  return Math.min(max, dcpResolution);
}

function setDcpResolution(value) {
  dcpResolution = value;
  buildMenu();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('stream-restart', { reason: 'Changing DCP decode resolution…' });
  }
}

function dcpResolutionSubmenu() {
  const item = (label, value) => ({
    label, type: 'radio', checked: dcpResolution === value, click: () => setDcpResolution(value),
  });
  return [
    item('Auto (keep playback realtime)', 'auto'),
    { type: 'separator' },
    item('Full', 0),
    item('Half', 1),
    item('Quarter', 2),
  ];
}

/**
 * For the tools that read one media file (inspector, loudness): the track
 * file of a DCP's first reel that holds what they are after.
 */
function dcpTrackFile(cplPath, which) {
  const comp = dcp.parseCpl(cplPath);
  const track = comp.reels[0] && comp.reels[0][which];
  if (!track || !track.path) throw new Error('This DCP has no ' + which + ' track file to read.');
  // These tools hand the file to ffprobe/ffmpeg as it is, and an encrypted
  // track file is noise without its key.
  if (track.keyId) throw new Error('This is not available for encrypted DCPs.');
  return track.path;
}

// ─── DCP: version files and encrypted packages ───────────────────────────────

/** Ask for the folder holding a version file's original version. → true when it helped. */
async function locateOvDialog(cplPath) {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Locate the OV (original version) DCP folder',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return false;
  const linked = dcp.linkOv(cplPath, result.filePaths[0]);
  if (linked.error) {
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Locate OV', message: 'That is not the OV for this DCP', detail: linked.error });
    return false;
  }
  return true;
}

/** Pick a KDM file and take it in. → true when a KDM was accepted and is usable now. */
async function loadKdmDialog() {
  if (!mainWindow) return false;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Load KDM',
    properties: ['openFile'],
    filters: [{ name: 'KDM', extensions: ['xml'] }, { name: 'All Files', extensions: ['*'] }],
  });
  if (result.canceled || !result.filePaths.length) return false;
  const loaded = dcp.loadKdm(result.filePaths[0]);
  if (loaded.error) {
    await dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Load KDM', message: 'This KDM cannot be used', detail: loaded.error });
    return false;
  }
  const when = (t) => { const d = new Date(t); return isNaN(d) ? String(t) : d.toLocaleString(); };
  await dialog.showMessageBox(mainWindow, {
    type: loaded.warning ? 'warning' : 'info',
    title: 'Load KDM',
    message: loaded.warning ? 'KDM loaded, but it cannot be used right now' : 'KDM loaded',
    detail: (loaded.title || 'Composition ' + loaded.cplId) + '\n' +
      loaded.keys + ' content key(s)\n' +
      'Valid from ' + when(loaded.notBefore) + '\n' +
      'Valid until ' + when(loaded.notAfter) +
      (loaded.warning ? '\n\n' + loaded.warning : ''),
  });
  return !loaded.warning;
}

/** Save this player's certificate, for whoever will issue KDMs to it. */
async function exportCertificateDialog() {
  if (!mainWindow) return;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Player Certificate',
    defaultPath: path.join(app.getPath('documents'), 'MaidenPlayer-certificate.pem'),
    filters: [{ name: 'Certificate', extensions: ['pem'] }],
  });
  if (result.canceled || !result.filePath) return;
  try {
    const out = dcp.exportCertificate(result.filePath);
    await dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Export Player Certificate',
      message: 'Certificate saved',
      detail: 'Send this file to whoever issues the KDM, and ask for a KDM made for it:\n' + out.leaf +
        '\n\nSome issuers ask for the whole certificate chain instead. That is saved beside it:\n' + out.chain +
        '\n\nThis player is:\n' + out.subject +
        '\n\nThe certificate belongs to this installation on this computer. A KDM made for it will not open on another.',
    });
  } catch (err) {
    dialog.showMessageBox(mainWindow, { type: 'error', title: 'Export Player Certificate', message: 'Could not export the certificate', detail: err.message });
  }
}

/**
 * Probe a DCP, and when the only thing in the way is something the operator
 * can supply — the OV a version file borrows from, or a KDM — ask for it and
 * try again.
 */
async function probeDcp(cplPath) {
  let info = await dcp.probe(cplPath);
  for (let tries = 0; tries < 6 && info.error && mainWindow && (info.needsOv || info.needsKdm); tries++) {
    if (info.needsOv) {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Open DCP',
        message: 'This is a version file (VF). Where is its original version (OV)?',
        detail: (info.title || '') + '\n\nA VF holds only what it changes; the rest of its picture and sound is in the OV package, ' +
          'which was not found beside it. Point MaidenPlayer at the OV folder and it will be remembered.',
        buttons: ['Locate OV Folder…', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response !== 0 || !(await locateOvDialog(cplPath))) break;
    } else {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Open DCP',
        message: 'This DCP is encrypted and needs a KDM',
        detail: info.error,
        buttons: ['Load KDM…', 'Export Player Certificate…', 'Cancel'],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 1) { await exportCertificateDialog(); break; }
      if (response !== 0 || !(await loadKdmDialog())) break;
    }
    info = await dcp.probe(cplPath);
  }
  return info;
}

/** Send a named editing command to the renderer (menu → player). */
function sendEdit(name, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('edit-command', name, payload);
}

// ─── Look & framing state (LUT + aspect-ratio masks) ─────────────────────────
// One source of truth, owned here, because the same settings are reachable
// from the View menu, from the renderer's Look panel and from keyboard
// toggles. Any change lands in updateLook(), which rebuilds the menu's
// check marks and broadcasts the whole state to the renderer. Persisted to
// userData so a LUT and mask chosen for a review survive a relaunch.
const MASK_PRESETS = [
  { key: '1.43', label: '1.43 (IMAX)', ratio: 1.43 },
  { key: '1.78', label: '1.78 (16:9)', ratio: 16 / 9 },
  { key: '1.85', label: '1.85 (Flat)', ratio: 1.85 },
  { key: '2.39', label: '2.39 (Scope)', ratio: 2.39 },
  { key: '2.40', label: '2.40', ratio: 2.40 },
  { key: '9:16', label: '9:16 (Vertical)', ratio: 9 / 16 },
  { key: '4:5', label: '4:5 (Social)', ratio: 4 / 5 },
];

const LOOK_DEFAULTS = {
  lutPath: null,
  lutEnabled: false,
  lutToSdi: true,
  maskPreset: null,        // key from MASK_PRESETS, 'custom', or null for off
  maskCustomRatio: 2.0,
  maskOpacity: 0.7,        // 1.0 = fully masked
  crosshair: false,
  actionSafe: false,
  titleSafe: false,
};
let lookState = Object.assign({}, LOOK_DEFAULTS);

function lookStatePath() {
  return path.join(app.getPath('userData'), 'look.json');
}

function loadLookState() {
  try {
    const saved = JSON.parse(fs.readFileSync(lookStatePath(), 'utf8'));
    lookState = Object.assign({}, LOOK_DEFAULTS, saved);
    // A LUT that has since been deleted must not stay armed.
    if (lookState.lutPath && !fs.existsSync(lookState.lutPath)) {
      lookState.lutPath = null;
      lookState.lutEnabled = false;
    }
  } catch (_) { /* first run */ }
}

function saveLookState() {
  try { fs.writeFileSync(lookStatePath(), JSON.stringify(lookState, null, 2)); } catch (err) {
    console.warn('[Look] Could not save look state:', err.message);
  }
}

function updateLook(partial) {
  lookState = Object.assign({}, lookState, partial || {});
  if (!lookState.lutPath) lookState.lutEnabled = false;
  saveLookState();
  buildMenu();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('look-state', lookState);
  return lookState;
}

async function openLutDialog() {
  if (!mainWindow) return;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Load LUT',
    properties: ['openFile'],
    filters: [{ name: 'LUT Files', extensions: ['cube'] }, { name: 'All Files', extensions: ['*'] }],
  });
  if (result.canceled || !result.filePaths.length) return;
  updateLook({ lutPath: result.filePaths[0], lutEnabled: true });
}

function lutSubmenu() {
  const name = lookState.lutPath ? path.basename(lookState.lutPath) : null;
  const hint = (accel) =>
    (process.platform === 'darwin' ? { accelerator: accel, registerAccelerator: false } : {});
  return [
    { label: 'Load LUT…', accelerator: 'CmdOrCtrl+U', click: () => openLutDialog() },
    {
      label: name ? 'Enable LUT — ' + name : 'Enable LUT',
      type: 'checkbox',
      checked: !!lookState.lutEnabled,
      enabled: !!lookState.lutPath,
      ...hint('U'),
      click: (item) => updateLook({ lutEnabled: item.checked }),
    },
    {
      label: 'Apply LUT to External Video Output',
      type: 'checkbox',
      checked: !!lookState.lutToSdi,
      click: (item) => updateLook({ lutToSdi: item.checked }),
    },
    { type: 'separator' },
    { label: 'Clear LUT', enabled: !!lookState.lutPath, click: () => updateLook({ lutPath: null, lutEnabled: false }) },
  ];
}

function maskSubmenu() {
  const items = [
    { label: 'Off', type: 'radio', checked: !lookState.maskPreset, click: () => updateLook({ maskPreset: null }) },
  ];
  for (const p of MASK_PRESETS) {
    items.push({
      label: p.label,
      type: 'radio',
      checked: lookState.maskPreset === p.key,
      click: () => updateLook({ maskPreset: p.key }),
    });
  }
  items.push({
    label: 'Custom (' + Number(lookState.maskCustomRatio).toFixed(2) + ')…',
    type: 'radio',
    checked: lookState.maskPreset === 'custom',
    click: () => { updateLook({ maskPreset: 'custom' }); sendEdit('toggle-look-panel', { show: true }); },
  });
  items.push({ type: 'separator' });
  items.push({ label: 'Center Crosshair', type: 'checkbox', checked: !!lookState.crosshair, click: (i) => updateLook({ crosshair: i.checked }) });
  items.push({ label: 'Action Safe (93%)', type: 'checkbox', checked: !!lookState.actionSafe, click: (i) => updateLook({ actionSafe: i.checked }) });
  items.push({ label: 'Title Safe (90%)', type: 'checkbox', checked: !!lookState.titleSafe, click: (i) => updateLook({ titleSafe: i.checked }) });
  items.push({ type: 'separator' });
  items.push({ label: 'Mask Opacity & Guides…', click: () => sendEdit('toggle-look-panel', { show: true }) });
  return items;
}

// ─── External video output (Blackmagic SDI) ───────────────────────────────
// The equivalent of RV's "Present Mode": pick a DeckLink / UltraStudio in the
// Playback menu and playback is routed out of it over SDI. The renderer owns
// the transport and tells us when to start, pause, resume and stop; the clock
// itself lives in the sdi-out helper process (see src/sdi.js for why).
let sdiOutput = null;          // active sdi.SdiOutput, or null
let sdiDevices = [];           // last enumeration from the helper
let sdiSelectedIndex = -1;     // device index, or -1 for the built-in display
let sdiLastScan = null;        // full result of the last enumeration, for diagnostics

function sdiSelectedDevice() {
  return sdiDevices.find((d) => d.index === sdiSelectedIndex) || null;
}

async function refreshSdiDevices() {
  sdiLastScan = await sdi.listDevicesDetailed();
  sdiDevices = sdiLastScan.devices || [];
  if (sdiLastScan.error) console.error('[SDI] Device enumeration:', sdiLastScan.error);
  if (sdiLastScan.stderr) console.log('[SDI] helper said:\n' + sdiLastScan.stderr.trim());
  sdiLog('scan: ' + sdiDevices.length + ' device(s) ' + JSON.stringify(sdiDevices.map((d) => ({ index: d.index, name: d.name, maxAudioChannels: d.maxAudioChannels })))
         + (sdiLastScan.error ? ' error: ' + sdiLastScan.error.split('\n')[0] : ''));
  for (const line of (sdiLastScan.stderr || '').split('\n')) if (line.trim()) sdiLog('scan: ' + line.trim());
  // A device that has been unplugged must not stay selected.
  if (sdiSelectedIndex !== -1 && !sdiSelectedDevice()) selectSdiDevice(-1);
  buildMenu();
}

function selectSdiDevice(index) {
  sdiSelectedIndex = index;
  buildMenu();
  if (mainWindow) mainWindow.webContents.send('sdi-device-changed', sdiSelectedDevice());
}

/** The Playback ▸ External Video Output submenu, rebuilt on every enumeration. */
function sdiOutputSubmenu() {
  if (!sdi.isAvailable()) {
    return [{ label: 'SDI output is not installed in this build', enabled: false }];
  }
  const items = [
    {
      label: 'Built-in Display',
      type: 'radio',
      checked: sdiSelectedIndex === -1,
      click: () => selectSdiDevice(-1),
    },
  ];
  if (sdiDevices.length === 0) {
    // "Found but unusable" and "not found" have different fixes; do not let
    // them share a label.
    items.push({
      label: sdiDevicesSeen() > 0 ? 'Blackmagic device found, but it has no usable output' : 'No Blackmagic device found',
      enabled: false,
    });
    // Put the helper's own one-line reason right in the menu, so the first
    // screenshot from a screening room already says why.
    const reason = sdiScanReason();
    if (reason) items.push({ label: '   ' + reason, enabled: false });
  }
  for (const d of sdiDevices) {
    items.push({
      label: d.name,
      type: 'radio',
      checked: sdiSelectedIndex === d.index,
      click: () => selectSdiDevice(d.index),
    });
  }
  items.push({ type: 'separator' });
  items.push({ label: 'Refresh Devices', click: () => refreshSdiDevices() });
  items.push({ label: 'Output Diagnostics…', click: () => showSdiDiagnostics() });
  return items;
}

/** The single most useful line from the last scan, for the menu. */
function sdiScanReason() {
  if (!sdiLastScan) return null;
  if (sdiLastScan.error) return sdiLastScan.error.split('\n')[0].slice(0, 90);
  const failLine = (sdiLastScan.stderr || '').split('\n').map((l) => l.trim())
    .filter((l) => l.startsWith('sdi-out:')).pop();
  return failLine ? failLine.replace(/^sdi-out:\s*/, '').slice(0, 90) : null;
}

/** How many devices the driver reported in the last scan, usable or not. */
function sdiDevicesSeen() {
  const m = /diag:devices-seen (\d+)/.exec((sdiLastScan && sdiLastScan.stderr) || '');
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Everything the helper said, in a dialog. Meant to be screenshotted by
 * someone standing at a rig we cannot see.
 */
async function showSdiDiagnostics() {
  await refreshSdiDevices();
  const r = sdiLastScan || {};
  const lines = [
    'Helper: ' + (r.helper || 'not found in this build'),
    'Exit: ' + (r.signal ? 'killed by ' + r.signal : (r.code === null ? 'did not run' : 'code ' + r.code)),
    'Devices: ' + (r.devices ? r.devices.length : 0),
    'Session log: ' + (sdiLogFile() || 'unavailable') + ' (every playout session, with the card\'s own figures)',
    '',
    '— helper stderr —',
    (r.stderr || '').trim() || '(nothing)',
    '',
    '— helper stdout —',
    (r.stdout || '').trim() || '(nothing)',
  ];
  if (r.error) lines.splice(3, 0, 'Error: ' + r.error);
  const detail = lines.join('\n');
  console.log('[SDI] Diagnostics:\n' + detail);
  if (!mainWindow) return;
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: r.devices && r.devices.length ? 'info' : 'warning',
    title: 'External Video Output — Diagnostics',
    message: r.devices && r.devices.length
      ? r.devices.length + ' Blackmagic device(s) found'
      : sdiDevicesSeen() > 0
        ? sdiDevicesSeen() + ' Blackmagic device(s) found, but none can be used for output — see the reason below'
        : 'No Blackmagic device found',
    detail,
    buttons: ['Copy to Clipboard', 'Close'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) require('electron').clipboard.writeText(detail);
}

// All supported extensions (native + transcoded + image sequences)
const VIDEO_EXTENSIONS = [
  '.mp4', '.webm', '.mkv', '.avi', '.mov', '.m4v', '.ogv', '.ogg',
  '.flv', '.wmv', '.mpg', '.mpeg', '.mxf',
  // Professional containers: MPEG-2 transport/program streams, GXF, ASF,
  // Motion JPEG 2000. Everything here demuxes in the bundled FFmpeg and is
  // routed through the stream decoder rather than the <video> element.
  '.ts', '.m2ts', '.mts', '.m2v', '.mpv', '.vob', '.gxf', '.asf', '.mj2',
  '.3gp', '.3g2',
  // Blackmagic RAW. Unlike everything above it, FFmpeg cannot open this at
  // all, so it is probed and decoded through src/braw.js instead.
  ...braw.BRAW_EXTENSIONS,
];
// Audio-only files. .ogg is already listed above. Anything FFmpeg can decode
// that Chromium cannot (WMA, AC-3, DTS, AIFF, ALAC, ...) is converted to FLAC.
const AUDIO_EXTENSIONS = [
  '.mp3', '.wav', '.wave', '.bwf', '.flac', '.aac', '.m4a', '.m4b', '.mp2', '.mp1',
  '.oga', '.opus', '.spx', '.aif', '.aiff', '.aifc', '.wma', '.caf', '.ac3', '.eac3',
  '.ec3', '.dts', '.dtshd', '.thd', '.mlp', '.mka', '.weba', '.amr', '.awb', '.ape',
  '.wv', '.tta', '.au', '.snd', '.mpc', '.ra', '.3ga', '.adts', '.w64', '.rf64', '.gsm',
];
const IMAGE_SEQ_EXTENSIONS = transcoder.IMAGE_SEQ_EXTENSIONS; // .dpx .exr .tif .tiff .png .jpg .jpeg
const ALL_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS, ...IMAGE_SEQ_EXTENSIONS];

function getIconPath() {
  if (process.platform === 'win32') {
    return path.join(__dirname, 'assets', 'icon.ico');
  }
  return path.join(__dirname, 'assets', 'icon.png');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    backgroundColor: '#13161b',
    icon: getIconPath(),
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    frame: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // The renderer keeps a body class in step with the window so CSS can hide
  // the title bar; Esc and the OS can leave fullscreen without the renderer.
  // On Windows and Linux the native menu bar (File, Edit, …) would otherwise
  // stay across the top of a fullscreen picture, so it goes with the window
  // and comes back on leaving. Accelerators keep working while it is hidden.
  mainWindow.on('enter-full-screen', () => {
    if (!mainWindow) return;
    mainWindow.setMenuBarVisibility(false);
    mainWindow.webContents.send('fullscreen-changed', true);
  });
  mainWindow.on('leave-full-screen', () => {
    if (!mainWindow) return;
    mainWindow.setMenuBarVisibility(true);
    mainWindow.webContents.send('fullscreen-changed', false);
  });

  // Handle file open from command line arguments
  const filePath = getFileFromArgs(process.argv);
  if (filePath) {
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow.webContents.send('open-file', filePath);
    });
  }

  mainWindow.webContents.on('did-finish-load', () => {
    windowLoaded = true;
    if (pendingOpenFile) {
      const p = pendingOpenFile;
      pendingOpenFile = null;
      mainWindow.webContents.send('open-file', p);
    }
  });
  mainWindow.on('closed', () => { windowLoaded = false; });

  buildMenu();
}

function getFileFromArgs(argv) {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) continue;
    const ext = path.extname(arg).toLowerCase();
    if (ALL_EXTENSIONS.includes(ext) && fs.existsSync(arg)) {
      return arg;
    }
    // A DCP folder, or its ASSETMAP / CPL, dropped on the app icon.
    if (fs.existsSync(arg) && dcp.resolve(arg)) return arg;
  }
  return null;
}

function buildMenu() {
  // Playback keys (Space, J/K/L, arrows, F, M) are owned by the renderer's
  // keydown handler so the J/K/L shuttle keeps a single source of truth.
  // Registering the same keys as menu accelerators fires both handlers, which
  // cancel each other out — Space would play and immediately pause again.
  // macOS can show the accelerator in the menu without registering it; on
  // Windows/Linux registerAccelerator is ignored, so the key is omitted there.
  const hint = (accel) =>
    (process.platform === 'darwin' ? { accelerator: accel, registerAccelerator: false } : {});

  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open File…',
          accelerator: 'CmdOrCtrl+O',
          click: () => openFileDialog(),
        },
        {
          label: 'Open Image Sequence…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => openImageSequenceDialog(),
        },
        {
          label: 'Open DCP…',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => openDcpDialog(),
        },
        {
          label: 'Load KDM…',
          click: () => loadKdmDialog(),
        },
        {
          label: 'Export Player Certificate…',
          click: () => exportCertificateDialog(),
        },
        { type: 'separator' },
        {
          label: 'Playlists…',
          accelerator: 'CmdOrCtrl+Shift+P',
          click: () => { if (mainWindow) mainWindow.webContents.send('toggle-playlist'); },
        },
        { type: 'separator' },
        // ── QuickTime 7 Pro-style utilities. Everything here saves a NEW file
        //    through src/editor.js; the source is never modified.
        {
          label: 'Save Current Frame…',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendEdit('save-frame'),
        },
        {
          label: 'Export…',
          accelerator: 'CmdOrCtrl+E',
          click: () => sendEdit('export', { range: 'auto' }),
        },
        { type: 'separator' },
        {
          label: 'Append Movie…',
          click: () => sendEdit('append-movie'),
        },
        {
          label: 'Combine Movies…',
          accelerator: 'CmdOrCtrl+Shift+B',
          click: () => sendEdit('toggle-combine-panel'),
        },
        {
          label: 'Audio',
          submenu: [
            { label: 'Extract Audio as WAV…', click: () => sendEdit('audio-op', { op: 'extract', format: 'wav' }) },
            { label: 'Extract Audio as AIFF…', click: () => sendEdit('audio-op', { op: 'extract', format: 'aiff' }) },
            { label: 'Extract Audio, Original Codec (MOV)…', click: () => sendEdit('audio-op', { op: 'extract', format: 'copy' }) },
            { type: 'separator' },
            { label: 'Remove Audio…', click: () => sendEdit('audio-op', { op: 'remove' }) },
            { label: 'Replace Audio…', click: () => sendEdit('audio-op', { op: 'replace' }) },
            { label: 'Add Audio Track…', click: () => sendEdit('audio-op', { op: 'add' }) },
            { type: 'separator' },
            { label: 'Mute Channels…', click: () => sendEdit('audio-op', { op: 'mute' }) },
          ],
        },
        { type: 'separator' },
        {
          label: 'Load Caption / Subtitle File…',
          accelerator: 'CmdOrCtrl+Shift+C',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('load-caption-file');
          },
        },
        {
          label: 'Extract Embedded Captions (CEA-608)',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('extract-embedded-captions');
          },
        },
        {
          label: 'Load Secondary Audio…',
          accelerator: 'CmdOrCtrl+Shift+A',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('load-secondary-audio');
          },
        },
        { type: 'separator' },
        {
          label: 'File Info',
          accelerator: 'CmdOrCtrl+I',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-file-info');
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // Text-editing roles so marker names can be cut, copied and pasted —
        // on macOS Cmd-C/V in an input only work when these roles exist.
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        // Copy / Paste are ours, not roles: with an In→Out selection and no
        // text field focused, Copy puts the clip on the clipboard and Paste
        // offers Insert / Overwrite into the movie in THIS window — the
        // QuickTime 7 Pro move, across windows. In a text field the renderer
        // falls back to ordinary text copy/paste.
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => sendEdit('copy') },
        { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => sendEdit('paste') },
        { role: 'selectAll' },
        { type: 'separator' },
        // ── In / Out selection (I and O, as in every NLE)
        { label: 'Set In Point', ...hint('I'), click: () => sendEdit('set-in') },
        { label: 'Set Out Point', ...hint('O'), click: () => sendEdit('set-out') },
        { label: 'Go to In Point', ...hint('Shift+I'), click: () => sendEdit('go-in') },
        { label: 'Go to Out Point', ...hint('Shift+O'), click: () => sendEdit('go-out') },
        { label: 'Clear In and Out', accelerator: 'CmdOrCtrl+Shift+X', click: () => sendEdit('clear-in-out') },
        { label: 'Play In to Out', click: () => sendEdit('play-selection') },
        { type: 'separator' },
        // ── Start timecode: override the embedded (or missing) source TC so the
        // whole movie — display, markers, In/Out, exports — reads from a new start.
        { label: 'Set Start Timecode…', accelerator: 'CmdOrCtrl+Shift+T', click: () => sendEdit('set-start-timecode') },
        { type: 'separator' },
        { label: 'Trim to Selection…', click: () => sendEdit('export', { range: 'selection', title: 'Trim to Selection' }) },
        { label: 'Delete Selection…', click: () => sendEdit('delete-selection') },
        { label: 'Copy Selection to Clip Bin', accelerator: 'CmdOrCtrl+B', click: () => sendEdit('copy-selection') },
        { type: 'separator' },
        // ── Markers (M, as in Resolve / Premiere; Shift+M is now Mute)
        { label: 'Add Marker', ...hint('M'), click: () => sendEdit('add-marker') },
        { label: 'Delete Marker at Playhead', ...hint('Alt+M'), click: () => sendEdit('delete-marker') },
        { label: 'Next Marker', ...hint('Shift+Down'), click: () => sendEdit('next-marker') },
        { label: 'Previous Marker', ...hint('Shift+Up'), click: () => sendEdit('prev-marker') },
        { label: 'Markers Panel', accelerator: 'CmdOrCtrl+Shift+M', click: () => sendEdit('toggle-markers-panel') },
        { label: 'Export Markers…', click: () => sendEdit('export-markers') },
        { label: 'Clear All Markers', click: () => sendEdit('clear-markers') },
      ],
    },
    {
      label: 'Playback',
      submenu: [
        {
          label: 'Play / Pause',
          ...hint('Space'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('playback-toggle');
          },
        },
        {
          label: 'Loop Playback',
          // Cmd-L, as in QuickTime. Bare L stays shuttle forward (J/K/L), so
          // this one IS registered rather than only hinted.
          accelerator: 'CmdOrCtrl+L',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-loop');
          },
        },
        {
          // Present Mode, in RV's terms: route playback out of a Blackmagic
          // device over SDI. Devices are enumerated by the sdi-out helper.
          label: 'External Video Output',
          submenu: sdiOutputSubmenu(),
        },
        {
          label: 'DCP Decode Resolution',
          submenu: dcpResolutionSubmenu(),
        },
        { type: 'separator' },
        {
          label: 'Shuttle Forward',
          ...hint('L'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('shuttle', 1);
          },
        },
        {
          label: 'Shuttle Backward',
          ...hint('J'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('shuttle', -1);
          },
        },
        { type: 'separator' },
        {
          label: 'Jump Forward 1s',
          ...hint('CmdOrCtrl+Right'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('seek-relative', 1);
          },
        },
        {
          label: 'Jump Backward 1s',
          ...hint('CmdOrCtrl+Left'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('seek-relative', -1);
          },
        },
        { type: 'separator' },
        {
          label: 'Next Frame',
          ...hint('Right'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('frame-step', 1);
          },
        },
        {
          label: 'Previous Frame',
          ...hint('Left'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('frame-step', -1);
          },
        },
        { type: 'separator' },
        {
          label: 'Volume Up',
          ...hint('Up'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('volume-change', 0.05);
          },
        },
        {
          label: 'Volume Down',
          ...hint('Down'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('volume-change', -0.05);
          },
        },
        {
          // Bare M now drops a marker (the NLE convention the client asked
          // for); mute moved one modifier over.
          label: 'Mute / Unmute',
          ...hint('Shift+M'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-mute');
          },
        },
        { type: 'separator' },
        {
          label: 'Toggle Fullscreen',
          ...hint('F'),
          click: () => {
            if (mainWindow) {
              mainWindow.setFullScreen(!mainWindow.isFullScreen());
            }
          },
        },
        // Picture only: no title bar, transport, meters or big play button,
        // even while paused — for screenshots and client viewing. The
        // renderer owns the state, so the shortcut lives there too.
        {
          label: 'Presentation Fullscreen',
          ...hint('CmdOrCtrl+F'),
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-presentation');
          },
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Quarter Size (25%)',
          accelerator: 'CmdOrCtrl+1',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('set-window-size', 0.25);
          },
        },
        {
          label: 'Half Size (50%)',
          accelerator: 'CmdOrCtrl+2',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('set-window-size', 0.5);
          },
        },
        {
          label: 'Full Size (100%)',
          accelerator: 'CmdOrCtrl+3',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('set-window-size', 1.0);
          },
        },
        { type: 'separator' },
        {
          label: 'GOP / Data Rate Strip',
          accelerator: 'CmdOrCtrl+G',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-gop-strip');
          },
        },
        {
          label: 'Audio Meters & Loudness',
          // Cmd/Ctrl+L now belongs to Loop Playback. Shift+L keeps the "L for
          // loudness" mnemonic and is one modifier away from the old key.
          accelerator: 'CmdOrCtrl+Shift+L',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('toggle-audio-panel');
          },
        },
        { type: 'separator' },
        // ── Look & framing: LUT preview and aspect-ratio masks for VFX review
        {
          label: 'Look & Framing Panel',
          accelerator: 'CmdOrCtrl+Shift+F',
          click: () => sendEdit('toggle-look-panel'),
        },
        { label: 'LUT', submenu: lutSubmenu() },
        { label: 'Aspect Ratio Mask', submenu: maskSubmenu() },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Keyboard Shortcuts',
          click: () => {
            if (mainWindow) mainWindow.webContents.send('show-shortcuts');
          },
        },
        { type: 'separator' },
        {
          label: 'Check for Updates…',
          click: () => checkForUpdates(true),
        },
        {
          label: 'Show Update Log…',
          click: () => {
            const file = updaterLogFile();
            if (!file) return;
            if (fs.existsSync(file)) shell.showItemInFolder(file);
            else shell.openPath(path.dirname(file));
          },
        },
        { type: 'separator' },
        {
          label: 'About',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About MaidenPlayer',
              message: `MaidenPlayer v${app.getVersion()}`,
              detail:
                'A professional cross-platform video player.\n' +
                'Supports ProRes, DNxHD/DNxHR, image sequences, and more.\n' +
                'Instant streaming playback — no transcode wait.\n' +
                'Source timecode display from embedded metadata.\n' +
                'Built with Electron + ffmpeg.\n\nMIT License',
            });
          },
        },
      ],
    },
  ];

  if (process.platform === 'darwin') {
    template.unshift({
      label: app.getName(),
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    });
  }

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ──────────────────────────────────────────────
// File dialogs
// ──────────────────────────────────────────────

async function openFileDialog() {
  if (!mainWindow) return;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Media File',
    properties: ['openFile'],
    filters: [
      {
        name: 'Audio Files',
        extensions: AUDIO_EXTENSIONS.map((e) => e.slice(1)).concat('ogg'),
      },
      {
        name: 'Video Files',
        extensions: [
          'mp4', 'webm', 'mkv', 'avi', 'mov', 'm4v', 'ogv', 'ogg',
          'flv', 'wmv', 'mpg', 'mpeg', 'mxf',
          'ts', 'm2ts', 'mts', 'm2v', 'mpv', 'vob', 'gxf', 'asf', 'mj2',
          '3gp', '3g2', 'braw',
        ],
      },
      {
        name: 'Image Sequence Files',
        extensions: ['dpx', 'exr', 'tif', 'tiff', 'png', 'jpg', 'jpeg'],
      },
      {
        // Any file of the package opens the composition; File ▸ Open DCP…
        // takes the folder itself.
        name: 'DCP (ASSETMAP, CPL or track file)',
        extensions: ['xml', 'mxf'],
      },
      { name: 'All Files', extensions: ['*'] },
    ],
  });

  if (!result.canceled && result.filePaths.length > 0) {
    mainWindow.webContents.send('open-file', result.filePaths[0]);
  }
}

/** A DCP is a folder, so it gets a folder picker of its own. */
async function openDcpDialog() {
  if (!mainWindow) return;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open DCP (select the DCP folder)',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return;
  const folder = result.filePaths[0];
  if (!dcp.resolve(folder)) {
    dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Open DCP',
      message: 'That folder is not a DCP',
      detail: 'A DCP folder holds an ASSETMAP, a CPL and the picture and sound MXF track files.\n\n' + folder,
    });
    return;
  }
  mainWindow.webContents.send('open-file', folder);
}

async function openImageSequenceDialog() {
  if (!mainWindow) return;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open Image Sequence (select any frame)',
    properties: ['openFile'],
    filters: [
      {
        name: 'Image Sequence Files',
        extensions: ['dpx', 'exr', 'tif', 'tiff', 'png', 'jpg', 'jpeg'],
      },
      { name: 'All Files', extensions: ['*'] },
    ],
  });

  if (!result.canceled && result.filePaths.length > 0) {
    mainWindow.webContents.send('open-image-sequence', result.filePaths[0]);
  }
}

// ──────────────────────────────────────────────
// IPC Handlers
// ──────────────────────────────────────────────

ipcMain.handle('open-file-dialog', async () => {
  await openFileDialog();
});

ipcMain.handle('open-image-sequence-dialog', async () => {
  await openImageSequenceDialog();
});

// ─── Playlists ───────────────────────────────────────────────────────────────
// Named lists of media files (src/playlists.js), one small file each in
// Documents/MaidenPlayer Playlists, built and played from the panel that
// slides in from the left.
// MAIDENPLAYER_PLAYLIST_DIR points it somewhere else, for testing.
const playlistDir = () => process.env.MAIDENPLAYER_PLAYLIST_DIR || path.join(app.getPath('documents'), 'MaidenPlayer Playlists');
const guarded = (fn) => async (_event, arg) => {
  try { return await fn(arg); } catch (err) { console.error('[Main] Playlist:', err.message); return { error: err.message }; }
};
ipcMain.handle('playlist-list', async () => { try { return playlists.list(); } catch (err) { console.error('[Main] Playlist list:', err.message); return []; } });
ipcMain.handle('playlist-load', guarded((file) => playlists.load(file)));
ipcMain.handle('playlist-save', guarded((playlist) => playlists.save(playlist || {})));
ipcMain.handle('playlist-delete', guarded((file) => playlists.remove(file)));
ipcMain.handle('playlist-item-info', guarded((itemPath) => playlists.itemInfo(itemPath)));
ipcMain.handle('playlist-open-folder', async () => {
  const dir = playlistDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* openPath reports it */ }
  return shell.openPath(dir);
});
ipcMain.handle('playlist-add-files', async () => {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Add to Playlist',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media Files', extensions: [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS].map((e) => e.replace(/^\./, '')) },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});
ipcMain.handle('playlist-add-folder', async () => {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Add a DCP to the Playlist (select the DCP folder)',
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return [];
  if (!dcp.resolve(result.filePaths[0])) {
    await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: 'Add to Playlist', message: 'That folder is not a DCP',
      detail: 'Use Add files… for ordinary media. A DCP folder holds an ASSETMAP, a CPL and MXF track files.\n\n' + result.filePaths[0],
    });
    return [];
  }
  return result.filePaths;
});

ipcMain.handle('open-dcp-dialog', async () => {
  await openDcpDialog();
});

/**
 * Does this path belong to a DCP? Resolves to { cplPath, title } — the CPL is
 * what the renderer then opens — or null for an ordinary file. A package with
 * several compositions asks which one, unless the CPL itself was picked.
 */
ipcMain.handle('dcp-resolve', async (_event, inputPath) => {
  try {
    const found = dcp.resolve(inputPath);
    if (!found) return null;
    let chosen = found.cpls.find((c) => c.path === found.preferred) || found.cpls[0];
    const pickedOne = path.extname(inputPath).toLowerCase() === '.xml' && isDcpPath(inputPath) ||
                      path.extname(inputPath).toLowerCase() === '.mxf';
    if (found.cpls.length > 1 && !pickedOne && mainWindow) {
      const shown = found.cpls.slice(0, 8);
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'question',
        title: 'Open DCP',
        message: 'This DCP holds ' + found.cpls.length + ' compositions. Which one?',
        buttons: shown.map((c) => c.title).concat('Cancel'),
        cancelId: shown.length,
        defaultId: 0,
      });
      if (response >= shown.length) return { canceled: true };
      chosen = shown[response];
    }
    console.log('[Main] DCP:', chosen.title, '→', chosen.path);
    return { cplPath: chosen.path, title: chosen.title };
  } catch (err) {
    console.error('[Main] DCP resolve error:', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('get-file-stats', async (_event, filePath) => {
  try {
    if (isDcpPath(filePath)) {
      // The CPL is a 2 kB XML; what the operator means by "the file" is the
      // package, so report the folder and the weight of its track files.
      const comp = dcp.parseCpl(filePath);
      const stats = fs.statSync(filePath);
      let size = 0;
      for (const r of comp.reels) {
        for (const t of [r.picture, r.sound]) {
          if (t && t.path) { try { size += fs.statSync(t.path).size; } catch (_) { /* missing */ } }
        }
      }
      return {
        size,
        created: stats.birthtime.toISOString(),
        modified: stats.mtime.toISOString(),
        name: comp.title,
        extension: 'dcp',
        directory: comp.dir,
      };
    }
    const stats = fs.statSync(filePath);
    return {
      size: stats.size,
      created: stats.birthtime.toISOString(),
      modified: stats.mtime.toISOString(),
      name: path.basename(filePath),
      extension: path.extname(filePath).toLowerCase().replace('.', ''),
      directory: path.dirname(filePath),
    };
  } catch (err) {
    return null;
  }
});

// Probe file codec info
ipcMain.handle('probe-file', async (_event, filePath) => {
  console.log('[Main] IPC: probe-file', filePath);
  try {
    // .braw has no FFmpeg demuxer — probing it with ffmpeg reports an invalid
    // file rather than a codec, so the Blackmagic decoder answers instead.
    if (braw.isBrawFile(filePath)) {
      const info = await braw.probe(filePath);
      console.log('[Main] Probe result: braw', info.codecFriendly, info.width + 'x' + info.height);
      return info;
    }
    // A DCP's CPL: the composition answers, not ffmpeg (which sees an XML).
    if (isDcpPath(filePath)) {
      const info = await probeDcp(filePath);
      if (info.error) console.error('[Main] DCP probe:', info.error);
      else console.log('[Main] Probe result: dcp', info.codecFriendly, info.width + 'x' + info.height,
        info.dcp.reels.length + ' reel(s)', info.dcp.totalFrames + ' frames @ ' + info.fps);
      return info;
    }

    const result = await transcoder.probeFile(filePath);
    console.log('[Main] Probe result:', result.codec, result.codecFriendly, 'transcode:', result.needsTranscode);
    return result;
  } catch (err) {
    console.error('[Main] Probe error:', err.message);
    return { error: err.message };
  }
});

// Deep inspection for the "Check It" panel (ffprobe JSON, not the playback probe)
ipcMain.handle('inspect-file', async (_event, filePath) => {
  console.log('[Main] IPC: inspect-file', filePath);
  try {
    // inspector.js is ffprobe-based, and ffprobe cannot read .braw. Return the
    // decoder's own metadata rather than an ffprobe parse failure.
    if (braw.isBrawFile(filePath)) {
      return await braw.inspect(filePath);
    }
    // A DCP: inspect the first reel's picture track file, and report the
    // sound track file's audio with it. The picture file alone says "no
    // audio", and the player believed it: no meters, and — once another file
    // had set the audio graph up — sound routed nowhere, which froze playback.
    if (isDcpPath(filePath)) {
      const inspection = await inspector.inspectFile(dcpTrackFile(filePath, 'picture'));
      try {
        const sound = await inspector.inspectFile(dcpTrackFile(filePath, 'sound'));
        inspection.audio = sound.audio || [];
      } catch (_) { /* no sound reel: the picture's answer stands */ }
      return inspection;
    }

    return await inspector.inspectFile(filePath);
  } catch (err) {
    console.error('[Main] Inspect error:', err.message);
    return { error: err.message };
  }
});

// Per-frame picture types + sizes for the GOP / data-rate strip
ipcMain.handle('probe-frames', async (_event, filePath, startTime, duration) => {
  try {
    if (isDcpPath(filePath)) filePath = dcpTrackFile(filePath, 'picture');
    return await inspector.probeFrames(filePath, startTime, duration);
  } catch (err) {
    console.error('[Main] Frame probe error:', err.message);
    return { error: err.message };
  }
});

// Whether deep inspection is usable at all, so the UI can degrade gracefully
ipcMain.handle('inspector-available', async () => inspector.isAvailable());

// Offline program-loudness measurement (BS.1770 via ebur128)
ipcMain.handle('measure-loudness', async (event, filePath, options) => {
  console.log('[Main] IPC: measure-loudness', filePath, options);
  try {
    // A DCP's sound is its own track file. Only a single-reel package can be
    // measured this way — a programme figure for one reel of several would be
    // a wrong number presented as the right one.
    if (isDcpPath(filePath)) {
      const comp = dcp.parseCpl(filePath);
      if (comp.reels.length > 1) {
        return { error: 'Loudness measurement is not available for multi-reel DCPs yet (' + comp.reels.length + ' reels).' };
      }
      filePath = dcpTrackFile(filePath, 'sound');
    }
    const measurement = await loudness.measureLoudness(filePath, Object.assign({}, options, {
      onProgress: (pct) => {
        if (!event.sender.isDestroyed()) event.sender.send('loudness-progress', pct);
      },
    }));
    return measurement;
  } catch (err) {
    console.error('[Main] Loudness error:', err.message);
    return { error: err.message };
  }
});

// Load a sidecar caption/subtitle file (§3)
ipcMain.handle('load-caption-file', async (_event, filePath, fps) => {
  console.log('[Main] IPC: load-caption-file', filePath);
  try {
    return captions.loadSidecar(filePath, fps);
  } catch (err) {
    console.error('[Main] Caption load error:', err.message);
    return { error: err.message };
  }
});

// Extract embedded CEA-608 captions from the media file itself (§3)
ipcMain.handle('extract-embedded-captions', async (_event, filePath) => {
  console.log('[Main] IPC: extract-embedded-captions', filePath);
  try {
    const outputPath = transcoder.makeTempPath('.srt');
    return await captions.extractEmbedded608(filePath, outputPath);
  } catch (err) {
    console.error('[Main] Embedded caption error:', err.message);
    return { error: err.message };
  }
});

// Pick a sidecar caption file
ipcMain.handle('open-caption-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Load Caption / Subtitle File',
    properties: ['openFile'],
    filters: [
      {
        name: 'Caption & Subtitle Files',
        extensions: ['srt', 'vtt', 'webvtt', 'scc', 'ttml', 'itt', 'dfxp', 'xml', 'stl'],
      },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return result.canceled ? null : result.filePaths[0];
});

// Pick a secondary audio file for sync checking (§5)
ipcMain.handle('open-secondary-audio-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Load Secondary Audio File',
    properties: ['openFile'],
    filters: [
      { name: 'Audio Files', extensions: ['wav', 'aiff', 'aif', 'mp3', 'aac', 'm4a', 'flac', 'mxf'] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('check-loudness-target', async (_event, measurement, targetKey) => {
  try {
    return loudness.checkAgainstTarget(measurement, targetKey);
  } catch (err) {
    return { error: err.message };
  }
});

// Transcode ProRes/DNX/etc. to H.264
ipcMain.handle('transcode-file', async (event, filePath) => {
  console.log('[Main] IPC: transcode-file', filePath);
  try {
    const probe = await transcoder.probeFile(filePath);
    if (!probe.needsTranscode) {
      console.log('[Main] File does not need transcoding');
      return { outputPath: null, alreadyNative: true, probe };
    }

    console.log('[Main] Starting transcode:', probe.codecFriendly, '→ H.264');
    const outputPath = await transcoder.transcodeToH264(filePath, probe, (pct) => {
      if (mainWindow) mainWindow.webContents.send('transcode-progress', pct);
    });

    console.log('[Main] Transcode complete:', outputPath);
    return { outputPath, alreadyNative: false, probe };
  } catch (err) {
    console.error('[Main] Transcode error:', err.message);
    return { error: err.message };
  }
});

// Detect image sequence from a sample file
ipcMain.handle('detect-image-sequence', async (_event, samplePath) => {
  console.log('[Main] IPC: detect-image-sequence', samplePath);
  try {
    const info = transcoder.detectImageSequence(samplePath);
    console.log('[Main] Sequence detection result:', info ? info.count + ' frames' : 'not a sequence');
    return info; // null if not a sequence
  } catch (err) {
    console.error('[Main] Sequence detection error:', err.message);
    return { error: err.message };
  }
});

// Render image sequence to playable MP4
ipcMain.handle('render-image-sequence', async (_event, seqInfo, fps) => {
  console.log('[Main] IPC: render-image-sequence', seqInfo.count, 'frames @', fps, 'fps');
  try {
    const outputPath = await transcoder.renderImageSequence(seqInfo, fps, (pct) => {
      if (mainWindow) mainWindow.webContents.send('transcode-progress', pct);
    });
    console.log('[Main] Sequence render complete:', outputPath);
    return { outputPath };
  } catch (err) {
    console.error('[Main] Sequence render error:', err.message);
    return { error: err.message };
  }
});

// ──────────────────────────────────────────────
// Stream Decode IPC Handlers (v1.1.0)
// ──────────────────────────────────────────────

ipcMain.handle('start-stream', async (_event, filePath, seekTime = 0) => {
  console.log('[Main] IPC: start-stream', filePath, 'seek:', seekTime);
  try {
    // Probe the file first. Every seek restarts the stream, and re-running
    // ffmpeg -i on a large file for each one added a noticeable delay, so the
    // last result is reused while the file on disk is unchanged.
    let probe;
    const stat = fs.statSync(filePath);
    if (streamProbeCache && streamProbeCache.filePath === filePath &&
        streamProbeCache.mtimeMs === stat.mtimeMs && streamProbeCache.size === stat.size) {
      probe = streamProbeCache.probe;
    } else {
      probe = isDcpPath(filePath) ? await dcp.probe(filePath) : await transcoder.probeFile(filePath);
      if (probe.error) {
        return { error: probe.error };
      }
      streamProbeCache = { filePath, mtimeMs: stat.mtimeMs, size: stat.size, probe };
    }

    // Create or reuse stream decoder
    if (!streamDecoder) {
      streamDecoder = new StreamDecoder();
    }

    // DCP: how much of the JPEG 2000 to decode, and what to do when even
    // that is not realtime on this machine.
    const isDcp = dcp.isDcpProbe(probe);
    streamDecoder.dcpLowres = isDcp ? dcpLowresFor(probe) : null;
    streamDecoder.onTooSlow = !isDcp ? null : (m) => {
      if (dcpResolution !== 'auto') return;           // the operator chose; leave it
      if (m.lowres >= dcp.maxLowres(probe)) return;   // nothing lower worth showing
      dcpAutoStep += 1;
      console.log('[Main] DCP decode at ' + m.rate.toFixed(1) + ' fps is under ' + m.fps +
                  ' — dropping to resolution level ' + dcpLowresFor(probe));
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('stream-restart', {
          reason: 'Lowering DCP decode resolution to keep playback realtime…',
        });
      }
    };

    // Wire up callbacks to send data to renderer
    streamDecoder.onData = (chunk) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        // Send as Buffer (Electron serializes to ArrayBuffer)
        mainWindow.webContents.send('stream-data', chunk);
      }
    };

    streamDecoder.onEnd = () => {
      console.log('[Main] Stream ended');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('stream-end');
      }
    };

    streamDecoder.onError = (msg) => {
      console.error('[Main] Stream error:', msg);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('stream-error', msg);
      }
    };

    streamDecoder.onProgress = (time) => {
      // Could send progress updates if needed
    };

    // Start the stream
    streamDecoder.start(filePath, probe, seekTime);

    // Return probe info so renderer knows codec details, duration, audio etc.
    return { probe, seekTime };
  } catch (err) {
    console.error('[Main] start-stream error:', err.message);
    return { error: err.message };
  }
});

// Backpressure: the renderer asks the decoder to hold off once it has enough
// media buffered ahead, so a fast decode cannot saturate the UI thread.
ipcMain.handle('set-stream-flow', async (_event, shouldFlow) => {
  if (!streamDecoder) return false;
  if (shouldFlow) streamDecoder.resumeFlow();
  else streamDecoder.pauseFlow();
  return true;
});

// ─── SDI output IPC ────────────────────────────────────────────────────────

ipcMain.handle('sdi-get-state', async () => ({
  available: sdi.isAvailable(),
  device: sdiSelectedDevice(),
}));

/**
 * Start routing the current media to the selected device.
 * opts: { source, isImageSequence, startFrame, startTime, loop, startPaused,
 *         width, height, fps }
 */
ipcMain.handle('sdi-start', async (_event, opts) => {
  const device = sdiSelectedDevice();
  if (!device) return { error: 'No external video device is selected.' };
  // The SDI decode reads one media file; a DCP is reels behind a playlist and
  // that path has not been built or tested against a card.
  if (isDcpPath(opts.source)) {
    return { error: 'DCP playback is on the desktop only for now — it is not yet routed to external video output.' };
  }

  // Ask the DEVICE which of its modes fits — never the static table, since the
  // card is the authority on what it can drive.
  const mode = sdi.chooseDeviceMode(device, { width: opts.width, height: opts.height, fps: opts.fps });
  if (!mode) {
    return { error: device.name + ' offers no output mode for ' + opts.width + 'x' + opts.height +
                    ' at ' + opts.fps + ' fps over SDI.' };
  }

  // The previous helper owns the card. Let it exit — and the driver release
  // the output — before the next one asks for it, or that one fails with
  // "another application is using this device" and the badge goes red. A
  // seek or a loop toggle is exactly this restart.
  if (sdiOutput) await sdiOutput.stop();
  sdiOutput = new sdi.SdiOutput();
  sdiOutput.onLog = sdiLog;

  const send = (payload) => { if (mainWindow) mainWindow.webContents.send('sdi-status', payload); };
  let holdOnFirstPlay = !!opts.startPaused;
  sdiOutput.onStatus = (st) => {
    const state = st.split(' ')[0];
    if (state === 'playing' && holdOnFirstPlay) {
      // Media is paused in the player: preroll, then hold the first frame.
      holdOnFirstPlay = false;
      sdiOutput.pause();
    }
    send({ state, detail: st, device: device.name, mode: mode.name });
  };
  sdiOutput.onError = (msg) => send({ state: 'error', detail: msg, device: device.name, mode: mode.name });
  sdiOutput.onEnd = () => send({ state: 'ended', device: device.name, mode: mode.name });

  // The clip's sound goes out embedded with the picture. The renderer passes
  // what the probe counted; how many channels the device can carry is its
  // own business (maxAudioChannels, from the helper's enumeration).
  const audio = opts.isImageSequence ? null : sdi.planAudio(opts, device);

  const ok = sdiOutput.start({
    deviceIndex: device.index,
    mode,
    source: opts.source,
    isImageSequence: !!opts.isImageSequence,
    startFrame: opts.startFrame,
    firstFrame: opts.firstFrame,
    startTime: opts.startTime,
    loop: !!opts.loop,
    // The projector gets the LUT only when the user has asked for it on the
    // external output too — a grading LUT on the desktop is not always meant
    // for the room.
    lut: (lookState.lutEnabled && lookState.lutToSdi && lookState.lutPath) ? lookState.lutPath : null,
    audio,
  });
  if (!ok) return { error: sdi.MISSING_HELPER_MESSAGE };
  const summary = audio ? audio.outChannels + '-channel audio (' + audio.channels + ' in ' + audio.streams + ' stream(s))' : 'picture only';
  console.log('[SDI] Started:', device.name, mode.name, opts.source, summary);
  sdiLog('start: "' + device.name + '" ' + mode.name + ' ' + summary + ' ' + JSON.stringify({
    source: opts.source, isImageSequence: !!opts.isImageSequence, startFrame: opts.startFrame,
    startTime: opts.startTime, loop: !!opts.loop, startPaused: !!opts.startPaused,
    width: opts.width, height: opts.height, fps: opts.fps,
  }));
  return { ok: true, mode: mode.name, device: device.name, audioChannels: audio ? audio.outChannels : 0 };
});

ipcMain.handle('sdi-stop', async () => { if (sdiOutput) { sdiLog('stop requested'); sdiOutput.stop(); sdiOutput = null; } return { ok: true }; });

// ─── Media editing IPC (src/editor.js) ───────────────────────────────────────

ipcMain.handle('show-save-dialog', async (_event, opts) => {
  if (!mainWindow) return null;
  const result = await dialog.showSaveDialog(mainWindow, Object.assign({
    title: 'Save As',
    properties: ['createDirectory', 'showOverwriteConfirmation'],
  }, opts || {}));
  return result.canceled ? null : result.filePath;
});

ipcMain.handle('show-open-dialog', async (_event, opts) => {
  if (!mainWindow) return [];
  const result = await dialog.showOpenDialog(mainWindow, Object.assign({
    properties: ['openFile'],
  }, opts || {}));
  return result.canceled ? [] : result.filePaths;
});

/**
 * Run one editing operation. Progress goes back as 'edit-progress'
 * { jobId, pct }. Resolves to the operation's result, or { error } /
 * { cancelled } — never rejects, so the renderer has one code path.
 */
ipcMain.handle('edit-run', async (event, op, payload) => {
  console.log('[Main] IPC: edit-run', op, payload && payload.output);
  try {
    const result = await editor.run(op, payload, (pct) => {
      if (!event.sender.isDestroyed()) event.sender.send('edit-progress', { jobId: payload && payload.jobId, pct });
    });
    return result;
  } catch (err) {
    if (err && err.cancelled) return { cancelled: true };
    console.error('[Main] Edit error:', err.message);
    return { error: err.message };
  }
});

ipcMain.handle('edit-cancel', async (_event, jobId) => editor.cancelJob(jobId));

ipcMain.handle('edit-describe', async (_event, source) => {
  try { return await editor.describeSource(source); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('edit-snap', async (_event, source, inTime, outTime) => {
  try { return await editor.snapToKeyframes(source, inTime, outTime); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('edit-check-combine', async (_event, entries) => {
  try { return await editor.checkCombine(entries); } catch (err) { return { error: err.message }; }
});

ipcMain.handle('edit-presets', async () => ({
  encode: Object.entries(editor.ENCODE_PRESETS).map(([key, p]) => ({ key, label: p.label, ext: p.ext, group: p.group || null })),
  stills: Object.entries(editor.STILL_FORMATS).map(([key, f]) => ({ key, label: f.label, ext: f.ext })),
}));

ipcMain.handle('save-text-file', async (_event, filePath, text) => {
  try { fs.writeFileSync(filePath, text, 'utf8'); return { ok: true }; } catch (err) { return { error: err.message }; }
});

ipcMain.handle('read-text-file', async (_event, filePath) => {
  try { return { text: fs.readFileSync(filePath, 'utf8') }; } catch (err) { return { error: err.message }; }
});

ipcMain.handle('reveal-in-folder', async (_event, filePath) => { shell.showItemInFolder(filePath); return true; });

// Clip clipboard (see preload). The system clipboard is what lets a range
// copied in one MaidenPlayer window be pasted into another — they are
// separate processes with nothing else in common.
ipcMain.handle('clipboard-write-text', async (_event, text) => { require('electron').clipboard.writeText(String(text)); return true; });
ipcMain.handle('clipboard-read-text', async () => require('electron').clipboard.readText());
ipcMain.handle('web-copy', async (event) => { event.sender.copy(); return true; });
ipcMain.handle('web-paste', async (event) => { event.sender.paste(); return true; });

// ─── Look & framing IPC ──────────────────────────────────────────────────────

ipcMain.handle('look-get', async () => lookState);
ipcMain.handle('look-update', async (_event, partial) => updateLook(partial));
ipcMain.handle('open-lut-dialog', async () => { await openLutDialog(); return lookState; });
ipcMain.handle('sdi-pause', async () => { if (sdiOutput) sdiOutput.pause(); return { ok: true }; });
ipcMain.handle('sdi-resume', async () => { if (sdiOutput) sdiOutput.resume(); return { ok: true }; });

ipcMain.handle('stop-stream', async () => {
  console.log('[Main] IPC: stop-stream');
  if (streamDecoder) {
    streamDecoder.stop();
  }
});

ipcMain.handle('seek-stream', async (_event, time) => {
  console.log('[Main] IPC: seek-stream', time);
  if (streamDecoder) {
    streamDecoder.seek(time);
  }
});

ipcMain.handle('toggle-fullscreen', () => {
  if (mainWindow) {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
    return mainWindow.isFullScreen();
  }
  return false;
});

ipcMain.handle('is-fullscreen', () => {
  return mainWindow ? mainWindow.isFullScreen() : false;
});

ipcMain.handle('set-window-size', (_event, width, height) => {
  if (mainWindow) {
    const extraHeight = 98;
    mainWindow.setSize(Math.round(width), Math.round(height + extraHeight));
    mainWindow.center();
  }
});

// ──────────────────────────────────────────────
// Auto-update (GitHub Releases via electron-updater)
// ──────────────────────────────────────────────

autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

// Every step the updater takes goes to a file as well as the console. A
// packaged app has no console, so when an install fails after the restart
// this file is the only record of why. Help → Show Update Log… opens it.
//   macOS    ~/Library/Logs/MaidenPlayer/updater.log
//   Windows  %APPDATA%\MaidenPlayer\logs\updater.log
let updaterLogPath = null;
function updaterLogFile() {
  if (updaterLogPath) return updaterLogPath;
  try {
    const dir = app.getPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    updaterLogPath = path.join(dir, 'updater.log');
  } catch (_) {
    updaterLogPath = null;
  }
  return updaterLogPath;
}
function updaterLog(level, args) {
  const text = args.map((a) => {
    if (a instanceof Error) return a.stack || a.message;
    return typeof a === 'string' ? a : JSON.stringify(a);
  }).join(' ');
  (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)('[Updater] ' + text);
  const file = updaterLogFile();
  if (!file) return;
  try {
    // Bounded: start over once it passes about 1 MB.
    try { if (fs.statSync(file).size > 1024 * 1024) fs.unlinkSync(file); } catch (_) { /* no file yet */ }
    fs.appendFileSync(file, new Date().toISOString() + ' [' + level + '] ' + text + '\n');
  } catch (_) { /* logging must never take the app down */ }
}
// The SDI session gets the same treatment: every status and diag line the
// helper says, the commands that were run and the control sent to it. A rig
// test that ends in "no picture" can only be diagnosed from this file.
//   macOS    ~/Library/Logs/MaidenPlayer/sdi.log
//   Windows  %APPDATA%\MaidenPlayer\logs\sdi.log
let sdiLogPath = null;
function sdiLogFile() {
  if (sdiLogPath) return sdiLogPath;
  try {
    const dir = app.getPath('logs');
    fs.mkdirSync(dir, { recursive: true });
    sdiLogPath = path.join(dir, 'sdi.log');
  } catch (_) {
    sdiLogPath = null;
  }
  return sdiLogPath;
}
function sdiLog(text) {
  const file = sdiLogFile();
  if (!file) return;
  try {
    // Bounded: start over once it passes about 2 MB (a diag line every few seconds adds up).
    try { if (fs.statSync(file).size > 2 * 1024 * 1024) fs.unlinkSync(file); } catch (_) { /* no file yet */ }
    fs.appendFileSync(file, new Date().toISOString() + ' ' + text + '\n');
  } catch (_) { /* logging must never take the app down */ }
}

autoUpdater.logger = {
  info: (...a) => updaterLog('info', a),
  warn: (...a) => updaterLog('warn', a),
  error: (...a) => updaterLog('error', a),
  debug: (...a) => updaterLog('debug', a),
};

// Where the updater is in its cycle. On macOS 'update-downloaded' fires when
// electron-updater has the .zip, BEFORE Squirrel has fetched and verified it
// — so a Squirrel failure arrives as an 'error' after the operator was told
// the update was ready, and the app then simply comes back at the old
// version. That case must never be silent.
let updateStage = 'idle';   // idle | checking | downloading | downloaded | installing

autoUpdater.on('error', (err) => {
  updaterLog('error', ['error at stage ' + updateStage + ':', err]);
  const failedInstall = updateStage === 'downloaded' || updateStage === 'installing';
  updateStage = 'idle';
  // Failures of the check itself are reported by checkForUpdates(); only the
  // post-download failure is reported here, so nothing raises two dialogs.
  if (!failedInstall || !mainWindow) return;
  dialog.showMessageBox(mainWindow, {
    type: 'error',
    title: 'Update Could Not Be Installed',
    message: 'The update was downloaded but could not be installed.',
    detail: updateErrorDetail(err) + '\n\nThe full record is in the update log (Help → Show Update Log…).',
    buttons: ['OK'],
  });
});
autoUpdater.on('checking-for-update', () => { updateStage = 'checking'; });
autoUpdater.on('download-progress', () => { updateStage = 'downloading'; });

autoUpdater.on('update-downloaded', (info) => {
  updateStage = 'downloaded';
  updaterLog('info', ['update ' + (info && info.version) + ' downloaded; running ' + app.getVersion() + ' from ' + app.getPath('exe')]);
  if (!mainWindow) return;
  dialog
    .showMessageBox(mainWindow, {
      type: 'info',
      title: 'Update Ready',
      message: `MaidenPlayer ${info.version} has been downloaded.`,
      detail: 'Restart now to install it, or it will install automatically on quit.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response !== 0) return;
      updateStage = 'installing';
      updaterLog('info', ['operator chose Restart Now — quitAndInstall']);
      autoUpdater.quitAndInstall();
    });
});

/**
 * On macOS the update is applied by Squirrel replacing the .app bundle in
 * place. That cannot work when the bundle is not replaceable, and Squirrel
 * fails quietly when it is not — the app just relaunches at the old version.
 * Both ways of getting there are detectable before offering an update at all.
 */
function updateBlockedReason() {
  if (process.platform !== 'darwin' || !app.isPackaged) return null;
  const exe = app.getPath('exe');                       // …/MaidenPlayer.app/Contents/MacOS/MaidenPlayer
  const bundle = path.resolve(exe, '..', '..', '..');   // …/MaidenPlayer.app
  if (exe.includes('/AppTranslocation/')) {
    return 'macOS is running MaidenPlayer from a temporary read-only location because it was '
      + 'opened straight from the download (App Translocation). Quit, drag MaidenPlayer.app '
      + 'into the Applications folder with the Finder, and open it from there.';
  }
  try {
    fs.accessSync(bundle, fs.constants.W_OK);
    fs.accessSync(path.dirname(bundle), fs.constants.W_OK);
  } catch (_) {
    return bundle + ' cannot be replaced by this user account, so an update could not be '
      + 'installed. Move MaidenPlayer.app into your Applications folder, or reinstall it from the DMG.';
  }
  return null;
}

// Set while a user-initiated check is in flight. The automatic check on launch
// must stay silent, but a check the user asked for has to report an outcome —
// otherwise "Check for Updates…" looks broken when you are already current,
// which is the most common case.
let manualUpdateCheck = false;

autoUpdater.on('update-not-available', () => {
  console.log('[Updater] already up to date:', app.getVersion());
  if (!manualUpdateCheck || !mainWindow) return;
  manualUpdateCheck = false;
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'No Updates Available',
    message: `MaidenPlayer ${app.getVersion()} is the latest version.`,
    buttons: ['OK'],
  });
});

autoUpdater.on('update-available', (info) => {
  console.log('[Updater] update available:', info && info.version);
  if (!manualUpdateCheck || !mainWindow) return;
  manualUpdateCheck = false;
  dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Update Available',
    message: `MaidenPlayer ${info.version} is available.`,
    detail: 'It is downloading now. You will be prompted to restart when it is ready.',
    buttons: ['OK'],
  });
});

/**
 * One sentence a person can act on, instead of electron-updater's message —
 * which for a 404 is a stack trace with the HTTP headers attached and a note
 * to "double check that your authentication token is correct", none of which
 * applies to a public repo.
 *
 * The 404 case is the one that actually happened: the release existed but
 * its manifest had not been uploaded yet. Releases are drafts until complete
 * now (see the publish job in .github/workflows/build.yml), but a check can
 * still land in the seconds it takes GitHub to flip one public.
 */
function updateErrorDetail(err) {
  const msg = (err && err.message) || String(err);
  if (/\b404\b|Cannot find latest/i.test(msg)) {
    const m = /\/download\/v?(\d+\.\d+\.\d+)\//.exec(msg);
    return (m ? 'MaidenPlayer ' + m[1] + ' is being published right now' : 'A new version is being published right now')
      + ' and its update files are not all there yet. Try again in a few minutes.';
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|net::ERR_/i.test(msg)) {
    return 'GitHub could not be reached. Check the internet connection and try again.';
  }
  // Anything else: the first line only. The rest is in the log.
  return msg.split('\n')[0].slice(0, 200);
}

function checkForUpdates(isManual) {
  manualUpdateCheck = !!isManual;

  const blocked = updateBlockedReason();
  if (blocked) {
    updaterLog('warn', ['not checking — ' + blocked]);
    if (isManual && mainWindow) {
      manualUpdateCheck = false;
      dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Updates Cannot Be Installed From Here',
        message: 'MaidenPlayer cannot update itself from its current location.',
        detail: blocked,
        buttons: ['OK'],
      });
    }
    return;
  }
  updaterLog('info', [(isManual ? 'manual' : 'automatic') + ' check; running ' + app.getVersion() + ' from ' + app.getPath('exe')]);

  // electron-updater rejects on unsigned/unpackaged (dev) runs — don't let an
  // update check crash the app. It also emits 'error'; the dialog lives here
  // rather than in that handler so a failure cannot raise two dialogs.
  autoUpdater.checkForUpdates().catch((err) => {
    updaterLog('error', ['check failed:', err]);
    if (manualUpdateCheck && mainWindow) {
      manualUpdateCheck = false;
      dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'Update Check Failed',
        message: 'Could not check for updates.',
        detail: updateErrorDetail(err),
      });
    }
  });
}

// ──────────────────────────────────────────────
// App lifecycle
// ──────────────────────────────────────────────

app.setAsDefaultProtocolClient('maidenplayer');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.maidenplayer.app');
}

app.whenReady().then(() => {
  // DCP state: the OV a version file was pointed at, this player's KDM
  // certificate, and the KDMs loaded so far. The private key is kept under
  // the OS keychain where there is one.
  const keychain = (() => { try { return safeStorage.isEncryptionAvailable(); } catch (_) { return false; } })();
  dcp.configure({
    stateDir: app.getPath('userData'),
    protect: keychain ? (text) => safeStorage.encryptString(text) : null,
    unprotect: keychain ? (buf) => safeStorage.decryptString(buf) : null,
  });
  playlists.configure({
    dir: playlistDir(),
    thumbDir: path.join(app.getPath('userData'), 'playlist-thumbs'),
    ffmpeg: transcoder.FFMPEG,
    probeFile: transcoder.probeFile,
    dcp,
  });
  loadLookState();   // before the menu is built, so its check marks are right
  createWindow();
  if (app.isPackaged) checkForUpdates(false);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// macOS delivers a double-clicked file here, and on a cold start it does so
// before the app is ready, so there is no window yet. Hold the path and hand
// it over once the window has loaded; otherwise the app opens empty.
let pendingOpenFile = null;
let windowLoaded = false;
function deliverOpenFile(filePath) {
  if (mainWindow && windowLoaded) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    mainWindow.webContents.send('open-file', filePath);
  } else {
    pendingOpenFile = filePath;
  }
}
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  deliverOpenFile(filePath);
});

// Cleanup on quit
app.on('will-quit', () => {
  if (streamDecoder) {
    streamDecoder.stop();
    streamDecoder = null;
  }
  transcoder.cleanupTempFiles();
  // The concat scripts written for DCP reels.
  dcp.cleanup();
});

// SDI: find devices once the app is up, and release the card when it quits —
// an output left enabled keeps the projector on our last frame.
app.whenReady().then(() => { refreshSdiDevices(); });
app.on('before-quit', () => { if (sdiOutput) { sdiOutput.stop(); sdiOutput = null; } });
