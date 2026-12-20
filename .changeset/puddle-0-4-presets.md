---
"@protorip/registry-server": minor
---

Upgraded `@puddledb/puddle` to `^0.4.0` and added `DB_CONSISTENCY` presets (`cached-reads`, `strong`, `single-writer`, and `read-only`) along with `HEALTHCHECK_DB` / `checkDatabaseHealth` to control whether `/healthz` runs `SELECT 1` against the database.
