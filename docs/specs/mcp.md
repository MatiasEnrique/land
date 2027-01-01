# MCP · Contrato

[Plan de implementación](../implementation.md) · [Autorización](auth.md) · [Transiciones](queue.md)

Un endpoint `/mcp` mediante Streamable HTTP. Las once herramientas se registran explícitamente en `apps/worker/src/mcp.ts`. El cliente descubre sus esquemas de entrada y salida mediante `tools/list`. El SDK se ocupa del transporte. Cada `POST` recibe una sola respuesta JSON y `GET` devuelve `405`, porque por MCP Land no envía mensajes por iniciativa propia. El [aviso al integrador y al revisor](queue.md) va por fuera del protocolo. Todas las llamadas a la cola llevan la autorización de [una conexión y un equipo](auth.md). `land_status` es el diagnóstico preexistente, fuera de las once operaciones.

Todas las sesiones de un agente reciben las instrucciones del servidor, use o no la cola. Por eso solo dicen cuándo usar Land y el orden de los pasos de cada rol. El detalle de un paso va en la descripción de su herramienta. Lo propio de un repositorio, como sus controles, va en las instrucciones de ese repositorio.

## Formato de los mensajes

- JSON en `snake_case`. Los objetos son cerrados. En las tablas, `?` indica un campo que se puede omitir. Los campos opcionales de entrada no aceptan `null`. Todos los demás son obligatorios. Rechazar campos desconocidos, también dentro de listas.
- `ID` es un identificador opaco de 1 a 128 caracteres ASCII alfanuméricos, guion o guion bajo. Land genera UUID v4 para implementación, intento y reserva. El integrador genera `publication_id` como UUID v4. UUID en formato canónico con guiones y minúsculas. Los ID de identidad pueden venir del proveedor.
- `Time` es una fecha UTC ISO 8601 con segundos y sufijo `Z`. `SHA` es el ID de objeto completo de 40 o 64 hexadecimales en minúsculas. Usar la misma longitud dentro de un lote.
- `repo` es `host/propietario/ruta` sin protocolo. `source_ref` y `target_ref` son ramas completas como `refs/heads/main`. Aplicar las [reglas de normalización](security.md) antes de comparar o persistir.
- `K` abrevia el campo obligatorio `idempotency_key`, un UUID v4 nuevo por intención de escritura, reutilizado en reenvíos. `R` abrevia los campos `attempt_id` y `claim_id`. Ambas abreviaturas se expanden al mismo nivel en el objeto de entrada.
- `queue` vale `review` o `merge` al consultar. Un resultado la lleva solo si el intento está en `review`. `policy` vale `squash` o `preserve`. `state` vale `queued`, `claimed`, `conflict`, `cancelled`, `publishing` o `integrated`.
- En los objetos de salida del protocolo, un ID con sufijo `_id` tiene tipo `ID`, un SHA con sufijo `_sha` tiene tipo `SHA` y un instante con sufijo `_at` tiene tipo `Time`. El equipo, autor, conexión, permisos y reloj se obtienen en el servidor.

Una reserva dura 300 segundos en `merge` y 3600 en `review`. Los lotes aceptan entre 1 y 100 pares distintos. Ver los [parámetros iniciales](../implementation.md).

## Tipos compartidos

| Tipo          | Campos                                                                                                                                                                                                                                                                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Attempt`     | `implementation_id`, `attempt_id`, `author_id`, `repo`, `source_ref`, `source_sha`, `target_ref`, `queue?: review`, `state`, `first_queued_at`, `queued_at`, `retry_of: ID \| null`, `reason: merge_conflict \| missing_commit \| checks_failed \| changes_requested \| null`, `expires_at: Time \| null`, `publication: Publication \| null` |
| `Publication` | `publication_id`, `base_sha`, `candidate_sha`, `attempt_ids: ID[]` en orden del candidato, `outcome: pending \| accepted \| rejected`, `started_at`. El repositorio y destino se toman del intento.                                                                                                                                           |
| `Lease`       | `attempt_id`, `claim_id`, `expires_at`, `policy`                                                                                                                                                                                                                                                                                              |
| `Page`        | `items: Attempt[]`, `next_cursor: string \| null`                                                                                                                                                                                                                                                                                             |

En `Attempt`, devolver `reason` solo para un conflicto, `expires_at` para una reserva vigente y `publication` para `publishing` o `integrated`. En los demás casos estos campos valen `null`. `retry_of` vale `null` en el primer intento. Una publicación rechazada se conserva en D1 para detectar confirmaciones tardías. Las consultas no exponen identificadores de reserva, claves de solicitud, tokens ni correos.

## Herramientas

Cada fila indica el contenido de `arguments` y de `data`. Toda conexión vigente de un miembro habilita las once herramientas. «Integrador» y «Revisor» describen al cliente que las usa. El rol administrativo de la web solo interviene en la cola de revisión: `approve`, y también `claim`, `renew` y `conflict` sobre un intento en `review`, devuelven `forbidden` a quien no administra el equipo. El autor conserva el control de sus envíos y las operaciones sobre reservas requieren la conexión titular. Ver [identidad](auth.md).

| Nombre           | Uso                  | Entrada                                                                       | Éxito                                                                      | Errores específicos                                                 |
| ---------------- | -------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `submit`         | Autor                | `K, repo, source_ref, source_sha, target_ref, retry_of?`                      | `{implementation_id, attempt_id, queue?: review, state, created: boolean}` | `invalid_input`, `not_found`, `invalid_retry`                       |
| `list`           | Miembro              | `queue?, repo?, target_ref?, state?, limit?, cursor?`                         | `Page`                                                                     | `invalid_input`, `invalid_cursor`                                   |
| `status`         | Miembro              | `implementation_id, limit?, cursor?`                                          | `Page`                                                                     | `not_found`, `invalid_cursor`                                       |
| `cancel`         | Autor                | `K, attempt_id`                                                               | `{attempt_id, state: cancelled}`                                           | `not_found`, `invalid_state`                                        |
| `approve`        | Revisor              | `K, R`                                                                        | `{attempt_id, state: queued, repo, target_ref}`                            | `not_found`, `invalid_state`, `claim_lost`                          |
| `claim`          | Integrador o revisor | `K, attempt_id`                                                               | `Lease`                                                                    | `not_found`, `unavailable`                                          |
| `renew`          | Integrador o revisor | `K, R`                                                                        | `Lease`                                                                    | `not_found`, `claim_lost`                                           |
| `release`        | Integrador o revisor | `K, R`                                                                        | `{attempt_id, state: queued}`                                              | `not_found`, `claim_lost`                                           |
| `conflict`       | Integrador o revisor | `K, R, reason`                                                                | `{attempt_id, state: conflict}`                                            | `not_found`, `claim_lost`                                           |
| `begin_publish`  | Integrador           | `K, publication_id, base_sha, candidate_sha, items: [{attempt_id, claim_id}]` | `Publication` con `pending`                                                | `claims_not_current`, `incompatible_batch`, `publication_id_reused` |
| `finish_publish` | Integrador           | `K, publication_id, outcome: accepted \| rejected, evidence`                  | `Publication` con el resultado definitivo                                  | `not_found`, `insufficient_evidence`, `publication_closed`          |

Todas pueden devolver `forbidden` y `temporarily_unavailable`, y las escrituras además `key_reused`. Un `retry_of` desconocido devuelve `not_found` y el intento de otro miembro, `forbidden`.

`submit` devuelve `created:true` y `queued` al crear, con la [cola que corresponde al autor](queue.md). Con otra clave para el mismo equipo, repo, destino y SHA activo o integrado, devuelve `created:false`, ambos IDs y el estado efectivo existente. La misma clave recupera el resultado original. Con `retry_of` validar primero el linaje. Una corrección incompatible o que intenta apropiarse de la versión de otra implementación devuelve `invalid_retry`.

`retry_of` identifica el intento devuelto. `reason` admite `merge_conflict`, `missing_commit` o `checks_failed`, según [lo que pueda demostrar el integrador](queue.md), y `changes_requested` para una revisión que no pasó. Land no exige que cada motivo venga de una cola determinada. `evidence` vale `push_accepted`, `ancestor`, `push_rejected` o `base_advanced` según la [tabla de recuperación](queue.md). Nunca se envían pruebas en texto libre. El integrador elige la publicación consultando `list(state=publishing)`. Puede agrupar las filas por `publication_id` aunque aparezcan en páginas distintas.

### Lecturas

- `list` devuelve una sola cola, `merge` si no se indica `queue`. Así un integrador no recibe lo que falta aprobar. Lo cancelado o devuelto aparece en la cola en la que estaba. Por defecto devuelve intentos disponibles, incluidos los vencidos. Con `state` explícito devuelve solo ese estado efectivo. `repo` y `target_ref` son filtros independientes. Las correcciones tienen prioridad y conservan la fecha del primer envío. Orden ascendente por `(retry_of IS NULL, first_queued_at, attempt_id)`, con los valores falsos primero.
- `status` devuelve el historial retenido de una implementación, en orden de intento descendente. El sucesor aparece antes de su antecesor incluso si ambos se encolaron en el mismo segundo. Una implementación desconocida o de otro equipo devuelve `not_found`.
- `limit` entero de 1 a 100, por defecto 25. Cursor opaco de hasta 1024 caracteres, ligado a operación, equipo, filtros y última clave de orden. El servidor valida su forma y ámbito y vuelve a aplicar el acceso actual. Rechazar cursores alterados. Terminar con `next_cursor: null`. Las páginas reflejan el estado actual, por lo que el integrador reinicia el recorrido en cada ciclo de consulta.

### Resultados y fallas

Para cualquier herramienta, validar primero autenticación y esquema. Un identificador de otro equipo se trata como inexistente. Usar `not_found` para referencias individuales desconocidas y `forbidden` para cancelar o corregir un intento ajeno del mismo equipo. En `begin_publish` tratar cualquier intento desconocido como `claims_not_current`, sin revelar qué fila falta. Para las escrituras, resolver el reenvío antes de las condiciones de estado según [los recibos](database.md).

Los clientes guardan los esquemas de salida mientras siguen conectados y rechazan una respuesta con un campo que no conocen, aunque la escritura ya se haya aplicado. Por eso un campo nuevo solo puede aparecer cuando se usa la función que lo agregó. Así se hizo con `queue` en [attempt.ts](../../apps/worker/src/queue/attempt.ts).

Para las once herramientas, `structuredContent` contiene `{ok:true,data}` o `{ok:false,error:{code,retryable}}`. Incluir la misma información serializada como un único bloque `content` de tipo `text`. En error de negocio usar `isError:true`. Una herramienta desconocida, un mensaje JSON-RPC inválido o argumentos fuera del esquema siguen los errores del SDK. Los errores HTTP y de token se tratan [antes de ejecutar herramientas](security.md).

| Código                                          | Qué hace el cliente                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `forbidden`, `not_found`                        | Revisar permisos o identificador. No revelar si existe una fila en otro equipo. |
| `invalid_input`, `invalid_cursor`               | Corregir semántica de argumentos o reiniciar la paginación.                     |
| `invalid_retry`, `invalid_state`, `unavailable` | Consultar estado. Una nueva intención requiere una clave nueva.                 |
| `claim_lost`, `claims_not_current`              | Abandonar la reserva o el candidato obsoleto. Volver a consultar.               |
| `incompatible_batch`, `publication_id_reused`   | Revisar lote, política y SHA. No enviar el push.                                |
| `insufficient_evidence`, `publication_closed`   | Verificar el remoto y consultar el estado registrado.                           |
| `key_reused`                                    | La misma clave se usó con otra entrada. No repetir automáticamente.             |
| `temporarily_unavailable`                       | Reintentar con la misma entrada y la misma clave.                               |

Solo `temporarily_unavailable` lleva `retryable:true`. Una pérdida de transporte permite reenviar la solicitud idéntica durante la [ventana de reenvío](database.md). Un recibo repetido describe el resultado original. Nunca es permiso para hacer otro push.

### Ejemplo de envío y deduplicación

Dos autores hacen `submit` con la misma versión y claves distintas. La segunda petición solo cambia `idempotency_key`.

```json
{
  "repo": "github.com/equipo/proyecto",
  "target_ref": "refs/heads/main",
  "source_ref": "refs/heads/stock",
  "source_sha": "1111111111111111111111111111111111111111",
  "idempotency_key": "d1307406-b15b-4925-bcfa-ed62a88e0ce5"
}
```

El primero recibe `created:true`. El segundo, si aún está en cola, obtiene estos mismos identificadores.

```json
{
  "ok": true,
  "data": {
    "implementation_id": "40445dd0-f967-4dd5-a8f3-312fa71549b9",
    "attempt_id": "ad29b600-b7d8-49f8-af14-cf184e03ed01",
    "state": "queued",
    "created": false
  }
}
```

### Ejemplo de reserva

Argumentos de `claim` y contenido de una respuesta exitosa.

```json
{
  "attempt_id": "ad29b600-b7d8-49f8-af14-cf184e03ed01",
  "idempotency_key": "068a1152-4425-4b98-a840-7b22f49c0001"
}
```

```json
{
  "ok": true,
  "data": {
    "attempt_id": "ad29b600-b7d8-49f8-af14-cf184e03ed01",
    "claim_id": "cb5a7a85-3d2f-49c0-8ae7-d47d15c80fb2",
    "expires_at": "2027-01-01T12:05:00Z",
    "policy": "squash"
  }
}
```

Si otra conexión intenta reservar el mismo intento mientras sigue vigente, recibe este resultado.

```json
{ "ok": false, "error": { "code": "unavailable", "retryable": false } }
```

## Aceptación

- **M1.** Un cliente del SDK descubre las once herramientas y valida argumentos y salidas, incluidas las variantes de error. Rechazar `team_id` inyectado, IDs vacíos y campos adicionales.
- **M2.** Para cada herramienta ejecutar un éxito, una membresía revocada y una consulta o referencia cruzada de equipo. Las escrituras también prueban reenvío y colisión.
- **M3.** Con empates de fecha y dos equipos, recorrer todas las páginas sin duplicar ni saltar filas de un conjunto estable. Probar el orden de dos intentos en el mismo segundo, cursor ajeno, límite inválido y recuperación de una publicación de varias páginas.
- **M4.** Una excepción interna no llega al cliente. Confirmar la equivalencia entre el bloque de texto y el resultado estructurado.
