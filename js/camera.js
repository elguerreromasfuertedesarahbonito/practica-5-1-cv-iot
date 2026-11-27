function cameraError(error) {
  const messages = {
    NotAllowedError: 'Permiso de cámara denegado. Revisa los permisos del sitio.',
    NotFoundError: 'No se encontró una cámara.',
    NotReadableError: 'La cámara está ocupada o el sistema no permite abrirla.',
    SecurityError: 'La cámara requiere HTTPS o localhost.',
  };
  return new Error(messages[error.name] ?? 'No se pudo iniciar la cámara.', { cause: error });
}

export function createCamera({ onEnded = () => {}, mediaDevices = globalThis.navigator?.mediaDevices } = {}) {
  let stream;
  let preview;
  let generation = 0;

  function stop() {
    generation++;
    const previous = stream;
    stream = null;
    if (preview && preview.srcObject === previous) {
      preview.pause();
      preview.srcObject = null;
    }
    preview = null;
    previous?.getTracks().forEach(track => track.stop());
  }

  async function start(video) {
    stop();
    if (!mediaDevices?.getUserMedia) {
      throw new Error('La cámara no está disponible. Abre la página en HTTPS o localhost.');
    }
    const request = generation;
    let next;
    try {
      next = await mediaDevices.getUserMedia({ video: true, audio: false });
      if (request !== generation) {
        next.getTracks().forEach(track => track.stop());
        return false;
      }
      stream = next;
      preview = video;
      next.getVideoTracks().forEach(track => track.addEventListener('ended', () => {
        if (stream !== next) return;
        stop();
        onEnded();
      }, { once: true }));
      video.muted = true;
      video.playsInline = true;
      video.srcObject = next;
      // play() resuelve cuando el navegador tiene datos de video, incluidos sus metadatos.
      await video.play();
      if (request !== generation) return false;
      if (!video.videoWidth || !video.videoHeight) throw new Error('La cámara no entregó metadatos.');
      return true;
    } catch (error) {
      if (request !== generation) return false;
      stop();
      throw next ? error : cameraError(error);
    }
  }

  return { start, stop };
}
