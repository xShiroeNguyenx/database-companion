# Writing a plugin

A plugin is a single JSON file. It can add SQL snippets, context-menu commands
and column formatters. **It contains no executable code** — there is no
scripting hook, so installing a plugin can never run anything on your machine.

## Where they live

Settings → **Plugins** → *Open folder*, or:

| OS      | Path                                                                     |
| ------- | ------------------------------------------------------------------------ |
| Windows | `%APPDATA%\com.nguyenkhanh.databasecompanion\plugins\`                   |
| macOS   | `~/Library/Application Support/com.nguyenkhanh.databasecompanion/plugins/` |
| Linux   | `~/.config/com.nguyenkhanh.databasecompanion/plugins/`                    |

Either `plugins/<id>.json` or `plugins/<id>/plugin.json` is picked up. Hit
*Reload* after editing (or restart the app).

Settings → Plugins → **Add example plugin** writes a working manifest that uses
every field below.

## Manifest

```jsonc
{
  "id": "my-tools",              // required; [A-Za-z0-9._-], also the filename
  "name": "My tools",            // shown in menus and Settings
  "version": "1.0.0",
  "description": "Handy queries for our schema",
  "author": "you",

  // Engines this plugin applies to. Omit or leave empty for all.
  // "mysql" | "mariadb" | "postgres" | "sqlite" | "mongodb" | "redis"
  "engines": ["mysql", "mariadb"],

  // Appear in the query editor's Snippets menu.
  "snippets": [
    { "name": "Row count", "sql": "SELECT COUNT(*) FROM {{fqtn}};" }
  ],

  // Appear in the schema-tree context menus. Selecting one opens a query tab
  // with the SQL filled in — it is never executed for you.
  "commands": [
    {
      "id": "top100",
      "label": "Top 100 rows",
      "scope": "table",          // "table" | "namespace" | "connection"
      "sql": "SELECT * FROM {{fqtn}} LIMIT 100;",
      "engines": []              // optional per-command narrowing
    }
  ],

  // Change how matching columns are displayed in result grids.
  "formatters": [
    { "column": "_at$|^created", "kind": "epoch_ms" },
    { "column": "size|bytes",    "kind": "bytes" }
  ]
}
```

### Placeholders

Available in `snippets[].sql` and `commands[].sql`:

| Placeholder    | Expands to                                                        |
| -------------- | ----------------------------------------------------------------- |
| `{{table}}`    | the table name, unquoted                                          |
| `{{qtable}}`   | the table name, quoted for the engine (`` `t` `` / `"t"`)          |
| `{{fqtn}}`     | fully-qualified quoted name (`` `db`.`t` `` / `"schema"."t"`)      |
| `{{db}}`       | current database (MySQL/MariaDB)                                  |
| `{{schema}}`   | current schema (PostgreSQL)                                       |

Placeholders that don't apply to the clicked object expand to an empty string,
so prefer `{{fqtn}}` for anything that must be valid on its own.

### Formatter kinds

`column` is a regular expression matched **case-insensitively** against the
column name; the first matching rule wins.

| `kind`        | Effect                                              |
| ------------- | --------------------------------------------------- |
| `epoch_ms`    | integer ms since epoch → `2026-08-30 14:05:09`      |
| `epoch_s`     | integer seconds since epoch → same                  |
| `duration_ms` | `1500` → `1.50 s`, `95000` → `1m 35s`               |
| `bytes`       | `1572864` → `1.50 MB`                               |
| `bool`        | `0` / `1` → `false` / `true`                        |
| `json`        | re-serialises a JSON string compactly               |
| `upper`       | uppercase                                           |
| `lower`       | lowercase                                           |

Formatting is **display only** — copy, export and row editing all still use the
value the engine returned.

## Troubleshooting

A manifest that fails to parse still shows up in Settings → Plugins, with the
error in place of its description. Common causes: a duplicate `id`, an unknown
`scope`, or a command with an empty `sql`.
