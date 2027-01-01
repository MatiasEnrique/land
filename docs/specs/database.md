# D1 · Esquema lógico y atomicidad

[Plan](../implementation.md) · [Cola](queue.md) · [Contrato MCP](mcp.md)

Una D1 por entorno. SQL versionado en `apps/worker/migrations/`, tipos de Kysely en `src/db/schema.ts` del Worker. Sin catálogo de repositorios. Nombres SQL en `snake_case`. Las claves de identidad de Better Auth se adaptan a este contrato, sin copiar los datos de cuenta a la cola.

## Esquema mínimo

IDs y enumeraciones en `TEXT`. Fechas en `INTEGER`, segundos UTC dados por D1. Convertir a ISO solo al servir el MCP. Campos obligatorios salvo los marcados `?`. Usar restricciones `CHECK`, claves compuestas, índices parciales y consultas parametrizadas.

| Registro      | Clave y contenido                                                                                                                                                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identidad     | Migraciones compatibles con las versiones fijadas de Better Auth y sus plugins. Usuario, sesión, organización, miembro, invitación, cliente, autorización y tokens pertenecen al proveedor. Guardar `policy` en la organización o en una extensión 1 a 1.              |
| `attempt`     | PK `(team_id, attempt_id)`. `implementation_id, attempt_number, author_id, repo, source_ref, source_sha, target_ref, first_queued_at, queued_at, retry_of?, queue, state, reason?, claim_id?, claimed_by_grant_id?, expires_at?, policy?, publication_id?, ended_at?`. |
| `publication` | PK `(team_id, publication_id)`. `repo, target_ref, base_sha, candidate_sha, policy, started_by_grant_id, execution_id, items_json, started_at, outcome, finished_at?, finished_by_grant_id?, evidence?`.                                                               |
| `receipt`     | PK `(team_id, grant_id, operation, idempotency_key)`. `input_hash, result_json, created_at, expires_at`. Solo resultados de escritura con campos permitidos.                                                                                                           |

`webhook` guarda a lo sumo una fila por equipo, con la dirección del [aviso](queue.md) al integrador, y `review_webhook` la del aviso al revisor. `reviewed_member` guarda una fila `(team_id, user_id)` por cada persona [cuyos cambios se revisan](teams.md). Las tres se borran con el equipo.

Además de esas tablas, `attempt` guarda el `execution_id` de la última escritura que la tocó, como `publication`. Es la evidencia con la que el resto del lote reconoce lo que hizo esa misma ejecución. La migración de identidad agrega tres tablas propias de Land: `connection` ([conexiones](auth.md)), `authorization_request` (autorizaciones en espera del correo) y `rate_limit` ([límites](security.md)). También agrega dos triggers sobre los tokens de renovación del proveedor, que [terminan la conexión](auth.md) cuando el proveedor los revoca o los borra.

`author_id` es el ID de usuario. Las referencias históricas a un autor o una conexión no deben desaparecer al revocar la membresía. Mantener una asociación de autorización a la membresía original si la versión fijada del proveedor no incluye esa información. Probar esa integración en la primera entrega.

### Restricciones

- FK `(team_id, retry_of)` al intento anterior y `(team_id, publication_id)` a la publicación. Unicidad de `(team_id, retry_of)` para sucesores. `attempt_number` es un entero que empieza en 1 y aumenta en uno respecto de la fila anterior. Exigir unicidad de `(team_id, implementation_id, attempt_number)` y usar esa clave para ordenar `status`. Una implementación solo puede tener un intento en `queued|claimed|publishing`. Validar el linaje con `INSERT … SELECT` desde el conflicto y copiar sus datos inmutables.
- Índice único parcial para `(team_id, repo, target_ref, source_sha)` en `queued|claimed|publishing|integrated`. Un segundo envío devuelve el resultado descrito en [identidad de la cola](queue.md). Resolver la colisión dentro de la escritura. Nunca transferir la autoría con un upsert.
- Solo `claimed` guarda el conjunto completo de reserva, titular, vencimiento y política. En `publishing` y `integrated` se exige el vínculo a publicación, que conserva la política, y la cola `merge`. Esa última restricción impide publicar lo que no se aprobó aunque falle una condición de la escritura. Solo `conflict` admite y exige motivo. `ended_at` existe exclusivamente para intentos terminales.
- `items_json` es el vector ordenado e inmutable de pares `attempt_id, claim_id`. Comprobar tipo, cardinalidad, unicidad y pertenencia al equipo al crearlo. Al rechazar una publicación, limpiar los vínculos actuales de sus intentos y conservar el vector original. `pending` carece de datos de cierre. `accepted|rejected` exige instante, conexión y evidencia.
- Indexar las búsquedas por equipo, cola y estado, por equipo, cola, repositorio y destino, por implementación y número de intento, y por publicación. Indexar vencimiento de recibos. Verificar con un plan de consulta sobre datos representativos. Al cruzar un lote con sus intentos, partir de `items_json` con `cross join` y buscar cada intento por su clave. Si SQLite elige el orden, puede recorrer todo el historial del equipo por cada elemento. `list` usa el estado efectivo de una reserva vencida.
- No hay FK entre intentos y filas de otros equipos, ni búsqueda de un intento o de un recibo por ID solo. Aplicar el filtro de equipo también en lecturas y en todo `JOIN`.

## Escrituras

El reloj, la validación de membresía y las condiciones de estado pertenecen a la escritura. Usar `auth/access.ts` para la pertenencia y la conexión, `queue/claim-conditions.ts` para la reserva vigente y `db/receipts.ts` para el reenvío. Evitar leer, decidir en JavaScript y escribir sin volver a verificar la condición.

[D1 administra las transacciones](https://developers.cloudflare.com/d1/sql-api/sql-statements/#transactions). Compilar sentencias parametrizadas con Kysely y usar [D1.batch](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch) cuando haya varias. Un `UPDATE` con cero filas no revierte el resto. El resultado se debe calcular en SQL usando la evidencia de **esa ejecución**. La mitad de un lote nunca se confirma.

1. Verificar identidad y forma. Canonicalizar el objeto validado sin `idempotency_key`, con claves en orden lexicográfico, valores normalizados y orden de los arrays preservado. Calcular SHA-256 de su JSON compacto UTF-8 con la API estándar.
2. Ejecutar la operación y el alta del recibo en el mismo lote transaccional, sin buscar antes un recibo. Casi todas las escrituras son nuevas, y leer primero les agregaría un viaje a D1. Registrar éxitos y rechazos de negocio deterministas. Excluir fallos de identidad, formato, acceso e infraestructura.
3. Si la clave ya tiene un recibo vigente, el alta choca con él y aborta todos los efectos. Ante cualquier error del lote, buscar el recibo dentro del ámbito autorizado. Misma huella devuelve el resultado original, incluyendo `created` y los tiempos originales. Otra huella devuelve `key_reused`. Sin recibo, el error sigue siendo un error. La revocación tiene precedencia sobre la lectura de cualquier recibo. Esa búsqueda también recupera el resultado si D1 confirmó el lote y se perdió su respuesta. Acepta un recibo vencido hace menos de un minuto, por si venció mientras llegaba el error.
4. Una lectura de recibo es histórica. Para saber si sigue vigente una reserva, consultar el estado y contrastar su vencimiento. Para publicar, Land debe comprobar nuevamente la reserva y el integrador [recuperar el resultado de Git](queue.md).

### Caso crítico de publicación

- Recibir hasta cien pares con un solo parámetro JSON y expandir `json_each(?)`. Con dos parámetros por fila se superaría el [límite de D1](https://developers.cloudflare.com/d1/platform/limits/) de 100 parámetros por sentencia. Validar la lista antes de entrar a SQL.
- Crear un ID de ejecución interno nuevo. Insertar la publicación solo si el número de pares elegibles distintos coincide con el total solicitado, incluida la autorización vigente y el destino único.
- Actualizar los intentos solo si esa misma ejecución creó la publicación. Si se reutilizó el ID de otra ejecución, no asociar filas aunque cambie la entrada. Devolver `publication_id_reused` para otra intención que use el mismo ID.
- Al insertar el recibo, comprobar que el conjunto vinculado coincide exactamente con el candidato. Distinguir rechazo legítimo de resultado inconsistente. Un `CHECK` que rechace el valor interno de inconsistencia aborta el lote completo. Hacer la comprobación equivalente en `finish_publish`, bloqueando cambios sobre publicaciones ya cerradas.
- En `claim` y las demás escrituras simples usar cambios condicionados por estado, equipo y titular. Una actualización con cero filas no puede producir un recibo de éxito. Respetar el [contrato de errores](mcp.md).

## Cambiar una restricción

SQLite no permite modificar un `CHECK`. La migración `0003` copia `attempt` a una tabla con la restricción nueva, borra la anterior, renombra la copia y vuelve a crear los índices. La copia se referencia a sí misma con su nombre temporal, para que borrar la original no deje referencias rotas dentro de la transacción. Una migración así amplía los valores admitidos, de modo que el Worker anterior sigue funcionando sobre la tabla nueva.

La migración `0005` la copia otra vez para agregar `queue` y `changes_requested`. Lo que ya existía queda en `merge`, que también es el valor por defecto para el Worker anterior, que no conoce la columna. Los recibos no cambian. `submit` completa con `merge` los que no dicen la cola, así que un reenvío funciona aunque el recibo sea del Worker anterior.

## Retención inicial

Garantizar reenvío durante 24 horas desde el primer resultado, sin ampliar al repetir. Pasada la ventana, consultar el estado antes de decidir una intención nueva. Conservar linajes terminales 90 días desde el último cierre. La deduplicación de integrados alcanza el historial retenido. Nunca purgar una cadena con intentos activos o una publicación pendiente. Al limpiar, respetar referencias entre lotes, sucesores y recibos. Eliminar por lotes acotados fuera del camino crítico, mediante una tarea de mantenimiento del operador. No usar la limpieza para implementar vencimientos de reservas.

La limpieza corre una vez por día con un [Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) del Worker. Borra por lotes de 500 filas por tabla, o de 500 implementaciones completas en el caso de los intentos, con un máximo de 40 rondas por ejecución. La cola y la identidad se limpian por separado, y una falla en una no detiene la otra. Un recibo vigente se conserva aunque ya se haya borrado su intento. Land rechaza un `publication_id` repetido mientras conserva la publicación anterior. Después de los 90 días depende de que el integrador genere un UUID v4 nuevo para cada una, como pide el [contrato MCP](mcp.md). También elimina sesiones, enlaces y renovaciones vencidas, invitaciones cerradas o vencidas, consentimientos sin conexión vigente, conexiones que nunca se completaron y clientes sin ninguna conexión que no empezaron una autorización en los últimos 90 días.

## Aceptación

- **D1.** Aplicar migraciones en base vacía y desde el esquema anterior, con correcciones encadenadas y publicaciones en curso. Ninguna fila ni índice cambia. Comprobar estados imposibles, FK cruzada, sucesores competidores y unicidad de SHA por destino. Probar con datos de dos equipos.
- **D2.** Repetir una reserva después de su vencimiento y reasignación. Devolver el valor histórico sin alterar al titular actual. Probar colisión concurrente de clave, entrada distinta y baja antes de recuperar el recibo.
- **D3.** Probar un lote de 100 y forzar una fila faltante. Comprobar en tablas que no quedó publicación, intento parcialmente cambiado ni recibo exitoso. Repetir con una confirmación y con un ID de publicación ya ocupado.
- **D4.** Verificar límites exactos de retención, estado efectivo al vencer y limpieza con una publicación todavía pendiente. La prueba usa D1 local y migraciones reales.
