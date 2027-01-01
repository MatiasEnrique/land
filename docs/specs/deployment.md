# Entornos, despliegue y recuperación

[Plan](../implementation.md) · [Desarrollo local](../../CONTRIBUTING.md) · [D1](database.md) · [Seguridad](security.md)

Un despliegue de Land reúne Astro estático, el Worker y una base D1. Todos los equipos de la instalación usan el mismo origen y endpoint. Cada equipo mantiene su integrador y los permisos del remoto.

## Instalación actual

[Wrangler](../../apps/worker/wrangler.jsonc) usa `land-local` y D1 local por defecto. El entorno `production` publica el Worker `land` en [land.ciber.ar](https://land.ciber.ar) y conecta `DB` a la D1 llamada `land` de esa cuenta. El [dominio personalizado](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) gestiona DNS y TLS. Las URLs de `workers.dev` y de versiones están desactivadas.

Land está publicado desde el 31 de diciembre de 2026, con las migraciones `0001` a `0004` aplicadas. Un cambio de esquema necesita una migración nueva. El correo sale de `noreply.ciber.ar`, con SPF, DKIM y DMARC. La política de DMARC es `p=none`, que solo observa.

Para otra instalación, cambiar el nombre del Worker, el dominio, `LAND_ORIGIN` y el nombre de D1 en `env.production` antes de publicar. Comprobar la cuenta con `pnpm --filter @land/worker exec wrangler whoami`. Crear la base una sola vez con `pnpm --filter @land/worker exec wrangler d1 create <nombre> --no-update-config`. Wrangler resuelve el binding por nombre dentro de la cuenta.

### Ubicación

Cada petición hace varios viajes a D1. `placement.region` ejecuta el Worker cerca de la base y [reduce a la mitad](#latencia) las rutas con más consultas. Para otra instalación, ver la región de la base con `pnpm --filter @land/worker exec wrangler d1 info DB --env production` y elegir una [región cercana](https://developers.cloudflare.com/workers/configuration/placement/). Los estáticos se siguen sirviendo cerca del usuario.

`_headers` envía las páginas con `no-transform` para que Cloudflare no les agregue su script de analítica, que la política de seguridad bloquea. A cambio, el HTML viaja sin comprimir. La página más pesada ocupa 12 KB.

### Plan de Cloudflare

Usar [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/). El plan gratuito corta cada petición a los [10 ms de CPU](https://developers.cloudflare.com/workers/platform/limits/), y las rutas de acceso, que crean el proveedor completo y firman tokens, pueden necesitar más. También limita D1 a [100.000 filas escritas por día](https://developers.cloudflare.com/d1/platform/pricing/). Cada petición a `/mcp` escribe una, la de su contador, así que dos integradores que consulten la cola cada dos segundos lo agotan. La descripción de `list` pide esperar un minuto cuando no hay nada para reservar.

### Publicar

Todos los comandos se ejecutan desde la raíz. Los del segundo y el tercer bloque modifican la instalación remota.

1. Comprobar el código, la base y el paquete.

   ```sh
   pnpm check
   pnpm --filter @land/worker exec wrangler d1 info DB --env production
   pnpm --filter @land/worker exec wrangler deploy --env production --dry-run
   ```

2. Cargar los secretos y aplicar las migraciones. `BETTER_AUTH_SECRET` necesita al menos 32 caracteres aleatorios, por ejemplo de `openssl rand -base64 32`. El dominio de `MAIL_FROM` debe estar verificado en Resend. Usar una clave de Resend que solo permita enviar desde ese dominio. Wrangler pide cada valor sin mostrarlo.

   ```sh
   pnpm --filter @land/worker exec wrangler secret put BETTER_AUTH_SECRET --env production
   pnpm --filter @land/worker exec wrangler secret put RESEND_API_KEY --env production
   pnpm --filter @land/worker exec wrangler secret put MAIL_FROM --env production
   pnpm --filter @land/worker exec wrangler d1 migrations apply DB --env production --remote
   ```

3. Desplegar y comprobar que `/health` responde `200` y que `/mcp` sin token responde `401`.

   ```sh
   pnpm --filter @land/worker exec wrangler deploy --env production
   ```

Si falta un secreto, `/health` y las páginas siguen respondiendo, y el acceso y el MCP devuelven `503`.

### Cambiar el secreto

`BETTER_AUTH_SECRET` también cifra las claves que firman los tokens. Con las claves anteriores guardadas, el Worker no puede emitir ni renovar tokens y devuelve `503`. Borrarlas inmediatamente después de cambiar el secreto. El proveedor crea otras en el primer uso.

```sh
pnpm --filter @land/worker exec wrangler secret put BETTER_AUTH_SECRET --env production
pnpm --filter @land/worker exec wrangler d1 execute DB --env production --remote --command "delete from jwks"
```

Se cierran las sesiones web y dejan de servir los cursores. Los tokens de acceso dejan de servir como máximo un minuto después. Los clientes se renuevan solos, salvo que lo hayan intentado entre los dos pasos. En ese caso hay que volver a conectarlos. Las reservas y publicaciones no cambian.

## Configuración por entorno

| Nombre                         | Uso                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `DB`                           | Binding a una D1 independiente por entorno. Mantener `local` solo para desarrollo.                                                        |
| `LAND_ORIGIN`                  | Origen fijo, sin ruta ni barra final. Generar desde él la URL del MCP, el issuer, los enlaces y los retornos web. En remoto exigir HTTPS. |
| `BETTER_AUTH_SECRET`           | Secreto independiente por instalación para el proveedor de identidad.                                                                     |
| `RESEND_API_KEY` y `MAIL_FROM` | Clave privada y remitente verificado. Son opcionales en local, donde sin ellos el correo aparece en la terminal. Las pruebas no los usan. |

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

## Diagnóstico

Land escribe una línea JSON por petición, con `operation`, `result`, `duration_ms` y `requestId`. Todas las líneas de una petición comparten `requestId`. Verlas con `pnpm --filter @land/worker exec wrangler tail --env production`. La causa de un `503` está en otra línea de la misma petición:

| `operation`                       | `result`          | Qué revisar                                                                                                             |
| --------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `configuration`                   | `incomplete`      | Falta `RESEND_API_KEY` o `MAIL_FROM`, o `BETTER_AUTH_SECRET` tiene menos de 32 caracteres.                              |
| `mail`                            | `failed`          | Resend rechazó el envío o no respondió en 10 segundos. Mirar su panel.                                                  |
| `worker`, `identity`              | `database_failed` | Error de D1. Revisar el estado de Cloudflare, las migraciones y los límites del plan.                                   |
| `worker`, `identity`              | `failed`          | Otro error. Después de cambiar el secreto, comprobar que se borraron las claves.                                        |
| `webhook`                         | `failed`          | Una dirección de un equipo no aceptó el aviso. No afecta a la cola. `rate_limited` indica que superó los 30 por minuto. |
| `purge_identity`, `purge_history` | `database_failed` | La limpieza diaria no terminó. Cloudflare marca la ejecución como fallida y se repite al otro día.                      |

Los mensajes de las excepciones nunca se registran, porque pueden contener datos privados.

## Incidentes

Ante una regresión, [volver a la versión compatible del Worker](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) y conservar D1. Una reversión del Worker no deshace pushes. Una versión que conoce la cola puede resolver las publicaciones pendientes. El Worker anterior a la cola las conserva y no puede resolverlas: antes de volver a esa versión, detener los integradores, y al regresar, empezar por la [recuperación](queue.md) de cada equipo. El Worker anterior a la migración `0003` responde `temporarily_unavailable` al leer un intento devuelto con `checks_failed`. La reserva y la publicación de los demás siguen funcionando. El Worker anterior a la migración `0005` no conoce la cola de revisión: muestra esos intentos como disponibles, D1 rechaza publicarlos y los envíos nuevos entran sin revisión. Tampoco puede guardar un aviso, y al quitarlo borra los de las dos colas. Antes de volver a esa versión, avisar a los equipos que revisan y detener sus integradores. Ante pérdida de datos, suspender escrituras e integradores antes de [recuperar D1](https://developers.cloudflare.com/d1/reference/time-travel/). Revisar las bajas y autorizaciones posteriores al punto recuperado. Cada equipo contrasta sus candidatos con Git y evita repetir pushes que ya entraron. Reanudar tras reconciliar la cola y los accesos. Una máquina de integración apagada se recupera con el [procedimiento del equipo](queue.md), sin restaurar la base.

## Resultados

Ensayos del 31 de diciembre de 2026. Los datos de prueba de producción se borraron al terminar.

| Caso | Qué se comprobó                                                                                                                                                                                                                                                                                                                                               | Qué falta                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| P1   | Copia nueva del repositorio, `HOME` vacío, sin cuenta, secretos ni correo. Pasan la instalación y `pnpm check`. Wrangler avisa que falta `BETTER_AUTH_SECRET` y sigue.                                                                                                                                                                                        | Una máquina sin la caché de pnpm. |
| P2   | Los flujos de conexión, invitación y cambio de equipo pasan en `localhost:4321` con el proxy de Astro, y todos los recorridos web en el Worker con los estáticos compilados. En producción, HTTP redirige a HTTPS, las cookies llevan `Secure` y `HttpOnly`, las cabeceras de seguridad están presentes y una ruta inexistente de la API devuelve JSON `404`. | Nada.                             |
| P3   | En local, con dos versiones que conocen la cola y la misma base. Una publicación abierta en cada versión sobrevive a actualizar y a volver atrás, igual que la sesión y las conexiones. La versión anterior las resuelve una vez y el resultado opuesto devuelve `publication_closed`.                                                                        | Nada.                             |
| P4   | Alta en producción con migraciones, secretos y entrega real de Resend a sus direcciones de prueba. Dos personas entraron por correo, se invitaron, conectaron clientes y completaron un ciclo de cola con reservas y publicaciones simultáneas. [Los tres clientes](auth.md) pasan completos. La recuperación usa un [remoto Git temporal](queue.md).         | Nada.                             |

No hay un entorno de ensayo separado. El alta se probó en producción antes de que tuviera usuarios.

### Latencia

Mediana en milisegundos desde Argentina, contra producción. La base está en el este de Estados Unidos.

| Petición                           | Worker cerca del usuario | Worker cerca de D1 |
| ---------------------------------- | ------------------------ | ------------------ |
| `tools/list`                       | 182                      | 272                |
| `list`                             | 316                      | 307                |
| `submit`                           | 337                      | 305                |
| `GET /api/connections`             | 448                      | 351                |
| Equipo con miembros e invitaciones | 1437                     | 669                |

## Aceptación

- **P1.** Instalar desde cero y ejecutar `pnpm check` sin cuenta de Cloudflare, secretos ni correos reales.
- **P2.** Probar proxy local y Worker con los estáticos compilados. Validar rutas, tipos de contenido, origen, cabeceras y ausencia de secretos en el resultado de Astro.
- **P3.** Actualizar una base de ensayo con una publicación pendiente. Volver al Worker anterior y comprobar que conserva la publicación y permite resolverla una vez.
- **P4.** Ensayar el alta de una instalación aislada, verificar los tres clientes y documentar el procedimiento de recuperación con un remoto Git de prueba.
