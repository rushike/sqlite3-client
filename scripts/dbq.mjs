#!/usr/bin/env node
/**
 * dbq.mjs — Query the live browser OPFS SQLite database via the Vite dev bridge.
 *
 * Usage:
 *   node js/packages/sqlite3-client/scripts/dbq.mjs --health
 *   node js/packages/sqlite3-client/scripts/dbq.mjs --schema
 *   node js/packages/sqlite3-client/scripts/dbq.mjs --schema=accounts
 *   node js/packages/sqlite3-client/scripts/dbq.mjs "SELECT * FROM accounts LIMIT 10"
 *   node js/packages/sqlite3-client/scripts/dbq.mjs --format=md --limit=20 "SELECT * FROM transactions"
 *   echo "SELECT COUNT(*) AS cnt FROM accounts" | node js/packages/sqlite3-client/scripts/dbq.mjs
 *
 * Options:
 *   --health            Check whether the dev bridge & browser tab are reachable
 *   --schema[=TABLE]    List all tables (or one TABLE with columns), row counts, and DDL
 *   --format=json|md    Output format (default: md for compact agent readability)
 *   --limit=N           Max rows to return (default: 50, server cap: 500)
 *   --url=URL           Bridge base URL (default: $OPFS_BRIDGE_URL or http://localhost:4321/__db)
 *   --help, -h          Show this help message
 */

const DEFAULT_URL = process.env.OPFS_BRIDGE_URL || "http://localhost:4321/__db";

function printHelp() {
  console.log(`dbq — Query live OPFS SQLite via Vite dev bridge

Usage:
  node dbq.mjs --health
  node dbq.mjs --schema[=TABLE] [--format=md|json]
  node dbq.mjs "SELECT * FROM <table> LIMIT 10" [--format=md|json] [--limit=50]
  echo "SELECT 1" | node dbq.mjs

Options:
  --health            Check dev server + browser tab connection status
  --schema[=TABLE]    Show all tables (or one TABLE with column details), row counts, and DDL
  --format=md|json    Output format (default: md)
  --limit=N           Row cap (default: 50, max: 500)
  --url=URL           Override bridge URL (default: ${DEFAULT_URL})
  -h, --help          Show this help`);
}

function parseArgs(argv) {
  const opts = {
    mode: "sql",
    table: "",
    format: "md",
    limit: 50,
    url: DEFAULT_URL,
    sql: "",
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.mode = "help";
    } else if (arg === "--health") {
      opts.mode = "health";
    } else if (arg === "--schema") {
      opts.mode = "schema";
      if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
        opts.table = argv[++i].trim();
      }
    } else if (arg.startsWith("--schema=")) {
      opts.mode = "schema";
      opts.table = arg.slice("--schema=".length).trim();
    } else if (arg.startsWith("--format=")) {
      opts.format = arg.slice("--format=".length).toLowerCase();
    } else if (arg.startsWith("--limit=")) {
      const n = Number(arg.slice("--limit=".length));
      if (Number.isFinite(n) && n > 0) opts.limit = Math.floor(n);
    } else if (arg.startsWith("--url=")) {
      opts.url = arg.slice("--url=".length).replace(/\/$/, "");
    } else {
      positional.push(arg);
    }
  }

  opts.sql = positional.join(" ").trim();
  return opts;
}

async function readStdinIfPiped() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function escapeCell(value) {
  if (value === null || value === undefined) return "NULL";
  const str =
    typeof value === "object" ? JSON.stringify(value) : String(value);
  return str.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatMarkdownTable(rows) {
  if (!rows || rows.length === 0) return "_No rows returned._";
  const cols = Object.keys(rows[0]);
  const header = `| ${cols.join(" | ")} |`;
  const sep = `| ${cols.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${cols.map((c) => escapeCell(row[c])).join(" | ")} |`
  );
  return [header, sep, ...body].join("\n");
}

function formatSchemaMarkdown(data) {
  const tables = data.tables || [];
  if (tables.length === 0) return "_No user tables found._";
  const lines = [`Tables (${tables.length}), fetched in ${data.durationMs}ms:\n`];
  for (const t of tables) {
    lines.push(`### ${t.name} (${t.rowCount} rows)`);
    if (Array.isArray(t.columns) && t.columns.length > 0) {
      lines.push(formatMarkdownTable(t.columns));
      lines.push("");
    }
    lines.push("```sql");
    lines.push(t.ddl || "-- no DDL");
    lines.push("```\n");
  }
  return lines.join("\n");
}

async function requestJson(url, init) {
  const res = await fetch(url, init);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${json.error || text}`);
  }
  return json;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === "help") {
    printHelp();
    return;
  }

  const base = opts.url.replace(/\/$/, "");

  if (opts.mode === "health") {
    const data = await requestJson(`${base}/health`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (opts.mode === "schema") {
    const schemaUrl = opts.table
      ? `${base}/schema?table=${encodeURIComponent(opts.table)}`
      : `${base}/schema`;
    const data = await requestJson(schemaUrl);
    if (opts.format === "json") {
      console.log(JSON.stringify(data, null, 2));
    } else {
      console.log(formatSchemaMarkdown(data));
    }
    return;
  }

  let sql = opts.sql;
  if (!sql) {
    sql = await readStdinIfPiped();
  }
  if (!sql) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const data = await requestJson(`${base}/sql`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sql, limit: opts.limit }),
  });

  if (opts.format === "json") {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(formatMarkdownTable(data.rows));
    const suffix = data.truncated
      ? ` (truncated to limit=${data.limit}; pass --limit=N for more)`
      : "";
    console.log(
      `\n_${data.rowCount} row(s) in ${data.durationMs}ms${suffix}_`
    );
  }
}

main().catch((err) => {
  console.error(`dbq error: ${err.message}`);
  process.exitCode = 1;
});
