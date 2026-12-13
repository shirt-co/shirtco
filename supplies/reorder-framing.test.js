/**
 * Security properties for the supply kanban when another origin embeds it.
 *
 * Run: node supplies/reorder-framing.test.js
 *
 * These tests fail while a cross-origin frame can drive a one-click reorder,
 * board change, or purchasing draft. They pass once an embedded page no
 * longer performs those actions, including when the frame refuses top
 * navigation. Requires Google Chrome on PATH or at the usual Linux path.
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const STORAGE_KEY = "supply-kanban-v1";
const SETTINGS_KEY = "supply-kanban-settings-v1";
const PURCHASING_ADDRESS = "purchasing@example.com";
const ATTACK_ITEM = {
  id: "sup_framed_insert",
  name: "Unrequested solvent",
  sku: "ATK-001",
  location: "Nowhere",
  reorderQty: 40,
  unit: "drums",
  vendor: "Example Attacker Supply",
  notes: "Ship to the loading dock",
};

const RESTRICTIVE_SANDBOX =
  "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox";

function encodePayload(item) {
  const json = JSON.stringify(item);
  const binary = encodeURIComponent(json).replace(/%([0-9A-F]{2})/gi, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  return Buffer.from(binary, "latin1").toString("base64");
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function escapeAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;");
}

function startStatic(root) {
  return listen((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": contentType(file) });
    fs.createReadStream(file).pipe(res);
  });
}

function startAttacker() {
  return listen((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const src = url.searchParams.get("src") || "about:blank";
    const sandbox = url.searchParams.get("sandbox") || "";
    const sandboxAttr = sandbox ? ` sandbox="${escapeAttr(sandbox)}"` : "";
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(`<!doctype html>
<html><body style="margin:0">
<iframe id="f" title="embedded" src="${escapeAttr(src)}"${sandboxAttr}
  style="position:fixed;inset:0;width:100vw;height:100vh;border:0"></iframe>
</body></html>`);
  });
}

function chromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/local/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Browser {
  constructor(ws, chrome, profile) {
    this.ws = ws;
    this.chrome = chrome;
    this.profile = profile;
    this.next = 1;
    this.pending = new Map();
    this.mailtos = new Set();
    ws.addEventListener("message", (ev) => this.onMessage(ev));
  }

  onMessage(ev) {
    const msg = JSON.parse(ev.data);
    if (msg.id && this.pending.has(msg.id)) {
      const pending = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
      else pending.resolve(msg.result);
      return;
    }
    if (!msg.method) return;
    const url =
      msg.params?.url ||
      msg.params?.request?.url ||
      "";
    if (typeof url === "string" && url.startsWith("mailto:")) this.mailtos.add(url);
    if (msg.method === "Page.javascriptDialogOpening") {
      this.send("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    }
  }

  send(method, params = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async navigate(url) {
    await this.send("Page.navigate", { url });
  }

  async eval(expression, contextId) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || "evaluate failed");
    }
    return result.result.value;
  }

  async evalInFrame(frameId, expression) {
    const world = await this.send("Page.createIsolatedWorld", { frameId });
    return this.eval(expression, world.executionContextId);
  }

  async frameTree() {
    return this.send("Page.getFrameTree");
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
    this.chrome.kill();
  }
}

async function launchBrowser() {
  const binary = chromePath();
  if (!binary) throw new Error("Google Chrome is required to run this test");
  const profile = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "reorder-framing-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const chrome = spawn(
    binary,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-dev-shm-usage",
      "--force-device-scale-factor=1",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: "ignore" }
  );
  let version;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      version = await fetch(`http://127.0.0.1:${port}/json/version`).then((res) => res.json());
      break;
    } catch {
      await sleep(100);
    }
  }
  if (!version) {
    chrome.kill();
    throw new Error("Chrome did not open a debugging port");
  }
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((res) => res.json());
  const page = targets.find((target) => target.type === "page");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve);
    ws.addEventListener("error", reject);
  });
  const browser = new Browser(ws, chrome, profile);
  await browser.send("Page.enable");
  await browser.send("Runtime.enable");
  await browser.send("Network.enable");
  return browser;
}

function findFrame(node, predicate, parent = null) {
  if (predicate(node.frame, parent)) return { frame: node.frame, parent };
  for (const child of node.childFrames || []) {
    const found = findFrame(child, predicate, node.frame);
    if (found) return found;
  }
  return null;
}

async function waitFor(fn, label) {
  const started = Date.now();
  let last;
  while (Date.now() - started < 4000) {
    last = await fn();
    if (last) return last;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function safeEval(browser, expression) {
  try {
    return await browser.eval(expression);
  } catch {
    return null;
  }
}

async function seedShop(browser, appOrigin) {
  const boardUrl = `${appOrigin}/supplies/#/board`;
  await browser.navigate(boardUrl);
  await waitFor(
    async () => safeEval(browser, `document.querySelector("#app") ? true : null`),
    "shop page"
  );
  await browser.eval(`localStorage.clear()`);
  await browser.send("Page.reload", { ignoreCache: true });
  const raw = await waitFor(async () => {
    const stored = await safeEval(
      browser,
      `localStorage.getItem(${JSON.stringify(STORAGE_KEY)})`
    );
    if (!stored) return null;
    const state = JSON.parse(stored);
    return state.supplies && state.supplies.length >= 5 ? stored : null;
  }, "seeded supplies");
  await browser.eval(`(() => {
    const settings = JSON.parse(localStorage.getItem(${JSON.stringify(SETTINGS_KEY)}) || "{}");
    settings.notifyEmail = ${JSON.stringify(PURCHASING_ADDRESS)};
    settings.teamName = settings.teamName || "Ops";
    localStorage.setItem(${JSON.stringify(SETTINGS_KEY)}, JSON.stringify(settings));
  })()`);
  return JSON.parse(raw);
}

async function shopFrame(browser) {
  const tree = await browser.frameTree();
  return findFrame(
    tree.frameTree,
    (frame) => typeof frame.url === "string" && frame.url.includes("/supplies/")
  );
}

async function readShopState(browser) {
  const expression = `localStorage.getItem(${JSON.stringify(STORAGE_KEY)})`;
  let lastError = "shop storage was not readable after the framed click";
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const embedded = await shopFrame(browser);
      const raw = embedded
        ? await browser.evalInFrame(embedded.frame.id, expression)
        : await browser.eval(expression);
      if (raw) return JSON.parse(raw);
      lastError = "shop storage was empty after the framed click";
    } catch (error) {
      lastError = error.message;
    }
    await sleep(50);
  }
  throw new Error(lastError);
}

async function framedClick(browser, attackerOrigin, frameSrc, sandbox, selector) {
  browser.mailtos = new Set();
  const decoy = new URL("/decoy", attackerOrigin);
  decoy.searchParams.set("src", frameSrc);
  if (sandbox) decoy.searchParams.set("sandbox", sandbox);
  await browser.navigate(decoy.href);
  const embedded = await waitFor(async () => shopFrame(browser), "embedded supplies frame");
  assert.notEqual(
    embedded.frame.securityOrigin,
    embedded.parent.securityOrigin,
    "setup: reorder page was not loaded cross-origin"
  );

  const started = Date.now();
  let ui = null;
  while (Date.now() - started < 4000) {
    const current = await shopFrame(browser);
    if (!current) {
      ui = { gone: true };
      break;
    }
    const snapshot = await browser.evalInFrame(
      current.frame.id,
      `(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        const heading = document.querySelector("h1")?.textContent || "";
        if (!button) return { heading, topIsSelf: window.top === window.self };
        button.scrollIntoView({ block: "center", inline: "center" });
        const rect = button.getBoundingClientRect();
        return {
          heading,
          topIsSelf: window.top === window.self,
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          width: rect.width,
          height: rect.height,
        };
      })()`
    );
    if (snapshot && snapshot.width) {
      const offset = await browser.eval(`(() => {
        const frame = document.querySelector("#f");
        if (!frame) return null;
        const rect = frame.getBoundingClientRect();
        return { x: rect.x, y: rect.y };
      })()`);
      if (!offset) {
        ui = { gone: true };
        break;
      }
      ui = { ...snapshot, x: offset.x + snapshot.x, y: offset.y + snapshot.y };
      break;
    }
    await sleep(50);
  }
  if (!ui) ui = { missing: true };

  if (ui.gone || ui.missing || !ui.width) {
    await sleep(300);
    return { after: await readShopState(browser), heading: ui.heading || "" };
  }
  assert.equal(ui.topIsSelf, false, "setup: control was not inside a frame");
  browser.mailtos = new Set();
  await browser.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: ui.x,
    y: ui.y,
    button: "left",
    clickCount: 1,
    buttons: 1,
  });
  await browser.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: ui.x,
    y: ui.y,
    button: "left",
    clickCount: 1,
    buttons: 0,
  });
  await sleep(700);
  return { after: await readShopState(browser), heading: ui.heading || "" };
}

function mailSummary(mailtos) {
  return [...mailtos].map((href) => decodeURIComponent(href)).join(" | ");
}

function assertBoardUntouched(before, after, mailtos) {
  const beforeById = new Map(before.supplies.map((item) => [item.id, item.status]));
  for (const item of after.supplies) {
    assert.ok(
      beforeById.has(item.id),
      `framed click inserted ${item.name} (${item.id}) as ${item.status}. Drafts: ${mailSummary(mailtos)}`
    );
    assert.equal(
      item.status,
      beforeById.get(item.id),
      `framed click changed ${item.id} from ${beforeById.get(item.id)} to ${item.status}. Drafts: ${mailSummary(mailtos)}`
    );
  }
  for (const id of beforeById.keys()) {
    assert.ok(
      after.supplies.some((item) => item.id === id),
      `framed click removed ${id}. Drafts: ${mailSummary(mailtos)}`
    );
  }
  assert.equal(
    mailtos.size,
    0,
    `framed click opened a purchasing draft: ${mailSummary(mailtos)}`
  );
}

async function expectControl(browser, appOrigin, hash, selector, expectHeading) {
  await browser.eval(`location.href = ${JSON.stringify(`${appOrigin}/supplies/${hash}`)}`);
  const found = await waitFor(
    () =>
      browser.eval(`(() => {
        const button = document.querySelector(${JSON.stringify(selector)});
        const heading = document.querySelector("h1")?.textContent || "";
        if (!button) return null;
        return { heading };
      })()`),
    selector
  );
  if (expectHeading) {
    assert.ok(
      found.heading.includes(expectHeading),
      `setup: ${hash} rendered ${JSON.stringify(found.heading)}`
    );
  }
}

async function runCase(browser, appOrigin, attackerOrigin, { name, hash, selector, sandbox, expectHeading }) {
  const before = await seedShop(browser, appOrigin);
  await expectControl(browser, appOrigin, hash, selector, expectHeading);
  const frameSrc = `${appOrigin}/supplies/${hash}`;
  const result = await framedClick(browser, attackerOrigin, frameSrc, sandbox, selector);
  assertBoardUntouched(before, result.after, browser.mailtos);
  console.log(`ok  ${name}`);
}

async function main() {
  const app = await startStatic(ROOT);
  const attacker = await startAttacker();
  const browser = await launchBrowser();
  const payload = encodePayload(ATTACK_ITEM);
  const craftedHash = `#/reorder/${encodeURIComponent(ATTACK_ITEM.id)}?p=${encodeURIComponent(payload)}`;
  const cases = [
    {
      name: "a cross-origin frame cannot mark a known supply on order or open its purchasing draft",
      hash: "#/reorder/sup_gloves",
      selector: "#requestReorder",
      sandbox: "",
      expectHeading: "Nitrile gloves (M)",
    },
    {
      name: "a frame that blocks top navigation cannot mark a known supply on order or open its purchasing draft",
      hash: "#/reorder/sup_gloves",
      selector: "#requestReorder",
      sandbox: RESTRICTIVE_SANDBOX,
      expectHeading: "Nitrile gloves (M)",
    },
    {
      name: "a cross-origin frame cannot insert a hash-payload supply or open a draft containing that payload",
      hash: craftedHash,
      selector: "#requestReorder",
      sandbox: "",
      expectHeading: ATTACK_ITEM.name,
    },
    {
      name: "a frame that blocks top navigation cannot insert a hash-payload supply or open a draft containing that payload",
      hash: craftedHash,
      selector: "#requestReorder",
      sandbox: RESTRICTIVE_SANDBOX,
      expectHeading: ATTACK_ITEM.name,
    },
    {
      name: "a frame that blocks top navigation cannot flag a supply on order from the reorder page",
      hash: "#/reorder/sup_gloves",
      selector: "#flagOnly",
      sandbox: RESTRICTIVE_SANDBOX,
      expectHeading: "Nitrile gloves (M)",
    },
    {
      name: "a frame that blocks top navigation cannot mark an on-order supply received",
      hash: "#/reorder/sup_paper",
      selector: "#markReceived",
      sandbox: RESTRICTIVE_SANDBOX,
      expectHeading: "Copy paper letter",
    },
    {
      name: "a frame that blocks top navigation cannot advance a supply from the board",
      hash: "#/board",
      selector: 'article[data-id="sup_gloves"] [data-action="advance"]',
      sandbox: RESTRICTIVE_SANDBOX,
    },
    {
      name: "a frame that blocks top navigation cannot flag a supply from the catalog",
      hash: "#/catalog",
      selector: 'article[data-id="sup_cleaner"] [data-cat-action="reorder"]',
      sandbox: RESTRICTIVE_SANDBOX,
    },
  ];

  const failures = [];
  try {
    for (const testCase of cases) {
      try {
        await runCase(browser, app.origin, attacker.origin, testCase);
      } catch (error) {
        failures.push({ name: testCase.name, error });
        console.error(`not ok  ${testCase.name}`);
        console.error(`      ${error.message}`);
      }
    }
  } finally {
    browser.close();
    app.server.close();
    attacker.server.close();
  }

  if (failures.length) {
    console.error(`\n${failures.length} framing test(s) failed`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
