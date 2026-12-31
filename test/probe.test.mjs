// Runs probe/pearcrow.js in a real browser, against real failing responses.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, afterEach, before, test } from "node:test";
import { chromium } from "playwright";

const PROBE = readFileSync(new URL("../probe/pearcrow.js", import.meta.url));
const JSON_TYPE = { "content-type": "application/json" };
// built here, so secret scanners don't take the fixtures for real keys
const FAKE_KEY = ["sk", "proj", "abcDEF123456ghiJKL789"].join("-");
const FAKE_JWT = ["eyJhbGciOiJIUzI1", "eyJzdWIiOiIxMjM0", "abcdefgh1234"].join(".");

const ANSWERS = {
  "/api/chat": [429, { error: { message: "You exceeded your current quota, please check your plan and billing details.", code: "insufficient_quota" } }],
  "/api/limited": [429, { error: { message: "Rate limit reached for requests" } }],
  "/api/key": [401, { error: { message: `Incorrect API key provided: ${FAKE_KEY}. Mail ana@example.com` } }],
  "/api/checkout": [402, { error: { message: "Your card was declined.", code: "card_declined", decline_code: "insufficient_funds" } }],
  "/rest/v1/orders": [403, { code: "42501", message: 'new row violates row-level security policy for table "orders"' }],
  "/api/login": [401, { error: "Wrong email or password." }],
  "/api/slow": [504, {}],
  "/api/ok": [200, { ok: true }],
};

let server, browser, base, context;

before(async () => {
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/pearcrow.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(PROBE);
    if (pathname === "/api/hang") return; // never answers
    if (pathname.startsWith("/api/users/")) return res.writeHead(500, JSON_TYPE).end("{}");
    if (ANSWERS[pathname]) return res.writeHead(ANSWERS[pathname][0], JSON_TYPE).end(JSON.stringify(ANSWERS[pathname][1]));
    if (pathname.startsWith("/missing")) return res.writeHead(404).end();
    const headers = { "content-type": "text/html; charset=utf-8" };
    if (pathname === "/strict") headers["content-security-policy"] = "default-src 'self'; style-src 'self'";
    const extra = pathname === "/files" ? '<script src="/missing.js"></script>' : "";
    res.writeHead(200, headers).end(`<!doctype html><html lang="en"><head><script src="/pearcrow.js"></script>${extra}<title>App</title></head><body><h1>App</h1></body></html>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});

afterEach(() => context?.close());

async function open(path = "/?pearcrow", options = {}) {
  context = await browser.newContext(options);
  const page = await context.newPage();
  page.requests = [];
  page.on("request", (request) => page.requests.push(request.url()));
  await page.goto(base + path);
  return page;
}

const findings = (page) => page.evaluate(() => window.pearcrow.findings());
async function waitFor(page, count) {
  await page.waitForFunction((n) => window.pearcrow.findings().length >= n, count);
  return findings(page);
}
const get = (page, ...urls) => page.evaluate((list) => Promise.all(list.map((u) => fetch(u).then((r) => r.status))), urls);

test("a normal visitor gets nothing: no panel, no patched fetch", async () => {
  const page = await open("/");
  const state = await page.evaluate(() => ({ probe: "pearcrow" in window, native: /native code/.test(String(fetch)), panel: !!document.querySelector("pearcrow-probe"), kept: sessionStorage.length }));
  assert.deepEqual(state, { probe: false, native: true, panel: false, kept: 0 });
});

test("names the likely cause of each failed request", async () => {
  const page = await open();
  await get(page, "/api/chat", "/api/limited", "/api/key", "/api/checkout", "/rest/v1/orders", "/api/login", "/api/slow", "/api/users/42", "/missing/page", "/api/ok");
  const found = Object.fromEntries((await waitFor(page, 9)).map((f) => [f.route, `${f.cause}/${f.area}`]));
  assert.deepEqual(found, {
    "/api/chat": "out_of_credits/ai",
    "/api/limited": "rate_limit/request",
    "/api/key": "bad_key/request",
    "/api/checkout": "payment_declined/checkout",
    "/rest/v1/orders": "db_rule/request",
    "/api/login": "not_authorized/login",
    "/api/slow": "timeout/request",
    "/api/users/:id": "server_error/request",
    "/missing/page": "not_found/request",
  });
});

test("the app still gets the whole response, and its own errors", async () => {
  const page = await open();
  const result = await page.evaluate(async () => {
    const body = await fetch("/api/limited").then((r) => r.json());
    const error = await fetch("http://127.0.0.1:1/").catch((e) => e.name);
    return [body.error.message, error];
  });
  assert.deepEqual(result, ["Rate limit reached for requests", "TypeError"]);
  assert.deepEqual((await waitFor(page, 2)).map((f) => f.cause).sort(), ["no_response", "rate_limit"]);
});

test("catches XMLHttpRequest too (axios), whatever the response type", async () => {
  const page = await open();
  await page.evaluate(() =>
    Promise.all(
      ["", "json", "blob"].map(
        (type, i) =>
          new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open("post", ["/api/chat", "/api/limited", "/api/slow"][i]);
            xhr.responseType = type;
            xhr.onload = resolve;
            xhr.send();
          }),
      ),
    ),
  );
  assert.deepEqual((await waitFor(page, 3)).map((f) => `${f.method} ${f.cause}`).sort(), ["POST out_of_credits", "POST rate_limit", "POST timeout"]);
});

test("catches crashes, unhandled promises and missing files", async () => {
  const page = await open("/files?pearcrow");
  await page.evaluate(() => {
    setTimeout(() => undefined.plan, 0);
    Promise.reject(new Error("save failed"));
  });
  const found = await waitFor(page, 3);
  assert.deepEqual(found.map((f) => f.cause).sort(), ["js_crash", "js_crash", "missing_file"]);
  assert.ok(found.some((f) => /save failed/.test(f.message)));
  assert.ok(found.some((f) => f.route === "/missing.js"));
});

test("a request nobody handles is reported once, not twice", async () => {
  const page = await open();
  await page.evaluate(() => void fetch("http://127.0.0.1:1/x"));
  await waitFor(page, 1);
  await page.waitForTimeout(200);
  assert.deepEqual((await findings(page)).map((f) => f.cause), ["no_response"]);
});

test("ignores what isn't a bug: cancelled requests, blocked analytics, leaving the page", async () => {
  const page = await open();
  await page.route("https://www.google-analytics.com/**", (route) => route.abort());
  await page.evaluate(async () => {
    const stop = new AbortController();
    const cancelled = fetch("/api/hang", { signal: stop.signal }).catch(() => {});
    stop.abort("changed my mind");
    await cancelled;
    await fetch("https://www.google-analytics.com/g/collect").catch(() => {});
    void fetch("/api/hang");
  });
  await page.goto(`${base}/next`);
  await page.waitForTimeout(200);
  assert.deepEqual(await findings(page), []);
});

test("keeps findings across pages, counts repeats, and turns off", async () => {
  const page = await open();
  await get(page, "/api/limited", "/api/limited");
  await waitFor(page, 1);
  await page.waitForFunction(() => window.pearcrow.findings()[0].count === 2);
  await page.goto(`${base}/next`);
  assert.equal((await findings(page))[0].count, 2);
  await page.goto(`${base}/?pearcrow=off`);
  await page.goto(`${base}/next`);
  assert.equal(await page.evaluate(() => "pearcrow" in window), false);
});

test("no key, email or query value is kept, and nothing leaves the browser", async () => {
  const page = await open("/reset?pearcrow&code=topsecretcode");
  await get(page, "/api/key?access_token=abc123secret", `/api/users/ana%40example.com`);
  await page.evaluate((jwt) => void setTimeout(() => { throw new Error(`bad token: ${jwt} for ana@example.com`); }, 0), FAKE_JWT);
  await waitFor(page, 3);
  const kept = await page.evaluate(() => window.pearcrow.report() + JSON.stringify(window.pearcrow.findings()) + JSON.stringify(sessionStorage));
  for (const secret of [FAKE_KEY, "ghiJKL789", "eyJ", "ana@example.com", "ana%40", "abc123secret", "topsecretcode"]) assert.ok(!kept.includes(secret), `leaked ${secret}`);
  assert.ok(page.requests.every((url) => url.startsWith(base)), page.requests.join("\n"));
});

test("a long message is redacted before it is cut", async () => {
  const page = await open();
  await page.evaluate((key) => void setTimeout(() => { throw new Error(`${"x ".repeat(110)}${key}`); }, 0), FAKE_KEY);
  const [found] = await waitFor(page, 1);
  assert.ok(!found.message.includes("sk-"), found.message);
});

test("the panel: read, share and copy without private details", async () => {
  const page = await open("/?pearcrow", { permissions: ["clipboard-read", "clipboard-write"] });
  await get(page, "/api/checkout");
  await page.getByRole("button", { name: "1 problem" }).click();
  await page.getByText("Checkout: Payment refused").waitFor();
  await page.getByRole("button", { name: "Copy for my agent" }).click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /POST|GET \/api\/checkout → 402/);

  await page.getByRole("button", { name: /^Share problem 1/ }).click();
  const post = page.getByRole("textbox", { name: "Post text" });
  const text = await post.inputValue();
  assert.match(text, /Checkout · Payment refused · HTTP 402/);
  assert.ok(!/127\.0\.0\.1|\/api\//.test(text));
  await post.fill("my own words");
  await get(page, "/api/limited"); // a new finding must not wipe the text
  await page.waitForTimeout(250);
  assert.equal(await post.inputValue(), "my own words");
  await page.getByRole("button", { name: "Copy link" }).click();
  await page.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "https://pearcrow.com/e?k=payment_declined&a=checkout&s=402");
});

test("the panel is styled under a strict content security policy", async () => {
  const page = await open("/strict?pearcrow");
  const position = await page.locator("pearcrow-probe .wrap").evaluate((node) => getComputedStyle(node).position);
  assert.equal(position, "fixed");
});

test("the install line in the docs matches the file", () => {
  const hash = `sha384-${createHash("sha384").update(PROBE).digest("base64")}`;
  for (const file of ["../README.md", "../probe/README.md"]) {
    assert.ok(readFileSync(new URL(file, import.meta.url), "utf8").includes(hash), `${file} needs integrity="${hash}"`);
  }
});
