export const COMMAND_NAMES = Object.freeze([
  'AVANZAR', 'RETROCEDER', 'GIRAR_IZQUIERDA', 'GIRAR_DERECHA',
  'SUBIR_BRAZO', 'BAJAR_BRAZO', 'ABRIR_PALA', 'CERRAR_PALA', 'DETENER',
]);

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isId = value => Number.isSafeInteger(value) && value > 0;
export const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

const credential = value => typeof value === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(value);
const isDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validRow = row => isObject(row) && isId(row.id_vehiculo) && isId(row.id_comando) &&
  isId(row.codigo) && typeof row.nombre === 'string' && typeof row.activo === 'boolean';

export class ApiError extends Error {
  constructor(message, { kind = 'network', status = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
  }
}

export function buildCommandCatalog(rows, vehicleId) {
  if (!Array.isArray(rows) || !rows.every(validRow) || !isId(vehicleId)) {
    throw new ApiError('El catálogo no coincide con el contrato de comandos.', { kind: 'response' });
  }
  const active = rows.filter(row => row.id_vehiculo === vehicleId && row.activo);
  const catalog = new Map();
  for (const name of COMMAND_NAMES) {
    const matches = active.filter(row => row.nombre.trim().toUpperCase() === name);
    if (matches.length !== 1) continue;
    const row = matches[0];
    if (active.some(other => other !== row && (other.id_comando === row.id_comando || other.codigo === row.codigo))) continue;
    catalog.set(name, Object.freeze({ ...row }));
  }
  return catalog;
}

function secureBase(value) {
  let url;
  try { url = new URL(value); } catch { /* Error público sin URL ni credenciales. */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search ||
      url.hash || url.pathname !== '/') {
    throw new ApiError('Configura la URL base HTTPS de la API existente.', { kind: 'configuration' });
  }
  return url.origin;
}

export function createApi(config, { getAccessToken = () => null, fetchImpl = globalThis.fetch } = {}) {
  const base = secureBase(config.apiBaseUrl);
  const vehicleId = config.vehicleId;
  if (!isId(vehicleId)) throw new ApiError('El número de unidad no es válido.', { kind: 'configuration' });
  const timeout = isId(config.requestTimeoutMs) ? config.requestTimeoutMs : 8000;

  async function request(path, { method = 'GET', body, auth = false, signal, validate, status } = {}) {
    const headers = { Accept: 'application/json' };
    if (auth) {
      const token = getAccessToken();
      if (!credential(token)) throw new ApiError('Inicia sesión para consultar la unidad.', { kind: 'session' });
      headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const deadline = AbortSignal.timeout(timeout);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetchImpl(base + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined, cache: 'no-store', credentials: 'omit', redirect: 'error',
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const detail = response.status < 500 && typeof data?.detail === 'string' ? ` ${data.detail.slice(0, 160)}` : '';
        throw new ApiError(`HTTP ${response.status}.${detail}`, { kind: 'http', status: response.status });
      }
      const data = await response.json().catch(() => null);
      if (combined.aborted) throw combined.reason;
      if ((status !== undefined && response.status !== status) || !validate(data)) {
        throw new ApiError('La respuesta de la API no coincide con el contrato.', { kind: 'response', status: response.status });
      }
      return data;
    } catch (error) {
      if (deadline.aborted) throw new ApiError('La API excedió el tiempo de espera.', { kind: 'timeout' });
      if (signal?.aborted) throw new ApiError('Solicitud cancelada.', { kind: 'aborted' });
      if (error instanceof ApiError) throw error;
      throw new ApiError('Sin respuesta de la API. Comprueba la red y el origen CORS.', { kind: 'network' });
    }
  }

  const confirmed = value => isObject(value) && value.ok === true;
  return Object.freeze({
    login(email, password) {
      return request('/auth/login', { method: 'POST', body: { email, password },
        validate: value => isObject(value) && credential(value.access_token) &&
          value.token_type === 'bearer' && ['ADMIN', 'BUYER'].includes(value.role) && isDate(value.expires_at) });
    },
    logout() {
      return request('/auth/logout', { method: 'POST', auth: true, validate: confirmed });
    },
    vehicle() {
      return request(`/vehiculos/${vehicleId}`, { auth: true,
        validate: value => isObject(value) && value.id_vehiculo === vehicleId &&
          typeof value.nombre === 'string' && value.activo === true });
    },
    commands() {
      return request(`/comandos/vehiculo/${vehicleId}`, { auth: true,
        validate: value => Array.isArray(value) && value.every(validRow) });
    },
    health({ signal } = {}) {
      return request('/health', { signal, validate: value => isObject(value) && value.status === 'ok' });
    },
    ready({ signal } = {}) {
      return request('/ready', { signal, validate: value => isObject(value) && value.status === 'ok' && value.rds === 'available' });
    },
    acquire() {
      return request(`/auth/control/${vehicleId}`, { method: 'POST', auth: true,
        validate: value => isObject(value) && value.id_vehiculo === vehicleId && isDate(value.expires_at) });
    },
    release() {
      return request(`/auth/control/${vehicleId}`, { method: 'DELETE', auth: true,
        validate: value => confirmed(value) && typeof value.released === 'boolean' });
    },
    ticket() {
      return request('/auth/ws-ticket', { method: 'POST', auth: true, body: { id_vehiculo: vehicleId },
        validate: value => isObject(value) && credential(value.ticket) && value.ticket.length === 32 && isDate(value.expires_at) });
    },
    manual(id) {
      if (!isId(id)) return Promise.reject(new ApiError('El identificador del comando no es válido.', { kind: 'input' }));
      return request(`/vehiculos/${vehicleId}/comando-manual`, {
        method: 'POST', auth: true, status: 201, body: { id_comando: id, origen: 'MANUAL' },
        validate: value => confirmed(value) && value.id_vehiculo === vehicleId && value.id_comando === id &&
          isId(value.codigo) && typeof value.nombre === 'string' && value.origen === 'MANUAL' &&
          isUuid(value.id_evento) && isObject(value.estado),
      });
    },
  });
}
