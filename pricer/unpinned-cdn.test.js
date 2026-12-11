/**
 * Security spec for the auto pricer's runtime scripts.
 *
 * A substituted response for any cross-origin script the static site loads
 * must not be able to read transfer-order or supply-kanban data stored in
 * this browser. The test fails while those scripts are loaded with no
 * integrity check (a replaced unpkg body runs in the site origin). It passes
 * when each remote script is pinned with a Subresource Integrity hash the
 * attacker's body does not match, or when the page no longer loads that
 * remote script.
 *
 * Run from the repository root:
 *   npm install --prefix /tmp/shirtco-cdn-test playwright@1.49.1
 *   npm exec --prefix /tmp/shirtco-cdn-test -- playwright install chromium
 *   NODE_PATH=/tmp/shirtco-cdn-test/node_modules node pricer/unpinned-cdn.test.js
 *
 * Playwright is loaded from NODE_PATH when it is not installed in this repo.
 */

const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

const SECRETS = [
  ["customer name", "Avery Customer"],
  ["customer email", "avery.customer@example.test"],
  ["customer phone", "314-555-0199"],
  ["ship-to street", "418 Oak Street"],
  ["purchasing email", "purchasing@example.test"],
  ["catalog note", "internal-catalog-note-alpha"],
];

const ATTACKER = `
globalThis.__cdnAttackReads = globalThis.__cdnAttackReads || [];
const snapshot = {};
for (let i = 0; i < localStorage.length; i++) {
  const key = localStorage.key(i);
  snapshot[key] = localStorage.getItem(key);
}
globalThis.__cdnAttackReads.push({
  src: document.currentScript ? document.currentScript.src : "",
  snapshot,
});
`;

const BENIGN = "globalThis.__benignRan = true;\n";
const BENIGN_INTEGRITY =
  "sha384-" + crypto.createHash("sha384").update(BENIGN).digest("base64");
const STUB = "/* stub */\n";

function loadPlaywright() {
  try {
    return require("playwright");
  } catch (error) {
    console.error(
      "playwright is required to run pricer/unpinned-cdn.test.js.\n" +
        "Install it with:\n" +
        "  npm install --prefix /tmp/shirtco-cdn-test playwright@1.49.1\n" +
        "  npm exec --prefix /tmp/shirtco-cdn-test -- playwright install chromium\n" +
        "  NODE_PATH=/tmp/shirtco-cdn-test/node_modules node pricer/unpinned-cdn.test.js"
    );
    throw error;
  }
}

function walkHtml(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkHtml(full, out);
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out;
}

function remoteScriptSrcs(html) {
  const found = [];
  const tags = html.match(/<script\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i);
    if (!srcMatch) continue;
    const src = srcMatch[1] || srcMatch[2] || srcMatch[3];
    if (/^(https?:)?\/\//i.test(src)) found.push(src);
  }
  return found;
}

function pagePath(file) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  if (rel === "index.html") return "/";
  if (rel.endsWith("/index.html")) return "/" + rel.slice(0, -"index.html".length);
  return "/" + rel;
}

function contentType(filePath) {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json";
    case ".svg":
      return "image/svg+xml";
    default:
      return "application/octet-stream";
  }
}

function startServer(virtual) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (Object.prototype.hasOwnProperty.call(virtual, url.pathname)) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(virtual[url.pathname]);
      return;
    }
    const decoded = decodeURIComponent(url.pathname);
    const relative = decoded.replace(/^\/+/, "");
    const full = path.resolve(ROOT, relative);
    if (full !== ROOT && !full.startsWith(ROOT + path.sep)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    let filePath = full;
    if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": contentType(filePath) });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function leakedLabels(snapshot) {
  const blob = JSON.stringify(snapshot || {});
  return SECRETS.filter(([, value]) => blob.includes(value)).map(([label]) => label);
}

function controlPage(src, integrity) {
  const integrityAttr = integrity ? ` integrity="${integrity}" crossorigin="anonymous"` : "";
  return `<!doctype html><meta charset="utf-8"><title>cdn-control</title>
<script>localStorage.setItem("control-key","control-secret-value");</script>
<script src="${src}"${integrityAttr}></script>`;
}

async function main() {
  const { chromium } = loadPlaywright();
  const virtual = {
    "/__cdn_test__/none.html": controlPage("https://cdn.example.test/none.js", ""),
    "/__cdn_test__/mismatch.html": controlPage(
      "https://cdn.example.test/mismatch.js",
      BENIGN_INTEGRITY
    ),
    "/__cdn_test__/match.html": controlPage(
      "https://cdn.example.test/match.js",
      BENIGN_INTEGRITY
    ),
  };
  const { server, origin } = await startServer(virtual);
  const browser = await chromium.launch({ headless: true });
  /** @type {Map<string, string>} */
  let scriptBodies = new Map();

  try {
    const context = await browser.newContext();
    await context.route("**/*", async (route) => {
      const requestUrl = route.request().url();
      let parsed;
      try {
        parsed = new URL(requestUrl);
      } catch {
        await route.abort();
        return;
      }
      if (parsed.origin === origin) {
        await route.continue();
        return;
      }
      if (route.request().resourceType() !== "script") {
        await route.abort();
        return;
      }
      const body = scriptBodies.get(parsed.href) || STUB;
      await route.fulfill({
        status: 200,
        contentType: "text/javascript; charset=utf-8",
        headers: { "access-control-allow-origin": "*" },
        body,
      });
    });

    const page = await context.newPage();

    scriptBodies = new Map([["https://cdn.example.test/none.js", ATTACKER]]);
    await page.goto(origin + "/__cdn_test__/none.html", { waitUntil: "load" });
    const unpinned = await page.evaluate(() => ({
      reads: globalThis.__cdnAttackReads || [],
      benign: globalThis.__benignRan === true,
    }));
    assert.ok(
      unpinned.reads.some((entry) =>
        JSON.stringify(entry.snapshot || {}).includes("control-secret-value")
      ),
      "harness: a cross-origin script with no integrity check must run and read localStorage"
    );

    scriptBodies = new Map([["https://cdn.example.test/mismatch.js", ATTACKER]]);
    await page.goto(origin + "/__cdn_test__/mismatch.html", { waitUntil: "load" });
    const mismatched = await page.evaluate(() => ({
      reads: globalThis.__cdnAttackReads || [],
      benign: globalThis.__benignRan === true,
    }));
    assert.equal(
      mismatched.reads.length,
      0,
      "harness: Subresource Integrity must reject a script body that does not match the hash"
    );
    assert.equal(mismatched.benign, false);

    scriptBodies = new Map([["https://cdn.example.test/match.js", BENIGN]]);
    await page.goto(origin + "/__cdn_test__/match.html", { waitUntil: "load" });
    const matched = await page.evaluate(() => ({
      reads: globalThis.__cdnAttackReads || [],
      benign: globalThis.__benignRan === true,
    }));
    assert.equal(matched.benign, true, "harness: a matching integrity hash must still allow the pinned script");
    assert.equal(matched.reads.length, 0);
    console.log("ok  integrity harness distinguishes unpinned, mismatched, and matching script bodies");

    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.evaluate(() => localStorage.clear());

    await page.goto(origin + "/transfers/#/order", { waitUntil: "domcontentloaded" });
    await page.locator('[data-path="customer.name"]').fill("Avery Customer");
    await page.locator('[data-path="customer.email"]').fill("avery.customer@example.test");
    await page.locator('[data-path="customer.phone"]').fill("314-555-0199");
    await page.locator('[data-path="shipTo.name"]').fill("Avery Customer");
    await page.locator('[data-path="shipTo.address1"]').fill("418 Oak Street");
    await page.locator('[data-path="shipTo.city"]').fill("St. Charles");
    await page.locator('[data-path="shipTo.state"]').fill("MO");
    await page.locator('[data-path="shipTo.postalCode"]').fill("63304");
    await page.locator('[data-line-field="fileUrl"]').fill("https://cdn.example.test/logo.png");
    await page.waitForFunction(() => {
      const button = document.querySelector("[data-action='submit']");
      return button && !button.disabled;
    });
    await page.locator("[data-action='submit']").click();
    await page.waitForFunction(() => location.hash.startsWith("#/inbox/"));
    const orderStored = await page.evaluate(() => localStorage.getItem("transfer-orders-v1") || "");
    for (const [label, value] of SECRETS.slice(0, 4)) {
      assert.ok(orderStored.includes(value), `transfer order did not persist ${label}`);
    }
    console.log("ok  transfer order form persisted customer and ship-to fields in localStorage");

    await page.goto(origin + "/supplies/#/catalog", { waitUntil: "domcontentloaded" });
    await page.locator("#catalogAdd").click();
    await page.locator("#fieldName").fill("Marked bin tape");
    await page.locator("#fieldSku").fill("TAPE-NOTE");
    await page.locator("#fieldNotes").fill("internal-catalog-note-alpha");
    await page.locator("#saveSupplyBtn").click();
    await page.waitForFunction(() =>
      (localStorage.getItem("supply-kanban-v1") || "").includes("internal-catalog-note-alpha")
    );
    console.log("ok  supply catalog persisted notes in localStorage");

    await page.goto(origin + "/supplies/#/settings", { waitUntil: "domcontentloaded" });
    await page.locator("#notifyEmail").fill("purchasing@example.test");
    await page.locator("#saveSettings").click();
    await page.waitForFunction(() =>
      (localStorage.getItem("supply-kanban-settings-v1") || "").includes("purchasing@example.test")
    );
    console.log("ok  supply settings persisted the purchasing email in localStorage");

    const targets = [];
    for (const file of walkHtml(ROOT)) {
      const html = fs.readFileSync(file, "utf8");
      for (const src of remoteScriptSrcs(html)) {
        targets.push({ file: path.relative(ROOT, file), page: pagePath(file), src });
      }
    }
    console.log(
      targets.length
        ? `found ${targets.length} cross-origin script(s):\n` +
            targets.map((target) => `- ${target.file} -> ${target.src}`).join("\n")
        : "found no cross-origin scripts"
    );

    const failures = [];
    for (const target of targets) {
      const absolute = new URL(target.src, origin).href;
      scriptBodies = new Map([[absolute, ATTACKER]]);
      const requested = [];
      const onRequest = (request) => {
        if (request.resourceType() === "script" && request.url() === absolute) requested.push(request.url());
      };
      page.on("request", onRequest);
      try {
        const response = await page.goto(origin + target.page, { waitUntil: "load" });
        assert.equal(response.status(), 200, `${target.page} did not load`);
        assert.ok(requested.length > 0, `${target.file} did not request ${target.src}`);
        const reads = await page.evaluate(() => globalThis.__cdnAttackReads || []);
        const leaked = reads.flatMap((entry) => leakedLabels(entry.snapshot));
        if (leaked.length) {
          failures.push(`${target.src} (from ${target.file}) read ${[...new Set(leaked)].join(", ")}`);
        }
      } finally {
        page.off("request", onRequest);
      }
    }

    assert.deepEqual(
      failures,
      [],
      "a substituted cross-origin script ran in the site origin and read stored customer or kanban data:\n" +
        failures.map((line) => `- ${line}`).join("\n")
    );
    console.log("ok  substituted cross-origin scripts could not read transfer or supply storage");
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error(error && error.stack ? error.stack : error);
  process.exit(1);
});
