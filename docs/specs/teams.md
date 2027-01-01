# Equipos y preferencias

[Plan](../implementation.md) · [Acceso](auth.md) · [Web](web.md) · [Almacenamiento](database.md)

Una [organización de Better Auth](https://better-auth.com/docs/plugins/organization) equivale a un equipo. Usar su ID estable como `team_id`. Dos equipos pueden trabajar con el mismo repositorio, destino y SHA y deben ver colas independientes.

## Operaciones de la web

Usar los métodos de organización del cliente de Better Auth detrás de la web. Los nombres de esta tabla describen la interfaz de Land con el adaptador. No duplicar esos endpoints ni permitir que los métodos genéricos del proveedor eviten las reglas.

| Acción             | Entrada                                | Resultado y autorización                                                                                                                            |
| ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crear              | `name` recortado, de 1 a 80 caracteres | Una sesión verificada crea el equipo. El servidor genera ID y slug único. El creador es propietario. Política inicial `squash`.                     |
| Seleccionar        | `team_id`                              | Requerir membresía actual. Cambia el equipo de la sesión web. Las conexiones MCP conservan su selección.                                            |
| Ver equipo         | `team_id`                              | Miembros ven nombre, política y miembros. Solo la administración ve invitaciones pendientes.                                                        |
| Invitar            | `team_id, email`                       | Propietario o administrador. Enviar una invitación de miembro. Si ya es miembro, indicar `already_member`. Repetir no duplica invitaciones activas. |
| Aceptar o rechazar | ID de invitación                       | Exigir correo verificado del destinatario y una invitación vigente. La aceptación crea una sola membresía aun si hay dos clics.                     |
| Revocar invitación | `team_id` e ID de invitación           | Administración. Invalidar el enlace pendiente. Si la persona ya respondió, `invitation_unavailable`.                                                |
| Retirar miembro    | `team_id, membership_id`               | Administración. Impedir quitar al último propietario. Invalidar acceso en la misma operación lógica. Si ya no está en el equipo, `not_found`.       |
| Cambiar política   | `team_id, policy`                      | Administración. Solo `squash` o `preserve`. Mostrar el resultado persistido.                                                                        |
| Elegir revisiones  | `team_id, user_id`                     | Administración. Marcar [de quién se revisan los cambios](#revisión).                                                                                |
| Cambiar un aviso   | `team_id, queue, url`                  | Administración. Una [dirección por cola](#avisos). Mostrar solo su sitio.                                                                           |

La administración del equipo es independiente del uso del MCP, salvo para revisar. Un miembro ordinario puede ejecutar las demás herramientas respetando la identidad del autor y la reserva correspondiente. Solo la administración reserva en la cola de revisión y aprueba. El equipo despliega y reinicia sus propios integradores. Ninguna pantalla designa a un integrador ni solicita acceso a GitHub.

## Preferencias y bajas

- `squash` produce un commit por implementación. `preserve` conserva la secuencia de commits. El integrador ejecuta la política. Land la captura al reservar y la devuelve también al renovar.
- Una modificación afecta a reservas nuevas. Una reserva vigente conserva su política. Si hay políticas mezcladas, separar los lotes o liberar y volver a reservar. Una publicación iniciada conserva su candidato.
- Una baja conserva el historial. El trabajo ya encolado sigue disponible para el equipo. Una reserva de una conexión revocada vuelve a estar disponible al vencer. Un intento devuelto por conflicto queda en el historial y solo su autor con acceso vigente puede reintentarlo. Una publicación incierta se recupera según [la cola](queue.md).
- Las invitaciones vencen a las 48 horas como valor inicial. Reenviar una vencida o revocada crea otra. Usar los errores públicos `invitation_unavailable` para un enlace inválido, vencido o ajeno, `forbidden` para una acción sin autoridad y `last_owner` al intentar retirar al último propietario.
- Un equipo admite hasta 100 miembros y 100 invitaciones pendientes, los valores por defecto del proveedor. Una persona puede pertenecer a 50 equipos para crear otro. Al superar un límite devolver `limit_reached`.
- Una invitación nueva borra las anteriores de esa dirección y las cerradas o vencidas del equipo. El proveedor lista las primeras 100 sin mirar su estado, y esas podrían tapar una pendiente.
- Al retirar a un miembro se borran sus invitaciones abiertas al equipo, en la misma escritura. Para volver necesita una nueva.
- El correo de invitación nombra la dirección de quien invita y no el equipo. Cualquiera puede crear un equipo, y su nombre serviría para enviar un mensaje propio con el remitente de Land. El nombre aparece en `/invite`, después de entrar.
- Quitar de los nombres de equipo los caracteres de control y de dirección de escritura, que pueden disfrazar el texto de al lado.
- Un ID de miembro o de invitación de otro equipo recibe la misma respuesta que uno inexistente.

## Revisión

La administración marca a las personas cuyos cambios pasan por la [cola de revisión](queue.md). Un equipo nuevo no tiene a nadie marcado. El Worker expone la lista completa y un recurso por persona:

| Petición                                            | Resultado                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| `GET /api/teams/{id}/reviewed-members`              | `{user_ids}`, con las personas marcadas.                              |
| `PUT /api/teams/{id}/reviewed-members/{user_id}`    | `204`, también si ya estaba. `not_found` si no es miembro del equipo. |
| `DELETE /api/teams/{id}/reviewed-members/{user_id}` | `204`, también si no estaba.                                          |

- Quien no administra el equipo recibe `forbidden`, también al leer la lista.
- La marca vale para los próximos envíos. Lo que ya está en una cola sigue su curso.
- La marca queda si la persona se va. Salir del equipo y volver no evita la revisión. Se borra con el equipo o con la cuenta.
- Al invitar a alguien, no hay forma de marcarlo antes de que acepte. Lo que encole hasta que se lo marque entra directo a la cola de integración.

## Avisos

La administración puede cargar la dirección que Land llama [cuando entra un cambio](queue.md) en cada cola, una para el revisor y otra para el integrador. Cambia una configuración del equipo y por eso no está en el MCP. El Worker expone `/api/teams/{id}/webhooks/{queue}`, con `review` o `merge`:

| Método   | Entrada | Resultado                                                                              |
| -------- | ------- | -------------------------------------------------------------------------------------- |
| `GET`    |         | `{host}`, con `null` si no hay dirección.                                              |
| `PUT`    | `{url}` | Llama a la dirección con `{"event":"test"}`. Si acepta, la guarda y devuelve `{host}`. |
| `DELETE` |         | `204`, también si ya no estaba.                                                        |

- Quien no administra el equipo recibe `forbidden`, igual que ante un equipo que no existe. El permiso se comprueba antes de llamar y otra vez en la escritura, porque la llamada puede demorar.
- Una dirección que no cumple [las reglas](security.md) devuelve `invalid_input`. Una que no responde con un `2xx` devuelve `webhook_failed`. En los dos casos se conserva la anterior.
- Las direcciones son del equipo y siguen activas si se va quien las cargó. Al retirar a una persona que administraba el integrador o el revisor, conviene reemplazar la suya.

## Aceptación

- **T1.** Crear, invitar y aceptar desde otra sesión. Denegar email equivocado, email sin verificar y enlace revocado. Repetir la aceptación deja una sola membresía.
- **T2.** Un miembro puede integrar y no puede editar preferencias ni invitar. Comprobarlo también contra el endpoint directo del proveedor. El equipo A no ve los miembros ni las invitaciones de B.
- **T3.** Cambiar de política entre dos reservas. Verificar el valor de cada una, rechazar el lote mixto y conservar su estado.
- **T4.** Retirar y volver a invitar a la misma persona. Las credenciales previas siguen inválidas. La cola no pierde intentos ni publicaciones.
- **T5.** Cargar, reemplazar y quitar el aviso. Denegarlo a un miembro y a otro equipo sin llamar a nadie. Perder la administración durante la llamada de prueba no guarda nada. Ninguna respuesta contiene la dirección completa.
- **T6.** Marcar y desmarcar a una persona. Denegarlo a un miembro, que no puede quitarse la marca, y a la administración de otro equipo. Rechazar a quien no es miembro. Retirar y volver a invitar a la misma persona conserva la marca. Cada cola llama solo a su dirección.
