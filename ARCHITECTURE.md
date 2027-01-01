# Arquitectura interna de Land

Land se organiza como un monolito modular para un único Worker de Cloudflare. El equipo aporta el integrador que prepara los cambios y publica en Git. Land coordina el acceso a la cola. El remoto de Git conserva el código y el historial.

[Contrato del producto](LAND.md) · [Especificaciones y entregas](docs/implementation.md) · [Desarrollo local](CONTRIBUTING.md) · [Modelo de concurrencia](specs/README.md)

## Por dónde empezar

| Si querés cambiar…                                             | Empezá por…                                                                                                           |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| El recorrido de una petición o los límites de HTTP             | [apps/worker/src/index.ts](apps/worker/src/index.ts)                                                                  |
| La interfaz y los errores públicos de una herramienta MCP      | [mcp.ts](apps/worker/src/mcp.ts) y [mcp.test.ts](apps/worker/src/mcp.test.ts)                                         |
| La sesión, los equipos o el consentimiento OAuth               | [better-auth.ts](apps/worker/src/auth/better-auth.ts) y [provider-routes.ts](apps/worker/src/auth/provider-routes.ts) |
| Una transición de la cola                                      | Su archivo en [apps/worker/src/queue/](apps/worker/src/queue/)                                                        |
| El esquema de D1                                               | [apps/worker/migrations/](apps/worker/migrations/) y [schema.ts](apps/worker/src/db/schema.ts)                        |
| Una pantalla                                                   | Su página en [apps/web/src/pages/](apps/web/src/pages/)                                                               |
| Las transiciones permitidas o la recuperación de publicaciones | [LAND.md](LAND.md) y [los modelos TLA+](specs/README.md)                                                              |
| Las reglas de dependencias                                     | [oxlint.config.ts](oxlint.config.ts) y [sus pruebas](oxlint.config.test.ts)                                           |

**Estado actual.** Todas las operaciones de la cola están [implementadas y publicadas](docs/implementation.md). Para ver cómo se conectan las piezas, seguí una llamada a `claim`. `index.ts` valida el host, autentica la petición y compone las dependencias. `auth/actor.ts` resuelve la conexión y la membresía vigentes. `mcp.ts` valida los argumentos, invoca `queue/claim.ts` y traduce el resultado. La [prueba del integrador](apps/worker/test/integrator.test.ts) recorre el camino completo con OAuth, D1 local y un remoto Git temporal. El modelo de la cola se ejecuta en Node, fuera del Worker.

## Mapa del repositorio

```text
apps/
  web/src/
    pages/                   Rutas de Astro
    components/              Componentes de las pantallas
    layouts/                 Estructura compartida
    scripts/                 Comportamiento de cada pantalla en el navegador
    styles/
  worker/
    src/
      index.ts               Enrutamiento HTTP y composición por petición
      http.ts                Límite de lectura, errores públicos y cabeceras
      mcp.ts                 Registro explícito de herramientas y adaptación del protocolo
      auth/
        better-auth.ts       Proveedor de identidad, OAuth e invitaciones
        provider-routes.ts   Rutas del proveedor que Land publica y sus reglas
        authorization.ts     Consentimiento y elección de equipo
        connection.ts        Una fila por autorización, con su revocación
        actor.ts             Identidad de Land para una petición
        access.ts            Condiciones SQL de membresía y autorización vigentes
        invitation.ts        Invitaciones desde el correo
        membership.ts        Pertenencia a un equipo, para la web
        reviewed-members.ts  De quién se revisan los cambios
        signing-keys.ts      Claves públicas en memoria durante un minuto
        mail.ts              Textos de los correos y envío con Resend
        purge.ts             Limpieza de identidad
      db/
        client.ts            Kysely y ejecución en D1
        schema.ts            Tipos de las tablas
        receipts.ts          Reenvíos de escrituras y resultados estables
        rate-limit.ts        Contadores compartidos entre instancias
      queue/
        claim.ts             Una operación por archivo, con su prueba al lado
        claim-conditions.ts  Predicados de reserva compartidos
        attempt.ts           Forma pública de un intento
        publication.ts       Forma pública de una publicación
        result.ts            Resultados y códigos de error
        purge.ts             Limpieza del historial
      webhook/
        address.ts           Direcciones que Land acepta llamar
        call.ts              La llamada al integrador o al revisor
        settings.ts          Las direcciones de cada equipo
    migrations/              Migraciones SQL versionadas
    test/                    Pruebas de extremo a extremo y entre equipos
docs/implementation.md       Entregas y criterios de aceptación
docs/specs/                  Contratos funcionales y técnicos
specs/                       TLA+, perfiles y contraejemplos
```

La web usa la API del mismo origen. Una ruta nueva del Worker debe llegar a él tanto en Wrangler como en el proxy de desarrollo de Astro. Cada aplicación conserva su propio punto de entrada. Un paquete compartido requiere un segundo consumidor real y una responsabilidad clara.

## Cómo agregar una operación

Organizamos la cola por caso de uso, siguiendo [Vertical Slice Architecture](https://www.jimmybogard.com/vertical-slice-architecture/). Una función implementa cada operación con [Transaction Script](https://martinfowler.com/eaaCatalog/transactionScript.html). Las dependencias se pasan por parámetro. Una consulta Kysely específica de una transición se lee junto con esa transición.

| Herramientas MCP                  | Archivos en `apps/worker/src/queue/`    |
| --------------------------------- | --------------------------------------- |
| `submit`, `cancel`, `conflict`    | `submit.ts`, `cancel.ts`, `conflict.ts` |
| `claim`, `renew`, `release`       | `claim.ts`, `renew.ts`, `release.ts`    |
| `approve`                         | `approve.ts`                            |
| `begin_publish`, `finish_publish` | `begin-publish.ts`, `finish-publish.ts` |
| `list`, `status`                  | `list.ts`, `status.ts`                  |

1. Definir el comportamiento observable en [el contrato MCP](docs/specs/mcp.md) y las [transiciones de la cola](docs/specs/queue.md). Actualizar [LAND.md](LAND.md) si cambia una decisión de producto. Si cambia una transición o una garantía de concurrencia, actualizar el modelo y sus contraejemplos.
2. Escribir una prueba junto a la operación. Para `begin_publish`, el ejemplo central es cancelar B mientras se prepara A + B + C. Probar ambos órdenes contra D1 local.
3. Implementar `beginPublish` en `begin-publish.ts`. Recibe el actor, la entrada validada y el acceso a datos. Mantener los tipos específicos, las decisiones, la escritura condicional y el resultado tipado juntos.
4. Registrar `begin_publish` explícitamente en `mcp.ts`. Validar la forma del mensaje, invocar la función y traducir su resultado al protocolo. Cubrir la herramienta en las pruebas de aislamiento entre equipos.

Las operaciones no se llaman entre sí para ejecutar partes de otra transición. Compartir la condición de reserva vigente en `claim-conditions.ts`, el acceso autorizado en `auth/access.ts` y la escritura del recibo en `db/receipts.ts`. Así, renovar y publicar usan el mismo criterio de vencimiento sin duplicar la máquina de estados en TypeScript.

Una operación tampoco avisa al integrador ni al revisor. `mcp.ts` informa que un cambio entró a una cola, por `submit` o `approve`, e `index.ts` hace la llamada sin demorar la respuesta.

Preferimos funciones pequeñas, imports directos y nombres del producto. Evitar `utils.ts`, `common.ts`, archivos de reexportación, repositorios genéricos y contenedores de inyección. Extraer una pieza cuando tenga un significado propio y baste un nombre preciso para encontrarla.

## Límites entre módulos

| Módulo       | Puede usar                                               | Debe quedar afuera                                             |
| ------------ | -------------------------------------------------------- | -------------------------------------------------------------- |
| `index.ts`   | Bindings del Worker, configuración y fábricas de módulos | Reglas de negocio y estado mutable compartido entre peticiones |
| `mcp.ts`     | SDK MCP, operaciones y funciones inyectadas              | SQL, bindings y SDK de identidad                               |
| `auth/`      | Identidad, correo y acceso a datos                       | Operaciones de cola y protocolo MCP                            |
| `queue/`     | Actor de Land, condiciones de acceso, Kysely y `db/`     | HTTP, SDK MCP, proveedor de identidad y bindings               |
| `webhook/`   | Condiciones de acceso, HTTP, Kysely y `db/`              | Cola, MCP y proveedor de identidad                             |
| `db/`        | Motor D1, consultas preparadas, tipos de tablas          | Decisiones de autenticación y transiciones de la cola          |
| Web y modelo | Sus dependencias de ejecución respectivas                | Imports de las otras aplicaciones o de sus fuentes internas    |

[Oxlint](oxlint.config.ts) conserva el preset de Cloudflare, detecta ciclos de ejecución, limita las reexportaciones con `export *` y restringe imports en producción. Las pruebas junto al código pueden importar Vitest y el runtime de Workers para usar D1 local. El aislamiento entre aplicaciones también se aplica a las pruebas.

La [regla de imports](https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-restricted-imports) compara el texto de las rutas. Si se incorporan alias o cambia la distribución de módulos, actualizar las [pruebas de arquitectura](oxlint.config.test.ts). El aislamiento de datos, la vigencia de los permisos y la atomicidad se comprueban con pruebas de comportamiento.

## Identidad y acceso

1. Al autorizar el MCP, el usuario elige un equipo al que pertenece. Vincular ese equipo al [consentimiento de Better Auth](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow). Cambiar de equipo en la web conserva las autorizaciones previas en su equipo original. Exigir [correo verificado para aceptar invitaciones](https://better-auth.com/docs/plugins/organization).
2. Configurar un origen público fijo. Validar el host, verificar `Origin` cuando esté presente y usar el [recurso MCP exacto](https://modelcontextprotocol.io/specification/latest/basic/authorization) como audiencia. Verificar emisor, vigencia y autenticidad con el [adaptador MCP de Better Auth](https://better-auth.com/docs/plugins/mcp). Reservar la sesión de navegador para la web.
3. Construir el actor por petición. Verificar que siguen vigentes su membresía y la autorización específica del cliente. [Borrar el consentimiento no invalida los tokens emitidos](https://better-auth.com/docs/plugins/oauth-provider/clients). Una baja debe invalidar también el acceso anterior si la persona vuelve a entrar al equipo.
4. Todos los miembros pueden usar la cola e informar el resultado de una publicación. No hay un rol especial de integrador. Revisar exige administrar el equipo, con `administersTeam` en la misma escritura. Solo el autor cancela o corrige su intento. Vincular la reserva a la autorización concreta para distinguir dos integradores del mismo usuario.
5. Filtrar cada lectura y escritura por el equipo del actor, incluidos los reenvíos, cursores y búsquedas por ID. En una mutación, comprobar la autorización vigente en la misma escritura que modifica la cola. Así, si la revocación se confirmó primero, la operación falla. Una referencia ajena se trata igual que una inexistente.

## Datos mínimos

El [esquema de D1](docs/specs/database.md) añade tres tablas de cola a las de identidad. Las claves únicas y relaciones entre filas de la cola incluyen `team_id`. Las claves foráneas compuestas impiden cruces al escribir. Las consultas deben aislar las lecturas por separado.

| Tabla         | Datos y restricciones                                                                                                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `attempt`     | Identidad de implementación e intento, autor, repositorio, destino, ref y SHA de origen, fechas, cola, estado, reserva actual y publicación. Un índice único parcial permite un solo intento activo por implementación. Un intento en conflicto admite un único sucesor. |
| `publication` | ID, destino, base esperada, SHA candidato, conjunto exacto de intentos y reservas, integrador y resultado. El contenido del candidato queda fijo después de la autorización.                                                                                             |
| `receipt`     | Equipo, autorización, operación, clave de solicitud, huella de la entrada normalizada y resultado mínimo estable. Restricción única sobre el ámbito y la clave.                                                                                                          |

El primer envío genera el ID de implementación. Un índice único parcial por equipo, repositorio, destino y SHA evita duplicar un intento activo o integrado. Una corrección copia la identidad del intento en conflicto y conserva su fecha original. La cola la muestra con prioridad para el siguiente lugar libre. Agregar trabajo voluntariamente exige cancelar y crear otra implementación. Listar por cursor con desempate por ID, con índices para equipo y para equipo, repositorio y destino.

**Por qué guardar el resultado de una escritura.** Si se pierde la respuesta de `claim`, la reserva vence y otra máquina la toma, el estado actual ya no permite reconstruir la respuesta original. Un recibo permite devolver la misma reserva vencida sin otorgar otra. La misma clave con otra entrada falla. Repetir una respuesta nunca renueva permisos ni habilita repetir un push. La retención de recibos debe cubrir la [ventana de reenvío](docs/specs/database.md).

## Concurrencia en D1

[D1 administra las transacciones](https://developers.cloudflare.com/d1/sql-api/sql-statements/#transactions). Usar Kysely para construir y [compilar consultas parametrizadas](https://www.kysely.dev/docs/recipes/splitting-query-building-and-execution). Para escrituras relacionadas, usar [`D1Database.batch()`](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch). Un error SQL revierte el lote. Una actualización que encuentra cero filas es una operación válida.

**Reservar.** Un `UPDATE … WHERE … RETURNING` reclama un intento en cola o con reserva vencida. La base determina la hora. Cada reserva nueva recibe un ID diferente. Renovar, liberar, devolver por conflicto y publicar requieren el ID actual, el titular y un vencimiento futuro. La cancelación del autor solo puede afectar a `queued` o `claimed`. El vencimiento se evalúa al operar, sin proceso de limpieza.

**Autorizar un lote.** Supongamos que se preparó un único candidato con A, B y C. Si se canceló B, actualizar A y C dejaría una autorización para un candidato que todavía contiene B. El integrador debe reconstruirlo. La operación `begin_publish` sigue este orden dentro del mismo lote transaccional.

1. Exigir una lista acotada, sin repeticiones y con al menos un elemento. Generar un identificador interno nuevo para esta ejecución, distinto de la clave de reenvío del cliente.
2. Insertar la publicación mediante `INSERT … SELECT` solo cuando todos los pares de intento y reserva son elegibles. Comparar el número de intentos **distintos** elegibles con el tamaño solicitado. Exigir el mismo equipo, repositorio, destino, política, conexión titular y reservas vigentes.
3. Pasar a `publishing` únicamente los integrantes de la publicación creada **por esta ejecución**. Comprobar solo que exista el ID de publicación permitiría que un reenvío con otro lote le agregue intentos.
4. Insertar el recibo con un resultado calculado en SQL. Si se creó la publicación, comprobar que estén vinculados todos los intentos solicitados. Una discrepancia se codifica como un valor que viola el `CHECK` del recibo para revertir el lote. Un rechazo legítimo se registra sin modificar los intentos.

Una colisión de clave de solicitud debe revertir los efectos de la ejecución duplicada. Las escrituras no buscan antes un recibo, para no agregar un viaje a D1 a cada una. Ante un error del lote, recuperar el recibo bajo la autorización actual y comparar la huella antes de devolverlo. Una publicación con otro contenido y el mismo ID se rechaza.

Si gana la publicación, la cancelación posterior no modifica filas. Si gana la cancelación, ningún integrante pasa a `publishing`. Comprobar las cantidades en TypeScript después de que `batch()` terminó sería demasiado tarde para deshacer la escritura.

## El límite con Git

El integrador trabaja solo con remotos y destinos permitidos en su configuración local. Comprueba el SHA exacto de origen, prepara el lote sobre una base conocida y conserva el ID de publicación y el candidato antes de enviar el push. Para aplicar el modelo, el destino debe [avanzar por fast-forward](https://git-scm.com/docs/git-push) y la actualización debe exigir que la referencia siga en la base esperada. No ejecutar código de la implementación con las credenciales de publicación disponibles.

| Observación que puede demostrar el integrador                                                                                                                                         | Resultado de `finish_publish`                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| El candidato está en el [historial actualizado del destino](https://git-scm.com/docs/git-merge-base#Documentation/git-merge-base.txt---is-ancestor), aunque haya commits posteriores. | Confirmar todos los intentos como integrados.                             |
| El remoto rechazó definitivamente la actualización y el candidato no entró.                                                                                                           | Liberar todo el lote para preparar otro candidato.                        |
| Hay un timeout, falta historial o la operación sigue en vuelo.                                                                                                                        | Mantener la publicación pendiente. Los demás intentos siguen disponibles. |

Resolver una publicación exige que siga pendiente y que todos sus intentos conserven ese ID. El resultado debe ser indivisible e irreversible. El equipo reinicia el integrador. Cualquier miembro vigente puede resolver una publicación pendiente con [evidencia del remoto](docs/specs/queue.md). El tiempo transcurrido por sí solo jamás la libera. Land confía en ese informe y no puede impedir pushes por fuera del protocolo.

## Seguridad y evolución

- **Entradas y privacidad.** Validar identificadores, SHA completos y referencias. Admitir solo identificadores de repositorio normalizados, sin esquemas, credenciales ni parámetros de URL. Tratar nombres y referencias como datos, nunca como instrucciones de shell o para un agente. Usar códigos de error cerrados. Excluir código, texto libre, credenciales, correos y cuerpos de solicitudes de los registros operativos.
- **Superficie pública.** Limitar tamaños, frecuencia y paginación antes del trabajo costoso. Proteger los flujos de correo, redirecciones y consentimiento. Aplicar cabeceras de seguridad a los [archivos estáticos](https://developers.cloudflare.com/workers/static-assets/headers/) y a las respuestas del Worker. Guardar secretos por entorno y aislar las bases de desarrollo y producción.
- **Pruebas de aceptación.** Ejecutar el [modelo](specs/README.md) en cada cambio de protocolo. Cubrir cada herramienta con dos equipos que usan los mismos identificadores. Probar revocación, reenvíos idénticos y alterados, reservas vencidas y las carreras en ambos órdenes con migraciones reales en D1 local. Probar OAuth de extremo a extremo con el cliente MCP antes de habilitar escrituras.
- **Contribuciones externas.** Ejecutar `pnpm check` sobre el lockfile congelado en un entorno sin secretos de despliegue. Aplicar [permisos mínimos y acciones fijadas por SHA](https://docs.github.com/en/actions/reference/security/secure-use). Definir la licencia y un canal privado para informar vulnerabilidades antes de invitar contribuciones.
- **Escala.** Medir latencia por operación, consultas por sondeo, reservas vencidas y antigüedad de publicaciones inciertas. Una [base D1 procesa consultas de a una](https://developers.cloudflare.com/d1/platform/limits/). Optimizar índices, paginación y frecuencia de consulta antes de particionar por equipo. Si se habilitan [réplicas de lectura](https://developers.cloudflare.com/d1/best-practices/read-replication/), mantener las decisiones de autorización y reserva en el primario.

## Verificación

El [plan de entregas](docs/implementation.md) indica qué se comprobó y qué falta. El [contrato de identidad](docs/specs/auth.md) registra la compatibilidad de cada cliente. Los límites de reserva, lote, reenvío y retención viven en el módulo que los aplica.
