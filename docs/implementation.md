# Implementar Land

Empezá por [el flujo de producto](../LAND.md), [el mapa del código](../ARCHITECTURE.md) y [las convenciones](../AGENTS.md). Las especificaciones de esta carpeta describen el comportamiento de Land y sus casos de aceptación.

## Estado

**Todas las entregas están implementadas y publicadas en [land.ciber.ar](https://land.ciber.ar).** Todos los casos de aceptación pasan.

| Entrega                        | Estado                                                                                                                                                                  |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 · Probar OAuth               | A1–A4, S2 y P2 pasan. [Claude Code, Codex CLI y Antigravity](specs/auth.md) se conectaron a producción con sus clientes reales.                                         |
| 1 · Identidad y equipo         | T1–T5 y S1 pasan contra los endpoints del Worker.                                                                                                                       |
| 2 · Primer envío a la cola     | D1, D2, Q2, M3, M4 y S3 pasan con D1 local.                                                                                                                             |
| 3 · Reserva y corrección       | Q1 y Q3 pasan con D1 local.                                                                                                                                             |
| 4 · Publicación y recuperación | D3, D4, Q4–Q6, M1 y M2 pasan. La [prueba del integrador](../apps/worker/test/integrator.test.ts) usa un remoto Git temporal.                                            |
| Web · Pantallas de cuenta      | W1–W5 pasan contra el Worker local en Chromium, a 360 y 1280 píxeles. Las páginas publicadas cargan sin errores. Falta probar otros navegadores y lectores de pantalla. |
| Aviso y controles fallidos     | Q7, T5, S5 y W5 pasan con D1 local y Chromium.                                                                                                                          |
| Cola de revisión               | Q8, T6 y W6 pasan con D1 local, el modelo y Chromium.                                                                                                                   |
| 5 · Instalación de ensayo      | S4 y [P1–P4](specs/deployment.md) pasan. El correo, el acceso, la cola y la revocación se probaron en producción.                                                       |

## Qué está decidido

- Un Worker, Astro estático y D1 con Kysely. Una organización de Better Auth por equipo, invitaciones por Resend y un endpoint MCP por instalación. OAuth asocia cada conexión a un equipo.
- Cualquier miembro vigente puede integrar. Cada equipo opera y reinicia su integrador, administra Git y decide sus controles de calidad. Land confía en el resultado informado. No almacena código ni credenciales de Git, no registra repositorios y no necesita acceso a GitHub.
- El equipo elige de quién se revisan los cambios. Esos intentos esperan en otra cola hasta que los aprueba la administración. Land no guarda el informe de la revisión.
- Un envío fija el SHA. Repetir la misma versión en un equipo, repositorio y destino conserva la implementación y su autor. Solo una corrección de conflicto hereda identidad y prioridad. Cancelar y volver a encolar inicia trabajo nuevo.
- Se recomienda un integrador con hasta tres implementaciones simultáneas. El equipo decide la concurrencia. El límite por publicación acota el tamaño de una solicitud, independientemente del número de integradores.

## Contratos y pruebas

Cada documento termina con casos de aceptación. Si cambia una regla, actualizá su contrato y las pruebas que dependen de ella en la misma entrega.

| Especificación                      | Pregunta que resuelve                                                    | Casos |
| ----------------------------------- | ------------------------------------------------------------------------ | ----- |
| [Acceso y OAuth](specs/auth.md)     | ¿Cómo se conecta y se revoca cada cliente?                               | A1–A4 |
| [Equipos](specs/teams.md)           | ¿Quién administra miembros y preferencias?                               | T1–T6 |
| [Almacenamiento](specs/database.md) | ¿Qué se guarda y cómo se evita una escritura parcial?                    | D1–D4 |
| [MCP](specs/mcp.md)                 | ¿Qué recibe y devuelve cada una de las once herramientas?                | M1–M4 |
| [Cola](specs/queue.md)              | ¿Qué cambia de estado, quién puede cambiarlo y cómo se recupera un push? | Q1–Q8 |
| [Seguridad](specs/security.md)      | ¿Qué se valida, se limita y se excluye de los registros?                 | S1–S5 |
| [Web](specs/web.md)                 | ¿Qué ve el usuario desde la invitación hasta el consentimiento?          | W1–W6 |
| [Despliegue](specs/deployment.md)   | ¿Cómo se instala, prueba, actualiza y recupera una instancia?            | P1–P4 |

## Parámetros

Mantener cada valor en el módulo responsable y documentar cualquier cambio. No hace falta una pantalla de administración para estos límites.

| Parámetro                               | Valor                                                        |
| --------------------------------------- | ------------------------------------------------------------ |
| Reserva y renovación sugerida           | 5 minutos de vigencia, renovar cada 2 minutos                |
| Reserva de una revisión                 | 1 hora                                                       |
| Intentos por publicación                | 1 a 100. Probar 1, 3, 100 y el rechazo de 101                |
| Tamaño de página                        | 25 por defecto, máximo 100                                   |
| Reenvío de una escritura                | 24 horas por conexión, operación y clave                     |
| Historial y deduplicación de integrados | 90 días desde el último cierre, sin purgar trabajos en curso |
| Invitación                              | 48 horas                                                     |
| Política de commits de un equipo nuevo  | `squash`, modificable a `preserve`                           |
| Tamaño y frecuencia de peticiones       | [Límites](specs/security.md)                                 |

Medir duración de preparación, coste de consultas, contención y vencimientos con varios clientes. Una publicación pendiente no vence por tiempo. Mantenerla hasta conocer el resultado del push.

## Orden de entrega

| Entrega                        | Depende de                                     | Resultado que se puede comprobar                                                                                                                                                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 · Probar OAuth               | Base actual                                    | Con D1 local y versiones fijadas, iniciar sesión, elegir un equipo y acceder a `land_status` protegido. Revocar y perder acceso. Probar el registro y retorno reales de Claude Code, Codex CLI y Antigravity. Documentar compatibilidad y esquema de identidad antes de fijar la integración. A1–A3 sobre el diagnóstico, S2 y P2. |
| 1 · Identidad y equipo         | 0                                              | Completar sesión, invitaciones, administración, revocación y política. Entregar el actor por conexión y las condiciones SQL de acceso vigentes. T1–T5, A1–A3, S1 y S2.                                                                                                                                                             |
| 2 · Primer envío a la cola     | 1                                              | Migraciones de cola y recibos. Conectar `submit`, `list`, `status` y `cancel`. Probar aislamiento, deduplicación, paginación, reenvíos y casos de entrada. D1, D2 para envíos, Q2, M3 para lecturas, M4 y S3.                                                                                                                      |
| 3 · Reserva y corrección       | 2                                              | Conectar `claim`, `renew`, `release` y `conflict`. Ensayar dos conexiones sobre un mismo intento, corrección y baja durante la operación. D2, Q1 y Q3.                                                                                                                                                                             |
| 4 · Publicación y recuperación | 3                                              | Conectar `begin_publish` y `finish_publish`. Ejecutar carreras con D1 local y un remoto de prueba. Simular un reinicio tras el push. D3, D4, Q4–Q6 y M1–M4 sobre todas las herramientas.                                                                                                                                           |
| Web · Pantallas de cuenta      | 0 para armar las pantallas, 1 para conectarlas | Integrar sesión, equipo, invitación, consentimiento y conexiones. W1–W5, T1–T5 y S3.                                                                                                                                                                                                                                               |
| 5 · Instalación de ensayo      | 4 y Web                                        | Ejercitar los tres clientes con la cola completa, verificar límites y revocación, ensayar actualización y recuperación. A4, S1–S5 y P1–P4. Registrar versiones y resultados.                                                                                                                                                       |

Land usa el registro dinámico de Better Auth. Los [resultados por cliente](specs/auth.md) indican qué se verificó. Si alguno exige otro flujo, conservar el requisito de los tres y documentar el ajuste de registro. Las pruebas automatizadas del SDK no sustituyen esa verificación.

## Reparto entre agentes

- **Identidad.** Un responsable mantiene `auth/`, las migraciones del proveedor y sus pruebas. Entrega `Actor { userId, teamId, membershipId, grantId }` y la condición de acceso reutilizable. El resto de la cola desconoce el SDK de identidad.
- **Persistencia.** Tras fijar el esquema del proveedor en 0, otra persona puede preparar las migraciones de la cola y las pruebas de D1 en paralelo con 1. Coordinar el orden de migraciones y un único editor de `db/schema.ts` por entrega.
- **Operaciones.** Con el esquema y los recibos fijados, separar lecturas, envíos y reservas por archivo y prueba. Acordar la condición de reserva antes de dividir renovación y publicación. Usar la misma representación de errores del [contrato MCP](specs/mcp.md).
- **Composición.** Asignar por entrega una sola persona a `index.ts`, `mcp.ts`, dependencias y configuración compartida. Registrar únicamente operaciones completas y probadas. Coordinar las pruebas transversales en `apps/worker/test/`.
- **Web.** Puede avanzar en paralelo con datos ficticios a partir de los contratos de equipos y conexiones. Completar con la API real antes de cerrar los casos W1–W5.

## Cuándo está lista una entrega

Ejecutar los casos asignados y `pnpm check` según [CONTRIBUTING](../CONTRIBUTING.md). Para cada operación probar el camino válido, los errores públicos y el aislamiento entre equipos. En escrituras sumar revocación, carrera y reenvío. Usar D1 local con migraciones reales. Si cambia la concurrencia, actualizar también el modelo y ejecutar `pnpm test:model`. Registrar qué se comprobó, qué sigue pendiente y cualquier cambio al contrato.

Land termina en el protocolo con el integrador del equipo. Un integrador alojado, los controles de CI de cada proyecto y la automatización de releases quedan fuera de estas entregas.
