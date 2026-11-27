import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildCommandCatalog, COMMAND_NAMES } from '../js/api-client.js';
import { createCommandController } from '../js/command-controller.js';

const rows = COMMAND_NAMES.map((nombre, index) => ({
  nombre, id_comando: 40 + index, codigo: 1 + index, id_vehiculo: 1, activo: true,
}));
const catalog = buildCommandCatalog(rows, 1);
const neutral = { kind: 'neutral', command: null };
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}
function fixture(implementation) {
  const calls = [];
  const logs = [];
  const controller = createCommandController({
    send: id => {
      const row = rows.find(row => row.id_comando === id);
      const response = { ...row, id_evento: randomUUID() };
      calls.push(row.nombre);
      return implementation ? implementation(row, response) : Promise.resolve(response);
    },
    onLog: value => logs.push(value),
  });
  controller.setCatalog(catalog);
  return { controller, calls, logs };
}
function arm(controller) {
  controller.setLink({ api: true, ws: true, lease: true });
  assert.equal(controller.arm(), true);
  controller.update(neutral, 0);
  controller.update(neutral, 200);
}

test('los ocho gestos estables se ensayan localmente sin enviar HTTP', () => {
  const { controller, calls } = fixture();
  assert.equal(controller.snapshot().state, 'DESARMADO');
  assert.equal(controller.startLocal(), true);
  let time = 0;
  for (const gesture of COMMAND_NAMES.filter(name => name !== 'DETENER')) {
    const previous = controller.snapshot().requested;
    controller.update(gesture, time);
    controller.update(gesture, time + 249);
    assert.equal(controller.snapshot().requested, previous, gesture);
    controller.update(gesture, time + 250);
    assert.equal(controller.snapshot().requested.command, gesture);
    assert.equal(controller.snapshot().http.status, 'local');
    time += 300;
  }
  assert.deepEqual(calls, []);
});

test('requiere neutral antes de armar un movimiento y no repite mientras sigue visible', async () => {
  const { controller, calls } = fixture();
  assert.equal(controller.arm(), false);
  controller.setLink({ api: true, ws: true, lease: true });
  assert.equal(controller.arm(), true);
  controller.update('AVANZAR', 0);
  controller.update('AVANZAR', 250);
  assert.deepEqual(calls, []);
  controller.update(neutral, 300);
  controller.update(neutral, 500);
  controller.update('AVANZAR', 501);
  controller.update('AVANZAR', 751);
  controller.update('AVANZAR', 900);
  await flush();
  controller.update('AVANZAR', 1000);
  assert.deepEqual(calls, ['AVANZAR']);
});

test('cambio estable de dirección coloca STOP antes del movimiento nuevo', async () => {
  const { controller, calls } = fixture();
  arm(controller);
  controller.update('AVANZAR', 201);
  controller.update('AVANZAR', 451);
  await flush();
  controller.update('RETROCEDER', 452);
  controller.update('RETROCEDER', 702);
  await flush();
  assert.deepEqual(calls, ['AVANZAR', 'DETENER']);
  controller.update('RETROCEDER', 703);
  await flush();
  assert.deepEqual(calls, ['AVANZAR', 'DETENER', 'RETROCEDER']);
});

test('ambos puños invalidan el resultado tardío y colocan un único STOP tras la orden en curso', async () => {
  const slow = deferred();
  const { controller, calls, logs } = fixture((row, response) => row.nombre === 'AVANZAR' ?
    slow.promise.then(() => response) : Promise.resolve(response));
  arm(controller);
  controller.update('AVANZAR', 201);
  controller.update('AVANZAR', 451);
  controller.update('DETENER', 452);
  assert.equal(controller.snapshot().armed, false);
  const stopped = controller.stop();
  controller.update('RETROCEDER', 1000);
  assert.deepEqual(calls, ['AVANZAR']);
  slow.resolve();
  assert.equal(await stopped, true);
  assert.deepEqual(calls, ['AVANZAR', 'DETENER']);
  assert.ok(!logs.some(entry => entry.kind === 'http' && entry.message.includes('AVANZAR')));
  assert.equal(controller.snapshot().state, 'DESARMADO');
});

test('pérdida temporal ignora fotogramas fuera de orden y desarma a los 200 ms', async () => {
  const { controller, calls } = fixture();
  arm(controller);
  controller.update('AVANZAR', 201);
  controller.update('AVANZAR', 451);
  await flush();
  controller.update({ kind: 'lost' }, 700);
  controller.update(neutral, 650);
  controller.update({ kind: 'ambiguous' }, 899);
  assert.deepEqual(calls, ['AVANZAR']);
  controller.update({ kind: 'lost' }, 900);
  await flush();
  assert.deepEqual(calls, ['AVANZAR', 'DETENER']);
  assert.equal(controller.snapshot().armed, false);
});

test('conflicto genera STOP inmediato y WebSocket recuperado nunca rearma', async () => {
  const { controller, calls } = fixture();
  arm(controller);
  controller.update({ kind: 'ambiguous', reason: 'conflict' }, 201);
  await flush();
  assert.deepEqual(calls, ['DETENER']);
  arm(controller);
  await controller.setLink({ ws: false });
  controller.setLink({ ws: true });
  controller.update('AVANZAR', 500);
  controller.update('AVANZAR', 800);
  assert.deepEqual(calls, ['DETENER', 'DETENER']);
  assert.equal(controller.snapshot().armed, false);
});

test('un fallo HTTP realiza un intento STOP y pide liberar la antigua reserva para rearmar', async () => {
  const { controller, calls } = fixture((row, response) => row.nombre === 'AVANZAR' ?
    Promise.reject(new Error('Tiempo de espera')) : Promise.resolve(response));
  arm(controller);
  controller.update('AVANZAR', 201);
  controller.update('AVANZAR', 451);
  await flush();
  assert.deepEqual(calls, ['AVANZAR', 'DETENER']);
  assert.equal(controller.snapshot().state, 'ERROR');
  assert.equal(controller.arm(), false);
  await controller.setLink({ lease: false });
  await controller.setLink({ lease: true });
  assert.equal(controller.arm(), true);
});

test('una caída de REST deja la detención remota sin confirmar y no reenvía', async () => {
  const { controller, calls } = fixture();
  arm(controller);
  assert.equal(await controller.setLink({ api: false }), false);
  controller.setLink({ api: true });
  assert.deepEqual(calls, []);
  assert.match(controller.snapshot().message, /No se pudo solicitar DETENER/);
  assert.equal(controller.snapshot().requested.command, 'DETENER');
  assert.equal(controller.snapshot().http, null);
  assert.equal(controller.snapshot().armed, false);
});

test('correlaciona únicamente el UUID y los datos de la orden aunque WSS llegue primero', async () => {
  let controller;
  const setup = fixture((row, response) => {
    const event = { tipo: 'estado', origen: 'MANUAL', id_vehiculo: 1, id_comando: row.id_comando, codigo: row.codigo };
    controller.observe({ ...event, id_evento: randomUUID() });
    controller.observe({ ...event, id_evento: response.id_evento });
    return Promise.resolve(response);
  });
  controller = setup.controller;
  arm(controller);
  controller.update('AVANZAR', 201);
  controller.update('AVANZAR', 451);
  await flush();
  const { http, correlated, requested } = controller.snapshot();
  assert.equal(http.id_evento, correlated.id_evento);
  assert.equal(requested.id_comando, correlated.id_comando);
});
