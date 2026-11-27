import { COMMAND_NAMES, isUuid } from './api-client.js';

const STOP = 'DETENER';

/** Arbitraje independiente de la cámara, el DOM y el transporte. */
export function createCommandController({
  send,
  onChange = () => {},
  onLog = () => {},
  now = () => performance.now(),
  stableMs = 250,
  lossMs = 200,
} = {}) {
  if (typeof send !== 'function' || !Number.isFinite(stableMs) || stableMs < 0 ||
      !Number.isFinite(lossMs) || lossMs < 0) {
    throw new TypeError('Configura un transporte y tiempos de filtrado válidos.');
  }
  let catalog = new Map();
  let link = { api: false, ws: false, lease: false };
  let simulation = true;
  let local = false;
  let armed = false;
  let requireNeutral = true;
  let fault = false;
  let invalidLease = false;
  let generation = 0;
  let flight = null;
  let pendingStop = null;
  let active = null;
  let requested = null;
  let http = null;
  let event = null;
  let correlated = null;
  let candidate = null;
  let signature = null;
  let since = 0;
  let lastFrame = -Infinity;
  let message = 'Inicia la cámara para ensayar en modo local.';
  const seen = new Map();

  const stamp = () => new Date().toISOString();
  const state = () => fault ? 'ERROR' : flight || pendingStop ? 'ENVIANDO'
    : armed ? 'ARMADO' : local ? 'LOCAL' : 'DESARMADO';
  const snapshot = () => ({ state: state(), candidate, active, requested, http, event, correlated,
    message, link: { ...link }, simulation, armed });
  const notify = () => onChange(snapshot());
  const log = (kind, message) => onLog({ kind, message, at: stamp() });
  const hasTransport = () => link.api && link.lease && catalog.has(STOP);

  function resetTracking(neutralRequired = true) {
    candidate = null;
    signature = null;
    requireNeutral = neutralRequired;
    lastFrame = -Infinity;
  }

  function recordRequest(name, row) {
    requested = { command: name, id_comando: row?.id_comando ?? null, codigo: row?.codigo ?? null, at: stamp() };
    correlated = null;
  }

  function recordLocal(name) {
    recordRequest(name, catalog.get(name));
    http = { status: 'local', at: stamp() };
    message = name === STOP ? 'DETENER ensayado en modo local.' : `${name} reconocido en modo local.`;
    log('local', message);
    notify();
  }

  function correlate() {
    const received = seen.get(http?.id_evento);
    if (received && requested && received.id_vehiculo === catalog.get(requested.command)?.id_vehiculo &&
        received.id_comando === requested.id_comando && received.codigo === requested.codigo) {
      correlated = received;
    }
  }

  function dispatch(name, stop = null) {
    const row = catalog.get(name);
    const epoch = generation;
    const current = { name, promise: stop?.promise };
    flight = current;
    recordRequest(name, row);
    http = { status: 'sending', at: stamp() };
    message = stop?.reason ?? `Solicitando ${name}.`;
    log('request', `${name} · ID ${row.id_comando} · código ${row.codigo}`);
    notify();

    void (async () => {
      let accepted = false;
      try {
        if (!stop && (!armed || epoch !== generation)) return;
        const result = await send(row.id_comando);
        if (!stop && epoch !== generation) return;
        if (!isUuid(result?.id_evento) || result.id_comando !== row.id_comando ||
            result.codigo !== row.codigo || result.id_vehiculo !== row.id_vehiculo) {
          throw new Error('La confirmación no coincide con el comando.');
        }
        accepted = true;
        http = { status: 'accepted', id_evento: result.id_evento, at: stamp() };
        message = stop ? 'La API aceptó DETENER.' : `La API aceptó ${name}.`;
        log('http', message);
        correlate();
      } catch (error) {
        if (!stop && epoch !== generation) return;
        fault = true;
        invalidLease = link.lease;
        armed = false;
        active = null;
        resetTracking();
        http = { status: 'rejected', at: stamp(), error: error.message };
        message = stop ? 'La detención remota no se pudo confirmar.' : `Error de la orden: ${error.message}`;
        log('error', message);
        if (!stop) queueStop('Intento de DETENER tras el error.');
      } finally {
        flight = null;
        stop?.resolve(accepted);
        if (!drainStop()) notify();
      }
    })();
  }

  function drainStop() {
    if (flight || !pendingStop) return false;
    const stop = pendingStop;
    pendingStop = null;
    if (!hasTransport()) {
      recordRequest(STOP, catalog.get(STOP));
      http = null;
      message = 'No se pudo solicitar DETENER: falta API o reserva vigente.';
      log('error', message);
      stop.resolve(false);
      notify();
      return true;
    }
    dispatch(STOP, stop);
    return true;
  }

  function queueStop(reason) {
    if (flight?.name === STOP) return flight.promise;
    if (pendingStop) return pendingStop.promise;
    active = null;
    ++generation;
    let resolve;
    const promise = new Promise(finish => { resolve = finish; });
    pendingStop = { reason, promise, resolve };
    if (!drainStop()) notify();
    return promise;
  }

  function disarm(reason = 'Envío desarmado.') {
    const wasLocal = local;
    const wasArmed = armed;
    local = armed = false;
    active = null;
    resetTracking();
    message = reason;
    if (wasArmed) return queueStop(reason);
    if (wasLocal) recordLocal(STOP);
    else notify();
    return pendingStop?.promise ?? flight?.promise ?? Promise.resolve(false);
  }

  return Object.freeze({
    snapshot,
    setCatalog(value) {
      if (!(value instanceof Map) || armed || flight || pendingStop) return false;
      catalog = new Map(value);
      return true;
    },
    setLink(next) {
      const previous = link;
      link = { ...link, ...next };
      if (!link.lease) invalidLease = false;
      if (armed && (!link.api || !link.ws || !link.lease)) return disarm('Se perdió una condición de envío. Rearme manual.');
      if (Object.keys(previous).some(key => previous[key] !== link[key])) notify();
      return Promise.resolve(false);
    },
    startLocal() {
      if (armed || flight || pendingStop) return false;
      local = simulation = true;
      fault = false;
      active = null;
      resetTracking(false);
      message = 'Modo local. Presenta las manos calibradas para ensayar.';
      notify();
      return true;
    },
    arm() {
      if (armed || flight || pendingStop || invalidLease || !hasTransport() || !link.ws ||
          !COMMAND_NAMES.some(name => name !== STOP && catalog.has(name))) return false;
      armed = true;
      local = simulation = false;
      fault = false;
      active = null;
      resetTracking();
      message = 'Envío armado. Presenta ambas manos en posición neutral.';
      log('control', message);
      notify();
      return true;
    },
    disarm,
    stop(reason = 'DETENER prioritario.') {
      return disarm(reason);
    },
    update(input, time = now()) {
      if (!Number.isFinite(time) || time < lastFrame || (!armed && !local)) return;
      lastFrame = time;
      const command = typeof input === 'string' ? input : input?.command;
      if (command === STOP || input?.reason === 'conflict') {
        void disarm(command === STOP ? 'DETENER por ambos puños.' : 'Gestos en conflicto. DETENER.');
        return;
      }
      candidate = COMMAND_NAMES.includes(command) ? command : null;
      const key = candidate ?? (input?.kind === 'neutral' ? 'neutral' : 'loss');
      const changed = signature !== key;
      if (changed) {
        signature = key;
        since = time;
        notify();
      }
      const elapsed = time - since;
      if (!candidate) {
        if (key === 'neutral') {
          if (elapsed < lossMs) return;
          requireNeutral = false;
          if (active && armed) void queueStop('DETENER al volver a posición neutral.');
          else if (active && local) { active = null; recordLocal(STOP); }
        } else if (elapsed >= lossMs && (armed || active)) {
          void disarm('Seguimiento perdido o ambiguo. DETENER.');
        }
        return;
      }
      if (elapsed < stableMs || requireNeutral || active === candidate) return;
      if (local) {
        if (active) recordLocal(STOP);
        active = candidate;
        recordLocal(candidate);
      } else if (catalog.has(candidate)) {
        if (active) { void queueStop('DETENER antes de cambiar el movimiento.'); return; }
        if (!flight && !pendingStop) { active = candidate; dispatch(candidate); }
      }
    },
    observe(value) {
      event = value;
      if (value?.tipo === 'estado' && value.origen === 'MANUAL' && isUuid(value.id_evento)) {
        seen.set(value.id_evento, value);
        if (seen.size > 64) seen.delete(seen.keys().next().value);
        correlate();
      }
      notify();
    },
  });
}
