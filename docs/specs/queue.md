# Cola compartida y protocolo del integrador

[Plan](../implementation.md) · [Contrato MCP](mcp.md) · [Escrituras en D1](database.md) · [Modelo TLA+](../../specs/README.md)

La cola se comparte por equipo. El integrador corre en una máquina del equipo, elige el trabajo y tiene credenciales propias de Git. Un miembro puede ejecutar ese proceso sin habilitación adicional. Land desconoce el código y confía en el resultado informado.

## Qué identifica una implementación

La clave natural de una versión es `(team_id, repo, target_ref, source_sha)`. La rama de origen es una pista para localizar el commit. Las formas SSH y HTTPS se [normalizan](security.md) antes de comparar.

- Si dos autores encolan la misma versión con claves de solicitud diferentes, uno crea el intento y el otro recibe los mismos IDs con `created:false`. Conservar autor, rama, fecha, reserva y posición originales. El segundo envío no otorga derecho a cancelar ni cambiar el intento.
- Para un envío sin `retry_of`, buscar la versión activa o ya integrada que se conserva en el historial. Si ya entró, devolver `integrated`. Distinto equipo, repositorio o destino admite otra implementación. El mismo SHA por sí solo no identifica una integración en todos los destinos.
- Un conflicto cierra ese intento. Solo el autor puede enviar un sucesor con `retry_of`, mismo equipo, repositorio y destino. Comprobar estas condiciones antes de buscar la coincidencia del SHA. Hereda `implementation_id` y `first_queued_at`. Permitir el mismo SHA si el commit volvió a estar disponible. Nunca crear dos sucesores. Si el sucesor ya existe con esa misma versión devolverlo, si difiere devolver `invalid_retry`. Un SHA ocupado por otra implementación no se puede adjudicar a una corrección. Repetir esa versión sigue devolviendo el sucesor aunque después se haya cancelado o haya tenido otro conflicto. Enviar sin `retry_of` un SHA que quedó en conflicto empieza otra implementación, sin prioridad.
- Para añadir trabajo voluntario, cancelar primero y encolar de nuevo. Un intento cancelado no reserva el SHA, no cede su prioridad ni admite corrección. Una versión posterior a una integración empieza otra implementación.

Validar acceso antes de revelar una coincidencia. Un reenvío con la misma clave se resuelve por [recibo](database.md) antes de deduplicar una intención nueva.

## Transiciones observables

| Operación        | Precondición                                     | Resultado                                                                                           |
| ---------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `submit`         | Versión nueva o corrección autorizada            | Crear `queued`. Una coincidencia devuelve el intento existente sin mutarlo.                         |
| `claim`          | `queued` o reserva vencida                       | `claimed` con nueva reserva, conexión titular, política y vencimiento. Si otro ganó, `unavailable`. |
| `renew`          | Reserva vigente de esta conexión                 | Mantener ID y política. Fijar vencimiento a cinco minutos desde la hora actual de D1.               |
| `release`        | Misma condición                                  | Volver a `queued`, borrar reserva y conservar antigüedad.                                           |
| `conflict`       | Misma condición                                  | Pasar a `conflict` con motivo cerrado y borrar la reserva.                                          |
| `cancel`         | Autor en `queued` o `claimed`                    | `cancelled` y reserva invalidada. Si ganó `begin_publish`, `invalid_state`.                         |
| `begin_publish`  | Lote compatible y completo con reservas vigentes | Todo el lote pasa a `publishing` con una publicación pendiente.                                     |
| `finish_publish` | Publicación pendiente y resultado concluyente    | `accepted` integra todos. `rejected` los devuelve a `queued` con sus SHA originales, sin reservas.  |

`integrated`, `cancelled` y `conflict` son terminales para el intento. Una operación sobre una reserva ajena, vencida o sustituida devuelve `claim_lost`. Un intento de otro equipo equivale a uno inexistente. Cancelar o corregir en nombre de otro miembro devuelve `forbidden`.

### Reservas y prioridad

Reloj en segundos de D1. Vigente si `now < expires_at`. En la igualdad exacta ya venció. `list` y `status` muestran una reserva vencida como `queued` aunque la fila siga en `claimed`. Reasignar mediante una sola escritura condicional. El titular anterior pierde incluso si ambas conexiones son del mismo usuario. La reserva dura cinco minutos y se recomienda renovar cada dos. Si se pierde, descartar la preparación local.

Dar el próximo lugar libre a una corrección antes que a un envío ordinario compatible. La lista indica ese orden. Land no obliga a reservar el primero ni detiene otros destinos. Recomendación de operación inicial, un integrador y tres trabajos simultáneos. **El límite es de 100 intentos por publicación.** Concurrencia y tamaño del lote son independientes.

### Del candidato al push

1. El integrador consulta, reserva y obtiene el SHA exacto desde un remoto local permitido. Si la rama se movió, solo sirve la versión encolada. Si falta, informa `missing_commit`. Si Git encuentra un conflicto, informa `merge_conflict`. Si aplica pero rompe los controles del repositorio, informa `checks_failed`. Los demás pueden avanzar.
2. Preparar el candidato según la política de cada reserva. Las entradas deben compartir equipo, repositorio, destino, política y conexión. Exigir entre 1 y 100 intentos distintos y mantener su orden. `base_sha` identifica la punta observada, `candidate_sha` la nueva. Deben diferir. Land valida metadatos, el integrador verifica la ascendencia.
3. Guardar localmente ID de publicación, SHA, lote y clave de solicitud antes de `begin_publish`. Land comprueba las condiciones de [atomicidad](database.md). Si una reserva falla, devuelve `claims_not_current` y no toca las demás. Si la composición es inválida, `incompatible_batch`. No modificar una publicación registrada.
4. Solo la conexión que obtuvo la autorización prepara **un único envío**. Registrar en almacenamiento local durable que lo va a intentar antes de enviarlo. Exigir [fast-forward](https://git-scm.com/docs/git-push) y que el destino siga en la base esperada. Otra publicación puede avanzar la rama. Nunca forzar una reescritura.
5. Confirmar según la tabla siguiente. Si se perdió una respuesta de Land, reenviar la misma solicitud. Consultar el estado actual antes de actuar sobre un recibo antiguo. Si falta constancia fiable de que aún no se intentó el push, pasar a recuperación.

`checks_failed` cierra el intento y le pide trabajo al autor, así que exige una prueba: ese intento solo, sobre la punta actual del destino, falla por lo que cambia, y el destino sin él pasa. Corresponde `release` si el fallo no se repite, si solo aparece junto a otros intentos o si viene de la máquina, la red o el propio destino. Land guarda el motivo y no el informe: el autor corre los mismos controles para ver el detalle.

### Aviso al integrador

El integrador puede consultar la cola cada tanto. Para que empiece apenas entra un cambio, la administración del equipo puede cargar [una dirección](teams.md). Land le hace un `POST` por cada `submit` que crea un intento, también en una corrección, con este cuerpo:

```json
{ "event": "queued", "repo": "github.com/equipo/proyecto", "target_ref": "refs/heads/main" }
```

- El aviso solo despierta. No lleva SHA, IDs ni ramas de origen, y no reserva nada. El integrador empieza su ronda normal y la cola decide qué hay para hacer.
- Sale cuando el intento ya está en la cola. La respuesta de `submit` no lo espera ni cambia si falla. Land espera 10 segundos, no sigue redirecciones y no reintenta. Puede perderse, y puede repetirse si el cliente reenvía la misma solicitud. Por eso el integrador conserva una consulta periódica, que además encuentra las reservas vencidas y las publicaciones pendientes.
- No hay aviso cuando un intento vuelve a la cola por `release`, vencimiento o un push rechazado. Un integrador que libera un cambio se despertaría a sí mismo en un ciclo.
- Después de 30 avisos por minuto, Land omite los siguientes de ese equipo.

### Recuperación a cargo del equipo

Cuando se apaga la máquina, el equipo reinicia el integrador. Al arrancar, recorrer `list(state=publishing)`, agrupar por ID y actualizar la vista del remoto. Cualquier conexión vigente del equipo puede informar el resultado con evidencia suficiente. No hay servicio de recuperación ni aprobación administrativa en Land.

| Observación                                                                                                                                                              | `outcome` y `evidence` de `finish_publish`                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| El remoto confirmó el único envío del integrador.                                                                                                                        | `accepted`, `push_accepted`                                                                             |
| El SHA candidato pertenece al [historial actualizado](https://git-scm.com/docs/git-merge-base#Documentation/git-merge-base.txt---is-ancestor), aunque la punta sea otra. | `accepted`, `ancestor`                                                                                  |
| El remoto rechazó definitivamente ese envío, sin otra ejecución en vuelo.                                                                                                | `rejected`, `push_rejected`                                                                             |
| La rama protegida avanzó desde la base, el historial completo excluye al candidato y el envío condicionado a la base ya no puede entrar.                                 | `rejected`, `base_advanced`                                                                             |
| Timeout, historial insuficiente o la rama sigue en la base y no hay respuesta definitiva.                                                                                | Conservar `publishing`. No llamar a `finish_publish` ni repetir el push. Seguir con los demás intentos. |

Un reinicio por sí solo no demuestra que el push falló. Si se perdió la confirmación y la referencia nunca avanza, esa publicación puede quedar pendiente hasta obtener evidencia. El equipo puede investigar y confirmar el rechazo definitivo cuando descarte una ejecución en vuelo. Un par resultado/evidencia incoherente devuelve `insufficient_evidence`. Land valida la combinación y confía en el informe del equipo.

Repetir un resultado definitivo idéntico devuelve el resultado registrado sin modificar intentos. Cuenta como idéntico el mismo `outcome` aunque cambie la evidencia, y se conserva la primera. Un resultado opuesto devuelve `publication_closed`. La coherencia del par se comprueba antes que el estado de la publicación. Una nueva preparación tras rechazo exige nuevas reservas y otro ID de publicación.

## Aceptación con D1 local y remoto Git temporal

[integrator.test.ts](../../apps/worker/test/integrator.test.ts) recorre Q5 y Q6 con conexiones OAuth, D1 local y repositorios Git temporales. Cuenta los pushes en el registro de referencias del remoto. Las demás carreras están junto a cada operación en `apps/worker/src/queue/`.

- **Q1.** Dos conexiones intentan reservar a la vez. Solo una gana. Probar vencimiento exacto, renovación, liberación y petición vieja del mismo titular.
- **Q2.** Con claves distintas y autores distintos, repetir un SHA antes y después de integrar. Verificar una implementación, un autor y una fecha. En otro destino puede ingresar. Reproducir los casos de [Submission.tla](../../specs/Submission.tla).
- **Q3.** Cambiar la rama de origen, devolver conflicto e intentar dos correcciones simultáneas. Solo hay un sucesor y recibe prioridad. Cancelar y reenviar voluntariamente pierde la prioridad.
- **Q4.** Cancelar B frente a un lote A+B+C, en ambos órdenes. El candidato original autoriza tres o ninguno. Probar un elemento repetido, una reserva inválida en medio de cien y un lote de 101.
- **Q5.** Simular aceptación, pérdida de respuesta, avance de rama y reinicio con otra conexión. Confirmar por ascendencia y contar un solo push. Probar rechazo definitivo sin avance y timeout sin evidencia.
- **Q6.** Dos publicaciones parten de la misma base. Una entra y la otra se reconstruye. Una confirmación tardía de la anterior no modifica la nueva. Ejecutar `pnpm test:model` y mantener la [correspondencia con TLA+](../../specs/README.md).
- **Q7.** Devolver con `checks_failed` un cambio que rompe los controles y avanzar con el resto. Su corrección vuelve primera. Comprobar que cada intento nuevo produce un aviso, que una versión repetida no produce ninguno y que un destino caído o lento no afecta a `submit`. Está en [webhook.test.ts](../../apps/worker/test/webhook.test.ts).
