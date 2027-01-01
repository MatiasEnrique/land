# Land · Diseño

Land es un MCP open source para que varios autores compartan una cola de integración sin abrir PRs. Antes puede haber una cola de revisión para los cambios de las personas que elija el equipo. El equipo aporta el integrador que prepara los cambios y publica en Git, y el revisor si lo usa. La web permite administrar el equipo y autorizar clientes MCP.

## Decisiones acordadas

### Acceso y datos

- Un Worker de Cloudflare atiende la web y el MCP. Ambos usan D1. Prescindimos de Durable Objects y de una tabla de repositorios.
- Better Auth gestiona acceso, organizaciones e invitaciones. Cada organización representa un equipo. Resend entrega los correos.
- Hay un único endpoint MCP. Al autorizarlo por OAuth, el usuario elige un equipo si pertenece a varios. La autorización queda vinculada a ese equipo aunque después cambie el equipo activo en la web. Land comprueba la membresía vigente en cada operación.
- Los miembros invitados comparten la cola. Land no consulta permisos de GitHub ni requiere vincular repositorios. El autor y el integrador usan sus propias credenciales de Git.
- La cola guarda identificadores, referencias, SHA, estados y tiempos. Quedan fuera el código, los parches, las credenciales de Git, los informes de revisión y los logs de CI. La autenticación requiere proteger aparte los correos, las sesiones y las autorizaciones.

### Flujo de trabajo

1. El autor termina la implementación, completa los controles del equipo y deja el commit disponible en el remoto. Encola una versión exacta y conserva la responsabilidad hasta que se integra.
2. Si el equipo revisa los cambios de ese autor, el intento espera en la cola de revisión. Un revisor lo reserva, lee la versión exacta y la aprueba o la devuelve. Al aprobarla pasa a la cola de integración sin perder su lugar. Los demás cambios entran directo a la de integración.
3. El integrador consulta los pendientes del equipo, opcionalmente filtrados por repositorio y rama destino. El equipo puede cargar una dirección para que Land le avise cuando un cambio queda listo. Elige qué reservar. Land admite varios integradores y una sola reserva vigente por intento.
4. El integrador aplica el cambio localmente. Si Git encuentra un conflicto, o el cambio rompe los controles del equipo, lo devuelve al autor con el motivo. Cuando el autor vuelve con la corrección, el integrador le da el próximo lugar libre sin interrumpir trabajos en curso.
5. El equipo elige desde la web entre squash por implementación y conservar los commits. El integrador aplica esa preferencia y decide la concurrencia y los lotes. Recomendamos empezar con un integrador y hasta tres implementaciones en paralelo.
6. Antes del push, el integrador informa el SHA de la base y el del candidato final. Hasta que Land lo acepta, el autor puede cancelar. El integrador publica con sus credenciales y confirma el resultado.

## Contrato

Este documento resume las decisiones de producto. El [plan de implementación](docs/implementation.md) reúne las especificaciones detalladas, las pruebas de aceptación y los límites.

### Web mínima

| Pantalla            | Qué permite hacer                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Acceso e invitación | Entrar por enlace de correo, aceptar una invitación con el email verificado o crear un equipo.                          |
| Equipo              | Ver miembros, invitar, revocar acceso, elegir la política de commits, de quién se revisan los cambios y a quién avisar. |
| Conectar MCP        | Copiar el endpoint común. Al autorizar el cliente, confirmar el equipo al que tendrá acceso.                            |

La administración gestiona miembros y preferencias. Cualquier miembro vigente puede encolar, integrar y comunicar el resultado de un push sin un permiso adicional. Revisar y aprobar corresponde a la administración, para que nadie apruebe lo suyo si el equipo decidió revisarlo. El equipo decide quién ejecuta el integrador y el revisor. La [autorización OAuth](docs/specs/auth.md) vincula cada conexión con un equipo. Land debe funcionar con Claude Code, Codex CLI y Antigravity.

### Identidad

La cola es una consulta por equipo, repositorio y destino. El equipo sale de la autorización MCP. El cliente identifica el repositorio por host y ruta, por ejemplo `github.com/equipo/proyecto`. Convierte las formas SSH y HTTPS al mismo identificador y descarta cualquier credencial. El integrador usa remotos locales conocidos para acceder a los repositorios que atiende.

| Entidad        | Identidad                               | Datos principales                                                                             |
| -------------- | --------------------------------------- | --------------------------------------------------------------------------------------------- |
| Implementación | ID generado por Land en el primer envío | Equipo, repositorio, destino, autor, fecha original                                           |
| Intento        | ID propio vinculado a la implementación | Rama de origen, `source_sha` inmutable, cola, estado, fecha de ingreso, reserva y vencimiento |

Cada implementación tiene como máximo un intento activo. Una corrección de conflicto conserva el ID de implementación y crea un intento para la versión corregida. El intento anterior queda en el historial. Para agregar trabajo voluntariamente se cancela el envío y se crea uno nuevo, sin prioridad de reintento. Después de integrar, cualquier cambio posterior es otra implementación.

Dos solicitudes con claves distintas para el mismo equipo, repositorio, destino y SHA activo o integrado comparten implementación e intento. La segunda devuelve `created:false` sin transferir la autoría. La deduplicación de integrados dura lo que se conserva el historial. Otra rama de destino admite el mismo SHA. Ver [identidad y correcciones](docs/specs/queue.md).

### Contrato MCP

La columna de uso identifica la función del cliente. Todos los miembros tienen las once herramientas. `approve`, y `claim` en la cola de revisión, exigen administrar el equipo. El [contrato MCP](docs/specs/mcp.md) define los argumentos, resultados y errores.

| Operación          | Uso                  | Resultado                                                                                                             |
| ------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `submit`           | Autor                | Encola el SHA. Devuelve los ID de implementación e intento. Para resolver un conflicto se indica el intento devuelto. |
| `list`, `status`   | Miembro              | Consulta la cola o el historial de una implementación dentro de su equipo.                                            |
| `cancel`           | Autor                | Retira el intento exacto mientras esté en `queued` o `claimed`.                                                       |
| `approve`          | Revisor              | Pasa a la cola de integración un intento reservado en la de revisión.                                                 |
| `claim`            | Integrador o revisor | Reserva un intento en `queued`. Devuelve el identificador de reserva, su vencimiento y la política de commits.        |
| `renew`, `release` | Integrador o revisor | Renueva una reserva vigente o libera el intento para que otro lo tome.                                                |
| `conflict`         | Integrador o revisor | Devuelve el intento al autor y libera el lugar.                                                                       |
| `begin_publish`    | Integrador           | Registra los intentos, sus reservas, el SHA de base y el SHA final del push.                                          |
| `finish_publish`   | Integrador           | Informa el resultado definitivo y su evidencia por ID de publicación.                                                 |

Un reenvío por un problema de red debe recuperar el resultado original. Para eso, el cliente conserva una clave por solicitud de escritura. Un intento nuevo por conflicto usa otra clave.

### Estados y condiciones

| Estado                                | Salidas posibles                                                                                                       |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `queued`                              | `claimed` al reservar, `cancelled` al retirar                                                                          |
| `claimed`                             | `publishing` al autorizar, `conflict` al devolver, `cancelled` al retirar, `queued` al liberar o vencer                |
| `publishing`                          | `integrated` al confirmar el push, `queued` ante rechazo definitivo. Si se desconoce el resultado, conserva su estado. |
| `integrated`, `cancelled`, `conflict` | Terminales para ese intento                                                                                            |

Estos estados valen en las dos colas, salvo `publishing` e `integrated`, que exigen estar en la de integración. Aprobar lleva un intento de `claimed` en revisión a `queued` en integración.

**Revisión.** El equipo marca de quién se revisan los cambios. Se decide al encolar: cambiar la marca no mueve lo que ya está en una cola. La aprobación vale para ese intento, que tiene un SHA fijo, y se conserva si después se rechaza el push. Una corrección es otro commit y vuelve a revisarse. Land guarda el motivo `changes_requested` y no el informe, que el revisor deja junto al commit en el sitio del repositorio.

**Reserva.** Cada operación del integrador sobre un intento reservado debe demostrar que tiene la reserva actual y que sigue vigente. Si dos integradores lo eligen, solo uno puede pasar de `queued` a `claimed`.

**Publicación.** Un lote reúne de 1 a 100 intentos. Todos comparten equipo, repositorio, destino, política y conexión titular de las reservas. El integrador genera un ID de publicación y comunica `base_sha` y `candidate_sha`. Cada intento conserva su `source_sha`. Para publicar individualmente se usa la misma operación con un solo intento.

Por ejemplo, A y B están listas y C tiene un conflicto. El integrador devuelve C al autor y puede publicar A y B de inmediato. Con squash por implementación quedan dos commits y un solo push. Cuando vuelve C, mantiene su identidad, recibe un intento nuevo y obtiene el siguiente lugar libre.

**Cancelación concurrente.** La transición a `publishing` debe comprobar todas las reservas y cambiar todos los estados en una operación indivisible. Si alguien canceló primero, se rechaza la solicitud completa. El integrador reconstruye el candidato sin el cambio cancelado. Si ganó la publicación, la cancelación se rechaza. Al diseñar la escritura en [D1](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) hay que cubrir también la condición de que una actualización afecte cero filas.

**Resultado incierto.** El equipo se encarga de reiniciar el integrador. Cualquier miembro vigente puede [recuperar una publicación](docs/specs/queue.md) tras comprobar el remoto. Una reserva vencida en `claimed` se puede reasignar. En `publishing`, el paso del tiempo por sí solo nunca autoriza otro push. El integrador actualiza su vista del remoto y comprueba si el [candidato pertenece al historial del destino](https://git-scm.com/docs/git-merge-base#Documentation/git-merge-base.txt---is-ancestor). Si está incluido, confirma el lote aunque la rama haya avanzado. Si Git rechazó definitivamente el push, libera el lote para preparar otro candidato. Si todavía hay duda, los demás intentos pueden seguir avanzando.

Una confirmación solo afecta al ID de publicación vigente. Ante un rechazo porque avanzó el destino, el integrador puede preparar un nuevo candidato con los mismos SHA de origen y solicitar otra publicación. Un mensaje tardío del intento de publicación anterior no modifica la nueva operación.

Land coordina las autorizaciones de publicación. El integrador es responsable de respetarlas y de evitar sobrescribir cambios ajenos en Git.

## Casos de aceptación

| Situación                                                                     | Resultado esperado                                                                                  |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Dos autores encolan el mismo SHA en el mismo equipo, repositorio y destino    | Se conserva un solo intento y el primer autor mantiene el control.                                  |
| Dos equipos encolan el mismo repositorio y SHA                                | Cada uno ve solo sus datos.                                                                         |
| Se revoca la membresía con un cliente conectado                               | La siguiente operación pierde acceso al equipo.                                                     |
| Un autor mueve la rama después de encolar                                     | Se conserva el SHA original. Si dejó de estar disponible, se avisa al autor.                        |
| Un integrador vencido intenta publicar después de una reasignación            | Se rechaza su reserva anterior.                                                                     |
| Un autor retira el segundo cambio de un lote de tres antes de la autorización | Ninguno pasa a `publishing` con ese candidato. Los otros dos siguen disponibles para el integrador. |
| Encola alguien a quien el equipo le revisa los cambios                        | El integrador no lo ve hasta que lo aprueba alguien que administra el equipo.                       |
| El autor corrige un cambio que ya estaba aprobado                             | La corrección vuelve a la cola de revisión, delante de los demás.                                   |
| Un cambio aplica sin conflictos y rompe los controles                         | Vuelve a su autor con `checks_failed`. Los demás avanzan y su corrección tiene prioridad.           |
| Git acepta el lote, se pierde la respuesta y entra otro commit                | Se confirma el lote original al verificar el historial, sin repetir el push.                        |

## Qué queda fuera

Qué mirar en una revisión, los controles de CI, la recuperación de `main` y los cortes de release pertenecen a cada equipo. Land no ejecuta esas tareas ni guarda sus informes. La compatibilidad con varias autorizaciones simultáneas al mismo endpoint desde un único cliente MCP queda para más adelante.
