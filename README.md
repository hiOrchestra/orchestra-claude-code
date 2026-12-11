# Orchestra para Claude Code

Hace que lo que programas con Claude Code quede en Orchestra, sin tener que acordarte:

- **Antes de hacer un commit, Claude toma la tarea** en la que trabaja (`trabajo_focus`), o la crea (`trabajo_create` con `focus: true`). En un proyecto ligado a Orchestra, sin tarea el commit no se hace y Claude sabe por qué.
- **Cada commit va a su tarea.** Justo después del commit, Claude recibe la llamada exacta para enlazarlo (`trabajo_commit`).
- **Lo pendiente se le dice solo a Claude, no a ti**: commits sin enlazar (también los de sus subagentes) o una tarea con cambios reales desde su última puesta al día. Claude lo recibe en su contexto, una vez, al usar su siguiente herramienta o con tu siguiente mensaje, y hace `trabajo_commit` / `trabajo_update` (`now` / `next`) o la cierra. Si al terminar aún queda algo, como red de seguridad verás como mucho una línea corta («Stop hook says: Orchestra: WB-4 needs its update and 3 commits linked.»), una sola vez, nunca en bucle.
- **Solo cuentan los cambios reales**: editar archivos, un commit, o un comando que de verdad cambia el repositorio (se compara el estado de git antes y después). Leer, buscar, `git log` o unas pruebas que no tocan archivos del repo no cuentan; fuera de un repositorio, nada cuenta. Tomar una tarea y no cambiar nada nunca para a Claude.

**Solo actúa en los proyectos ligados a Orchestra.** Un repositorio pasa a serlo cuando Claude toma en él una tarea de Orchestra (o enlaza un commit hecho allí), y lo recuerda para las siguientes sesiones. En cualquier otro proyecto nunca te bloquea: como mucho, tras el primer commit de la sesión, Claude recibe una línea («este repositorio no está ligado a ninguna tarea de Orchestra; si es trabajo de la empresa, toma su tarea; si no, nada que hacer») y no vuelve a mencionarlo. Fuera de git no hace nada. Si un repositorio no es de Orchestra aunque alguna vez se tomara una tarea en él, ponlo en `notOrchestra` (abajo).

Funciona con varias tareas a la vez y con subagentes: cada tarea queda ligada a la carpeta y la rama donde se tomó (un worktree, por ejemplo). Lo que cambia un subagente en otro repositorio no deja pendiente la tarea de la conversación principal (sus commits sí van a su tarea). Si un commit no sabe a qué tarea va, se puede decir en el mensaje con una línea `Orchestra-Task: WB-4`.

**Versiones.** Al empezar cada sesión Claude ve «Orchestra add-on vX.Y.Z active»: así sabe que está instalado. Si Orchestra se actualiza durante la sesión, Claude te pedirá reconectarlo (`/mcp`); si hay una versión nueva de este complemento, te ofrecerá actualizarlo y solo lo hará si dices que sí.

No guarda contraseñas ni llama a Orchestra: solo mira las llamadas que Claude ya hace a Orchestra por su conexión (MCP).

## Instalar

Necesitas Claude Code conectado a Orchestra (el MCP de tu empresa). Después, en una terminal:

```
claude plugin marketplace add hiOrchestra/orchestra-claude-code
claude plugin install orchestra@orchestra
```

(o, dentro de Claude Code, `/plugin marketplace add hiOrchestra/orchestra-claude-code` y `/plugin install orchestra@orchestra`). Reinicia Claude Code. Si tu máquina no tiene una clave SSH de GitHub, pon antes `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1` en el entorno.

Para quitarlo: `claude plugin uninstall orchestra@orchestra`.

## Actualizar

Las actualizaciones automáticas de un catálogo que no es de Anthropic vienen **apagadas**, y el catálogo no puede encenderlas por ti. Para encenderlas, una vez: en Claude Code, `/plugin` → **Marketplaces** → `orchestra` → activa la actualización automática (en una empresa, un administrador puede ponerlo para todos con `"autoUpdate": true` en la entrada `orchestra` de `extraKnownMarketplaces` de la configuración gestionada).

A mano, cuando quieras:

```
claude plugin marketplace update orchestra
claude plugin update orchestra@orchestra
```

y reinicia Claude Code.

## Opciones (`config.json`)

En la carpeta de datos del plugin (la que Claude Code le da en `CLAUDE_PLUGIN_DATA`, bajo `~/.claude/plugins/data/`) puedes crear `config.json`:

```json
{ "notOrchestra": ["/ruta/a/un/repo", "github.com/mi-usuario/mi-proyecto"], "alwaysOn": false }
```

- `notOrchestra`: repositorios (por carpeta o por su remoto) en los que el complemento no hace nada, nunca.
- `alwaysOn`: `true` trata todo repositorio como de Orchestra (menos los de `notOrchestra`). También con `ORCHESTRA_ALWAYS_ON=1` en el entorno.

Los repositorios ligados a Orchestra se guardan en `repos.json`, en la misma carpeta; puedes borrar una entrada de su lista `orchestra`.

## Diagnóstico

Con `ORCHESTRA_HOOK_DEBUG=1` en el entorno (o `"debug": true` en `config.json`), cada evento deja una línea en `sessions/<sesión>/log.jsonl` dentro de la carpeta de datos: el evento, la herramienta, el subagente y lo que decidió. Nunca el contenido de las herramientas.

## Pruebas

```
node --test test/hooks.test.js
```
