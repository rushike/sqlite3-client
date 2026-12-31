import { raw } from "./sqlite3.client.js";

const BRIDGE_FLAG = "__opfsBridgeRegistered__";

/**
 * Registers the browser-side listener for `vite-plugin-opfs-bridge.mjs`.
 * Reuses the app's existing SQLiteClient singleton so no extra OPFS worker
 * or file lock is created. No-op in production builds.
 *
 * @param {import('./sqlite3.client.js').SQLiteClient} sqlite3Client
 */
export function initOpfsDevBridge(sqlite3Client) {
  if (!import.meta.env?.DEV || !import.meta.hot) return;
  if (globalThis[BRIDGE_FLAG]) return;
  globalThis[BRIDGE_FLAG] = true;

  import.meta.hot.send("opfs-bridge:hello", {
    ts: Date.now(),
  });

  import.meta.hot.on("opfs-bridge:request", async (msg) => {
    const reqId = msg?.reqId;
    if (!reqId) return;

    try {
      if (msg.kind === "schema") {
        const targetTable =
          typeof msg.table === "string" && msg.table.trim()
            ? msg.table.trim()
            : null;

        const masterRows = targetTable
          ? await sqlite3Client.sql`
              SELECT name, sql
              FROM sqlite_master
              WHERE type = 'table' AND name = ${targetTable}
            `.all()
          : await sqlite3Client.sql`
              SELECT name, sql
              FROM sqlite_master
              WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
              ORDER BY name
            `.all();

        const tables = await Promise.all(
          (masterRows || []).map(async (row) => {
            const safeName = String(row.name).replace(/"/g, '""');
            let rowCount = 0;
            try {
              const countRes = await sqlite3Client.supersql`
                SELECT COUNT(*) AS cnt FROM ${raw(`"${safeName}"`)}
              `.all();
              rowCount = Number(countRes?.[0]?.cnt ?? 0);
            } catch {
              rowCount = -1;
            }
            const entry = { name: row.name, rowCount, ddl: row.sql };
            if (targetTable) {
              try {
                entry.columns = await sqlite3Client.supersql`
                  PRAGMA table_info(${raw(`"${safeName}"`)})
                `.all();
              } catch {
                entry.columns = [];
              }
            }
            return entry;
          })
        );

        import.meta.hot?.send("opfs-bridge:response", { reqId, tables });
        return;
      }

      if (msg.kind === "sql") {
        const limit = Number.isFinite(msg.limit) && msg.limit > 0 ? msg.limit : 50;
        const allRows = await sqlite3Client.supersql`${raw(msg.sql)}`.all();
        const rows = Array.isArray(allRows) ? allRows : [];
        const truncated = rows.length > limit;

        import.meta.hot?.send("opfs-bridge:response", {
          reqId,
          rows: truncated ? rows.slice(0, limit) : rows,
          truncated,
        });
      }
    } catch (err) {
      import.meta.hot?.send("opfs-bridge:response", {
        reqId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
