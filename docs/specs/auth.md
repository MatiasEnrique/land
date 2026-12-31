# Acceso y OAuth

[Plan](../implementation.md) · [Equipos](teams.md) · [Seguridad](security.md) · [MCP](mcp.md)

**Objetivo.** Una persona se identifica por email en la web y conecta un cliente MCP a uno de sus equipos. Cualquier miembro vigente puede operar el integrador. Land no tiene rol, permiso ni alta especial para integradores. El equipo decide quién ejecuta el proceso y quién tiene credenciales para Git.

## Entradas al Worker

| Entrada | Identidad y contrato                                                                                                                                                                                        |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web     | Sesión de Better Auth en cookie del mismo origen. Usar su cliente para [enlace de acceso](https://better-auth.com/docs/plugins/magic-link), sesión, cierre e invitaciones.                                  |
| MCP     | `Authorization: Bearer …` para el recurso canónico `{LAND_ORIGIN}/mcp`. El SDK gestiona Streamable HTTP. La cookie web no habilita herramientas.                                                            |
| Público | `GET /health`, estáticos, descubrimiento OAuth y los pasos públicos de acceso y registro. En v1 proteger `/mcp` completo, incluido `land_status`. El diagnóstico sin OAuth es el estado del código inicial. |

Usar `auth/better-auth.ts` para el proveedor, las organizaciones y el correo. Configurar el [plugin MCP de Better Auth](https://better-auth.com/docs/plugins/mcp) una vez, sin otro proveedor OAuth superpuesto. Base del proveedor en `/api/auth`. Registrar los endpoints de descubrimiento que correspondan al issuer real, también cuando tenga ruta. Publicar metadata del recurso en `/.well-known/oauth-protected-resource/mcp` y referenciarla en el desafío HTTP. Comprobar la [secuencia de descubrimiento MCP](https://modelcontextprotocol.io/specification/latest/basic/authorization) desde una instalación limpia.

## De la conexión al actor

1. Sin token, devolver `401` y `WWW-Authenticate: Bearer` con `resource_metadata`. El cliente descubre el servidor, se registra y abre el navegador. Usar autorización por código con PKCE S256, estado vinculado a la solicitud y recurso explícito. Un único acceso a la cola para miembros, sin scopes separados de escritura o integración.
2. Si falta sesión, iniciar sesión por email. Continuar la solicitud pendiente del lado servidor. Con cero equipos ofrecer crear uno o aceptar una invitación, con uno mostrarlo y con varios exigir selección. Mostrar cliente y equipo antes de consentir. Cancelar termina el flujo sin otorgar acceso.
3. Volver a comprobar la membresía, usar [consentimiento por referencia](https://better-auth.com/docs/plugins/oauth-provider/sign-in-flow) y fallar si falta el equipo. La elección pertenece a esta autorización, incluso con dos pestañas abiertas. Cambiar el equipo activo en la web no puede redirigir un token ni su renovación a otro equipo.
4. Resolver en `auth/actor.ts` un `Actor { userId, teamId, membershipId, grantId }` por petición. `grantId` identifica una conexión de usuario y cliente, es estable al refrescar y distinto al reconectar. Dos instalaciones del mismo cliente pueden compartir `client_id`. Usar una referencia de autorización persistente del proveedor o una asociación propia si el proveedor no distingue conexiones. No usar el token, el email o el ID público de aplicación como titular de una reserva.
5. Comprobar autenticidad, expiración, emisor, recurso, autorización vigente y membresía original. Las [bajas de consentimiento](https://better-auth.com/docs/plugins/oauth-provider/clients) por sí solas no revocan tokens ya emitidos. Retirar al miembro invalida sus conexiones aunque lo inviten otra vez. Al cerrar sesión web, borrar la sesión de navegador. Desconectar un cliente revoca solo esa autorización y sus renovaciones.

## Matriz de compatibilidad obligatoria

Primera opción de implementación para los tres clientes locales, registro dinámico OAuth de clientes públicos (DCR) con PKCE. En la versión elegida de Better Auth, verificar las opciones [`allowDynamicClientRegistration` y `allowUnauthenticatedClientRegistration`](https://better-auth.com/docs/plugins/oauth-provider/clients) y limitar el registro según [seguridad](security.md). Una instalación de cliente debe poder empezar con la URL del MCP. No anunciar CIMD ni descargar metadatos desde URLs arbitrarias en esta versión. DCR es una decisión de compatibilidad que debe probarse con las versiones elegidas.

| Cliente                                                           | Inicio de la prueba con un origen HTTPS de ensayo                                                                                                                                            |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Claude Code](https://code.claude.com/docs/en/mcp)                | `claude mcp add --transport http land https://land.example/mcp` y `claude mcp login land` o el flujo interactivo de `/mcp`.                                                                  |
| [Codex CLI](https://developers.openai.com/codex/mcp/)             | `codex mcp add land --url https://land.example/mcp` y `codex mcp login land`. Probar la URL de retorno real, incluido el identificador de callback si el cliente lo añade.                   |
| [Antigravity](https://antigravity.google/docs/build-mcp-servers/) | Agregar un servidor remoto `land` con `serverUrl` igual a `https://land.example/mcp` y conectar. Para la aplicación local registrar exactamente `https://antigravity.google/oauth-callback`. |

Usar las versiones estables que se ensayen y registrar versión, transporte, registro, revisión MCP negociada y resultado. El SDK de pruebas sirve para automatizar el flujo. La compatibilidad de cada producto queda pendiente hasta probar su cliente real. Si una versión depende de otro modo de registro, documentar el fallo antes de cambiar la estrategia. El requisito es conectar los tres.

## Aceptación

- **A1.** En Worker y D1 local, desde `401` hasta `tools/list`, probar cancelar, código consumido dos veces, PKCE incorrecto, retorno ajeno, token expirado y recurso de otro servidor. Para los casos inválidos no ejecutar SQL de cola.
- **A2.** Autorizar A y B desde pestañas distintas. Un token de A mantiene A al cambiar de equipo y refrescar. Un miembro sin rol administrativo reserva y publica.
- **A3.** Dos conexiones del mismo usuario tienen reservas distintas. Refrescar mantiene la titularidad. Revocar una conexión o reincorporar a un miembro no reactiva permisos viejos.
- **A4.** En cada cliente real, conectar, listar herramientas, ejecutar `submit` y `status` con datos de ensayo, reconectar tras renovación y comprobar denegación tras revocar. Guardar resultados sin tokens ni emails reales.
