# Desarrollo local

Usá Node.js 24 LTS o 26 y pnpm 12. La versión exacta de pnpm figura en `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Abrí [la web](http://localhost:4321) o conectá un cliente MCP a `http://localhost:8787/mcp`. El desarrollo local funciona sin cuenta de Cloudflare.

- `apps/web` genera HTML estático con Astro. Durante el desarrollo reenvía `/health` y `/mcp` al Worker.
- `apps/worker` sirve los archivos de Astro y atiende las peticiones HTTP. `GET /health` comprueba el Worker. La herramienta MCP `land_status` ejecuta una consulta de solo lectura con Kysely sobre D1 local.

Esta primera base todavía no incluye autenticación ni operaciones de la cola. El identificador de D1 en `wrangler.jsonc` es local. Antes de publicar hay que configurar la base real y proteger las operaciones del equipo.

## Verificación

| Comando          | Qué hace                                                               |
| ---------------- | ---------------------------------------------------------------------- |
| `pnpm check`     | Verifica formato, lint, tipos, pruebas y compilación.                  |
| `pnpm format`    | Aplica Oxfmt.                                                          |
| `pnpm lint`      | Ejecuta Oxlint con el preset de Cloudflare.                            |
| `pnpm typecheck` | Ejecuta TypeScript 7 nativo en un hilo por proyecto.                   |
| `pnpm test`      | Ejecuta Vitest en el runtime local de Workers con D1.                  |
| `pnpm build`     | Genera la web y empaqueta el Worker en modo de prueba sin desplegarlo. |

Si modificás los bindings de Wrangler, regenerá los tipos con `pnpm --filter @land/worker types`.

Para comprobar las plantillas de Astro usamos `@astrojs/ts-content-mapper`. Solo el comando de tipos de la web habilita `--runExternalCode` para cargar ese paquete.
