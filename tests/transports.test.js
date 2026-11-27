import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildCommandCatalog, createApi } from '../js/api-client.js';
import { normalizeEvent, VehicleSocket } from '../js/ws-client.js';

const config = { apiBaseUrl: 'https://example.test', wsUrl: 'wss://example.test/ws/vehiculos/1', vehicleId: 1 };
const session = 'a'.repeat(43);
const welcome = { tipo: 'bienvenida', origen: 'TELEMETRIA', id_vehiculo: 1, corriendo: false, estado: null };
const uuid = randomUUID();
const state = { id_vehiculo: 1, id_comando: 42, codigo: 1, comando: 'AVANZAR', conectado: true, fecha_actualizacion: '2026-11-27T00:00:00' };
const event = { tipo: 'estado', origen: 'MANUAL', id_vehiculo: 1, id_evento: uuid, estado: state };
const flush = () => new Promise(resolve => setImmediate(resolve));

test('el catálogo conserva los IDs de API y excluye recursos ambiguos, inactivos y de otra unidad', () => {
  const row = { id_comando: 52, codigo: 4, nombre: 'GIRAR_DERECHA', activo: true, id_vehiculo: 1 };
  const otherVehicle = { ...row, id_vehiculo: 2 };
  assert.equal(buildCommandCatalog([row, otherVehicle], 1).get(row.nombre).id_comando, 52);
  assert.equal(buildCommandCatalog([row, { ...row, activo: false }], 1).size, 1);
  assert.equal(buildCommandCatalog([row, { ...row, id_comando: 53 }], 1).size, 0);
  assert.equal(buildCommandCatalog([row, { ...row, nombre: 'RETROCEDER' }], 1).size, 0);
});

test('envía el POST documentado con bearer en cabecera y exige confirmación HTTP 201', async () => {
  const api = createApi(config, { getAccessToken: () => session, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://example.test/vehiculos/1/comando-manual');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer ' + session);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { id_comando: 42, origen: 'MANUAL' });
    return Response.json({ ok: true, id_vehiculo: 1, id_comando: 42, codigo: 1, nombre: 'AVANZAR',
      origen: 'MANUAL', id_evento: uuid, estado: state }, { status: 201 });
  } });
  assert.equal((await api.manual(42)).id_evento, uuid);
  await assert.rejects(api.manual('42'), { kind: 'input' });
});

test('rechaza transporte inseguro, sesión faltante, HTTP no exitoso y contrato inválido', async () => {
  assert.throws(() => createApi({ ...config, apiBaseUrl: 'http://example.test' }), { kind: 'configuration' });
  const api = createApi(config, { fetchImpl: async url => url.endsWith('/ready') ?
    Response.json({ detail: 'privado' }, { status: 503 }) : Response.json({ expected: false }) });
  await assert.rejects(api.commands(), { kind: 'session' });
  await assert.rejects(api.ready(), error => error.status === 503 && !error.message.includes('privado'));
  await assert.rejects(api.health(), { kind: 'response' });
});

test('un timeout de REST no provoca reenvíos', async () => {
  let calls = 0;
  const api = createApi({ ...config, requestTimeoutMs: 30 }, { getAccessToken: () => session,
    fetchImpl: (url, { signal }) => {
      calls++;
      return new Promise((resolve, reject) => {
        const keepAlive = setTimeout(resolve, 100);
        signal.addEventListener('abort', () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
      });
    },
  });
  await assert.rejects(api.manual(42), { kind: 'timeout' });
  assert.equal(calls, 1);
});

test('valida saludos, comandos y UUID; ignora otra unidad y eventos no manuales con UUID', () => {
  assert.deepEqual(normalizeEvent(welcome, 1), welcomeWithoutState());
  assert.equal(normalizeEvent(event, 1).id_evento, uuid);
  assert.equal(normalizeEvent(event, 2), null);
  assert.equal(normalizeEvent({ ...event, id_evento: 'inventado' }, 1), null);
  assert.equal(normalizeEvent({ ...event, origen: 'TELEMETRIA' }, 1).id_evento, undefined);
  assert.equal(normalizeEvent({ ...event, estado: { ...state, id_comando: '42' } }, 1), null);
  function welcomeWithoutState() {
    const { estado, ...value } = welcome;
    return value;
  }
});

test('WebSocket observa sin publicar órdenes y exige saludo válido antes de declarar conexión', async () => {
  class FakeSocket {
    constructor(url) { this.url = url; FakeSocket.current = this; }
    close() { this.closed = true; }
    send() { assert.fail('La prueba concluye antes de cualquier heartbeat'); }
    reply(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  }
  const statuses = [];
  const received = [];
  const socket = new VehicleSocket(config, { WebSocketImpl: FakeSocket,
    getTicket: () => Promise.resolve({ ticket: 'b'.repeat(32) }),
    onStatus: status => statuses.push(status), onEvent: value => received.push(value) });
  assert.equal(socket.connect(), true);
  await flush();
  assert.match(FakeSocket.current.url, /\/ws\/vehiculos\/1\?ticket=b{32}$/);
  FakeSocket.current.onopen();
  FakeSocket.current.reply(event);
  FakeSocket.current.reply({ ...welcome, id_vehiculo: 2 });
  assert.equal(socket.ready, false);
  assert.deepEqual(received, []);
  FakeSocket.current.reply(welcome);
  FakeSocket.current.reply(event);
  assert.equal(socket.ready, true);
  assert.equal(received.at(-1).id_evento, uuid);
  FakeSocket.current.onclose({ code: 4401 });
  assert.equal(statuses.at(-1), 'error');
  assert.equal(socket.ready, false);
});
