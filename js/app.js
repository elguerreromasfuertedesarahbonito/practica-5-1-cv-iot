import { CONFIG } from './config.js';
import { createCamera } from './camera.js';
import { createHandTracker, HAND_CONNECTIONS } from './hand-tracker.js';
import { anatomicalHand, calibrateNeutral, classifyGesture } from './gesture-engine.js';
import { buildCommandCatalog, createApi } from './api-client.js';
import { VehicleSocket } from './ws-client.js';
import { createCommandController } from './command-controller.js';
import { element as $, appendLog, drawLandmarks, showCandidate, showCommand, status } from './ui.js';

const video = $('video');
const canvas = $('overlay');
const hardware = $('hardware-disconnected');
const requiredCommands = ['AVANZAR', 'RETROCEDER', 'GIRAR_IZQUIERDA', 'GIRAR_DERECHA',
  'SUBIR_BRAZO', 'BAJAR_BRAZO', 'ABRIR_PALA', 'CERRAR_PALA', 'DETENER'];
let session = null;
let leaseUntil = 0;
let catalogReady = false;
let mode = 'local';
let requestBusy = false;
let apiReady = false;
let cameraMode = 'off';
let cameraGeneration = 0;
let armGeneration = 0;
let frameId = 0;
let tracker = null;
let calibratePending = false;
let calibration = null;
let viewHands = [];
let previousCommand = null;
let lastFrame = -1;
let lastSample = -Infinity;
let lastVideoAt = 0;
let renewing = false;
let healthPending = false;
let healthChecked = false;

const api = createApi(CONFIG, { getAccessToken: () => session?.access_token ?? null });
const controller = createCommandController({
  send: id => api.manual(id), stableMs: CONFIG.stableMs, lossMs: CONFIG.lossMs,
  onChange: snapshot => { showCommand(snapshot); renderButtons(); },
  onLog: appendLog,
});
const socket = new VehicleSocket(CONFIG, {
  getTicket: () => api.ticket(),
  onStatus(value, message) {
    const labels = { offline: 'Desconectado', online: 'En línea', connecting: 'Conectando',
      reconnecting: 'Reconectando', error: 'No disponible' };
    status('ws-status', labels[value] || 'Desconectado',
      value === 'online' ? 'ok' : value === 'error' ? 'error' : value === 'offline' ? 'neutral' : 'wait');
    if (value !== 'online') armGeneration++;
    void controller.setLink({ ws: value === 'online' });
    if (message && value !== 'connecting') appendLog({ kind: value === 'error' ? 'error' : 'info', message });
    renderButtons();
  },
  onEvent: event => controller.observe(event),
});
const camera = createCamera({ onEnded: () => void closeCamera('La cámara dejó de transmitir.') });

function renderButtons() {
  const { armed, state } = controller.snapshot();
  const localActive = state === 'LOCAL';
  const remote = mode === 'remote';
  const live = cameraMode === 'live';
  $('camera-start').disabled = cameraMode !== 'off';
  $('camera-close').disabled = cameraMode === 'off';
  $('calibrate').disabled = !live || armed || state === 'ENVIANDO';
  $('local-box').hidden = remote;
  $('remote-box').hidden = !remote;
  $('login-form').hidden = Boolean(session);
  $('login').disabled = requestBusy || (healthChecked && !apiReady);
  $('logout').disabled = requestBusy;
  $('account-box').hidden = !session;
  $('mode-remote').setAttribute('aria-pressed', String(remote));
  $('mode-local').setAttribute('aria-pressed', String(!remote));
  $('arm').textContent = remote ? (armed ? 'Deshabilitar envío' : 'Habilitar envío')
    : (localActive ? 'Terminar práctica local' : 'Iniciar práctica local');
  const available = live && Boolean(calibration) && (!remote || Boolean(session) && hardware.checked && catalogReady && apiReady && socket.ready);
  $('arm').disabled = requestBusy || (!armed && !localActive && (!available || state === 'ENVIANDO'));
}

function geometry() {
  return { aspectRatio: video.videoWidth / video.videoHeight || 1, mirror: true };
}

function draw() {
  drawLandmarks(canvas, video, viewHands, HAND_CONNECTIONS,
    label => anatomicalHand(label, calibration), Boolean(calibration));
}

function setCameraState(state, note) {
  cameraMode = state;
  const live = state === 'live';
  $('viewfinder').classList.toggle('is-live', live);
  $('camera-empty').hidden = live;
  $('camera-note').textContent = note;
  $('tracking-label').textContent = live ? 'Seguimiento local' : state === 'loading' ? 'Preparando cámara y modelo' : 'Esperando señal';
  status('camera-status', live ? 'En vivo' : state === 'loading' ? 'Cargando' : 'Apagada', live ? 'ok' : state === 'loading' ? 'wait' : 'neutral');
  renderButtons();
}

function applyFrame(hands, time) {
  viewHands = hands;
  const count = `${hands.length} / 2 manos`;
  if ($('hand-count').textContent !== count) $('hand-count').textContent = count;
  if (calibratePending) {
    calibration = calibrateNeutral(hands, geometry());
    if (calibration) {
      calibratePending = false;
      $('camera-note').textContent = 'Calibración lista. Vuelve a neutral entre gestos.';
      appendLog({ message: 'Ambas manos calibradas.' });
      renderButtons();
    }
  }
  const result = classifyGesture(hands, calibration, previousCommand, geometry());
  previousCommand = result.command;
  showCandidate(result);
  controller.update(result, time);
  draw();
}

function frame(time) {
  if (cameraMode !== 'live' || !tracker) return;
  frameId = requestAnimationFrame(frame);
  try {
    if (video.readyState >= 2 && video.currentTime !== lastFrame && time - lastSample >= CONFIG.inferenceIntervalMs) {
      lastFrame = video.currentTime;
      lastSample = lastVideoAt = time;
      applyFrame(tracker.detect(video, time), time);
    } else if (time - lastVideoAt >= CONFIG.lossMs) {
      if (viewHands.length) applyFrame([], time);
      const { armed, active } = controller.snapshot();
      if (armed || active) void controller.disarm('La cámara dejó de enviar cuadros. DETENER.');
    }
  } catch {
    void closeCamera('Falló el seguimiento. Reinicia la cámara para continuar.');
  }
}

async function startCamera() {
  const generation = ++cameraGeneration;
  setCameraState('loading', 'Autoriza la cámara. El modelo se descarga por HTTPS.');
  try {
    if (!await camera.start(video) || generation !== cameraGeneration) return;
    const loaded = await createHandTracker(CONFIG.media);
    if (generation !== cameraGeneration) { loaded.close(); return; }
    tracker = loaded;
    lastFrame = -1;
    lastSample = -Infinity;
    lastVideoAt = performance.now();
    setCameraState('live', 'Pulsa Calibrar y muestra ambas palmas abiertas.');
    appendLog({ message: 'Cámara iniciada. Inferencia local.' });
    frameId = requestAnimationFrame(frame);
  } catch (error) {
    if (generation !== cameraGeneration) return;
    await closeCamera(error.message || 'No se pudo iniciar la cámara.');
    status('camera-status', 'Error de cámara', 'error');
    appendLog({ kind: 'error', message: $('camera-note').textContent });
  }
}

async function closeCamera(reason = 'Cámara cerrada.') {
  ++cameraGeneration;
  ++armGeneration;
  const stopping = controller.disarm(reason);
  cancelAnimationFrame(frameId);
  camera.stop();
  tracker?.close();
  tracker = calibration = null;
  calibratePending = false;
  previousCommand = null;
  viewHands = [];
  $('hand-count').textContent = '0 / 2 manos';
  showCandidate({});
  setCameraState('off', reason);
  draw();
  await stopping;
}

async function probeHealth() {
  if (healthPending) return;
  healthPending = true;
  const [health, ready] = await Promise.allSettled([api.health(), api.ready()]);
  apiReady = health.status === 'fulfilled';
  healthChecked = true;
  status('api-status', apiReady ? 'Disponible' : 'No disponible', apiReady ? 'ok' : 'error');
  if (ready.status === 'fulfilled') status('rds-status', 'Disponible', 'ok');
  else if (ready.reason.status === 503) status('rds-status', 'No disponible', 'error');
  else status('rds-status', 'Sin verificar', 'neutral');
  $('origin-note').textContent = apiReady ? 'Conecta una cuenta autorizada para usar el catálogo y recibir eventos WSS.'
    : (health.reason?.message || 'La API no responde desde este origen.');
  await controller.setLink({ api: apiReady });
  renderButtons();
  healthPending = false;
}

async function login(event) {
  event.preventDefault();
  if (requestBusy) return;
  requestBusy = true;
  renderButtons();
  try {
    session = await api.login($('email').value.trim(), $('password').value);
    $('account').textContent = session.role === 'ADMIN' ? 'Administrador' : 'Comprador';
    const [vehicle, rows] = await Promise.all([api.vehicle(), api.commands()]);
    const catalog = buildCommandCatalog(rows, CONFIG.vehicleId);
    $('vehicle-label').textContent = `${String(CONFIG.vehicleId).padStart(2, '0')} · ${vehicle.nombre}`;
    catalogReady = requiredCommands.every(name => catalog.has(name));
    controller.setCatalog(catalog);
    if (!catalogReady) appendLog({ kind: 'error', message: 'El catálogo de la unidad está incompleto para esta práctica.' });
    socket.connect();
  } catch (error) {
    session = null;
    catalogReady = false;
    appendLog({ kind: 'error', message: error.message });
    $('command-note').textContent = error.message;
  } finally {
    $('password').value = '';
    requestBusy = false;
    renderButtons();
  }
}

async function logout() {
  if (!session || requestBusy) return;
  requestBusy = true;
  ++armGeneration;
  try {
    await controller.disarm('Sesión cerrada.');
    await api.logout();
  } catch (error) {
    appendLog({ kind: 'error', message: error.message });
  } finally {
    leaseUntil = 0;
    await controller.setLink({ lease: false });
    socket.disconnect();
    session = null;
    catalogReady = false;
    hardware.checked = false;
    requestBusy = false;
    renderButtons();
  }
}

async function selectMode(value) {
  if (mode === value || requestBusy) return;
  ++armGeneration;
  await controller.disarm('Modo de prueba cambiado.');
  mode = value;
  hardware.checked = false;
  if (mode === 'remote') void probeHealth();
  renderButtons();
}

async function toggleArm() {
  const { armed, state } = controller.snapshot();
  if (armed || state === 'LOCAL') {
    ++armGeneration;
    await controller.disarm('Envío deshabilitado.');
    return;
  }
  if (mode === 'local') { controller.startLocal(); return; }
  const generation = ++armGeneration;
  requestBusy = true;
  renderButtons();
  try {
    const lease = await api.acquire();
    leaseUntil = Date.parse(lease.expires_at);
    await controller.setLink({ lease: leaseUntil > Date.now() });
    if (generation !== armGeneration || document.hidden || cameraMode !== 'live' || !hardware.checked) return;
    if (!controller.arm()) appendLog({ kind: 'error', message: 'No se pudo armar. Comprueba la reserva y WSS.' });
  } catch (error) {
    appendLog({ kind: 'error', message: error.message });
    $('command-note').textContent = error.message;
  } finally {
    requestBusy = false;
    renderButtons();
  }
}

async function renew() {
  if (renewing || !session || document.hidden || !controller.snapshot().armed) return;
  renewing = true;
  try {
    const lease = await api.acquire();
    leaseUntil = Date.parse(lease.expires_at);
  } catch (error) {
    appendLog({ kind: 'error', message: error.message });
    await controller.disarm('Falló la renovación de control.');
    leaseUntil = 0;
    await controller.setLink({ lease: false });
  } finally { renewing = false; }
}

function stop() {
  ++armGeneration;
  void controller.stop('DETENER solicitado.');
}

$('camera-start').addEventListener('click', () => void startCamera());
$('camera-close').addEventListener('click', () => void closeCamera());
$('calibrate').addEventListener('click', () => {
  calibration = null;
  previousCommand = null;
  calibratePending = true;
  void controller.disarm('Calibrando.');
  $('camera-note').textContent = 'Mantén ambas palmas abiertas, verticales y separadas frente a la cámara.';
  renderButtons();
});
$('mode-local').addEventListener('click', () => void selectMode('local'));
$('mode-remote').addEventListener('click', () => void selectMode('remote'));
$('login-form').addEventListener('submit', login);
$('logout').addEventListener('click', () => void logout());
$('arm').addEventListener('click', () => void toggleArm());
$('stop').addEventListener('click', stop);
$('clear-log').addEventListener('click', () => $('log').replaceChildren());
hardware.addEventListener('change', () => {
  if (!hardware.checked) { ++armGeneration; void controller.disarm('Confirmación de laboratorio retirada.'); }
  renderButtons();
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.repeat) { event.preventDefault(); stop(); }
});
window.addEventListener('offline', () => {
  ++armGeneration;
  void controller.disarm('Se perdió la red. El STOP remoto puede quedar sin confirmar.');
  apiReady = false;
  status('api-status', 'Sin red', 'error');
  status('rds-status', 'Sin verificar', 'neutral');
  void controller.setLink({ api: false });
  renderButtons();
});
window.addEventListener('online', () => void probeHealth());
document.addEventListener('visibilitychange', () => {
  if (document.hidden && cameraMode !== 'off') void closeCamera('Pestaña oculta. Envío desarmado.');
});
new ResizeObserver(draw).observe(canvas);
setInterval(() => { if (mode === 'remote') void probeHealth(); }, CONFIG.healthIntervalMs);
setInterval(() => void renew(), CONFIG.leaseIntervalMs);
setInterval(() => {
  if (leaseUntil && Date.now() >= leaseUntil) { leaseUntil = 0; void controller.setLink({ lease: false }); }
  if (session && Date.now() >= Date.parse(session.expires_at) && !requestBusy) void logout();
}, 1000);
showCommand(controller.snapshot());
renderButtons();
appendLog({ message: 'Laboratorio desarmado. Modo local seleccionado.' });
void probeHealth();
