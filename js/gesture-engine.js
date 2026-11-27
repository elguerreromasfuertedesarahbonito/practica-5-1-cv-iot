export const GESTURE_DEFAULTS = Object.freeze({
  aspectRatio: 1,
  mirror: true,
  tiltEnterDeg: 23,
  tiltExitDeg: 15,
  dominance: 1.3,
  straightDeg: 150,
  foldedDeg: 120,
  pinchHysteresis: 0.06,
  minHandSeparation: 0.08,
});

const FINGERS = [[5, 6, 7], [9, 10, 11], [13, 14, 15], [17, 18, 19]];
const WRIST = 0;
const MIDDLE_MCP = 9;
const TO_DEGREES = 180 / Math.PI;

function vector(a, b, aspectRatio) {
  return [b.x - a.x, (b.y - a.y) / aspectRatio, b.z - a.z];
}

function palm(points, config) {
  const [x, y, z] = vector(points[WRIST], points[MIDDLE_MCP], config.aspectRatio);
  return {
    size: Math.hypot(x, y, z),
    roll: Math.atan2(config.mirror ? -x : x, -y) * TO_DEGREES,
    pitch: Math.atan2(z, Math.hypot(x, y)) * TO_DEGREES,
  };
}

function jointAngle(a, joint, b, aspectRatio) {
  const v = vector(joint, a, aspectRatio);
  const w = vector(joint, b, aspectRatio);
  const denominator = Math.hypot(...v) * Math.hypot(...w);
  if (denominator < 0.000001) return NaN;
  const cosine = v.reduce((sum, value, i) => sum + value * w[i], 0) / denominator;
  return Math.acos(Math.max(-1, Math.min(1, cosine))) * TO_DEGREES;
}

function fingers(points, config) {
  return FINGERS.map(([mcp, pip, dip]) => {
    const angle = jointAngle(points[mcp], points[pip], points[dip], config.aspectRatio);
    if (angle >= config.straightDeg) return 'straight';
    if (angle <= config.foldedDeg) return 'folded';
    return 'unclear';
  });
}

function isOpen(states) {
  return states.every(state => state === 'straight');
}

function isFist(states) {
  return states.every(state => state === 'folded');
}

function validHand(hand) {
  return ['Left', 'Right'].includes(hand?.hand) && Array.isArray(hand.landmarks) && hand.landmarks.length === 21
    && hand.landmarks.every(point => ['x', 'y', 'z'].every(key => Number.isFinite(point?.[key])));
}

export function anatomicalHand(hand, calibration) {
  if (!calibration?.swapHandedness || !['Left', 'Right'].includes(hand)) return hand;
  return hand === 'Left' ? 'Right' : 'Left';
}

function pair(hands, calibration) {
  if (!Array.isArray(hands) || hands.length !== 2 || !hands.every(validHand)) return null;
  const left = hands.find(hand => anatomicalHand(hand.hand, calibration) === 'Left')?.landmarks;
  const right = hands.find(hand => anatomicalHand(hand.hand, calibration) === 'Right')?.landmarks;
  return left && right ? { left, right } : null;
}

function pinchRatio(points, palmSize, aspectRatio) {
  return Math.hypot(...vector(points[4], points[8], aspectRatio)) / palmSize;
}

export function calibrateNeutral(hands, settings = {}) {
  const config = { ...GESTURE_DEFAULTS, ...settings };
  const raw = pair(hands);
  if (!raw || !isOpen(fingers(raw.left, config)) || !isOpen(fingers(raw.right, config))) return null;
  const separation = raw.left[WRIST].x - raw.right[WRIST].x;
  if (Math.abs(separation) < config.minHandSeparation) return null;
  // Con las palmas al frente, la mano izquierda física está a la derecha del video sin espejo.
  const swapHandedness = separation < 0;
  const left = swapHandedness ? raw.right : raw.left;
  const right = swapHandedness ? raw.left : raw.right;
  const orientation = palm(left, config);
  const rightSize = palm(right, config).size;
  if (orientation.size < 0.02 || rightSize < 0.02 || Math.abs(orientation.roll) > 48 || Math.abs(orientation.pitch) > 45) return null;
  const spread = pinchRatio(right, rightSize, config.aspectRatio);
  if (spread < 0.46) return null;
  return {
    swapHandedness,
    roll: orientation.roll,
    pitch: orientation.pitch,
    closePinch: Math.max(0.17, Math.min(0.29, spread * 0.27)),
    openPinch: Math.max(0.43, Math.min(0.72, spread * 0.66)),
  };
}

function displacement(orientation, reference, previousCommand, config) {
  const roll = (orientation.roll - reference.roll + 540) % 360 - 180;
  const pitch = orientation.pitch - reference.pitch;
  const horizontal = roll > 0 ? 'GIRAR_DERECHA' : 'GIRAR_IZQUIERDA';
  const depth = pitch > 0 ? 'RETROCEDER' : 'AVANZAR';
  const horizontalLimit = previousCommand === horizontal ? config.tiltExitDeg : config.tiltEnterDeg;
  const depthLimit = previousCommand === depth ? config.tiltExitDeg : config.tiltEnterDeg;
  const x = Math.abs(roll);
  const z = Math.abs(pitch);
  if (x < horizontalLimit && z < depthLimit) return null;
  if (x >= horizontalLimit && x >= z * config.dominance) return horizontal;
  if (z >= depthLimit && z >= x * config.dominance) return depth;
  return false;
}

function mechanism(points, states, size, reference, previousCommand, config) {
  if (isOpen(states)) return null;
  const [index, middle, ring, pinky] = states;
  if (ring !== 'folded' || pinky !== 'folded') return false;
  if (index === 'straight' && middle === 'folded') {
    const pointing = vector(points[5], points[8], config.aspectRatio);
    const direction = pointing[1] < 0 ? 'SUBIR_BRAZO' : 'BAJAR_BRAZO';
    const limit = previousCommand === direction ? 0.57 : 0.70;
    return Math.abs(pointing[1]) >= Math.hypot(...pointing) * limit ? direction : false;
  }
  if (middle === 'straight') {
    const distance = pinchRatio(points, size, config.aspectRatio);
    const close = reference.closePinch + (previousCommand === 'CERRAR_PALA' ? config.pinchHysteresis : 0);
    const open = reference.openPinch - (previousCommand === 'ABRIR_PALA' ? config.pinchHysteresis : 0);
    if (distance <= close) return 'CERRAR_PALA';
    if (distance >= open) return 'ABRIR_PALA';
  }
  return false;
}

export function classifyGesture(hands, calibration, previousCommand = null, settings = {}) {
  const config = { ...GESTURE_DEFAULTS, ...settings };
  const visible = pair(hands, calibration);
  if (!visible) return { kind: 'lost', reason: 'tracking', command: null };
  const leftFingers = fingers(visible.left, config);
  const rightFingers = fingers(visible.right, config);
  if (isFist(leftFingers) && isFist(rightFingers)) return { kind: 'stop', reason: 'fists', command: 'DETENER' };
  if (!calibration) return { kind: 'uncalibrated', command: null };
  const leftPalm = palm(visible.left, config);
  const rightPalm = palm(visible.right, config);
  if (leftPalm.size < 0.02 || rightPalm.size < 0.02 || !isOpen(leftFingers)) {
    return { kind: 'ambiguous', reason: 'pose', command: null };
  }
  const drive = displacement(leftPalm, calibration, previousCommand, config);
  const tool = mechanism(visible.right, rightFingers, rightPalm.size, calibration, previousCommand, config);
  if (drive === false || tool === false) return { kind: 'ambiguous', reason: 'pose', command: null };
  if (drive && tool) return { kind: 'ambiguous', reason: 'conflict', command: null };
  const command = drive ?? tool;
  return command ? { kind: 'gesture', command } : { kind: 'neutral', command: null };
}
