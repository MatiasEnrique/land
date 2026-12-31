# Acceso y OAuth

[Plan](../implementation.md) · [Equipos](teams.md) · [Seguridad](security.md) · [MCP](mcp.md)

**Objetivo.** Una persona se identifica por email en la web y conecta un cliente MCP a uno de sus equipos. Cualquier miembro vigente puede operar el integrador. Land no tiene rol, permiso ni alta especial para integradores. El equipo decide quién ejecuta el proceso y quién tiene credenciales para Git.

## Entradas al Worker

| Entrada | Identidad y contrato                                                                                                                                                       |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web     | Sesión de Better Auth en cookie del mismo origen. Usar su cliente para [enlace de acceso](https://better-auth.com/docs/plugins/magic-link), sesión, cierre e invitaciones. |
| MCP     | `Authorization: Bearer …` para el recurso canónico `{LAND_ORIGIN}/mcp`. El SDK gestiona Streamable HTTP. La cookie web no habilita herramientas.                           |
| Público | `GET /health`, estáticos, descubrimiento OAuth y los pasos públicos de acceso y registro. `/mcp` está protegido completo, incluido `land_status`.                          |

Usar `auth/better-auth.ts` para el proveedor y las organizaciones, y `auth/mail.ts` para el correo. Configurar el [plugin MCP de Better Auth](https://better-auth.com/docs/plugins/mcp) una vez, sin otro proveedor OAuth superpuesto. Base del proveedor en `/api/auth`. Registrar los endpoints de descubrimiento que correspondan al issuer real, también cuando tenga ruta. Publicar metadata del recurso en `/.well-known/oauth-protected-resource/mcp` y referenciarla en el desafío HTTP. Comprobar la [secuencia de descubrimiento MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization) desde una instalación limpia.

## De la conexión al actor

1. Sin token, devolver `401` y `WWW-Authenticate: Bearer` con `resource_metadata`. El cliente descubre el servidor, se registra y abre el navegador. Usar autorización por código con PKCE S256, estado vinculado a la solicitud y recurso explícito. Un único acceso a la cola para miembros, sin scopes separados de escritura o integración.
2. Si falta sesión, iniciar sesión por email. Continuar la solicitud pendiente del lado servidor. Con cero equipos ofrecer crear uno o aceptar una invitación, con uno mostrarlo y con varios exigir selección. Mostrar cliente y equipo antes de consentir. Cancelar termina el flujo sin otorgar acceso.
3. Volver a comprobar la membresía, usar [consentimiento por referencia](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow) y fallar si falta el equipo. La elección pertenece a esta autorización, incluso con dos pestañas abiertas. Cambiar el equipo activo en la web no puede redirigir un token ni su renovación a otro equipo.
4. Resolver en `auth/actor.ts` un `Actor { userId, teamId, membershipId, grantId }` por petición. `grantId` identifica una conexión de usuario y cliente, es estable al refrescar y distinto al reconectar. Dos instalaciones del mismo cliente pueden compartir `client_id`. Usar una referencia de autorización persistente del proveedor o una asociación propia si el proveedor no distingue conexiones. No usar el token, el email o el ID público de aplicación como titular de una reserva.
5. Comprobar autenticidad, expiración, emisor, recurso, autorización vigente y membresía original. Las [bajas de consentimiento](https://better-auth.com/docs/plugins/oauth-provider/clients) por sí solas no revocan tokens ya emitidos. Retirar al miembro invalida sus conexiones aunque lo inviten otra vez. Al cerrar sesión web, borrar la sesión de navegador. Desconectar un cliente revoca solo esa autorización y sus renovaciones.

### Cómo está implementado

- **Conexión.** Better Auth no distingue dos autorizaciones del mismo usuario y cliente. Land agrega una fila `connection` por autorización, con usuario, equipo, membresía original y cliente. Su ID viaja como referencia del consentimiento y como `grant_id` firmado en el token de acceso. Ese ID es el `grantId` del actor.
- **Elección de equipo.** El proveedor se crea por petición. Toda autorización se detiene en `/connect` y solo continúa en la petición que la acepta, con la conexión recién creada como parámetro. Así, un consentimiento anterior no responde por otra pestaña ni por otro equipo.
- **Vigencia.** Cada petición a `/mcp` comprueba la conexión y la membresía en D1 antes de crear el servidor MCP, y cada escritura vuelve a comprobarlas en su SQL. Emitir o renovar un token también lo exige. El token de acceso dura una hora y el de renovación 30 días.
- **Claves de firma.** Cada instancia guarda en memoria durante un minuto las claves públicas que verifican los tokens, y vuelve a leerlas si un token nombra otra. Una clave borrada puede servir hasta ese momento. La conexión y la membresía se leen en cada petición, así que una baja se aplica en la siguiente.
- **Fin de una conexión.** Una conexión termina en la misma transacción en que el proveedor revoca o borra su token de renovación. Lo hacen dos triggers de la migración de identidad. Cubren la revocación desde el cliente, el segundo uso de un código, el uso de un token de renovación viejo, su vencimiento y una renovación que el proveedor dejó a medias. El token de acceso deja de servir en la petición siguiente y la conexión sale de la lista.
- **Renovación repetida.** El proveedor rota el token de renovación. Un cliente que no recibió la respuesta puede repetir el pedido durante 30 segundos. Pasado ese plazo, usar un token ya rotado se trata como un robo. El proveedor borra todas las renovaciones de ese usuario y cliente, terminan todas esas conexiones y hay que volver a conectar.
- **Parámetros del cliente.** De una solicitud de autorización se conservan solo los que Land usa. `prompt`, `max_age` y los demás se ignoran, porque algunos clientes los envían y obligarían a entrar por correo otra vez.
- **Cambio de sesión.** Aceptar exige `user_id`, la persona que mostró la página. Si otra pestaña cambió la sesión, la respuesta es `409` con `session_changed` y no se crea la conexión.
- **Fallas del navegador.** Un error del proveedor lleva a `/connect?error=<código>`. Una autorización que venció mientras la persona entraba por correo lleva a `/connect?error=authorization_expired`. La página muestra un único mensaje y no imprime el código.

Rutas propias de Land, además de las permitidas del proveedor en `/api/auth`:

| Ruta                             | Uso                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /api/authorization`         | Nombre del cliente y retorno de una autorización pendiente, a partir de su consulta firmada.      |
| `POST /api/authorization`        | Aceptar para un equipo o cancelar. Devuelve la URL de retorno al cliente.                         |
| `GET /api/authorization/{id}`    | Retomar, desde el enlace de acceso, una autorización guardada durante 15 minutos.                 |
| `GET /api/invitations/{id}`      | Cambiar el enlace del correo por una cookie `HttpOnly` y volver a `/invite`, sin el ID en la URL. |
| `GET /api/invitation`            | Invitación abierta en este navegador, solo para su destinatario.                                  |
| `GET`, `DELETE /api/connections` | [Conexiones propias](web.md).                                                                     |

## Matriz de compatibilidad obligatoria

Primera opción de implementación para los tres clientes locales, registro dinámico OAuth de clientes públicos (DCR) con PKCE. En la versión elegida de Better Auth, verificar las opciones [`allowDynamicClientRegistration` y `allowUnauthenticatedClientRegistration`](https://better-auth.com/docs/plugins/oauth-provider/clients) y limitar el registro según [seguridad](security.md). Una instalación de cliente debe poder empezar con la URL del MCP. No anunciar CIMD ni descargar metadatos desde URLs arbitrarias en esta versión. DCR es una decisión de compatibilidad que debe probarse con las versiones elegidas.

| Cliente                                                           | Inicio de la prueba con un origen HTTPS de ensayo                                                                                                                                            |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Claude Code](https://code.claude.com/docs/en/mcp)                | `claude mcp add --transport http land https://land.example/mcp` y `claude mcp login land` o el flujo interactivo de `/mcp`.                                                                  |
| [Codex CLI](https://developers.openai.com/codex/mcp/)             | `codex mcp add land --url https://land.example/mcp` y `codex mcp login land`. Probar la URL de retorno real, incluido el identificador de callback si el cliente lo añade.                   |
| [Antigravity](https://antigravity.google/docs/build-mcp-servers/) | Agregar un servidor remoto `land` con `serverUrl` igual a `https://land.example/mcp` y conectar. Para la aplicación local registrar exactamente `https://antigravity.google/oauth-callback`. |

Usar las versiones estables que se ensayen y registrar versión, transporte, registro, revisión MCP negociada y resultado. El SDK de pruebas sirve para automatizar el flujo. La compatibilidad de cada producto queda pendiente hasta probar su cliente real. Si una versión depende de otro modo de registro, documentar el fallo antes de cambiar la estrategia. El requisito es conectar los tres.

### Resultados

Ensayo del 31 de diciembre de 2026 contra `https://land.ciber.ar`, con el consentimiento aprobado en Chromium. Claude Code y Codex CLI usaron una carpeta de configuración vacía. Antigravity usó una instalación existente. A4 pasa en los tres.

| Comprobación                      | Claude Code 2.1.358                                    | Codex CLI 0.180.0                                      | Antigravity CLI 1.6.7                                                    |
| --------------------------------- | ------------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------------------------------ |
| Registro dinámico y retorno       | Sí, `http://localhost:<puerto>/callback`               | Sí, `http://127.0.0.1:<puerto>/callback`               | Sí, `https://antigravity.google/oauth-callback`                          |
| Conectar y descubrir herramientas | Sí, `claude mcp login` y `claude mcp list`             | Sí, `codex mcp login` y su servidor de aplicación      | Sí, `Authenticate` en `/mcp`, pegando el código que muestra el navegador |
| `submit` y `status`               | Sí, desde una sesión con el token en la configuración  | Sí, con el cliente MCP de Codex, sin sesión del modelo | Sí, desde una sesión con esa conexión                                    |
| Renovar un token vencido          | Sí, con el vencimiento adelantado en su almacenamiento | Sí, con el mismo método                                | Sí, con el mismo método                                                  |
| Denegación después de desconectar | Sí, vuelve a pedir autenticación                       | Sí, queda sin sesión                                   | Sí, el servidor queda sin autorización                                   |

- `codex mcp add` ya inicia la autorización. `codex mcp login` sirve para repetirla.
- `agy mcp add land <url>` escribe `mcpServers.land.serverUrl`, el formato que muestra la web.
- Antigravity pide aceptar los términos de Google en su primer inicio, antes de poder conectar un servidor. En la misma pantalla, la casilla que cede los datos de uso viene marcada y se puede desmarcar.
- Se probó la terminal de Antigravity. Falta probar su aplicación de escritorio.

## Aceptación

- **A1.** En Worker y D1 local, desde `401` hasta `tools/list`, probar cancelar, código consumido dos veces, PKCE incorrecto, retorno ajeno, token expirado y recurso de otro servidor. Para los casos inválidos no ejecutar SQL de cola.
- **A2.** Autorizar A y B desde pestañas distintas. Un token de A mantiene A al cambiar de equipo y refrescar. Un miembro sin rol administrativo reserva y publica.
- **A3.** Dos conexiones del mismo usuario tienen reservas distintas. Refrescar mantiene la titularidad. Revocar una conexión o reincorporar a un miembro no reactiva permisos viejos.
- **A4.** En cada cliente real, conectar, listar herramientas, ejecutar `submit` y `status` con datos de ensayo, reconectar tras renovación y comprobar denegación tras revocar. Guardar resultados sin tokens ni emails reales.
