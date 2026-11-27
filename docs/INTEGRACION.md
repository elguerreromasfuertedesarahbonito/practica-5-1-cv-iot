# Integración posterior con CONTROL

En la práctica 5.1 la cámara pertenece a una aplicación independiente. Para incorporar la visión a CONTROL, reutiliza el motor de gestos y el controlador temporal mediante un adaptador al coordinador y al cliente autenticado de CONTROL. Haz el cambio en una rama de integración cuando concluya la validación sin hardware.

## Límites de cada módulo

| Módulo | Responsabilidad | Punto de integración |
| --- | --- | --- |
| `camera.js` y `hand-tracker.js` | Abrir la cámara, ejecutar Hand Landmarker y liberar la captura | Panel de cámara de CONTROL |
| `gesture-engine.js` | Convertir landmarks y lateralidad en un gesto candidato | Consumir el resultado como una entrada más del coordinador |
| `command-controller.js` | Estabilizar el gesto, arbitrar movimientos y priorizar DETENER | Adaptar sus solicitudes al coordinador de CONTROL |
| `api-client.js` y `ws-client.js` | Verificar el contrato desde la aplicación 5.1 | Usar el cliente REST y la sala WSS del vehículo que mantenga CONTROL |
| `ui.js` y `app.js` | Unir componentes y publicar estados accesibles | Vincularlos al panel correspondiente sin duplicar la sesión |

## Selección de la fuente

1. Usa un selector exclusivo entre joystick y cámara. Si más adelante se incorpora voz, esa fuente pasa por el mismo arbitraje.
2. Al cambiar de fuente, invalida los gestos pendientes, suspende el emisor anterior y solicita el DETENER vigente del catálogo. Espera el resultado. Una parada incierta deshabilita ambas fuentes hasta resolver el estado.
3. Reutiliza la reserva y la conexión WSS del vehículo. Lee los comandos por su `codigo` y toma `id_comando` del catálogo activo para enviar. Asocia cada respuesta HTTP con el evento WSS por `id_evento`. Cuenta por separado las solicitudes, las respuestas HTTP y los eventos.
4. Exige calibración, ambas manos válidas y habilitación explícita antes de aceptar gestos. Cambiar de pestaña, perder el seguimiento o perder el canal obliga a verificar el estado antes de habilitar de nuevo el envío.
5. Mantén DETENER y el atajo de teclado disponibles independientemente de la fuente. Al cerrar la cámara cancela el ciclo e invoca `stop()` en sus tracks.

## Verificación sin dispositivo físico

- Prueba una transición entre direcciones y acciona DETENER en medio de una solicitud HTTP. Comprueba que el coordinador descarte la respuesta tardía.
- Simula pérdida de una mano, cierre de WSS y pérdida de red. La reconexión mantiene el envío desarmado y descarta los gestos anteriores.
- Abre un segundo cliente WSS de observación con un ticket distinto. Compara el mismo vehículo, `id_evento`, comando, código y fecha cuando el evento la incluya.
- Ejecuta un cambio de fuente mientras el marcador local permanece inclinado. El movimiento del nuevo emisor debe esperar una transición válida.

Las órdenes reales requieren una reserva explícita de la unidad. Prueba la integración con la ESP8266 y el vehículo desconectados. En una futura fase física, el firmware debe imponer sus propios tiempos de movimiento y detener las salidas al perder la conexión. Una trama HTTP o WSS confirma actividad del servidor. La verificación física requiere evidencia del dispositivo.
