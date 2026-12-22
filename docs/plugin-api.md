# Plugin API

Plugins are ordinary JavaScript modules that observe and extend a pipeline run through a fixed set of hooks.
The core engine has no plugin-specific behavior and does not depend on any particular service or integration.

## Hook contract

A plugin is an object with a unique `name` and a `hooks` object whose keys come from `HOOK_NAMES`:

```js
export const name = 'my-plugin';

export function setup(options, { logger } = {}) {
  logger?.info?.('[my-plugin] setup', options);
}

export const hooks = {
  beforeRun(ctx) {},
  afterDriverInit(ctx) {},
  beforeStep(ctx) {},
  afterStep(ctx) {},
  onError(ctx) {},
  afterRun(ctx) {},
};
```

`setup(options, { logger })` is called once after loading. `options` is the entry for this plugin in
the `--plugin-config` map (default `{}`). It can optionally return a promise.

| Hook | Timing | Default error policy |
| --- | --- | --- |
| `beforeRun` | after `assertPlanIntegrity(plan)`, before driver/probe | fail-closed |
| `afterDriverInit` | after driver `init()`, each driver creation path | fail-closed |
| `beforeStep` | before each step, including `open` and `capture` | fail-closed |
| `afterStep` | after step action (and AI review), including `open` and `capture` | fail-closed |
| `onError` | in the outer catch, before the failure result is built | fail-open |
| `afterRun` | once after `finalUrl` is read and the result is finalized, before driver close | fail-open |

A plugin may set `failOpen: true` to downgrade its own hook errors to warnings (recorded in `result.pluginErrors`).
Plugin errors never inherit the pipeline's `fail_open` flag, which only controls AI review.

## Context

Every hook receives one frozen `ctx` snapshot:

| Field | Description |
| --- | --- |
| `plan` | compiled plan with `checksum` |
| `backend` | active backend (`playwright`, `opencli`, or `null` before selection) |
| `options` | read-only public run options (driver instances and credentials removed) |
| `logger` | run logger |
| `driver` | active driver instance (duck-typed; `null` before creation) |
| `page` | `driver?.page ?? null` (`null` for opencli / fake drivers) |
| `context` | `driver?.context ?? null` |
| `step` | resolved current step (`beforeStep`/`afterStep`), otherwise `null` |
| `event` | event just appended for the step (`afterStep`), otherwise `null` |
| `vars` | snapshot of input parameters (from `params`, available starting at `beforeRun`) and captured variables |
| `events` | snapshot of the event list accumulated so far |
| `result` | finalized result (`afterRun`), otherwise `null` |
| `error` | original thrown error (`onError`), otherwise `null` |
| `pluginState` | shared mutable object for this run, never frozen |

`plan`, `step`, `event`, `vars`, `events`, `result`, and `options` are read-only; attempting to mutate
them throws and is treated as a plugin error. Use `ctx.pluginState` to share data between hooks or plugins.
Hooks must not mutate the driver's page state or execute arbitrary navigation.

## Loading

```bash
node src/cli.js run examples/login.yaml --plugin ./my-plugin.mjs --plugin @scope/my-plugin
node src/cli.js run examples/login.yaml --plugin ./my-plugin.mjs --plugin-config '{"my-plugin":{"enabled":true}}'
node src/cli.js run examples/login.yaml --plugin-config ./plugin-config.json
```

- `--plugin` may be repeated; `PIPELINE_PLUGINS` accepts a comma-separated list. Duplicate specs are loaded once.
- Specs starting with `.`, `/`, or `file://` are loaded as file URLs relative to the current working directory.
- Bare package names are resolved from `<cwd>/package.json` so that `node_modules` in the project root is found,
  falling back to a plain `import(spec)`.
- `--plugin-config` / `PIPELINE_PLUGIN_CONFIG` accepts either a JSON string or a path to a JSON file
  containing `{ "<plugin.name>": { ... } }`.

A module may default-export a single plugin object, an array of plugins, or use a named `plugin` export.
Each plugin's `name` must be a unique non-empty string and every `hooks` key must be in `HOOK_NAMES`.

Programmatic usage:

```js
import { loadPlugins, invokeHooks, HOOK_NAMES, PluginError } from './src/index.js';

const plugins = await loadPlugins(['./my-plugin.mjs'], {
  baseDir: process.cwd(),
  pluginConfig: { 'my-plugin': { enabled: true } },
  logger: console,
});
const errors = await invokeHooks(plugins, 'beforeRun', ctx, { failOpen: false, logger: console });
```

`importImpl` can be injected into `loadPlugins` for unit tests.

## Bundled plugins

| Spec | Hook | Description |
| --- | --- | --- |
| `./src/plugins/screenshot-webhook.js` | `beforeStep` | Captures a JPEG of the playwright page before each step and pushes it to a WeCom group robot |

The screenshot plugin is fail-open by default (warnings only on stderr, `--json` stdout stays clean)
and supports `strict` / `failOpen: false` for fail-closed behavior (`PluginError`, exit code `40`).
Credentials come only from plugin options / an external config file / environment variables; all
captions and warnings are redacted. See [docs/webhook-notifications.md](webhook-notifications.md)
for the full configuration table, message formats, and retry policy.

## Errors and exit code

Failures while loading, calling `setup`, or running a fail-closed hook raise `PluginError` with exit code `40`.
`PluginError.details` contains only sanitized `{ plugin, hook, cause }` — no stack traces, cookies, tokens,
or other credential material. Error records are added to `result.pluginErrors` as
`[{ plugin, hook, message }]`; `onError` and `afterRun` failures are always fail-open and never overwrite
the original result.
