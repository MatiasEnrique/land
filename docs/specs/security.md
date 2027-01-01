# Seguridad y privacidad

[Plan](../implementation.md) · [OAuth](auth.md) · [MCP](mcp.md) · [Operación](deployment.md)

Land confía en los informes de Git de los miembros actuales del equipo. Cualquier miembro puede actuar como integrador y declarar el resultado de una publicación. Un informe falso puede dejar la cola en desacuerdo con Git. La protección de la rama y las credenciales de publicación quedan en manos del equipo.

La [cola de revisión](queue.md) ordena el trabajo del equipo y no protege el repositorio. Una persona marcada no puede aprobar sus cambios ni sacarlos de la revisión en Land, pero nada le impide hacer push a la rama si el remoto se lo permite, ni que otro miembro encole el mismo trabajo en su nombre. Para exigir la revisión, proteger la rama de destino y dar ese permiso solo al integrador.

## Fronteras

- **Equipo.** Resolver la identidad desde la conexión, comprobar su membresía original y filtrar por equipo en cada consulta, incluidos recibos y cursores. Comprobar acceso dentro de la misma escritura condicional. Un ID de otro equipo se trata como desconocido. En el equipo, solo el autor cancela o corrige, solo la conexión titular utiliza una reserva y solo la administración reserva en la cola de revisión y aprueba. El rol se comprueba en la misma escritura.
- **HTTP.** Fijar `LAND_ORIGIN` por entorno. Validar host y el encabezado `Origin` cuando esté presente. Permitir clientes de terminal sin `Origin` con bearer válido. Aplicar las protecciones de sesión y CSRF de Better Auth a la web. Exigir `Origin` en toda escritura que use la cookie, porque los navegadores siempre lo envían. Usar cookies `HttpOnly` y `Secure` en HTTPS, sin acceso desde otros dominios. No aceptar tokens MCP en la URL. Respetar los métodos y tipos de contenido del [transporte MCP](https://modelcontextprotocol.io/specification/latest/basic/transports).
- **Acceso público.** Responder `401` con desafío para token ausente, revocado o inválido, `403` para origen rechazado o membresía inválida con identidad vigente, `405` para método no admitido, `413` por tamaño, `429` con `Retry-After` al superar el límite y `503` ante indisponibilidad previa al protocolo. Evitar redirecciones de MCP al inicio de sesión web.
- **Navegador.** Proteger estáticos y respuestas dinámicas con CSP compatible con los scripts de Astro, `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: no-referrer` y `Strict-Transport-Security` de un año. Usar `Cache-Control: no-store` para respuestas privadas. Tratar nombres externos como texto, nunca como HTML ni instrucciones. Limitar el retorno desde invitaciones y acceso por correo a rutas locales previstas.

## Llamadas salientes

Land solo llama a Resend y a las direcciones de los [avisos](queue.md) al revisor y al integrador, que elige la administración de cada equipo.

- Aceptar únicamente `https`, por nombre de dominio y en su puerto habitual, de hasta 2048 caracteres. Rechazar direcciones IP, nombres sin dominio, credenciales y el propio Land. Una instalación local también puede llamar a `localhost`. Desde Cloudflare, el Worker no llega a redes privadas.
- No seguir redirecciones, porque su destino no se comprobó. Descartar la respuesta: la administración solo sabe si aceptó la llamada.
- La dirección suele incluir un secreto y cualquiera que la conozca puede llamar. Tratarla como una contraseña. Guardarla en D1 con el mismo cuidado que las sesiones, y no mostrarla en la web ni en los registros. Su filtración permite despertar al integrador o al revisor, no leer ni cambiar la cola.
- El aviso lleva la cola, el repositorio y la rama de destino a un tercero que eligió el equipo. No incluye autores, IDs ni SHA. Land no lo firma. Quien lo recibe debe tratarlo como un aviso y consultar la cola con su propia conexión.

## Registro OAuth

Para la prueba de [los tres clientes](auth.md), permitir [registro dinámico sin sesión](https://better-auth.com/docs/plugins/oauth-provider/clients) solo de clientes públicos con PKCE S256. Aplicar la misma validación al endpoint directo del proveedor. No confiar en el nombre o icono anunciado por el cliente. El consentimiento muestra el destino del retorno.

Admitir inicialmente HTTP local en `127.0.0.1` o `localhost`, ruta `/callback` o `/callback/<id>` con un único ID válido, y el retorno HTTPS exacto `https://antigravity.google/oauth-callback`. Comparar con lo registrado, con la única variación de puerto local que corresponda al [flujo para aplicaciones nativas](https://www.rfc-editor.org/rfc/rfc8252#section-7.3). Rechazar comodines, credenciales, fragmentos y destinos externos distintos. Probar cada retorno con el cliente real antes de ampliar esta lista. No solicitar logos, documentación ni metadatos de URLs de terceros.

El Worker publica una lista cerrada de rutas del proveedor en [provider-routes.ts](../../apps/worker/src/auth/provider-routes.ts) y responde `404` a las demás, también para un administrador. Reduce cada cuerpo a los campos admitidos y fuerza el registro a un cliente público con `offline_access`. Los errores del proveedor se traducen a códigos de Land.

## Identificadores y Git

- El cliente convierte `git@github.com:Equipo/Proyecto.git` y `https://github.com/Equipo/Proyecto` en `github.com/equipo/proyecto`. Descartar credenciales sin registrarlas. Host DNS ASCII en minúsculas, sin puerto. Eliminar un sufijo `.git`. Usar minúsculas en la ruta de GitHub.com y preservar la caja en otros hosts. El Worker solo admite la forma canónica, hasta 255 caracteres, con dos o más segmentos de ruta de letras ASCII, dígitos, punto, guion o guion bajo. Rechazar segmentos vacíos, `.`, `..`, esquemas, `@`, escapes, parámetros y fragmentos.
- Ramas de hasta 255 caracteres con prefijo `refs/heads/` y al menos un segmento. Aceptar el mismo alfabeto de ruta, sin segmentos vacíos, iniciados en punto o terminados en `.lock`, sin `..`, punto final ni nombre de rama iniciado en guion. Cubrir este subconjunto de [referencias válidas de Git](https://git-scm.com/docs/git-check-ref-format) con pruebas. Usar los SHA completos definidos en [MCP](mcp.md).
- El integrador resuelve el identificador contra sus remotos locales permitidos. Nunca clonar una URL recibida, interpolar argumentos en shell ni ejecutar código del candidato con las credenciales de publicación disponibles.

## Recursos y datos

Leer como máximo 64 KiB por solicitud MCP o de registro, incluso sin `Content-Length`. Rechazar la entrada completa si excede el límite. Responder `400` a un lote JSON-RPC, que haría hasta 100 llamadas y contaría como una sola petición. Aplicar estos límites, compartidos entre instancias:

| Qué                        | Límite             | Se cuenta por |
| -------------------------- | ------------------ | ------------- |
| Peticiones a `/mcp`        | 300 por minuto     | Conexión      |
| Registros de clientes      | 10 por minuto      | Red           |
| Decisiones de autorización | 10 por minuto      | Persona       |
| Enlaces de acceso          | 5 cada 15 minutos  | Destinatario  |
| Enlaces de acceso          | 20 cada 15 minutos | Red           |
| Invitaciones               | 5 cada 15 minutos  | Destinatario  |
| Invitaciones               | 20 cada 15 minutos | Persona       |
| Cambios de los avisos      | 10 por minuto      | Persona       |
| Avisos                     | 30 por minuto      | Equipo y cola |

Una red es una dirección IPv4 o los primeros 64 bits de una IPv6, porque quien tiene una IPv6 puede elegir los demás. Las invitaciones usan otro contador para que invitar a alguien no le impida entrar. El permiso para invitar se comprueba antes de contar.

Devolver el mismo mensaje de acceso por correo para cuentas existentes y desconocidas. Los contadores viven en la tabla `rate_limit` de D1, con un HMAC en lugar de la IP, el correo o la conexión. La tabla no tiene índice de vencimiento, porque cada petición tendría que actualizarlo. La recorre la limpieza diaria.

[Registrar](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) solo operación, resultado público, duración, cantidad de filas e ID de petición generado. Revisar también la telemetría del proveedor y errores del Worker. Excluir cuerpos, cabeceras, URLs con parámetros, emails, referencias, repositorios, tokens y excepciones crudas. La cola nunca acepta código, parches, secretos de Git, comentarios, trazas ni logs de CI. Indicar al equipo que los nombres de rama y repositorio son visibles para sus miembros.

Un filtro de correo que abre los enlaces puede gastar el de acceso, que sirve una sola vez. Si pasa, la persona ve que el enlace venció y puede pedir otro. Evitarlo requeriría una página con un botón entre el correo y la sesión.

## Aceptación

- **S1.** Usar dos equipos con los mismos IDs. Revocar entre lectura y escritura. Confirmar que no se modifican filas ni se entrega un recibo previo.
- **S2.** Probar retorno ajeno, host engañoso, origen extraño y petición sin `Origin` de un cliente legítimo. Confirmar que la sesión web sola no sirve para MCP.
- **S3.** Rechazar URLs con credenciales, rutas ambiguas, entradas fuera de esquema y nombres peligrosos. Mostrar nombres de cliente maliciosos como texto.
- **S4.** Probar los límites exactos y un cuerpo fragmentado excesivo. Buscar valores señuelo de secretos y correos en respuestas de error, logs y tablas de cola. No deben aparecer.
- **S5.** Rechazar como aviso una IP en cualquier notación, otro protocolo o puerto, credenciales, `localhost` y el propio Land. Una redirección cuenta como rechazo.
