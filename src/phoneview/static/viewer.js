'use strict';
// PhoneView viewer: decodes the phone's screen (WebCodecs H.264/HEVC or JPEG),
// forwards pointer/keyboard input, and builds its controls from the backend's
// capabilities. No framework, no build step.

// ---- pure helpers (unit-tested in tests/test_viewer_js.cjs) --------------------

const COORD_MAX = 65535;
const MSG_VIDEO = 1, MSG_JPEG = 2;

function normalise(clientX, clientY, rect) {
  const fx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const fy = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return {x: Math.round(fx * COORD_MAX), y: Math.round(fy * COORD_MAX)};
}

function parseBinary(buffer) {
  const view = new DataView(buffer);
  const type = view.getUint8(0);
  if (type === MSG_VIDEO) {
    return {type: 'video', key: (view.getUint8(1) & 1) === 1,
            pts: Number(view.getBigUint64(2)), data: new Uint8Array(buffer, 10)};
  }
  if (type === MSG_JPEG) return {type: 'jpeg', data: new Uint8Array(buffer, 1)};
  return {type: 'unknown'};
}

const KEYBOARD_MAP = {
  Enter: 'enter', Backspace: 'delete', Delete: 'forward_delete', Tab: 'tab', Escape: 'escape',
  ArrowUp: 'arrow_up', ArrowDown: 'arrow_down', ArrowLeft: 'arrow_left', ArrowRight: 'arrow_right',
  Home: 'move_home', End: 'move_end', PageUp: 'page_up', PageDown: 'page_down',
};

function keyForEvent(e, keys) {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const mapped = KEYBOARD_MAP[e.key];
  if (mapped === 'escape' && !keys.includes('escape') && keys.includes('back')) return 'back';
  return mapped && keys.includes(mapped) ? mapped : null;
}

function isPrintable(e) {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

function base64ToBytes(text) {
  const raw = atob(text);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function decoderConfig(cfg) {
  const config = {codec: cfg.codec_string, optimizeForLatency: true};
  if (cfg.format === 'hvcc' && cfg.description) config.description = base64ToBytes(cfg.description);
  // The real picture size, when the server knows it. Without it Chrome's HEVC decoder on
  // Windows assumed 1280x720 for a 1184x2576 iPhone stream and showed only the top.
  if (cfg.coded_width > 0 && cfg.coded_height > 0) {
    config.codedWidth = cfg.coded_width; config.codedHeight = cfg.coded_height;
  }
  if (cfg.width > 0 && cfg.height > 0) {
    config.displayAspectWidth = cfg.width; config.displayAspectHeight = cfg.height;
  }
  return config;  // no description: the bitstream is Annex-B with in-band parameter sets
}

// The visible rectangle to draw, when a decoded frame reports less than the stream's real
// picture (see decoderConfig); null when the frame is fine or cannot be corrected.
function visibleFix(frame, cfg) {
  const w = cfg && cfg.width, h = cfg && cfg.height;
  if (!(w > 0 && h > 0)) return null;
  if (frame.displayWidth === w && frame.displayHeight === h) return null;
  if (frame.codedWidth < w || frame.codedHeight < h) return null;
  return {x: 0, y: 0, width: w, height: h};
}

// Canvas CSS width for a "Screen size" choice; null means fit the window (the stylesheet).
function viewWidth(choice, canvasWidth) {
  const pct = Number(choice);
  return pct > 0 && canvasWidth > 0 ? Math.round(canvasWidth * pct / 100) : null;
}

// Pointer ids 0..9 for the server; mouse is always 0.
class PointerSlots {
  constructor() { this.map = new Map(); }
  claim(pointerId, isMouse, multitouch) {
    if (this.map.has(pointerId)) return this.map.get(pointerId);
    const used = new Set(this.map.values());
    if (!multitouch && used.size) return null;
    let slot = isMouse ? 0 : [...Array(10).keys()].find(i => !used.has(i));
    if (slot === undefined || used.has(slot)) return null;
    this.map.set(pointerId, slot);
    return slot;
  }
  get(pointerId) { return this.map.get(pointerId); }
  release(pointerId) { const s = this.map.get(pointerId); this.map.delete(pointerId); return s; }
  clear() { const all = [...this.map.entries()]; this.map.clear(); return all; }
}

const NAV_LABELS = [
  ['back', 'Back'], ['home', 'Home'], ['app_switch', 'Recent apps'], ['power', 'Power'],
  ['volume_down', 'Volume −'], ['volume_up', 'Volume +'], ['siri', 'Siri / Assistant'], ['menu', 'Menu'],
];
const COMMAND_LABELS = [
  ['expand_notifications', 'Notifications'], ['expand_settings', 'Quick settings'],
  ['collapse_panels', 'Close panels'], ['rotate', 'Rotate'], ['screen_off', 'Screen off'], ['screen_on', 'Screen on'],
];
const SETUP_LABELS = {
  developer_mode_check: 'Check Developer Mode', developer_mode_reveal: 'Reveal Developer Mode setting',
  mount_ddi: 'Retry disk image mount', start_wda: 'Start WebDriverAgent',
  use_screenshots: 'Use screenshots instead', retry_stream: 'Retry live video stream',
};
const REVEAL_NOTES = {
  revealed: ' The setting was revealed: close and reopen Settings → Privacy & Security.',
  failed: ' Could not reveal the setting. Unlock the iPhone, keep it on the home screen, and try again.',
};

// Screenshot order: move `id` to just before (or after) `targetId`. Unknown ids leave it unchanged.
function reorderIds(ids, id, targetId, after) {
  if (id === targetId || !ids.includes(id) || !ids.includes(targetId)) return ids.slice();
  const rest = ids.filter(x => x !== id);
  const at = rest.indexOf(targetId) + (after ? 1 : 0);
  rest.splice(at, 0, id);
  return rest;
}

// Move `id` one place up (-1) or down (+1).
function stepIds(ids, id, delta) {
  const i = ids.indexOf(id), j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return ids.slice();
  const out = ids.slice();
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

function shotTime(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', second: '2-digit'});
}

if (typeof module !== 'undefined') {
  module.exports = {normalise, parseBinary, keyForEvent, isPrintable, base64ToBytes, decoderConfig,
                    PointerSlots, COORD_MAX, reorderIds, stepIds, visibleFix, viewWidth};
}

// ---- screenshots sidebar ---------------------------------------------------------

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
  const $ = id => document.getElementById(id);
  const list = $('shot-list'), takeBtn = $('shot-take'), pdfLink = $('shot-pdf'), clearBtn = $('shot-clear');
  const countEl = $('shot-count'), feedbackEl = $('shot-feedback'), emptyEl = $('shot-empty');
  let items = [], dragId = null;
  let exportedState = null;   // what the last PDF download contained (ids + notes)
  const state = () => JSON.stringify(items.map(i => [i.id, i.caption || '']));
  const nodes = new Map();   // id -> <li>, kept so thumbnails are not fetched again

  async function api(method, path, body) {
    const opts = {method, headers: {}};
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const r = await fetch(path, opts);
    let data = {};
    try { data = await r.json(); } catch (e) { /* not JSON */ }
    if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
    return data;
  }

  function say(text) { feedbackEl.textContent = text; }

  function makeNode(item) {
    const li = document.createElement('li');
    li.className = 'shot';
    li.draggable = true;
    li.dataset.id = item.id;
    const full = `/api/screenshots/${item.id}`;
    const thumb = document.createElement('a');
    thumb.className = 'thumb'; thumb.href = full; thumb.target = '_blank'; thumb.rel = 'noopener';
    thumb.title = 'Open full size';
    const img = document.createElement('img');
    img.src = `${full}?thumb=1`; img.alt = 'Screenshot'; img.loading = 'lazy'; img.draggable = false;
    thumb.append(img);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const title = document.createElement('div');
    title.className = 'title';
    title.title = 'Drag to reorder';
    title.append(document.createElement('b'), document.createElement('span'));
    const caption = document.createElement('textarea');
    caption.rows = 2; caption.maxLength = 500; caption.placeholder = 'Note (included in the PDF)';
    caption.value = item.caption || '';
    caption.addEventListener('change', async () => {
      try {
        const saved = await api('PATCH', full, {caption: caption.value});
        const current = items.find(i => i.id === item.id);
        if (current) current.caption = saved.caption;   // a changed note needs a new PDF
        say('Note saved.');
      }
      catch (e) { say(e.message); }
    });
    const tools = document.createElement('div');
    tools.className = 'tools';
    const tool = (label, title, fn, cls) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label; b.title = title; if (cls) b.className = cls;
      b.addEventListener('click', fn);
      return b;
    };
    const download = document.createElement('a');
    download.className = 'button'; download.href = `${full}?download=1`; download.textContent = 'Save';
    download.title = 'Download the original image';
    tools.append(
      tool('↑', 'Move up', () => order(stepIds(ids(), item.id, -1))),
      tool('↓', 'Move down', () => order(stepIds(ids(), item.id, 1))),
      download,
      tool('Delete', 'Delete this screenshot', () => remove(item.id), 'danger'));
    meta.append(title, caption, tools);
    li.append(thumb, meta);

    li.addEventListener('dragstart', e => {
      dragId = item.id; li.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.id);
    });
    li.addEventListener('dragend', () => { dragId = null; li.classList.remove('dragging'); clearMarks(); });
    li.addEventListener('dragover', e => {
      if (!dragId || dragId === item.id) return;
      e.preventDefault();
      const after = e.clientY > li.getBoundingClientRect().top + li.offsetHeight / 2;
      clearMarks();
      li.classList.add(after ? 'drop-after' : 'drop-before');
    });
    li.addEventListener('drop', e => {
      e.preventDefault();
      const after = li.classList.contains('drop-after');
      clearMarks();
      if (dragId) order(reorderIds(ids(), dragId, item.id, after));
    });
    return li;
  }

  function clearMarks() {
    for (const li of nodes.values()) li.classList.remove('drop-before', 'drop-after');
  }

  function ids() { return items.map(i => i.id); }

  function render(newItems, freshId) {
    items = newItems;
    const keep = new Set(ids());
    for (const [id, li] of nodes) if (!keep.has(id)) { li.remove(); nodes.delete(id); }
    items.forEach((item, i) => {
      let li = nodes.get(item.id);
      if (!li) { li = makeNode(item); nodes.set(item.id, li); }
      li.querySelector('.title b').textContent = `#${i + 1}`;
      li.querySelector('.title span').textContent = shotTime(item.taken);
      const caption = li.querySelector('textarea');
      if (document.activeElement !== caption) caption.value = item.caption || '';
      li.classList.toggle('fresh', item.id === freshId);
      list.append(li);   // moves existing nodes into the new order
    });
    countEl.textContent = items.length ? `(${items.length})` : '';
    emptyEl.hidden = items.length > 0;
    clearBtn.disabled = !items.length;
    pdfLink.setAttribute('aria-disabled', items.length ? 'false' : 'true');
    if (freshId && nodes.get(freshId)) nodes.get(freshId).scrollIntoView({block: 'nearest'});
  }

  async function refresh() {
    try { render((await api('GET', '/api/screenshots')).items); }
    catch (e) { say(e.message); }
  }

  async function order(newIds) {
    if (newIds.join() === ids().join()) return;
    try { render((await api('PUT', '/api/screenshots/order', {ids: newIds})).items); }
    catch (e) { say(e.message); refresh(); }
  }

  async function remove(id) {
    try { render((await api('DELETE', `/api/screenshots/${id}`)).items); say('Screenshot deleted.'); }
    catch (e) { say(e.message); }
  }

  takeBtn.addEventListener('click', async () => {
    takeBtn.disabled = true;
    say('Capturing the screen…');
    try {
      const shot = await api('POST', '/api/screenshots');
      const fresh = (await api('GET', '/api/screenshots')).items;
      render(fresh, shot.id);
      say(`Screenshot #${fresh.findIndex(i => i.id === shot.id) + 1} saved (${shot.width}×${shot.height}).`);
    } catch (e) {
      say(e.message);
    } finally {
      takeBtn.disabled = false;
    }
  });

  // Screenshots are deleted when PhoneView stops, which it does once this page is closed.
  pdfLink.addEventListener('click', () => { exportedState = state(); });
  window.addEventListener('beforeunload', e => {
    if (items.length && state() !== exportedState) {
      e.preventDefault();
      e.returnValue = '';   // the browser shows its own "Leave site?" dialog
    }
  });

  clearBtn.addEventListener('click', async () => {
    if (!confirm(`Delete all ${items.length} screenshots? This cannot be undone.`)) return;
    try { render((await api('DELETE', '/api/screenshots')).items); say('All screenshots deleted.'); }
    catch (e) { say(e.message); }
  });

  refresh();
});

// ---- browser app ---------------------------------------------------------------

if (typeof document !== 'undefined') document.addEventListener('DOMContentLoaded', () => {
  const $ = id => document.getElementById(id);
  const canvas = $('screen'), ctx = canvas.getContext('2d');
  const placeholder = $('placeholder'), deviceEl = $('device'), errorEl = $('error'), noteEl = $('note');
  const feedback = $('feedback'), metricsEl = $('metrics'), controlMode = $('control-mode');
  const navEl = $('nav'), commandsEl = $('commands'), textForm = $('text-form'), textInput = $('text-input');
  let helpShown = false;
  const setupEl = $('setup'), setupStatus = $('setup-status'), devGuide = $('devmode-guide');
  const setupButtons = $('setup-buttons'), settingsBox = $('settings-box'), settingsForm = $('settings-form');
  const reconnectBtn = $('reconnect');

  let ws = null, retryTimer = null, generation = null;
  let caps = {keys: [], commands: [], setup: [], settings: []};
  let status = {};
  let decoder = null, needKey = true, videoCfg = null, decodeFailures = 0, frameInfo = '';
  let decodedFrames = 0, fpsTime = performance.now(), displayFps = 0;
  const slots = new PointerSlots();
  const pendingMoves = new Map();
  let moveScheduled = false, textBuffer = '', textTimer = null, lastWheel = 0, pinch = null;

  // -- connection ----------------------------------------------------------------
  function connect() {
    clearTimeout(retryTimer);
    reconnectBtn.hidden = true;
    // wss: behind tailscale serve (HTTPS); browsers block ws: from an https: page.
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${scheme}://${location.host}/ws`);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => { deviceEl.textContent = 'Connected. Looking for a phone…'; };
    ws.onmessage = e => (typeof e.data === 'string' ? onText(JSON.parse(e.data)) : onBinary(e.data));
    ws.onclose = e => {
      resetVideo(); slots.clear(); generation = null;
      deviceEl.textContent = e.code === 1008 ? (e.reason || 'Session refused') : 'Disconnected from PhoneView';
      reconnectBtn.hidden = false;
      const refused = e.code === 1008 && !/timed out/i.test(e.reason || '');
      if (!refused) retryTimer = setTimeout(connect, 2000);
    };
  }
  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function sendEvent(obj) {
    if (generation === null) return;
    send({...obj, generation});
  }

  // -- incoming --------------------------------------------------------------------
  function onText(msg) {
    switch (msg.type) {
      case 'status': return onStatus(msg);
      case 'capabilities': caps = msg; return renderControls();
      case 'video_config': return configureVideo(msg);
      case 'input_result': if (msg.error) feedback.textContent = msg.error; return;
      case 'settings_result':
        feedback.textContent = msg.error || 'Settings applied';
        return;
      case 'setup_result':
        feedback.textContent = msg.error || msg.message || 'Done';
        return;
    }
  }

  function onStatus(msg) {
    status = msg;
    if (generation !== msg.generation) { slots.clear(); generation = msg.generation; }
    const d = msg.device;
    if (d) {
      const parts = [d.name, `${d.os} ${d.version || ''}`.trim()];
      if (msg.mode) parts.push({stream: 'live video', screenshot: 'screenshots', legacy: 'screenshots (iOS 15–16)'}[msg.mode] || msg.mode);
      if (msg.platform === 'android') parts.push(msg.streaming ? 'live video' : 'idle');
      if (msg.viewer && msg.viewer !== 'local browser') parts.push(`viewing as ${msg.viewer}`);
      deviceEl.textContent = parts.filter(Boolean).join(' · ');
    } else {
      deviceEl.textContent = msg.platform === 'none' ? 'No phone connected' : 'Waiting for the phone…';
    }
    // Show the connection steps until a phone is ready (once; the user can close them).
    if (!d && !helpShown) { $('phone-help').open = true; helpShown = true; }
    errorEl.hidden = !msg.error; errorEl.textContent = msg.error || '';
    const note = msg.note || null;
    noteEl.hidden = !note; noteEl.textContent = note || '';
    controlMode.textContent = msg.control ? `Control: ${msg.control}` : (msg.wda || '');
    metricsEl.textContent = metricsText(msg);
    renderSetup();
  }

  function metricsText(msg) {
    const bits = [];
    if (canvas.width) bits.push(`${canvas.width}×${canvas.height}`);
    bits.push(`${displayFps.toFixed(1)} fps shown`);
    if (msg.mbps !== undefined) bits.push(`${msg.mbps} Mbps`);
    if (msg.capture_fps !== undefined) bits.push(`capture ${msg.capture_fps} fps`);
    if (msg.screenshot_ms) bits.push(`screenshot ${msg.screenshot_ms} ms`);
    // Decoder geometry, for diagnosing cropped or stretched video.
    if (frameInfo && videoCfg) {
      bits.push(`frame ${frameInfo}` + (videoCfg.width ? `, stream ${videoCfg.width}×${videoCfg.height}` : ''));
    }
    return bits.join(' · ');
  }

  function onBinary(buffer) {
    const msg = parseBinary(buffer);
    if (msg.type === 'video') return decodeVideo(msg);
    if (msg.type === 'jpeg') return showJpeg(msg.data);
  }

  // -- video ------------------------------------------------------------------------
  function closeDecoder() {
    if (decoder) { try { decoder.close(); } catch (_) {} }
    decoder = null; videoCfg = null; needKey = true;
  }

  // Blank the screen only when the device stops sending video (not on a mere
  // reconfigure, e.g. rotation), so a drag in progress keeps a real rectangle.
  function resetVideo() {
    closeDecoder();
    canvas.classList.add('empty'); placeholder.hidden = false;
  }

  // Configured synchronously: the key frame follows the config immediately on the
  // wire, and an async support check would let it slip past an unready decoder.
  // An unsupported config surfaces through the error callback instead.
  function configureVideo(cfg) {
    frameInfo = '';
    if (!cfg.codec || cfg.codec === 'jpeg') return resetVideo();
    closeDecoder();
    videoCfg = cfg;
    if (!('VideoDecoder' in window)) {
      return videoUnsupported('This browser has no WebCodecs video decoder. Use a current Chrome, Edge, Safari or Firefox, opened at http://127.0.0.1 or localhost.');
    }
    let decodedSinceConfig = 0;
    const current = new VideoDecoder({
      output: frame => {
        decodedSinceConfig++; decodeFailures = 0;
        frameInfo = `${frame.displayWidth}×${frame.displayHeight} (coded ${frame.codedWidth}×${frame.codedHeight}, ` +
                    `visible ${frame.visibleRect ? frame.visibleRect.width + '×' + frame.visibleRect.height : '?'})`;
        const rect = visibleFix(frame, cfg);
        if (rect) {
          let fixed = null;
          try { fixed = new VideoFrame(frame, {visibleRect: rect, displayWidth: rect.width, displayHeight: rect.height}); }
          catch (_) { /* not correctable: draw what the decoder gave */ }
          if (fixed) { draw(fixed, rect.width, rect.height); fixed.close(); frame.close(); return; }
        }
        draw(frame, frame.displayWidth, frame.displayHeight); frame.close();
      },
      error: err => {
        if (decoder !== current) return;
        decodeFailures++;
        if (decodedSinceConfig === 0 && decodeFailures >= 2) {
          closeDecoder();
          return videoUnsupported(`This browser cannot decode ${cfg.codec.toUpperCase()} (${cfg.codec_string}): ${err.message}`);
        }
        feedback.textContent = `Video decoder error: ${err.message}; recovering`;
        setTimeout(() => {
          if (videoCfg === cfg) { configureVideo(cfg); send({type: 'keyframe'}); }
        }, 200);
      },
    });
    decoder = current;
    try {
      decoder.configure(decoderConfig(cfg));
    } catch (err) {
      closeDecoder();
      return videoUnsupported(`This browser cannot decode ${cfg.codec.toUpperCase()} (${cfg.codec_string}).`);
    }
    needKey = true;  // the server sends a key frame after every config
  }

  function videoUnsupported(text) {
    feedback.textContent = text;
    if (caps.setup.includes('use_screenshots')) send({type: 'setup', action: 'use_screenshots'});
  }

  function decodeVideo(msg) {
    if (!decoder || decoder.state !== 'configured') return;
    if (needKey) {
      if (!msg.key) return;
      needKey = false;
    }
    if (decoder.decodeQueueSize > 20 && !msg.key) {  // decoder falling behind: skip to next key frame
      needKey = true; send({type: 'keyframe'}); return;
    }
    try {
      decoder.decode(new EncodedVideoChunk({type: msg.key ? 'key' : 'delta', timestamp: msg.pts, data: msg.data}));
    } catch (err) {
      needKey = true; send({type: 'keyframe'});
    }
  }

  async function showJpeg(bytes) {
    try {
      const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/jpeg'}));
      draw(bitmap, bitmap.width, bitmap.height);
      bitmap.close();
    } catch (_) {
      // A bad frame is skipped; the acknowledgement below still releases the next one.
    } finally {
      send({type: 'frame_ack'});
    }
  }

  function draw(image, width, height) {
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width; canvas.height = height;
      applyViewSize();
    }
    ctx.drawImage(image, 0, 0, width, height);
    canvas.classList.remove('empty');
    placeholder.hidden = true;
    decodedFrames++;
  }

  setInterval(() => {
    const now = performance.now();
    displayFps = decodedFrames * 1000 / (now - fpsTime); decodedFrames = 0; fpsTime = now;
  }, 1000);

  // -- pointer input -----------------------------------------------------------------
  function pos(e) { return normalise(e.clientX, e.clientY, canvas.getBoundingClientRect()); }
  function mirror(p) { return {x: COORD_MAX - p.x, y: COORD_MAX - p.y}; }

  canvas.addEventListener('pointerdown', e => {
    if (!caps.touch || canvas.classList.contains('empty')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault(); canvas.focus();
    const slot = slots.claim(e.pointerId, e.pointerType === 'mouse', caps.multitouch);
    if (slot === null) return;
    canvas.setPointerCapture(e.pointerId);
    const p = pos(e);
    sendEvent({type: 'touch', phase: 'down', id: slot, ...p});
    // Ctrl + mouse drag = two-finger pinch/rotate around the centre (Android).
    if (e.pointerType === 'mouse' && e.ctrlKey && caps.multitouch) {
      pinch = true; sendEvent({type: 'touch', phase: 'down', id: 1, ...mirror(p)});
    }
  });
  canvas.addEventListener('pointermove', e => {
    const slot = slots.get(e.pointerId);
    if (slot === undefined || !canvas.getBoundingClientRect().width) return;
    pendingMoves.set(slot, pos(e));
    if (!moveScheduled) { moveScheduled = true; requestAnimationFrame(flushMoves); }
  });
  function flushMoves() {
    moveScheduled = false;
    for (const [slot, p] of pendingMoves) {
      sendEvent({type: 'touch', phase: 'move', id: slot, ...p});
      if (pinch && slot === 0) sendEvent({type: 'touch', phase: 'move', id: 1, ...mirror(p)});
    }
    pendingMoves.clear();
  }
  function endPointer(e, phase) {
    const slot = slots.release(e.pointerId);
    if (slot === undefined) return;
    const last = pendingMoves.get(slot);
    pendingMoves.delete(slot);
    // A hidden canvas has no rectangle; lift where the finger last was instead of a corner.
    const p = canvas.getBoundingClientRect().width ? pos(e) : (last || {x: 0, y: 0});
    sendEvent({type: 'touch', phase, id: slot, ...p});
    if (pinch && slot === 0) { sendEvent({type: 'touch', phase, id: 1, ...mirror(p)}); pinch = null; }
  }
  canvas.addEventListener('pointerup', e => endPointer(e, 'up'));
  canvas.addEventListener('pointercancel', e => endPointer(e, 'cancel'));
  canvas.addEventListener('lostpointercapture', e => endPointer(e, 'cancel'));
  canvas.addEventListener('contextmenu', e => e.preventDefault());

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const now = performance.now();
    const p = pos(e);
    if (caps.scroll) {
      if (now - lastWheel < 33) return;
      lastWheel = now;
      const unit = e.deltaMode === 1 ? 1 : 1 / 100;
      const clamp = v => Math.max(-16, Math.min(16, v));
      sendEvent({type: 'scroll', ...p, dx: clamp(-e.deltaX * unit), dy: clamp(-e.deltaY * unit)});
    } else if (caps.touch && slots.map.size === 0 && e.deltaY && now - lastWheel > 450) {
      lastWheel = now;
      swipe(p, Math.sign(e.deltaY));  // no native scroll: synthesise a short drag
    }
  }, {passive: false});

  function swipe(p, direction) {
    const y = Math.max(12000, Math.min(53535, p.y));
    const from = y + direction * 8000, to = y - direction * 8000;
    const steps = 6;
    sendEvent({type: 'touch', phase: 'down', id: 0, x: p.x, y: from});
    for (let i = 1; i <= steps; i++) {
      const yy = Math.round(from + (to - from) * i / steps);
      setTimeout(() => sendEvent({type: 'touch', phase: i === steps ? 'up' : 'move', id: 0, x: p.x, y: yy}), i * 30);
    }
  }

  // -- keyboard -------------------------------------------------------------------------
  function flushText() {
    clearTimeout(textTimer); textTimer = null;
    while (textBuffer) {
      sendEvent({type: 'text', text: textBuffer.slice(0, 300)});
      textBuffer = textBuffer.slice(300);
    }
  }
  canvas.addEventListener('keydown', e => {
    const key = keyForEvent(e, caps.keys);
    if (key) {
      e.preventDefault(); flushText();
      sendEvent({type: 'key', key, phase: 'press'});
    } else if (caps.text && isPrintable(e)) {
      e.preventDefault();
      textBuffer += e.key;
      if (!textTimer) textTimer = setTimeout(flushText, 150);
    }
  });
  canvas.addEventListener('paste', e => {
    if (!caps.text) return;
    e.preventDefault();
    textBuffer += (e.clipboardData.getData('text') || '').replace(/\r\n/g, '\n');
    flushText();
  });
  textForm.addEventListener('submit', e => {
    e.preventDefault();
    if (!textInput.value) return;
    textBuffer += textInput.value; textInput.value = '';
    flushText();
  });

  // -- controls from capabilities -----------------------------------------------------
  function button(label, onClick, title) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function renderControls() {
    navEl.replaceChildren(...NAV_LABELS.filter(([k]) => caps.keys.includes(k)).map(([k, label]) =>
      button(label, () => sendEvent({type: 'key', key: k, phase: 'press'}))));
    commandsEl.replaceChildren(...COMMAND_LABELS.filter(([k]) => caps.commands.includes(k)).map(([k, label]) =>
      button(label, () => sendEvent({type: 'command', name: k}))));
    textForm.hidden = !caps.text;
    canvas.style.cursor = caps.touch ? 'crosshair' : 'default';
    renderSettings();
    renderSetup();
  }

  function renderSettings() {
    settingsBox.hidden = !caps.settings.length;
    const fields = caps.settings.map(s => {
      const label = document.createElement('label');
      label.textContent = s.label;
      let input;
      if (s.options) {
        input = document.createElement('select');
        for (const o of s.options) {
          const opt = document.createElement('option');
          opt.value = String(o.value); opt.textContent = o.label;
          if (o.value === s.value) opt.selected = true;
          input.append(opt);
        }
      } else {
        input = document.createElement('input');
        Object.assign(input, {type: 'number', min: s.min, max: s.max, step: s.step, value: s.value, required: true});
      }
      input.name = s.name;
      label.append(input);
      return label;
    });
    const apply = document.createElement('button');
    apply.type = 'submit'; apply.textContent = 'Apply';
    settingsForm.replaceChildren(...fields, apply);
  }
  settingsForm.addEventListener('submit', e => {
    e.preventDefault();
    if (!settingsForm.reportValidity()) return;
    const values = {};
    for (const s of caps.settings) values[s.name] = Number(settingsForm.elements[s.name].value);
    feedback.textContent = 'Applying settings…';
    send({type: 'stream_settings', generation, settings: values});
  });

  function renderSetup() {
    const dm = status.developer_mode;
    const actions = caps.setup.filter(a => SETUP_LABELS[a]);
    const ios = status.platform === 'ios' && dm;
    const showDev = ios && ['disabled', 'unknown'].includes(dm.state);
    // Reveal stays available while Developer Mode reads on: its Settings entry can still be hidden.
    const showReveal = showDev || (ios && dm.state === 'enabled');
    const others = actions.filter(a => !a.startsWith('developer_mode'));
    setupEl.hidden = !(showReveal || others.length);
    devGuide.hidden = !(showDev && dm.state === 'disabled');
    setupStatus.textContent = ios
      ? `Developer Mode: ${dm.state}. ${dm.message || ''}` + (REVEAL_NOTES[dm.reveal] || '')
      : '';
    const visible = actions.filter(a => !a.startsWith('developer_mode') || showDev
                                        || (showReveal && a === 'developer_mode_reveal'));
    const key = visible.join(',');
    if (setupButtons.dataset.key !== key) {
      setupButtons.dataset.key = key;
      setupButtons.replaceChildren(...visible.map(a => button(SETUP_LABELS[a], () => {
        feedback.textContent = 'Working…';
        send({type: 'setup', action: a});
      })));
    }
  }

  // -- screen size (viewer only; the phone decides the stream resolution) -------------
  const sizeSelect = $('view-size');
  try { sizeSelect.value = localStorage.getItem('phoneview.viewSize') || 'fit'; } catch (_) { sizeSelect.value = 'fit'; }
  function applyViewSize() {
    const width = viewWidth(sizeSelect.value, canvas.width);
    canvas.classList.toggle('sized', width !== null);
    canvas.style.width = width === null ? '' : `${width}px`;
  }
  sizeSelect.addEventListener('change', () => {
    try { localStorage.setItem('phoneview.viewSize', sizeSelect.value); } catch (_) { /* private mode */ }
    applyViewSize();
  });
  applyViewSize();

  reconnectBtn.addEventListener('click', () => { if (!ws || ws.readyState === WebSocket.CLOSED) connect(); });
  window.addEventListener('pagehide', () => { if (ws) ws.close(); });
  connect();
});
