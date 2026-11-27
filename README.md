# Práctica 5.1 · Control por gestos

Laboratorio web independiente para reconocer gestos de ambas manos con MediaPipe y observar el flujo REST/WSS del vehículo 01. La cámara se procesa en el navegador. El laboratorio arranca en modo local y requiere calibración, una sesión autorizada, una reserva de control y habilitación manual para enviar comandos.

## Ejecución local

Con Node.js 24, ejecuta `node tools/serve.mjs` y abre <http://127.0.0.1:4175>. Inicia la cámara, concede el permiso y calibra con ambas palmas abiertas. La guía de gestos está en la interfaz. Pulsa `Esc` o DETENER para desarmar el envío.

Ejecuta `node --test tests/*.test.js` para comprobar reconocimiento, arbitraje y transporte. El registro [de la prueba con AWS](evidence/aws-smoke.json) documenta la aceptación HTTP y los eventos WSS correspondientes. La prueba se realizó con el hardware desconectado.

## Publicación en Vercel

Importa este repositorio como proyecto estático con el preset **Other** y la raíz del repositorio. `vercel.json` configura los encabezados para el uso de la cámara por HTTPS. El modelo y el runtime de MediaPipe se cargan por HTTPS desde las versiones definidas en `js/config.js`.

Para conectar el sitio publicado, añade su origen HTTPS de producción a `ALLOWED_ORIGINS` en EC2 junto al origen de CONTROL. Reinicia FastAPI tras actualizar esa variable. REST y WSS comparten la configuración del servidor y emplean una sesión autorizada. Mantén los archivos de entorno y las credenciales fuera del repositorio.

La [guía de integración](docs/INTEGRACION.md) describe cómo incorporar la cámara a CONTROL en una etapa posterior.
