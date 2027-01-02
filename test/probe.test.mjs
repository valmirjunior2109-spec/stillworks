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

const CLOUD_KEY = `pk_${"a1".repeat(12)}`;
let server, browser, base, context;
let cloud = [];

before(async () => {
  server = createServer((req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname === "/pearcrow.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(PROBE);
    if (pathname === "/cloud-events") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      return req.on("end", () => {
        cloud.push(JSON.parse(body));
        res.writeHead(204).end();
      });
    }
    if (pathname === "/api/hang") return; // never answers
    if (pathname.startsWith("/api/users/")) return res.writeHead(500, JSON_TYPE).end("{}");
    if (ANSWERS[pathname]) return res.writeHead(ANSWERS[pathname][0], JSON_TYPE).end(JSON.stringify(ANSWERS[pathname][1]));
    if (pathname === "/gone") return res.writeHead(404, { "content-type": "text/html" }).end(`<script src="/pearcrow.js" data-key="${CLOUD_KEY}" data-endpoint="/cloud-events"></script>Gone`);
    if (pathname.startsWith("/missing")) return res.writeHead(404).end();
    const headers = { "content-type": "text/html; charset=utf-8" };
    if (pathname === "/strict") headers["content-security-policy"] = "default-src 'self'; style-src 'self'";
    const extra = pathname === "/files" ? '<script src="/missing.js"></script>' : "";
    // /shop has a Cloud key, /shop-local too, but with no endpoint: on 127.0.0.1 nothing may be sent
    const key = pathname === "/shop" ? ` data-key="${CLOUD_KEY}" data-endpoint="/cloud-events"` : pathname === "/shop-local" ? ` data-key="${CLOUD_KEY}"` : pathname === "/shop-badge" ? ` data-key="${CLOUD_KEY}" data-endpoint="/cloud-events" data-badge="on"` : "";
    res.writeHead(200, headers).end(`<!doctype html><html lang="en"><head><script src="/pearcrow.js"${key}></script>${extra}<title>App</title></head><body><h1>App</h1></body></html>`);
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

afterEach(async () => {
  await context?.close();
  cloud = [];
});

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

const STYLES = `
  body { background: #fff; color: #111; font: 16px sans-serif } .dark body { background: #111418; color: #eee }
  button { background: #fff; color: #111; border: 1px solid; transition: color .15s } .dark button { background: #111418; color: #eee }
  .dark #export:hover { color: #15171c }`;
async function paint(page, html, css = "") {
  await page.evaluate(([style, body]) => {
    document.head.appendChild(Object.assign(document.createElement("style"), { textContent: style }));
    document.body.innerHTML = body;
  }, [STYLES + css, html]);
}
const hidden = async (page) => (await findings(page)).filter((f) => f.cause === "hidden_text");

test("catches a label that vanishes in dark mode with the pointer on it", async () => {
  const page = await open();
  await paint(page, '<button id="export"><span>Export</span></button><button id="save">Save</button>');
  await page.hover("#export");
  await page.waitForTimeout(1200);
  assert.deepEqual(await hidden(page), [], "it is fine in light mode");
  await page.mouse.move(500, 500);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.waitForTimeout(1200);
  assert.deepEqual(await hidden(page), [], "and in dark mode without the pointer");
  await page.hover("#save");
  await page.waitForTimeout(900);
  assert.deepEqual(await hidden(page), []);
  await page.hover("#export");
  const [found] = await waitFor(page, 1);
  assert.equal(found.message, '<button> "Export": rgb(21, 23, 28) on rgb(17, 20, 24), contrast 1.03:1, with the pointer on it, in dark mode');
});

test("catches unseen text on the page and in fields, without keeping what it says", async () => {
  const page = await open();
  await paint(page, '<p id="p">Ana Souza</p><p id="q">Bob</p><input id="i" value="hello-ana">', "#p,#q{color:oklch(1 0 0)}#i{background:#222;color:#222}");
  await page.mouse.click(600, 600);
  const found = await waitFor(page, 2);
  assert.deepEqual(found.map((f) => f.message.split(":")[0]).sort(), ["<input>", "<p>"]);
  assert.ok(!/Ana|Bob|hello/.test(await page.evaluate(() => window.pearcrow.report())));
});

test("says nothing about text it can't be sure of, or that is hidden on purpose", async () => {
  const page = await open();
  await paint(
    page,
    `<div class="photo"><p>On a photo</p></div>
     <div style="position:relative"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" style="position:absolute;inset:0;width:300px;height:60px"><p style="position:relative">On an image</p></div>
     <div style="position:relative"><div style="position:absolute;inset:0;background:#123"></div><p style="position:relative">On a layer behind it</p></div>
     <div style="position:relative"><div class="plain" style="position:absolute;inset:0;background:#123;pointer-events:none"></div><p style="position:relative">On a layer the mouse ignores</p></div>
     <div class="deco"><p>On a pseudo-element</p></div>
     <p class="grad">Gradient title</p><p style="text-shadow:0 0 2px #000">Outlined</p>
     <p style="opacity:0">Fading in</p><button style="color:transparent">Loading</button>
     <button disabled>Disabled</button><p aria-hidden="true">Decoration</p>
     <span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">Screen reader only</span>`,
    `p,button[disabled]{color:#fff}.photo{background:linear-gradient(#123,#345)}.deco{position:relative;z-index:0}.deco::before{content:"";position:absolute;inset:0;background:#123;z-index:-1}.grad{background:linear-gradient(red,blue);background-clip:text;color:transparent}`,
  );
  await page.mouse.click(700, 700);
  await page.waitForTimeout(1500);
  assert.deepEqual(await hidden(page), []);
});

test("knows the browser's own dark background, when the page sets none", async () => {
  const page = await open("/?pearcrow", { colorScheme: "dark" });
  await page.evaluate(() => {
    document.head.insertAdjacentHTML("beforeend", '<meta name="color-scheme" content="light dark">');
    document.body.innerHTML = '<p style="color:#fff">White on the dark default</p>';
  });
  await page.mouse.click(600, 600);
  await page.waitForTimeout(1300);
  assert.deepEqual(await hidden(page), []);
  await page.evaluate(() => { document.body.innerHTML = '<p style="color:#121212">Dark on the dark default</p>'; });
  await page.mouse.click(600, 600);
  await waitFor(page, 1);
});

const until = async (check) => {
  for (let i = 0; i < 60 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(check(), JSON.stringify(cloud));
};

test("with a Cloud key, a visitor's failures are sent, redacted, and the visitor sees nothing", async () => {
  const page = await open("/shop?email=ana@example.com");
  await get(page, "/api/key?access_token=abc123secret", "/api/limited", "/api/limited");
  await until(() => cloud.length === 1);
  const [sent] = cloud;
  assert.equal(sent.key, CLOUD_KEY);
  assert.deepEqual(sent.events.map((e) => [e.cause, e.route, e.status, e.count, e.page]).sort(), [
    ["bad_key", "/api/key", 401, 1, "/shop"],
    ["rate_limit", "/api/limited", 429, 2, "/shop"],
  ]);
  assert.ok(!/ana@|abc123secret|ghiJKL789/.test(JSON.stringify(cloud)));
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector("pearcrow-probe"), sessionStorage.length]), [false, 0]);
});

test("with a Cloud key: leaving sends at once, the owner's visit confirms the install, and off is only for the panel", async () => {
  let page = await open("/shop");
  await get(page, "/api/slow");
  await page.goto(`${base}/other`);
  await until(() => cloud.length === 1);
  assert.equal(cloud[0].events[0].cause, "timeout");
  await context.close();
  page = await open("/shop?pearcrow");
  await until(() => cloud.length === 2);
  assert.deepEqual([cloud[1].ping, cloud[1].events], [true, []]);
  await page.goto(`${base}/shop?pearcrow=off`);
  assert.equal(await page.locator("pearcrow-probe").count(), 0);
  await get(page, "/api/limited");
  await until(() => cloud.length === 3);
});

test("the free panel offers Cloud only after it found something, and a Cloud app never sees the offer", async () => {
  const page = await open("/checkout?pearcrow");
  await page.locator("pearcrow-probe .pill").click();
  const offer = page.locator("pearcrow-probe a[href*='/cloud']");
  assert.equal(await offer.count(), 0);
  await get(page, "/api/limited");
  await offer.waitFor();
  await context.close();
  const paid = await open("/shop?pearcrow");
  await paid.locator("pearcrow-probe .pill").click();
  await get(paid, "/api/limited");
  await paid.locator("pearcrow-probe .list li").first().waitFor();
  assert.equal(await paid.locator("pearcrow-probe a[href*='/cloud']").count(), 0);
});

test("a Cloud key sends nothing from the developer's own machine", async () => {
  const page = await open("/shop-local");
  await get(page, "/api/limited");
  await page.waitForTimeout(2300);
  assert.ok(page.requests.every((url) => url.startsWith(base)), page.requests.join("\n"));
  assert.equal(await page.evaluate(() => /native code/.test(String(fetch))), true);
});

test("the install line in the docs matches the file, or a published version while this one waits for its tag", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const version = /VERSION = "([\d.]+)"/.exec(PROBE)[1];
  const hash = `sha384-${createHash("sha384").update(PROBE).digest("base64")}`;
  // tags already on GitHub: the docs may only point to one of these, or to this file
  const published = { 
    "0.1.0": "sha384-NFlYEcQ7MmaqPz7FrEZvMcIk1lcSXAapWqT/yW0SErqqLbHIat6TnROuwfSM3yR/",
    "0.2.1": "sha384-OwhiLKgA2TkugR8wvtpxKuzRsSwDVMjGWDFkuBrbEq2XCV7ioCKz10nFKIP/5Ai/",
    "0.4.0": "sha384-273KD2ajyJpaOyYC/6CZPTobSwJJR/DyqaB2c9C5oR8cPRlvs4BZ3GZVxQWoqxoi",
  };
  const waiting = read("../CHANGELOG.md").includes(`## Pearcrow probe ${version} (unreleased)`);
  for (const file of ["../README.md", "../probe/README.md"]) {
    const [, tag, integrity] = /@probe-v([\d.]+)\/probe\/pearcrow\.js"\s+integrity="([^"]+)"/.exec(read(file));
    if (tag === version) assert.equal(integrity, hash, `${file} needs integrity="${hash}"`);
    else assert.ok(waiting && published[tag] === integrity, `${file} points to ${tag}, but this is ${version}`);
  }
});

test('it knows checkout and sign-up addresses in English and Portuguese', () => {
  const source = readFileSync(new URL('../probe/pearcrow.js', import.meta.url), 'utf8');
  const areaOf = new Function(`${source.match(/function areaOf\(route\) \{[\s\S]*?\n  \}/)[0]}; return areaOf;`)();
  for (const route of ['/api/checkout', '/api/pagamento', '/pagamentos/criar', '/assinatura', '/api/pix', '/api/criar_pix', '/pix-qrcode', '/cobrança', 'api.abacatepay.com/v1/billing/create']) assert.equal(areaOf(route), 'checkout', route);
  for (const route of ['/auth/v1/signup', '/api/cadastro', '/cadastrar', '/criar-conta', '/inscrição']) assert.equal(areaOf(route), 'signup', route);
  for (const route of ['/pixel', '/api/pixels', '/api/products', '/apagar', '/api/registros']) assert.equal(areaOf(route), '', route);
});

test("with a Cloud key: the last click, the error code and the stack go along, never what was typed", async () => {
  const page = await open("/shop");
  await page.evaluate(() => {
    document.body.innerHTML = '<input id="mail"><button id="pay">Create account ana@example.com</button><button id="private" data-pearcrow-ignore>Ana Souza</button>';
    document.getElementById("pay").onclick = () => fetch("/rest/v1/orders", { method: "POST" });
    document.getElementById("private").onclick = () => { setTimeout(function explode() { null.plan; }, 0); };
  });
  await page.fill("#mail", "typed-secret");
  await page.click("#pay");
  await until(() => cloud.length === 1);
  const [event] = cloud[0].events;
  assert.deepEqual([event.code, event.action], ["42501", 'clicked "Create account [email]"']);
  await context.close();

  const other = await open("/shop");
  await other.evaluate(() => {
    document.body.innerHTML = '<button data-pearcrow-ignore>Ana Souza</button>';
    document.querySelector("button").onclick = () => { const s = document.createElement("script"); s.src = "/crash.js?token=abc"; document.head.append(s); };
  });
  await other.route("**/crash.js*", (route) => route.fulfill({ contentType: "text/javascript", body: "function explode() { null.plan; }\nexplode();" }));
  await other.click("button");
  await until(() => cloud.length === 2);
  const [crash] = cloud[1].events;
  assert.equal(crash.action, "clicked a button or link");
  assert.match(crash.stack, /^explode \/crash\.js:1:\d+/);
  assert.ok(!/Ana|typed-secret|token|127\.0/.test(JSON.stringify(cloud)), JSON.stringify(cloud));
});

test("three quick clicks with no reaction are reported; a button that answers, even slowly or by scrolling, is not", async () => {
  const page = await open();
  await page.evaluate(() => {
    document.body.innerHTML = '<button id="dead">Subscribe</button><button id="count">0</button><button id="api">Save</button><button id="scroll">Next</button><a id="mail" href="mailto:a@b.co">Mail</a><div style="height:3000px"></div>';
    document.getElementById("count").onclick = (e) => { e.target.textContent = Number(e.target.textContent) + 1; };
    document.getElementById("api").onclick = () => fetch("/api/ok");
    document.getElementById("scroll").onclick = () => scrollBy(0, 50);
  });
  for (const id of ["count", "api", "scroll"]) {
    await page.click(`#${id}`, { clickCount: 3, delay: 20 });
    await page.waitForTimeout(1200);
  }
  await page.evaluate(() => scrollTo(0, 0));
  await page.waitForTimeout(2600);
  assert.deepEqual(await findings(page), []);
  await page.click("#dead");
  await page.waitForTimeout(1300);
  assert.deepEqual(await findings(page), [], "one click is not enough");
  await page.waitForTimeout(1300);
  await page.click("#dead", { clickCount: 3, delay: 20 });
  const [found] = await waitFor(page, 1);
  assert.deepEqual([found.cause, found.message], ["dead_click", '"Subscribe" was clicked several times and nothing happened.']);
});

test("a broken link inside the app is reported, a 404 someone typed is not", async () => {
  const page = await open("/gone");
  await page.waitForTimeout(2300);
  assert.equal(cloud.length, 0);
  await page.goto(`${base}/shop`);
  await page.evaluate(() => { document.body.innerHTML = '<a href="/gone">Plans</a>'; });
  await page.click("a");
  await until(() => cloud.length === 1);
  const [event] = cloud[0].events;
  assert.deepEqual([event.cause, event.route, event.status, event.message], ["not_found", "/gone", 404, "This page was opened from /shop"]);
});

test("noise from around the app is left out", async () => {
  const page = await open();
  await page.evaluate(() => {
    for (const message of ["undefined is not an object (evaluating 'window.webkit.messageHandlers')", "Can't find variable: __firefox__", "window.ethereum is undefined"]) window.dispatchEvent(new ErrorEvent("error", { message, error: new Error(message) }));
    window.dispatchEvent(new ErrorEvent("error", { message: "real", error: new Error("real") }));
  });
  assert.deepEqual((await waitFor(page, 1)).map((f) => f.message), ["real"]);
});

test("?pearcrow=test sends one test event, also from the developer's machine, and nothing else from there", async () => {
  await open("/shop?pearcrow=test");
  await until(() => cloud.length === 1);
  assert.deepEqual([cloud[0].ping, cloud[0].events.length, cloud[0].events[0].test], [true, 1, true]);
  await context.close();
  context = await browser.newContext();
  const page = await context.newPage();
  const sent = [];
  await page.route("https://pearcrow.com/**", (route) => { sent.push(JSON.parse(route.request().postData())); return route.fulfill({ status: 204 }); });
  await page.goto(`${base}/shop-local?pearcrow=test`);
  await get(page, "/api/limited");
  await page.waitForTimeout(2300);
  assert.deepEqual(sent.map((b) => b.events.map((e) => e.test)), [[true]]);
});

test("the badge only shows when the owner turns it on", async () => {
  let page = await open("/shop");
  assert.equal(await page.locator("pearcrow-badge").count(), 0);
  await context.close();
  page = await open("/shop-badge");
  await page.locator("pearcrow-badge").waitFor({ state: "attached" });
});
