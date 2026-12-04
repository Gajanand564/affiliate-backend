const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { spawn } = require("node:child_process");

test("MongoDB event writes and counters use individual document operations", async () => {
  const calls = [];
  const collection = {
    insertOne: async (record) => calls.push(["insert", record]),
    updateOne: async (filter, update) => calls.push(["update", filter, update]),
    deleteOne: async (filter) => calls.push(["delete", filter]),
  };
  class MongoClient {
    async connect() { return this; }
    db() { return { collection: () => collection }; }
  }
  const context = {
    require: (name) => name === "mongodb" ? { MongoClient } : require(name),
    process: { env: { MONGODB_URI: "mongodb://test" } },
    __dirname, module: { exports: {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "db.js"), "utf8"), context);
  const db = context.module.exports;
  await db.append("clicks.json", { id: "event-1" });
  await db.increment("deals.json", "deal-1", "clicks", { lastClickedAt: "now" });
  await db.remove("subscribers.json", "subscriber-1");
  assert.equal(calls[0][0], "insert");
  assert.equal(calls[1][1].id, "deal-1");
  assert.equal(calls[1][2].$inc.clicks, 1);
  assert.equal(calls[1][2].$set.lastClickedAt, "now");
  assert.equal(calls[2][0], "delete");
});

test("concurrent subscriptions and clicks persist without losing records", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealzone-tracking-"));
  fs.writeFileSync(path.join(dir, "users.json"), JSON.stringify([{ id: "test-admin" }]));
  fs.writeFileSync(path.join(dir, "deals.json"), JSON.stringify([
    { id: "test-deal", asin: "B012345678", affiliateUrl: "https://www.amazon.com/dp/B012345678", clicks: 0 },
  ]));
  const port = 19000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, VERCEL: "", MONGODB_URI: "", PORT: String(port), DATA_DIR: dir, UPLOADS_DIR: path.join(dir, "uploads"), AUTOMATION_KEY: 'offline-social-key' },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const closed = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Server did not start")), 10000);
    child.stdout.on("data", () => { clearTimeout(timeout); resolve(); });
    child.once("error", reject);
    child.once("exit", (code) => { if (code) reject(new Error(`Server exited ${code}`)); });
  });
  const base = `http://127.0.0.1:${port}/api`;
  const subscriptions = await Promise.all(Array.from({ length: 40 }, (_, i) => fetch(`${base}/subscribers`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `person${i}@example.com` }),
  })));
  assert.ok(subscriptions.every((response) => response.status === 201));
  const clicks = await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/deals/test-deal/track-click`, { method: "POST" })));
  assert.ok(clicks.every((response) => response.status === 200));
  const read = (file) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  assert.equal(read("subscribers.json").length, 40);
  assert.equal(read("clicks.json").length, 40);
  assert.equal(read("deals.json")[0].clicks, 40);
  const redirect = await fetch(`${base}/go/B012345678?src=pinterest`, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  assert.match(redirect.headers.get("location"), /tag=budgethome0f3-20/);
  assert.equal(read("clicks.json").length, 41);
  assert.equal(read("clicks.json")[40].source, "pinterest");
  const socialClick = await fetch(`${base}/go/B012345678?utm_source=instagram&utm_campaign=profile&utm_content=towels`, { redirect: 'manual' });
  assert.equal(socialClick.status, 302);
  assert.equal(read('clicks.json')[41].source, 'instagram');
  assert.equal(read('clicks.json')[41].campaign, 'profile');

  const socialPost = { platform: 'instagram', asin: 'B012345678', publishedId: '1234567890',
    permalink: 'https://www.instagram.com/p/reviewed/', title: 'Reviewed product',
    tip: 'Check dimensions before ordering.', publishedAt: new Date().toISOString() };
  const importPost = (body, key = 'offline-social-key') => fetch(`${base}/social-posts/import`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-automation-key': key }, body: JSON.stringify(body),
  });
  assert.equal((await importPost(socialPost, 'wrong-key')).status, 401);
  assert.equal((await importPost({ ...socialPost, permalink: 'https://untrusted.example/post' })).status, 400);
  assert.equal((await importPost(socialPost)).status, 200);
  assert.equal((await importPost(socialPost)).status, 200);
  const publicPosts = await (await fetch(`${base}/social-posts`)).json();
  assert.equal(publicPosts.length, 1);
  assert.equal(publicPosts[0].instagram, socialPost.permalink);
  assert.equal(read('social_posts.json').length, 1);
  assert.equal((await fetch(`${base}/growth-summary`)).status, 401);
  const growth = await fetch(`${base}/growth-summary`, { headers: { 'x-automation-key': 'offline-social-key' } });
  assert.equal(growth.status, 200);
  assert.equal(growth.headers.get('cache-control'), 'no-store');
  const summary = await growth.json();
  assert.equal(summary.channels.find((row) => row.source === 'instagram').amazonClicks, 1);
  assert.equal(summary.products.find((row) => row.source === 'instagram').asin, 'B012345678');
  assert.equal(JSON.stringify(summary).includes('userAgent'), false);
});

test("catalog reads filter by ASIN list and limit, and public reads are CDN-cacheable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealzone-catalog-"));
  fs.writeFileSync(path.join(dir, "users.json"), JSON.stringify([{ id: "test-admin" }]));
  fs.writeFileSync(path.join(dir, "deals.json"), JSON.stringify([
    { id: "a", asin: "B000000001", category: "decor", affiliateUrl: "https://www.amazon.com/dp/B000000001" },
    { id: "b", asin: "B000000002", category: "decor", affiliateUrl: "https://www.amazon.com/dp/B000000002" },
    { id: "c", asin: "B000000003", category: "lighting", affiliateUrl: "https://www.amazon.com/dp/B000000003" },
  ]));
  const port = 19000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, VERCEL: "", MONGODB_URI: "", PORT: String(port), DATA_DIR: dir, UPLOADS_DIR: path.join(dir, "uploads") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const closed = new Promise((r) => child.once("exit", r)); child.kill(); await closed; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => child.stdout.on("data", (d) => /port|running|listening/i.test(String(d)) && resolve()));
  const base = `http://127.0.0.1:${port}/api`;
  const get = async (q) => (await fetch(`${base}/deals${q}`)).json();
  assert.deepEqual((await get("?asins=B000000003,b000000001,bad")).map((d) => d.id).sort(), ["a", "c"]);
  assert.deepEqual((await get("?category=decor&exclude=a&limit=5")).map((d) => d.id), ["b"]);
  assert.equal((await get("?limit=1")).length, 1);
  const response = await fetch(`${base}/deals`);
  assert.match(response.headers.get("cache-control"), /s-maxage=3600/);
  const admin = await fetch(`${base}/deals`, { headers: { Authorization: "Bearer x" } });
  assert.doesNotMatch(admin.headers.get("cache-control") || "", /s-maxage/);
});

test("pin links send India to an Amazon.in search and everyone else to the Amazon.com product", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealzone-country-"));
  fs.writeFileSync(path.join(dir, "users.json"), JSON.stringify([{ id: "test-admin" }]));
  fs.writeFileSync(path.join(dir, "deals.json"), JSON.stringify([
    { id: "a", asin: "B000000001", title: "Rattan Table Lamp, 18\" Boho", category: "lighting", affiliateUrl: "https://www.amazon.com/dp/B000000001?tag=old" },
  ]));
  const port = 19000 + Math.floor(Math.random() * 10000);
  // VERCEL=1 so the edge country header is trusted, as in production.
  const child = spawn(process.execPath, ["-e", `require("http").createServer(require(${JSON.stringify(path.join(__dirname, "server.js"))})).listen(${port}, () => console.log("listening"))`], {
    env: { ...process.env, VERCEL: "1", MONGODB_URI: "", DATA_DIR: dir, UPLOADS_DIR: path.join(dir, "uploads") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const closed = new Promise((r) => child.once("exit", r)); child.kill(); await closed; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => child.stdout.on("data", (d) => /listening/.test(String(d)) && resolve()));
  const go = (asin, query, country) => fetch(`http://127.0.0.1:${port}/api/go/${asin}?${query}`,
    { redirect: "manual", headers: country ? { "x-vercel-ip-country": country } : {} });

  const india = await go("B000000001", "src=pinterest&route=country", "IN");
  assert.equal(india.status, 302);
  const inUrl = new URL(india.headers.get("location"));
  assert.equal(inUrl.hostname, "www.amazon.in");
  assert.equal(inUrl.searchParams.get("tag"), "homedealzone-21");
  assert.equal(inUrl.searchParams.get("k"), "Rattan Table Lamp 18 Boho");
  assert.equal(india.headers.get("cache-control"), "no-store");

  for (const [query, country] of [["src=pinterest&route=country", "US"], ["src=pinterest&route=country", "DE"], ["src=pinterest&route=country", ""], ["src=site&js=1", "IN"]]) {
    const response = await go("B000000001", query, country);
    assert.equal(response.headers.get("location"), "https://www.amazon.com/dp/B000000001?tag=budgethome0f3-20", `${query} ${country}`);
  }
  const missing = await go("B000000009", "route=country", "IN");
  assert.equal(missing.headers.get("location"), "https://www.amazon.com/dp/B000000009?tag=budgethome0f3-20");
  assert.equal((await go("B000000009", "src=site", "US")).status, 404);

  const clicks = JSON.parse(fs.readFileSync(path.join(dir, "clicks.json"), "utf8"));
  assert.deepEqual(clicks.map((c) => [c.country, c.destination]),
    [["IN", "amazon.in"], ["US", "amazon.com"], ["DE", "amazon.com"], ["", "amazon.com"], ["IN", "amazon.com"]]);
});

test("crawlers and click bursts reach Amazon without the affiliate tag and are not counted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dealzone-burst-"));
  fs.writeFileSync(path.join(dir, "users.json"), JSON.stringify([{ id: "test-admin" }]));
  const deals = Array.from({ length: 16 }, (_, i) => {
    const asin = `B0000000${String(i).padStart(2, "0")}`;
    return { id: `d${i}`, asin, title: `Lamp ${i}`, affiliateUrl: `https://www.amazon.com/dp/${asin}`, clicks: 0 };
  });
  fs.writeFileSync(path.join(dir, "deals.json"), JSON.stringify(deals));
  const port = 19000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, VERCEL: "", MONGODB_URI: "", PORT: String(port), DATA_DIR: dir, UPLOADS_DIR: path.join(dir, "uploads"), AUTOMATION_KEY: "offline-social-key" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const closed = new Promise((r) => child.once("exit", r)); child.kill(); await closed; }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => child.stdout.on("data", (d) => /port|running|listening/i.test(String(d)) && resolve()));
  const base = `http://127.0.0.1:${port}/api`;
  const browser = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
  const go = (asin, ua = browser, query = "src=site&js=1") => fetch(`${base}/go/${asin}?${query}`, { redirect: "manual", headers: { "user-agent": ua } });
  const tagOf = (response) => new URL(response.headers.get("location")).searchParams.get("tag");

  assert.equal(tagOf(await go("B000000000", "Googlebot/2.1")), null);
  const tags = [];
  for (const deal of deals) tags.push(tagOf(await go(deal.asin)));
  assert.deepEqual(tags.slice(0, 14), Array(14).fill("budgethome0f3-20"));
  assert.deepEqual(tags.slice(14), [null, null]);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, "clicks.json"), "utf8"));
  assert.equal(stored.filter((c) => c.burst).length, 2);
  // A guide button read from the prerendered HTML (no js=1, no visitor ID) is a crawler.
  assert.equal(tagOf(await go("B000000001", browser, "src=site")), null);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "clicks.json"), "utf8")).at(-1).botReason, "no_browser_marker");
  const summary = await (await fetch(`${base}/growth-summary`, { headers: { "x-automation-key": "offline-social-key" } })).json();
  assert.equal(summary.channels.length, 0);
  assert.equal(summary.botClicksExcluded, 18);
});
