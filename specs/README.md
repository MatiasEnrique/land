# Modelo de la cola

Desde la raíz, `pnpm test:model` ejecuta [tla-ts](https://github.com/aidenybai/tla-ts) con Vitest en un solo proceso de prueba. También corre con `pnpm check`.

## Dos envíos del mismo SHA

[Submission.tla](Submission.tla) modela [dos solicitudes y dos destinos](Submission.cfg) en el mismo equipo y repositorio. Cada solicitud tiene autor y clave distintos, ambas usan el mismo SHA. La lectura inicial puede ver el destino vacío en las dos máquinas. Al escribir, la primera crea el intento. La segunda debe comprobar de nuevo si hay una coincidencia. Un intento integrado sigue ocupando esa versión y una cancelación la libera.

- `UniqueVersion` exige a lo sumo una fila vigente o integrada por destino.
- `OriginalAuthor` contrasta el autor y los IDs de la respuesta con quienes crearon las filas.
- Las [pruebas](submission.test.ts) exigen un contraejemplo para `StaleInsert`, que confía en la lectura previa, y `ReplaceAuthor`, que transfiere la autoría. Refutar `NeverShared` demuestra que la segunda solicitud puede obtener los IDs de una versión ya integrada.

El modelo abstrae las reservas y la publicación en un solo paso de cierre. El modelo siguiente parte de implementaciones ya aceptadas y explora esos pasos en detalle.

## Reservas y publicación

[Queue.tla](Queue.tla) describe una cola de un equipo, repositorio y destino. Cada implementación empieza encolada. El número de intento representa una versión inmutable y el de reserva distingue dos asignaciones incluso si las toma la misma persona. El vencimiento se modela como una liberación. Una corrección de conflicto incrementa el intento.

La autorización en Land, el push y la confirmación son tres acciones distintas. El historial de Git crece por fast-forward. Cada ID positivo representa un candidato vinculado a una base y un conjunto de intentos. El cero representa un avance externo. Demorar la confirmación permite explorar la pérdida de respuesta. `Refuse` registra el rechazo definitivo del único envío cuando el destino todavía está en la base. Un timeout deja abierta la posibilidad de que el push entre. Solo se puede devolver el lote a la cola ante un rechazo definitivo o cuando la rama avanzó sin incluir al candidato.

| Perfil                 | Implementaciones | Integradores | Intentos por implementación | Reservas por implementación | Publicaciones en total |
| ---------------------- | ---------------- | ------------ | --------------------------- | --------------------------- | ---------------------- |
| [Queue.cfg](Queue.cfg) | 2                | 2            | 2                           | 2                           | 2                      |
| [Batch.cfg](Batch.cfg) | 3                | 2            | 1                           | 1                           | 2                      |

Estos límites mantienen barata la exploración de todos los órdenes posibles dentro de cada perfil. Ambos admiten un avance externo. El tamaño de lote del producto es independiente de estos valores.

### Qué se comprueba

- `Exclusive` exige un único responsable para cada reserva y una correspondencia exacta entre los intentos en publicación y los lotes pendientes.
- `CurrentLease` vincula cada publicación con la reserva, el intento y el integrador vigentes.
- `AtMostOnce` cuenta apariciones de cada implementación en el historial de Git, incluso si pasaron por publicaciones distintas.
- `Truthful` contrasta los resultados registrados con el historial y verifica que una implementación cancelada no haya entrado.

[Scenarios.tla](Scenarios.tla) agrega cinco errores deliberados. Las [pruebas](queue.test.ts) exigen que cada uno viole la propiedad esperada. Un error de sintaxis o del evaluador hace fallar la prueba.

| Variante        | Error que debe detectar                                                             |
| --------------- | ----------------------------------------------------------------------------------- |
| `StaleClaim`    | El mismo integrador recupera una reserva y usa el identificador anterior.           |
| `PartialBatch`  | Se cancela un cambio y se autorizan los otros dos con el candidato original.        |
| `ReusedId`      | Un segundo pedido agrega otro intento a una publicación existente.                  |
| `TipOnly`       | Se confunde un avance posterior con un rechazo y la implementación entra dos veces. |
| `TimeoutReject` | Se toma un timeout como rechazo definitivo aunque el push todavía puede entrar.     |

Dos pruebas adicionales buscan ejecuciones válidas refutando las siguientes afirmaciones.

- `NeverRecovered` permite comprobar que entra el lote completo, avanza la rama y después se confirma el lote. La búsqueda impide que la rama avance tras la confirmación.
- `NeverReclaimed` permite comprobar que tras un rechazo definitivo se puede volver a reservar con un ID nuevo aunque la base siga igual.

## Correspondencia con D1 y Git

Las pruebas de la implementación reproducen cada error con el almacenamiento real. La parte de Git queda a cargo del integrador del equipo y se ensaya en [integrator.test.ts](../apps/worker/test/integrator.test.ts) con un remoto temporal.

| Escenario        | Prueba en `apps/worker/`                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------ |
| `StaleInsert`    | `src/queue/submit.test.ts`, bloque `Submission.tla`                                                          |
| `ReplaceAuthor`  | `src/queue/submit.test.ts`, bloque `Submission.tla`                                                          |
| `StaleClaim`     | `src/queue/begin-publish.test.ts`, reserva 50 de 100 sustituida por la misma conexión                        |
| `PartialBatch`   | `src/queue/begin-publish.test.ts`, cancelar B antes de autorizar A, B y C                                    |
| `ReusedId`       | `src/queue/begin-publish.test.ts`, otro lote con un ID de publicación existente                              |
| `TipOnly`        | `test/integrator.test.ts`, la rama avanza después del push y el candidato se confirma por ascendencia        |
| `TimeoutReject`  | `test/integrator.test.ts`, una publicación sin evidencia sigue pendiente hasta que el remoto avanza sin ella |
| `NeverRecovered` | `test/integrator.test.ts`, otra conexión confirma el lote sin repetir el push                                |
| `NeverReclaimed` | `test/integrator.test.ts`, tras un rechazo definitivo se exige una reserva y una publicación nuevas          |

## Alcance

Suponemos que el integrador respeta el protocolo, el remoto permite actualizar únicamente la base esperada y el historial está disponible. La ausencia de contraejemplos se limita a estos perfiles. Los dos modelos se prueban por separado. Quedan fuera la combinación de reintentos con deduplicación, los recibos de reenvío, la autorización, el aislamiento de equipos, SQL, la selección por prioridad, el rendimiento y la garantía de que todo intento finalmente avance.

Al cambiar una transición, actualizá [el contrato de cola](../docs/specs/queue.md), el modelo y sus pruebas. Reproducí las mismas carreras contra D1 local. Un modelo correcto por sí solo no verifica la implementación.
