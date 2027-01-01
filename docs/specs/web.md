# Web · Acceso, equipo y conexión

[Plan](../implementation.md) · [Equipos](teams.md) · [OAuth](auth.md)

Astro sirve las páginas estáticas desde el mismo origen que el Worker. Mantener la portada en `/`, reutilizar [BaseLayout](../../apps/web/src/layouts/BaseLayout.astro) y conservar el sitio en español. La web se ocupa de identidad y configuración. El integrador consulta el trabajo por MCP.

## Rutas y estados

| Ruta                                  | Acción principal                                      | Resultado observable                                                                                                                                                                                                                              |
| ------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/sign-in`                            | Introducir correo y pedir enlace                      | Mostrar confirmación genérica y opción de volver a intentarlo. Al verificar, continuar la solicitud pendiente o abrir `/team`.                                                                                                                    |
| `/invite`                             | Revisar equipo y correo de una invitación             | Exigir sesión verificada del destinatario. Aceptar abre el equipo. Rechazar deja la sesión activa. Permitir cambiar de cuenta ante correo equivocado.                                                                                             |
| `/team`                               | Elegir o crear equipo, ver miembros y política        | Con cero equipos mostrar creación. Con varios, selector explícito. Administración puede invitar, revocar invitaciones, retirar miembros, cambiar la política y elegir de quién se revisan los cambios. Cualquier persona puede crear otro equipo. |
| `/connect`                            | Copiar la URL común del MCP y elegir cliente          | Mostrar instrucciones para [los tres clientes](auth.md). Listar conexiones propias por cliente y equipo con acción de desconectar.                                                                                                                |
| `/connect` con autorización pendiente | Elegir equipo, leer el alcance y autorizar o cancelar | Mostrar nombre del cliente como dato externo, destino verificado y equipo. Explicar que la conexión permite encolar e integrar, y aprobar revisiones a quien administra. Volver al flujo del proveedor.                                           |
| `/connect?error=…`                    | Volver a empezar desde el cliente                     | Mostrar que la solicitud ya no sirve, sin pedir sesión ni imprimir el código recibido.                                                                                                                                                            |

## Interacción con el Worker

- Cargar los datos de sesión y equipo en el cliente. Nunca generar HTML estático con datos de una cuenta. Usar el SDK web de Better Auth y las funciones del adaptador de [equipos](teams.md). No importar módulos del Worker. Toda operación vuelve a validar sesión y pertenencia.
- Para invitaciones, intercambiar el identificador por un flujo del servidor, retirarlo de la URL visible y evitar reenviarlo a otros sitios. Volver del correo a una ruta local permitida. Nunca seguir un `returnTo` arbitrario. `/sign-in?next=invite` y `/sign-in?next=connect` son los únicos destinos además de `/team`. Un enlace vencido conserva el suyo.
- Mostrar los dos modos de commits con una explicación breve y señalar que se aplican a reservas nuevas. Solicitar confirmación antes de retirar un miembro o desconectar una autorización. No mostrar permisos, botones especiales ni instalación de GitHub para el integrador.
- Si la API del proveedor no ofrece gestión por conexión individual, el Worker expone `GET /api/connections` con `{items:[{id,client_name,team_name,created_at}]}` y `DELETE /api/connections/{id}` con `204`. Solo el titular puede ver o revocar. El ID identifica una conexión, no es un token. El adaptador entrega el mismo contrato si usa la API nativa.
- En `/team`, la administración ve una sección «Revisión» con una casilla por miembro. Cada casilla se guarda al cambiarla y se deshabilita mientras tanto. Si falla, vuelve a su valor anterior. Sin la lista del servidor, las casillas quedan deshabilitadas.
- La administración también ve «Aviso al revisor» y «Aviso al integrador», cada una con el sitio actual y un campo para reemplazarlo. Guardar prueba la dirección y puede tardar hasta 10 segundos. Si falla, conservar lo escrito. No mostrar la dirección completa ni estas secciones a los demás miembros.
- Distinguir cargando, vacío, éxito, sesión expirada y error con reintento. Deshabilitar el envío mientras se procesa. Al cambiar de equipo ignorar respuestas del anterior. Ante baja concurrente limpiar los datos visibles y volver al selector.
- Usar formularios con etiquetas, navegación por teclado, foco visible y anuncios accesibles de error y éxito. En móvil permitir copiar la URL completa sin desplazamiento horizontal. Nunca mostrar excepciones del servidor.

## Aceptación

- **W1.** Desde un contexto sin sesión, abrir invitación, verificar el email y entrar al equipo correcto. Probar enlace vencido, destinatario incorrecto, doble clic y sesión interrumpida.
- **W2.** Probar con propietario y miembro. El primero cambia la política, el segundo la ve. Cambiar rápidamente entre dos equipos no mezcla respuestas. Una baja impide acceder con la página ya abierta.
- **W3.** Copiar la misma URL para dos equipos, autorizar uno y cancelar el otro. La URL no incluye equipo ni secreto. Cambiar de equipo en la web no cambia el MCP previamente autorizado.
- **W4.** Recorrer los flujos con teclado y a 360 y 1280 píxeles, comprobar errores y recuperación. La portada se sigue generando sin necesitar sesión, D1 ni configuración de Resend.
- **W5.** Cargar, reemplazar y quitar el aviso con teclado. Una dirección que no responde se explica y no reemplaza a la anterior. Un miembro no ve la sección.
- **W6.** Marcar y desmarcar a un miembro con teclado, y comprobarlo al recargar. Un error devuelve la casilla a su valor anterior. Un miembro no ve la sección.
