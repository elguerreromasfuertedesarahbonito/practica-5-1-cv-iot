import { mkdir, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { buildCommandCatalog, COMMAND_NAMES, createApi } from '../js/api-client.js';
import { createCommandController } from '../js/command-controller.js';
import { VehicleSocket } from '../js/ws-client.js';

const options = new Set(process.argv.slice(2));
const exercise = options.has('--exercise') && options.has('--hardware-disconnected');
if (!exercise && !(options.size === 1 && options.has('--read'))) {
  console.error('Uso: node tests/aws-smoke.mjs --read');
  console.error('Con unidad físicamente desconectada y autorización: --exercise --hardware-disconnected');
  process.exit(2);
}

async function credentials() {
  if (process.env.CV_EMAIL && process.env.CV_PASSWORD) {
    return [process.env.CV_EMAIL, process.env.CV_PASSWORD];
  }
  if (!process.stdin.isTTY) throw new Error('Se necesita una consola interactiva para pedir las credenciales.');
  let muted = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!muted) process.stderr.write(chunk);
      done();
    },
  });
  const input = createInterface({ input: process.stdin, output, terminal: true });
  try {
    const email = await input.question('Correo de la cuenta autorizada: ');
    process.stderr.write('Contraseña (entrada oculta): ');
    muted = true;
    const password = await input.question('');
    return [email.trim(), password];
  } finally {
    input.close();
    process.stderr.write('\n');
  }
}

async function waitUntil(predicate, label, timeout = 8500) {
  const deadline = performance.now() + timeout;
  do {
    const value = predicate();
    if (value) return value;
    await sleep(30);
  } while (performance.now() < deadline);
  throw new Error(label);
}

const config = {
  apiBaseUrl: 'https://excavadora-iot-rsc.duckdns.org',
  wsUrl: 'wss://excavadora-iot-rsc.duckdns.org/ws/vehiculos/1',
  vehicleId: 1,
};
let token = null;
const api = createApi(config, { getAccessToken: () => token });
const evidence = { fecha: new Date().toISOString(), unidad: 1, hardware_desconectado_declarado: exercise,
  prueba: exercise ? 'transporte con gestos sintéticos' : 'lectura autenticada y suscripción',
  salud: {}, catalogo: [], movimientos: [] };
const remoteEvents = new Map();
const primary = new VehicleSocket(config, { getTicket: () => api.ticket(),
  onStatus: status => controller.setLink({ ws: status === 'online' }),
  onEvent: event => controller.observe(event) });
const witness = new VehicleSocket(config, { getTicket: () => api.ticket(),
  onEvent: event => { if (event.id_evento) remoteEvents.set(event.id_evento, event); } });
const controller = createCommandController({ send: id => api.manual(id) });
let leased = false;
const outputFile = resolve('evidence/aws-smoke.json');

async function observed() {
  const state = await waitUntil(() => {
    const snapshot = controller.snapshot();
    return snapshot.http?.status === 'accepted' && snapshot.correlated && snapshot;
  }, 'Faltó la coincidencia de REST y WSS de la aplicación.');
  const external = await waitUntil(() => remoteEvents.get(state.correlated.id_evento),
    'El observador WSS independiente no recibió el evento.');
  if (external.id_comando !== state.requested.id_comando || external.codigo !== state.requested.codigo ||
      external.id_vehiculo !== config.vehicleId || external.origen !== 'MANUAL' || external.tipo !== 'estado') {
    throw new Error('El evento externo no coincide con el comando manual.');
  }
  evidence.movimientos.push({ comando: state.requested.command, id_comando: external.id_comando,
    codigo: external.codigo, http: 201, tipo_wss: external.tipo, origen: external.origen,
    id_evento: external.id_evento, fecha_backend: external.fecha_actualizacion, observador_independiente: true });
  console.log(`${state.requested.command}: HTTP 201 y evento UUID coincidente en ambos canales.`);
}

try {
  const [health, database] = await Promise.allSettled([api.health(), api.ready()]);
  evidence.salud = { api: health.status === 'fulfilled', rds: database.status === 'fulfilled' };
  if (!evidence.salud.api) throw new Error('La API no respondió la consulta de salud.');
  const [email, password] = await credentials();
  token = (await api.login(email, password)).access_token;
  const [vehicle, rows] = await Promise.all([api.vehicle(), api.commands()]);
  evidence.vehiculo = { id_vehiculo: vehicle.id_vehiculo, nombre: vehicle.nombre };
  evidence.catalogo = rows.map(({ id_comando, codigo, nombre, activo }) => ({ id_comando, codigo, nombre, activo }));
  const catalog = buildCommandCatalog(rows, config.vehicleId);
  controller.setCatalog(catalog);
  controller.setLink({ api: true });
  primary.connect();
  witness.connect();
  await waitUntil(() => primary.ready && witness.ready, 'Faltó algún saludo WSS.');
  evidence.dos_conexiones_wss = true;
  console.log(`Unidad ${vehicle.id_vehiculo}. Catálogo consultado y dos canales WSS listos.`);
  if (exercise) {
    const moves = COMMAND_NAMES.filter(name => name !== 'DETENER' && catalog.has(name));
    if (!moves.length || !catalog.has('DETENER')) throw new Error('No hay un catálogo de movimiento con DETENER.');
    await api.acquire();
    leased = true;
    controller.setLink({ lease: true });
    for (const command of moves) {
      if (!controller.arm()) throw new Error('El controlador no pudo armarse.');
      controller.update({ kind: 'neutral' }, 0);
      controller.update({ kind: 'neutral' }, 200);
      controller.update({ command }, 201);
      controller.update({ command }, 451);
      await observed();
      if (!await controller.stop('DETENER de la prueba de transporte.')) {
        throw new Error('La API no confirmó DETENER.');
      }
      await observed();
    }
  }
  evidence.resultado = 'correcto';
} catch (error) {
  evidence.resultado = 'incompleto';
  evidence.error = error.name === 'ApiError' ? `API: ${error.kind}${error.status ? ` (${error.status})` : ''}` :
    (error instanceof Error ? error.message : 'Error de diagnóstico');
  console.error(evidence.error);
  process.exitCode = 1;
} finally {
  if (leased) {
    await controller.disarm();
    evidence.liberacion = await api.release().then(result => result.released).catch(() => false);
    controller.setLink({ lease: false });
  }
  primary.disconnect();
  witness.disconnect();
  if (token) await api.logout().catch(() => {});
  token = null;
  await mkdir(dirname(outputFile), { recursive: true });
  await writeFile(outputFile, JSON.stringify(evidence, null, 2) + '\n');
  console.log('Evidencia sin credenciales: evidence/aws-smoke.json');
}
