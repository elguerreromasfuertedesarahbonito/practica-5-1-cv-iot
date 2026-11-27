export const VISION_ASSETS = Object.freeze({
  moduleUrl: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/vision_bundle.mjs',
  wasmRoot: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm',
  modelUrl: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
});

export const HAND_CONNECTIONS = Object.freeze([
  [0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12], [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
]);

export async function createHandTracker({ moduleUrl, wasmRoot, modelUrl } = VISION_ASSETS) {
  const { HandLandmarker, FilesetResolver } = await import(moduleUrl);
  const fileset = await FilesetResolver.forVisionTasks(wasmRoot);
  const landmarker = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: modelUrl, delegate: 'CPU' },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.55,
    minHandPresenceConfidence: 0.55,
    minTrackingConfidence: 0.55,
  });
  let lastTimestamp = -Infinity;
  let closed = false;

  return {
    detect(video, timestamp) {
      if (closed) throw new Error('El modelo de manos se cerró.');
      if (video.readyState < 2 || timestamp <= lastTimestamp) return [];
      lastTimestamp = timestamp;
      const frame = landmarker.detectForVideo(video, timestamp);
      const labels = frame.handedness ?? frame.handednesses ?? [];
      return frame.landmarks.slice(0, 2).flatMap((landmarks, index) => {
        const category = labels[index]?.[0];
        const hand = category?.categoryName ?? category?.displayName;
        if ((hand !== 'Left' && hand !== 'Right') || landmarks.length !== 21) return [];
        return [{ hand, landmarks }];
      });
    },
    close() {
      if (closed) return;
      closed = true;
      landmarker.close();
    },
  };
}
