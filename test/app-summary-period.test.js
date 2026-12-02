/**
 * Regression tests for application-summary date ranges.
 *
 * Run: node --test test/app-summary-period.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "listrack-app-summary-")),
  "app-summary-test.db",
);
process.env.DATABASE_PATH = TMP_DB;
process.env.PORT = "0";
delete process.env.DATABASE_URL;

const sessionStore = require("../session");

let server;
let baseUrl;

test.before(async () => {
  const { start } = require("../server");
  server = await start();
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
});

test("the day application summary accepts a single-date range", async () => {
  const date = "2026-12-02";
  const sessionId = sessionStore.createSession("apps-user@example.com").id;
  const response = await fetch(
    `${baseUrl}/api/app-summary?period=day&date=${date}`,
    { headers: { Cookie: `lisTrackSession=${sessionId}` } },
  );

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.period, "day");
  assert.equal(data.startDate, date);
  assert.equal(data.endDate, date);
  assert.deepEqual(data.apps, []);
});
