import { ApiError, isId, isObject, isUuid } from './api-client.js';

const stateText = value => typeof value === 'string' && value.length <= 240 ? value : null;
const closedByPolicy = new Set([1008, 4401, 4403, 4409]);
const deniedTicket = new Set([401, 403, 404, 409, 429]);
const maxAttempts = 4;

export function normalizeEvent(value, vehicleId) {
  if (!isObject(value) || value.id_vehiculo !== vehicleId) return null;
  const welcome = value.tipo === 'bienvenida' && value.origen === 'TELEMETRIA' && typeof value.corriendo === 'boolean';
  const manual = value.tipo === 'estado' && value.origen === 'MANUAL' && isUuid(value.id_evento);
  const telemetry = value.tipo === 'estado' && value.origen === 'TELEMETRIA';
  if (!welcome && !manual && !telemetry) return null;
  const event = { tipo: value.tipo, origen: value.origen, id_vehiculo: vehicleId };
  if (welcome) event.corriendo = value.corriendo;
  if (value.estado === null && welcome) return event;
  const state = value.estado;
  if (!isObject(state) || state.id_vehiculo !== vehicleId || typeof state.conectado !== 'boolean') return null;
  if (manual && (!isId(state.id_comando) || !isId(state.codigo))) return null;
  if (manual) event.id_evento = value.id_evento;
  return { ...event, id_comando: isId(state.id_comando) ? state.id_comando : null,
    codigo: isId(state.codigo) ? state.codigo : null, nombre: stateText(state.comando),
    fecha_actualizacion: stateText(state.fecha_actualizacion) };
}

function destination(config) {
  let url;
  try { url = new URL(config.wsUrl ?? config.wsVehicleUrlTemplate?.replace('{id_vehiculo}', config.vehicleId)); }
  catch { /* Se devuelve abajo un error público. */ }
  if (!isId(config.vehicleId) || !url || url.protocol !== 'wss:' || url.username || url.password ||
      url.hash || url.search || url.pathname !== `/ws/vehiculos/${config.vehicleId}`) {
    throw new ApiError('Configura la URL WSS para la unidad autorizada.', { kind: 'configuration' });
  }
  return url.href;
}

/** El canal observa eventos. El único mensaje saliente es el ping documentado. */
export class VehicleSocket {
  #generation = 0;
  #retry = null;
  #watch = null;
  #ping = null;
  #socket = null;
  #attempt = 0;
  #ready = false;

  constructor(config, { getTicket, onStatus = () => {}, onEvent = () => {}, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.config = config;
    this.getTicket = getTicket;
    this.onStatus = onStatus;
    this.onEvent = onEvent;
    this.WebSocketImpl = WebSocketImpl;
    this.timeout = isId(config.requestTimeoutMs) ? config.requestTimeoutMs : 8000;
  }

  get ready() { return this.#ready; }

  connect() {
    this.#reset();
    try {
      this.url = destination(this.config);
      if (typeof this.WebSocketImpl !== 'function' || typeof this.getTicket !== 'function') {
        throw new ApiError('El cliente WebSocket no está disponible.', { kind: 'configuration' });
      }
    } catch (error) {
      this.onStatus('error', error.message);
      return false;
    }
    void this.#open(this.#generation);
    return true;
  }

  disconnect() {
    this.#reset();
    this.onStatus('offline', 'Canal cerrado.');
  }

  #reset() {
    ++this.#generation;
    this.#attempt = 0;
    clearTimeout(this.#retry);
    this.#retry = null;
    this.#detach();
  }

  #detach() {
    this.#ready = false;
    clearTimeout(this.#watch);
    clearInterval(this.#ping);
    this.#watch = this.#ping = null;
    const socket = this.#socket;
    this.#socket = null;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try { socket.close(1000); } catch { /* El transporte puede haberse cerrado. */ }
    }
  }

  #failed(generation, message, fatal = false) {
    if (generation !== this.#generation || this.#retry !== null) return;
    this.#detach();
    if (fatal || this.#attempt >= maxAttempts) {
      this.onStatus('error', message);
      return;
    }
    const delay = 1000 * 2 ** this.#attempt++;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      void this.#open(generation);
    }, delay);
    this.onStatus('reconnecting', message);
  }

  async #open(generation) {
    this.onStatus(this.#attempt ? 'reconnecting' : 'connecting', 'Solicitando un ticket temporal.');
    let socket;
    try {
      const { ticket } = await this.getTicket();
      if (generation !== this.#generation) return;
      if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(ticket)) {
        throw new ApiError('Ticket WSS inválido.', { kind: 'response' });
      }
      const url = new URL(this.url);
      url.searchParams.set('ticket', ticket);
      socket = new this.WebSocketImpl(url.href);
    } catch (error) {
      this.#failed(generation, 'No se pudo abrir WSS. Revisa la sesión, la red y el origen autorizado.',
        deniedTicket.has(error.status) || ['configuration', 'response', 'session'].includes(error.kind));
      return;
    }
    this.#socket = socket;
    const current = () => generation === this.#generation && this.#socket === socket;
    this.#watch = setTimeout(() => this.#failed(generation, 'WSS no devolvió un saludo válido.'), this.timeout);
    socket.onopen = () => {
      if (current()) this.onStatus('connecting', 'Canal abierto. Esperando el saludo de la unidad.');
    };
    socket.onmessage = ({ data }) => {
      if (!current() || typeof data !== 'string' || data.length > 64 * 1024) return;
      let value;
      try { value = JSON.parse(data); } catch { return; }
      if (this.#ready && value?.tipo === 'pong' && value?.origen === 'TELEMETRIA') {
        clearTimeout(this.#watch);
        this.#watch = null;
        return;
      }
      if (value?.tipo === 'error' && value?.origen === 'TELEMETRIA') {
        this.#failed(generation, 'La API informó un error en el canal WSS.');
        return;
      }
      const event = normalizeEvent(value, this.config.vehicleId);
      if (!event) return;
      if (!this.#ready) {
        if (event.tipo !== 'bienvenida') return;
        clearTimeout(this.#watch);
        this.#watch = null;
        this.#ready = true;
        this.#attempt = 0;
        this.#ping = setInterval(() => {
          try { socket.send(JSON.stringify({ accion: 'ping' })); }
          catch { this.#failed(generation, 'Se perdió la conexión WSS.'); return; }
          this.#watch = setTimeout(() => this.#failed(generation, 'WSS dejó de responder.'), Math.min(this.timeout, 5000));
        }, 15000);
        this.onStatus('online', 'Canal de eventos autenticado.');
      }
      this.onEvent(event);
    };
    socket.onerror = () => {
      if (current()) this.#failed(generation, 'Falló la conexión WSS. Comprueba el origen permitido y la red.');
    };
    socket.onclose = ({ code }) => {
      if (current()) this.#failed(generation, 'Se cerró el canal WSS.', closedByPolicy.has(code));
    };
  }
}
