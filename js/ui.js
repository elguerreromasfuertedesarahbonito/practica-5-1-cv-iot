const words = {
  AVANZAR: 'Avanzar', RETROCEDER: 'Retroceder', GIRAR_IZQUIERDA: 'Girar a la izquierda',
  GIRAR_DERECHA: 'Girar a la derecha', SUBIR_BRAZO: 'Subir brazo', BAJAR_BRAZO: 'Bajar brazo',
  ABRIR_PALA: 'Abrir pala', CERRAR_PALA: 'Cerrar pala', DETENER: 'Detener',
};
const times = new Intl.DateTimeFormat('es-MX', {
  timeZone: 'America/Mexico_City', timeStyle: 'medium', hour12: false,
});
const maxLines = 45;

export const element = id => document.getElementById(id);
const put = (id, value) => {
  const field = element(id);
  if (field.textContent !== value) field.textContent = value;
};
const caption = name => words[name] || (typeof name === 'string' && name ? name : '—');

export function status(id, value, tone) {
  put(id, value);
  element(id).dataset.tone = tone;
}

export function appendLog({ message, at = new Date().toISOString(), kind = 'info' }) {
  const list = element('log');
  const row = document.createElement('li');
  const time = document.createElement('time');
  time.dateTime = at;
  time.textContent = times.format(new Date(at));
  const text = document.createElement('span');
  text.textContent = message;
  row.dataset.kind = kind;
  row.append(time, text);
  list.append(row);
  while (list.children.length > maxLines) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
}

export function showCandidate(value) {
  const labels = { lost: 'Seguimiento perdido', uncalibrated: 'Sin calibrar', ambiguous: 'Gesto ambiguo', neutral: 'Neutral' };
  put('gesture', value.command ? caption(value.command)
    : value.reason === 'conflict' ? 'Gestos incompatibles' : labels[value.kind] || 'En espera');
}

export function showCommand(snapshot) {
  const { state, requested, http, event, correlated } = snapshot;
  const labels = { DESARMADO: 'Desarmado', LOCAL: 'Local', ARMADO: 'Armado', ENVIANDO: 'Enviando', ERROR: 'Error' };
  put('state-badge', labels[state] || state);
  element('state-badge').dataset.state = state;
  put('request', requested ? `${caption(requested.command)}${requested.id_comando ? ' · ID ' + requested.id_comando : ''}` : '—');
  const responses = { sending: 'Pendiente', accepted: 'HTTP 201 · Aceptada', rejected: 'Rechazada', local: 'Prueba local' };
  put('http', responses[http?.status] || '—');
  if (!event) put('event', '—');
  else if (correlated && event.id_evento === correlated.id_evento) {
    put('event', `${caption(event.nombre)} · Coincide`);
  } else put('event', event.nombre ? caption(event.nombre) : event.tipo === 'bienvenida' ? 'Bienvenida' : event.tipo);
  put('command-note', snapshot.message);
}

export function drawLandmarks(canvas, video, points, connections, sideForHand, calibrated) {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.round(rect.width * ratio);
  const height = Math.round(rect.height * ratio);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, width, height);
  if (!video.videoWidth || !video.videoHeight || !points.length) return;
  const fit = Math.min(width / video.videoWidth, height / video.videoHeight);
  const sourceWidth = video.videoWidth * fit;
  const sourceHeight = video.videoHeight * fit;
  const offsetX = (width - sourceWidth) / 2;
  const offsetY = (height - sourceHeight) / 2;
  const coordinates = point => [offsetX + (1 - point.x) * sourceWidth, offsetY + point.y * sourceHeight];
  for (const { hand, landmarks } of points) {
    const side = sideForHand(hand);
    const color = side === 'Left' ? '#aef189' : '#83b3ff';
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.8 * ratio;
    for (const connection of connections) {
      const [start, end] = Array.isArray(connection) ? connection : [connection.start, connection.end];
      ctx.beginPath();
      ctx.moveTo(...coordinates(landmarks[start]));
      ctx.lineTo(...coordinates(landmarks[end]));
      ctx.stroke();
    }
    for (const point of landmarks) {
      const [x, y] = coordinates(point);
      ctx.beginPath();
      ctx.arc(x, y, 2.55 * ratio, 0, 2 * Math.PI);
      ctx.fill();
    }
    const [x, y] = coordinates(landmarks[0]);
    ctx.font = `700 ${12 * ratio}px system-ui`;
    const label = `${side === 'Left' ? 'Izquierda' : 'Derecha'}${calibrated ? '' : ' (provisional)'} · 21`;
    const textWidth = ctx.measureText(label).width;
    const left = Math.max(0, Math.min(x, width - textWidth - 14 * ratio));
    const top = Math.max(12 * ratio, Math.min(y + 18 * ratio, height - 4 * ratio));
    ctx.fillStyle = '#131d32e6';
    ctx.fillRect(left, top - 12 * ratio, textWidth + 9 * ratio, 17 * ratio);
    ctx.fillStyle = color;
    ctx.fillText(label, left + 4 * ratio, top);
  }
}
