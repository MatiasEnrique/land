# Trabajar en Land

Leé la guía que corresponde al cambio.

- [ARCHITECTURE.md](ARCHITECTURE.md) explica dónde va el código y qué módulos pueden depender entre sí.
- [LAND.md](LAND.md) resume el flujo y las decisiones de producto.
- [docs/implementation.md](docs/implementation.md) enlaza los contratos y casos de aceptación. Leé los de tu entrega antes de implementarla.
- [CONTRIBUTING.md](CONTRIBUTING.md) cubre instalación, desarrollo local y verificaciones.
- [specs/README.md](specs/README.md) explica los límites del modelo TLA+.

## Convenciones

- Seguí el vocabulario de la herramienta. Por ejemplo, `begin_publish` se implementa como `beginPublish` en `apps/worker/src/queue/begin-publish.ts`, junto a `begin-publish.test.ts`.
- Componé dependencias por petición en `apps/worker/src/index.ts`. Dejá el SDK y la traducción del protocolo en `mcp.ts`. Mantené la lógica de cada operación y su SQL condicional juntos.
- Reutilizá los predicados de acceso y reserva. Obtené el equipo de la autorización y comprobá su vigencia en la escritura. Una actualización de cero filas es válida para D1 y puede dejar un lote parcialmente aplicado si falta una condición.
- El integrador del equipo ejecuta Git. Mantené código, parches, credenciales de Git y logs de CI fuera de Land. Devolvé errores públicos definidos por la herramienta, sin mensajes internos de excepciones.
- Al agregar el primer archivo de una carpeta, retirale el `.gitkeep`. Conservá los imports directos y los límites de Oxlint.

## Verificación

- Probá las operaciones con D1 local. Reservá `apps/worker/test/` para pruebas transversales o de extremo a extremo.
- Si cambia el protocolo de concurrencia, actualizá el contrato, el modelo y sus pruebas. Ejecutá `pnpm test:model`.
- Si cambia una frontera entre módulos, cubrí un import permitido y uno rechazado en [oxlint.config.test.ts](oxlint.config.test.ts). Ejecutá `pnpm test:architecture`.
- Antes de entregar cambios de código, ejecutá `pnpm check`. La compilación del Worker usa Wrangler en modo de prueba.
