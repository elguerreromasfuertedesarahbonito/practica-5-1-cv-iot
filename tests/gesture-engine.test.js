import assert from 'node:assert/strict';
import test from 'node:test';
import { anatomicalHand, calibrateNeutral, classifyGesture } from '../js/gesture-engine.js';

const left = options => syntheticHand('Left', 0.69, options);
const right = options => syntheticHand('Right', 0.31, options);
const open = [true, true, true, true];
const pointOnly = [true, false, false, false];
const pinch = [true, true, false, false];
const fist = [false, false, false, false];

function syntheticHand(hand, center, {
  digits = open, roll = 0, pitch = 0, span = 0.82, scale = 0.15, aspect = 1,
} = {}) {
  const points = [[0, 0, 0], [0.08, -0.18, 0], [0.16, -0.36, 0], [0.24, -0.42, 0], null];
  [[-0.30, -0.80], [0, -1], [0.26, -0.88], [0.46, -0.71]].forEach(([x, y], i) => {
    points.push([x, y, 0], [x, y - 0.30, 0],
      digits[i] ? [x, y - 0.55, 0] : [x, y - 0.22, -0.20],
      digits[i] ? [x, y - 0.71, 0] : [x, y + 0.06, -0.23]);
  });
  const [tipX, tipY, tipZ] = points[8];
  points[4] = [tipX + span, tipY, tipZ];
  const pitchRad = pitch * Math.PI / 180;
  const rollRad = -roll * Math.PI / 180;
  return {
    hand,
    landmarks: points.map(([x, y, z]) => {
      const yy = y * Math.cos(pitchRad) - z * Math.sin(pitchRad);
      const zz = y * Math.sin(pitchRad) + z * Math.cos(pitchRad);
      const xxx = x * Math.cos(rollRad) - yy * Math.sin(rollRad);
      const yyy = x * Math.sin(rollRad) + yy * Math.cos(rollRad);
      return { x: center + xxx * scale, y: 0.52 + yyy * scale * aspect, z: zz * scale };
    }),
  };
}

function neutral(config) {
  const result = calibrateNeutral([left(), right()], config);
  assert.ok(result, 'las dos palmas abiertas sirven como referencia');
  return result;
}

test('calibrates both palms, corrects reversed model labels and does not accept crossed or missing hands', () => {
  const leftWithWrongLabel = { ...left(), hand: 'Right' };
  const rightWithWrongLabel = { ...right(), hand: 'Left' };
  const correct = neutral();
  assert.equal(correct.swapHandedness, false);
  const reversed = calibrateNeutral([rightWithWrongLabel, leftWithWrongLabel]);
  assert.equal(reversed.swapHandedness, true);
  assert.equal(anatomicalHand(leftWithWrongLabel.hand, reversed), 'Left');
  assert.equal(classifyGesture([rightWithWrongLabel, { ...left({ roll: -31 }), hand: 'Right' }], reversed).command,
    'GIRAR_IZQUIERDA');
  assert.equal(calibrateNeutral([left()]), null);
  assert.equal(calibrateNeutral([left(), syntheticHand('Right', 0.67)]), null);
  assert.equal(calibrateNeutral([left(), right({ digits: fist })]), null);
});

test('a neutral pair gives no action and four stable tilt directions produce catalog names', () => {
  const calibration = neutral();
  assert.deepEqual(classifyGesture([right(), left()], calibration), { kind: 'neutral', command: null });
  for (const [pose, command] of [
    [{ roll: -31 }, 'GIRAR_IZQUIERDA'],
    [{ roll: 31 }, 'GIRAR_DERECHA'],
    [{ pitch: 31 }, 'AVANZAR'],
    [{ pitch: -31 }, 'RETROCEDER'],
  ]) {
    assert.deepEqual(classifyGesture([left(pose), right()], calibration), { kind: 'gesture', command });
  }
});

test('right index up/down and the two normalized pinch positions use different gestures', () => {
  const calibration = neutral();
  for (const [pose, command] of [
    [{ digits: pointOnly }, 'SUBIR_BRAZO'],
    [{ digits: pointOnly, roll: 180 }, 'BAJAR_BRAZO'],
    [{ digits: pinch, span: 0.82 }, 'ABRIR_PALA'],
    [{ digits: pinch, span: 0.08 }, 'CERRAR_PALA'],
  ]) {
    const result = classifyGesture([left(), right({ scale: 0.20, ...pose })], calibration);
    assert.deepEqual(result, { kind: 'gesture', command });
  }
});

test('both fists request immediate STOP without calibration or a previous gesture', () => {
  const hands = [left({ digits: fist }), right({ digits: fist })];
  assert.deepEqual(classifyGesture(hands, null, 'AVANZAR'), { kind: 'stop', reason: 'fists', command: 'DETENER' });
});

test('leading-axis dead zone, hysteresis, diagonal and simultaneous requests are explicit', () => {
  const calibration = neutral();
  const nearThreshold = [left({ roll: 19 }), right()];
  assert.equal(classifyGesture(nearThreshold, calibration).kind, 'neutral');
  assert.equal(classifyGesture(nearThreshold, calibration, 'GIRAR_DERECHA').command, 'GIRAR_DERECHA');
  assert.equal(classifyGesture([left({ roll: 32, pitch: 31 }), right()], calibration).kind, 'ambiguous');
  assert.deepEqual(classifyGesture([left({ pitch: 35 }), right({ digits: pointOnly })], calibration),
    { kind: 'ambiguous', reason: 'conflict', command: null });
  const marginalPinch = [left(), right({ digits: pinch, span: calibration.openPinch - 0.03 })];
  assert.equal(classifyGesture(marginalPinch, calibration).kind, 'ambiguous');
  assert.equal(classifyGesture(marginalPinch, calibration, 'ABRIR_PALA').command, 'ABRIR_PALA');
});

test('missing/invalid landmarks and duplicate handedness never request motion', () => {
  const calibration = neutral();
  assert.equal(classifyGesture([left({ roll: 35 })], calibration).kind, 'lost');
  assert.equal(classifyGesture([left(), left({ roll: 35 })], calibration).kind, 'lost');
  const malformed = right();
  malformed.landmarks[11].z = NaN;
  assert.equal(classifyGesture([left({ roll: 35 }), malformed], calibration).kind, 'lost');
  assert.equal(classifyGesture([left({ roll: 35 }), right()], null).kind, 'uncalibrated');
});

test('corrects aspect-ratio distortion and honours a non-mirrored preview', () => {
  const config = { aspectRatio: 1.6, mirror: false };
  const calibration = calibrateNeutral([left({ aspect: 1.6 }), right({ aspect: 1.6 })], config);
  assert.ok(calibration);
  assert.equal(classifyGesture([left({ roll: 34, aspect: 1.6 }), right({ aspect: 1.6 })], calibration, null, config).command,
    'GIRAR_IZQUIERDA');
});
