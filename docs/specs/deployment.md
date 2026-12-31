# Entornos, despliegue y recuperación

[Plan](../implementation.md) · [Desarrollo local](../../CONTRIBUTING.md) · [D1](database.md) · [Seguridad](security.md)

Un despliegue de Land reúne Astro estático, el Worker y una base D1. Todos los equipos de la instalación usan el mismo origen y endpoint. Cada equipo mantiene su integrador y los permisos del remoto.

## Instalación actual

[Wrangler](../../apps/worker/wrangler.jsonc) usa `land-local` y D1 local por defecto. El entorno `production` publica el Worker `land` en [land.ciber.ar](https://land.ciber.ar) y conecta `DB` a la D1 llamada `land` de esa cuenta. El [dominio personalizado](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) gestiona DNS y TLS. Las URLs de `workers.dev` y de versiones están desactivadas.

La primera publicación sirve la portada y [el estado HTTP del Worker](https://land.ciber.ar/health). Hasta implementar OAuth, `/mcp` devuelve `404` en producción. La base todavía no requiere migraciones. La identidad y el correo de v1 se configuran al incorporar esos servicios.

Para otra instalación, cambiar el nombre del Worker, el dominio, `LAND_ORIGIN` y el nombre de D1 en `env.production` antes de publicar. Comprobar la cuenta con `pnpm --filter @land/worker exec wrangler whoami`. Crear la base una sola vez con `pnpm --filter @land/worker exec wrangler d1 create <nombre> --no-update-config`. Wrangler resuelve el binding por nombre dentro de la cuenta.

Desde la raíz, comprobar la base y el paquete antes de publicar. El último comando actualiza el Worker remoto y su dominio.

```sh
pnpm check
pnpm --filter @land/worker exec wrangler d1 info DB --env production
pnpm --filter @land/worker exec wrangler deploy --env production --dry-run
pnpm --filter @land/worker exec wrangler deploy --env production
```

## Configuración por entorno

| Nombre                         | Uso                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                           | Binding a una D1 independiente por entorno. Mantener `local` solo para desarrollo.                                                        |
| `LAND_ORIGIN`                  | Origen fijo, sin ruta ni barra final. Generar desde él la URL del MCP, el issuer, los enlaces y los retornos web. En remoto exigir HTTPS. |
| `BETTER_AUTH_SECRET`           | Secreto independiente por instalación para el proveedor de identidad.                                                                     |
| `RESEND_API_KEY` y `MAIL_FROM` | Clave privada y remitente verificado. En desarrollo y pruebas usar un transporte de correo local sin entrega externa.                     |

Usar [.dev.vars y secretos de Workers](https://developers.cloudflare.com/workers/configuration/secrets/) para los valores privados. Ignorar los archivos locales en Git y publicar solo un ejemplo con valores ficticios. No exponer secretos al proceso de Astro. Fallar de forma segura si falta la configuración de acceso, correo o almacenamiento en remoto.

## Desarrollo y compilación

- Conservar `pnpm dev` y la guía de [instalación](../../CONTRIBUTING.md). Para el flujo completo usar un origen de navegador, por ejemplo `http://localhost:4321`, incluido el endpoint `http://localhost:4321/mcp`. Reenviar `/api/` y `/.well-known/` al Worker además de `/mcp` y `/health` en el [proxy de Astro](../../apps/web/astro.config.ts). Conservar la autoridad original. Probar cookies y descubrimiento usando ese mismo origen.
- En Wrangler reservar `/mcp`, `/health`, `/api/*` y `/.well-known/*` para el [Worker antes de los estáticos](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/). Un endpoint inexistente nunca devuelve el HTML de la portada. Aplicar [cabeceras a los estáticos](https://developers.cloudflare.com/workers/static-assets/headers/) y a las respuestas generadas por separado.
- Tras modificar bindings ejecutar `pnpm --filter @land/worker types`. Con las [migraciones](https://developers.cloudflare.com/d1/reference/migrations/) en el repo, ejecutar `pnpm --filter @land/worker exec wrangler d1 migrations apply DB --local`. Las pruebas deben usar las mismas migraciones en su propia D1 aislada.
- `pnpm check` comprueba y empaqueta en modo de prueba. Debe funcionar sin secretos remotos. Mantener las contribuciones externas sin credenciales de despliegue y con lockfile congelado.

## Publicación de una instalación

1. El operador configura entornos separados de ensayo y producción, cada uno con sus bindings, dominio y secretos. Documentar el alta desde cero y los comandos exactos cuando se agreguen esos entornos. Verificar que nombre, ID de base y origen coincidan antes de una operación remota.
2. Ensayar la actualización desde la versión anterior. Usar migraciones aditivas compatibles con el Worker anterior, desplegar la versión nueva y posponer la retirada de campos hasta que deje de ser necesario volver atrás. Registrar versión y punto de recuperación de D1.
3. En ensayo comprobar `/health`, descubrimiento, autorización, invitación, revocación y un ciclo de cola con datos ficticios. Registrar las [pruebas por cliente](auth.md) antes de ofrecer la versión. Una instalación de Land no necesita tokens de Git ni acceso a GitHub.
4. En producción comprobar salud, desafío OAuth y disponibilidad de la base con una cuenta de prueba. Medir latencia, errores, reservas vencidas y antigüedad de publicaciones pendientes sin registrar datos de la cola.

## Incidentes

Ante una regresión, [volver a la versión compatible del Worker](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) y conservar D1. Una reversión del Worker no deshace pushes. Ante pérdida de datos, suspender escrituras e integradores antes de [recuperar D1](https://developers.cloudflare.com/d1/reference/time-travel/). Revisar las bajas y autorizaciones posteriores al punto recuperado. Cada equipo contrasta sus candidatos con Git y evita repetir pushes que ya entraron. Reanudar tras reconciliar la cola y los accesos. Una máquina de integración apagada se recupera con el [procedimiento del equipo](queue.md), sin restaurar la base.

## Aceptación

- **P1.** Instalar desde cero y ejecutar `pnpm check` sin cuenta de Cloudflare, secretos ni correos reales.
- **P2.** Probar proxy local y Worker con los estáticos compilados. Validar rutas, tipos de contenido, origen, cabeceras y ausencia de secretos en el resultado de Astro.
- **P3.** Actualizar una base de ensayo con una publicación pendiente. Volver al Worker anterior y comprobar que conserva la publicación y permite resolverla una vez.
- **P4.** Ensayar el alta de una instalación aislada, verificar los tres clientes y documentar el procedimiento de recuperación con un remoto Git de prueba.
