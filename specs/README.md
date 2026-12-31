# Modelo de la cola

Desde la raíz, `pnpm test:model` ejecuta [tla-ts](https://github.com/aidenybai/tla-ts) con Vitest en un solo proceso de prueba. También corre con `pnpm check`.

[Queue.tla](Queue.tla) describe una cola de un equipo, repositorio y destino. Cada implementación empieza encolada. El número de intento representa una versión inmutable y el de reserva distingue dos asignaciones incluso si las toma la misma persona. El vencimiento se modela como una liberación. Una corrección de conflicto incrementa el intento.

La autorización en Land, el push y la confirmación son tres acciones distintas. El historial de Git crece por fast-forward. Cada ID positivo representa un candidato vinculado a una base y un conjunto de intentos. El cero representa un avance externo. Demorar la confirmación permite explorar la pérdida de respuesta.

| Perfil                 | Implementaciones | Integradores | Intentos por implementación | Reservas por implementación | Publicaciones en total |
| ---------------------- | ---------------- | ------------ | --------------------------- | --------------------------- | ---------------------- |
| [Queue.cfg](Queue.cfg) | 2                | 2            | 2                           | 2                           | 2                      |
| [Batch.cfg](Batch.cfg) | 3                | 2            | 1                           | 1                           | 2                      |

Estos límites mantienen barata la exploración de todos los órdenes posibles dentro de cada perfil. Ambos admiten un avance externo. El tamaño de lote del producto es independiente de estos valores.

## Qué se comprueba

- `Exclusive` exige un único responsable para cada reserva y una correspondencia exacta entre los intentos en publicación y los lotes pendientes.
- `CurrentLease` vincula cada publicación con la reserva, el intento y el integrador vigentes.
- `AtMostOnce` cuenta apariciones de cada implementación en el historial de Git, incluso si pasaron por publicaciones distintas.
- `Truthful` contrasta los resultados registrados con el historial y verifica que una implementación cancelada no haya entrado.

[Scenarios.tla](Scenarios.tla) agrega cuatro errores deliberados. Las [pruebas](queue.test.ts) exigen que cada uno viole la propiedad esperada. Un error de sintaxis o del evaluador hace fallar la prueba.

| Variante       | Error que debe detectar                                                             |
| -------------- | ----------------------------------------------------------------------------------- |
| `StaleClaim`   | El mismo integrador recupera una reserva y usa el identificador anterior.           |
| `PartialBatch` | Se cancela un cambio y se autorizan los otros dos con el candidato original.        |
| `ReusedId`     | Un segundo pedido agrega otro intento a una publicación existente.                  |
| `TipOnly`      | Se confunde un avance posterior con un rechazo y la implementación entra dos veces. |

La última prueba busca una ejecución válida. Restringe la búsqueda para que la rama deje de avanzar tras la confirmación y pide refutar `NeverRecovered`. Así comprueba que existe un camino en el que entra el lote completo, avanza la rama y después se confirma el lote.

## Alcance

Suponemos que el integrador respeta el protocolo, el remoto permite actualizar únicamente la base esperada y el historial está disponible. La ausencia de contraejemplos se limita a estos perfiles. Quedan fuera la autorización, el aislamiento de equipos, SQL, la selección por prioridad, el rendimiento y la garantía de que todo intento finalmente avance.

Al cambiar una transición, actualizá [el contrato](../LAND.md), el modelo y sus pruebas. Cuando exista el almacenamiento de la cola, reproducí las mismas carreras contra D1 local. Un modelo correcto por sí solo no verifica la implementación.
