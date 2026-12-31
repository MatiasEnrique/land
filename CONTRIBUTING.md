# Desarrollo local

Para entender el flujo, leé el [contrato de Land](LAND.md). El [plan de implementación](docs/implementation.md) indica qué especificación y pruebas corresponden a cada entrega. El [mapa de la arquitectura](ARCHITECTURE.md) muestra dónde va el código.

Usá Node.js 24 LTS o 26 y pnpm 12. La versión exacta de pnpm figura en `package.json`.

```sh
pnpm install --frozen-lockfile
cp apps/worker/.dev.vars.example apps/worker/.dev.vars
pnpm --filter @land/worker exec wrangler d1 migrations apply DB --local
pnpm dev
```

Abrí [la web](http://localhost:4321) y entrá con cualquier dirección. Sin Resend, el Worker imprime cada correo en la terminal, con su enlace. Para conectar un cliente MCP usá `http://localhost:4321/mcp`, el mismo origen del navegador. El desarrollo local funciona sin cuenta de Cloudflare.

- `apps/web` genera HTML estático con Astro. Durante el desarrollo reenvía `/health`, `/mcp`, `/api/` y `/.well-known/` al Worker.
- `apps/worker` sirve los archivos de Astro y atiende las peticiones HTTP. `GET /health` comprueba el Worker. `/mcp` exige la autorización de una conexión, también para el diagnóstico `land_status`.
- `specs` contiene el [modelo de concurrencia](specs/README.md). Corre en Node y queda fuera del Worker.

La configuración predeterminada de Wrangler usa D1 local. Para publicar una instalación, seguí la [guía de despliegue](docs/specs/deployment.md).

## Dónde poner una prueba

- Para una operación del Worker, usá `<operación>.test.ts` al lado de su implementación. Si la prueba usa almacenamiento, ejecutá las consultas contra D1 local.
- Para el flujo HTTP, el cliente MCP y las garantías que abarcan varias herramientas, usá `apps/worker/test/`. [integrator.test.ts](apps/worker/test/integrator.test.ts) muestra un recorrido completo. Ejecuta Git en carpetas temporales mediante [git-service.ts](apps/worker/test/git-service.ts), porque las pruebas corren en `workerd`.
- Para un recorrido de la web, usá `apps/web/test/`. Las pruebas abren Chromium a 1280 y 360 px contra el Worker local y los archivos compilados, con una D1 propia y los valores de `.dev.vars.example`. Usan el Chromium de `CHROMIUM_PATH`, el que instala `pnpm --filter @land/web exec playwright install chromium` o el del sistema, en ese orden.
- Para los límites de imports, usá [oxlint.config.test.ts](oxlint.config.test.ts). Ejecuta el binario de Oxlint contra un proyecto temporal con rutas representativas. Al cambiar un override, recordá que su lista de `no-restricted-imports` reemplaza la anterior.
- Para cambios de concurrencia, agregá escenarios al [modelo TLA+](specs/README.md) y reproducí las mismas carreras en D1.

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
| `pnpm test:web`                   | Compila la web y la prueba en Chromium. Queda fuera de `pnpm check`.               |
| `pnpm build`                      | Genera la web y empaqueta el Worker en modo de prueba sin desplegarlo.             |

Wrangler avisa qué secretos faltan en `.dev.vars`. `RESEND_API_KEY` y `MAIL_FROM` son opcionales en local: sin ellos, el enlace de ingreso aparece en la terminal; con ellos, el Worker local envía correos reales. El aviso no hace fallar la verificación.

Si modificás los bindings de Wrangler, regenerá los tipos con `pnpm --filter @land/worker types`.

Para comprobar las plantillas de Astro usamos `@astrojs/ts-content-mapper`. Solo el comando de tipos de la web habilita `--runExternalCode` para cargar ese paquete.
