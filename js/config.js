const media = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21';

export const CONFIG = Object.freeze({
  apiBaseUrl: 'https://excavadora-iot-rsc.duckdns.org',
  wsUrl: 'wss://excavadora-iot-rsc.duckdns.org/ws/vehiculos/1',
  vehicleId: 1,
  requestTimeoutMs: 8000,
  stableMs: 250,
  lossMs: 200,
  inferenceIntervalMs: 50,
  healthIntervalMs: 30000,
  leaseIntervalMs: 40000,
  media: {
    moduleUrl: `${media}/vision_bundle.mjs`,
    wasmRoot: `${media}/wasm`,
    modelUrl: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
  },
});
