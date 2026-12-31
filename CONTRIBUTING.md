# Desarrollo local

Para entender el flujo, leé el [contrato de Land](LAND.md). El [plan de implementación](docs/implementation.md) indica qué especificación y pruebas corresponden a cada entrega. El [mapa de la arquitectura](ARCHITECTURE.md) muestra dónde va el código.

Usá Node.js 24 LTS o 26 y pnpm 12. La versión exacta de pnpm figura en `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Abrí [la web](http://localhost:4321) o conectá un cliente MCP a `http://localhost:8787/mcp`. El desarrollo local funciona sin cuenta de Cloudflare.

- `apps/web` genera HTML estático con Astro. Durante el desarrollo reenvía `/health`, `/mcp`, `/api/` y `/.well-known/` al Worker.
- `apps/worker` sirve los archivos de Astro y atiende las peticiones HTTP. `GET /health` comprueba el Worker. La herramienta MCP `land_status` ejecuta una consulta de solo lectura con Kysely sobre D1 local.
- `specs` contiene el [modelo de concurrencia](specs/README.md). Corre en Node y queda fuera del Worker.

La configuración predeterminada de Wrangler usa D1 local. Hasta implementar OAuth, el diagnóstico MCP solo responde en direcciones de loopback. El [entorno de producción](docs/specs/deployment.md) sirve la portada y `GET /health`.

## Dónde poner una prueba

- Para una operación del Worker, usá `<operación>.test.ts` al lado de su implementación. Si la prueba usa almacenamiento, ejecutá las consultas contra D1 local.
- Para el flujo HTTP, el cliente MCP y las garantías que abarcan varias herramientas, usá `apps/worker/test/`. [worker.test.ts](apps/worker/test/worker.test.ts) muestra cómo llamar al Worker con el cliente MCP.
- Para los límites de imports, usá [oxlint.config.test.ts](oxlint.config.test.ts). Ejecuta el binario de Oxlint contra un proyecto temporal con rutas representativas. Al cambiar un override, recordá que su lista de `no-restricted-imports` reemplaza la anterior.
- Para cambios de concurrencia, agregá escenarios al [modelo TLA+](specs/README.md) y reproducí las mismas carreras en D1 cuando exista la operación.

## Verificación

| Comando                           | Qué hace                                                                           |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm check`                      | Verifica formato, lint, tipos, pruebas y compilación.                              |
| `pnpm format`                     | Aplica Oxfmt.                                                                      |
| `pnpm lint`                       | Ejecuta Oxlint con el preset de Cloudflare.                                        |
| `pnpm typecheck`                  | Ejecuta TypeScript 7 nativo en un hilo por proyecto.                               |
| `pnpm test`                       | Ejecuta las pruebas de arquitectura, del Worker con D1 local y del modelo en Node. |
| `pnpm test:architecture`          | Prueba los límites de imports con Oxlint.                                          |
| `pnpm --filter @land/worker test` | Ejecuta solo las pruebas del Worker.                                               |
| `pnpm test:model`                 | Verifica solo el modelo TLA+ de la cola y sus contraejemplos.                      |
| `pnpm build`                      | Genera la web y empaqueta el Worker en modo de prueba sin desplegarlo.             |

Si modificás los bindings de Wrangler, regenerá los tipos con `pnpm --filter @land/worker types`.

Para comprobar las plantillas de Astro usamos `@astrojs/ts-content-mapper`. Solo el comando de tipos de la web habilita `--runExternalCode` para cargar ese paquete.
