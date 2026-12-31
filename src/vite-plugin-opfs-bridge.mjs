import { randomUUID } from "node:crypto";

const READ_ONLY_START = /^\s*(SELECT|WITH|EXPLAIN|PRAGMA)\b/i;
const WRITE_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|TRUNCATE|ATTACH|DETACH|VACUUM|REINDEX)\b/i;

/**
 * Validates that a SQL string is a single read-only statement.
 * Strips SQL comments before checking so comments cannot bypass the guard.
 */
function isSafeReadOnly(sql) {
  const cleaned = sql
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();

  if (!cleaned) {
    return { ok: false, reason: "Empty SQL query" };
  }

  const withoutTrailingSemi = cleaned.replace(/;+\s*$/, "");
  if (withoutTrailingSemi.includes(";")) {
    return { ok: false, reason: "Multiple statements are not allowed" };
  }

  if (
    !READ_ONLY_START.test(withoutTrailingSemi) ||
    WRITE_KEYWORDS.test(withoutTrailingSemi)
  ) {
    return {
      ok: false,
      reason:
        "Read-only mode: only SELECT, WITH, EXPLAIN, and PRAGMA queries are allowed",
    };
  }

  return { ok: true, sql: withoutTrailingSemi };
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data, null, 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

function isLocalAddress(remoteAddress = "") {
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::1" ||
    remoteAddress === "::ffff:127.0.0.1"
  );
}

/**
 * Vite dev plugin that bridges localhost HTTP requests (/__db/*) to an open
 * browser tab owning an OPFS SQLite database via Vite's built-in HMR WebSocket.
 *
 * Zero extra ports, zero extra processes, zero external dependencies.
 * Active only during `vite dev` / `astro dev` (`apply: "serve"`).
 *
 * @param {object} [options]
 * @param {number} [options.timeoutMs=8000] Timeout waiting for browser tab reply.
 * @param {number} [options.defaultLimit=50] Default row cap returned per query.
 * @param {number} [options.maxLimit=500] Hard maximum row cap.
 * @param {boolean} [options.allowWrite] Override read-only mode (or set OPFS_BRIDGE_ALLOW_WRITE=1).
 * @param {string} [options.pathPrefix="/__db"] URL prefix for bridge endpoints.
 */
export function opfsBridgePlugin(options = {}) {
  const timeoutMs = options.timeoutMs ?? 8000;
  const defaultLimit = options.defaultLimit ?? 50;
  const maxLimit = options.maxLimit ?? 500;
  const pathPrefix = (options.pathPrefix ?? "/__db").replace(/\/$/, "");
  const allowWrite =
    options.allowWrite ?? process.env.OPFS_BRIDGE_ALLOW_WRITE === "1";

  return {
    name: "opfs-dev-bridge",
    apply: "serve",
    configureServer(server) {
      /** @type {Map<string, { resolve: Function, reject: Function, timer: NodeJS.Timeout, startedAt: number }>} */
      const pending = new Map();
      let lastClientSeenAt = 0;

      server.ws.on("opfs-bridge:hello", () => {
        lastClientSeenAt = Date.now();
      });

      server.ws.on("opfs-bridge:response", (payload) => {
        lastClientSeenAt = Date.now();
        const entry = pending.get(payload?.reqId);
        // Ignore duplicate replies when multiple browser tabs are open
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(payload.reqId);

        if (payload.error) {
          entry.reject(new Error(payload.error));
        } else {
          entry.resolve({
            ...payload,
            durationMs: Date.now() - entry.startedAt,
          });
        }
      });

      function dispatchToBrowser(message) {
        const reqId = randomUUID();
        const startedAt = Date.now();

        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(reqId);
            reject(
              new Error(
                "Timed out waiting for browser tab. Ensure the app is open in a browser tab during dev."
              )
            );
          }, timeoutMs);

          pending.set(reqId, { resolve, reject, timer, startedAt });
          server.ws.send("opfs-bridge:request", { reqId, ...message });
        });
      }

      server.middlewares.use(async (req, res, next) => {
        const rawUrl = req.url || "";
        const url = new URL(rawUrl, "http://localhost");
        const base = (server.config.base || "/").replace(/\/$/, "");
        const strippedPath =
          base && url.pathname.startsWith(base + pathPrefix)
            ? url.pathname.slice(base.length)
            : url.pathname;

        if (
          strippedPath !== pathPrefix &&
          !strippedPath.startsWith(pathPrefix + "/")
        ) {
          return next();
        }

        if (!isLocalAddress(req.socket?.remoteAddress)) {
          return sendJson(res, 403, { error: "Localhost access only" });
        }

        const subPath = strippedPath.slice(pathPrefix.length) || "/";

        try {
          if (req.method === "GET" && subPath === "/health") {
            return sendJson(res, 200, {
              ok: true,
              allowWrite,
              lastClientSeenAt: lastClientSeenAt
                ? new Date(lastClientSeenAt).toISOString()
                : null,
              clientConnectedRecently: Date.now() - lastClientSeenAt < 60_000,
            });
          }

          if (
            req.method === "GET" &&
            (subPath === "/schema" || subPath.startsWith("/schema/"))
          ) {
            const pathTable = subPath.startsWith("/schema/")
              ? decodeURIComponent(subPath.slice("/schema/".length))
              : "";
            const table = (
              pathTable ||
              url.searchParams.get("table") ||
              ""
            ).trim();

            if (table && !/^[A-Za-z0-9_$-]+$/.test(table)) {
              return sendJson(res, 400, {
                error: `Invalid table name: ${table}`,
              });
            }

            const result = await dispatchToBrowser({
              kind: "schema",
              table: table || undefined,
            });

            if (table && (!result.tables || result.tables.length === 0)) {
              return sendJson(res, 404, {
                error: `Table not found: ${table}`,
                durationMs: result.durationMs,
              });
            }

            return sendJson(res, 200, {
              ...(table ? { table } : {}),
              tables: result.tables,
              durationMs: result.durationMs,
            });
          }

          if (
            subPath === "/sql" &&
            (req.method === "GET" || req.method === "POST")
          ) {
            let sqlText = "";
            let limit = defaultLimit;

            if (req.method === "GET") {
              sqlText = url.searchParams.get("q") || "";
              const l = Number(url.searchParams.get("limit"));
              if (Number.isFinite(l) && l > 0) {
                limit = Math.min(Math.floor(l), maxLimit);
              }
            } else {
              const bodyRaw = await readBody(req);
              const body = bodyRaw ? JSON.parse(bodyRaw) : {};
              sqlText = typeof body.sql === "string" ? body.sql : "";
              const l = Number(body.limit);
              if (Number.isFinite(l) && l > 0) {
                limit = Math.min(Math.floor(l), maxLimit);
              }
            }

            if (!allowWrite) {
              const check = isSafeReadOnly(sqlText);
              if (!check.ok) {
                return sendJson(res, 403, { error: check.reason });
              }
              sqlText = check.sql;
            }

            const result = await dispatchToBrowser({
              kind: "sql",
              sql: sqlText,
              limit,
            });

            return sendJson(res, 200, {
              rows: result.rows,
              rowCount: result.rows?.length ?? 0,
              truncated: Boolean(result.truncated),
              limit,
              durationMs: result.durationMs,
            });
          }

          return sendJson(res, 404, {
            error: `Unknown endpoint: ${strippedPath}`,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg.includes("Timed out") ? 503 : 500;
          return sendJson(res, status, { error: msg });
        }
      });
    },
  };
}
