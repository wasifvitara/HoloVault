// "Ask Claude" through the owner's server, with both halves real: the built app in Chrome, tapped
// as the owner would, and the Edge Function on the local stack (supabase/README.md, section 8).
//
//   npm run test:cloud-claude-app    (needs the local stack: npx supabase start)
//
// test/claude-server.mjs runs the app against a made-up server, and claude.mjs runs scripts
// against the real one. This is where the two would disagree. Only Anthropic is a stand-in, on
// this computer, and the key is made up: nothing is sent to Anthropic and nothing is paid for.
//
// The page is at the app's own address, because the function lets in no other. Chrome is told that
// this address is this computer, and that there is no other host, so nothing in between touches a
// request: Playwright's own interception would answer preflights itself.
// The app's cloud address is a relay here that writes down every request and passes it on as it
// is. The local gateway allows every page, which a hosted one does not, so for one check the
// relay goes past it to the function.
//
// Users, a registered owner and cleaning up are as in claude.mjs: it refuses to run where a real
// owner is registered unless ALLOW_OWNER_RESET=1. Do not run the two at once.
// SHOTS=<folder> keeps a picture of each step.
import { chromium } from "playwright";
import { build, preview } from "vite";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { ASKED, SCHEMA } from "../../supabase/functions/_shared/card.js";
import { ORIGIN, params } from "../../supabase/functions/ask-claude/rules.js";
import {
  arrived,
  asideFor,
  BASE,
  brief,
  changed,
  check,
  closeAll,
  COST,
  DB,
  DEFAULT,
  error,
  fixture,
  KEY,
  listen,
  OPUS,
  prepare,
  PUB,
  REAL,
  req,
  rows,
  rpc,
  run,
  RUNTIME,
  secrets,
  sends,
  serve,
  sql,
  standsIn,
  state,
} from "./claude-stack.mjs";

if (REAL) {
  console.error("This suite never asks Anthropic. CLAUDE_REAL is for claude.mjs.");
  process.exit(2);
}
const ASK = "/functions/v1/ask-claude";

// ---- Anthropic's stand-in ----------------------------------------------------------
// The next answers, in order, and then the last one again.
let answers = [];
const standIn = standsIn((r) => (answers.length > 1 ? answers.shift() : answers[0])(r));
const card = (name, number, wear = []) => ({
  name,
  number,
  printed_total: "102",
  set_name: "Base Set",
  confidence: "high",
  wear,
});
const reads = (out) =>
  sends(200, changed({ content: [{ type: "text", text: JSON.stringify(out) }] }));

// Only what is written down is unpacked: the app gets the bytes as they came.
const unpack = { br: brotliDecompressSync, gzip: gunzipSync, zstd: zstdDecompressSync };
// ---- The relay ------------------------------------------------------------------------
const hits = [];
let past = false; // the function without the gateway in front of it
const relay = createServer(async (q, r) => {
  const parts = [];
  for await (const c of q) parts.push(c);
  const body = Buffer.concat(parts);
  const hit = { method: q.method, path: q.url, headers: q.headers, raw: body.toString(), past };
  hits.push(hit);
  const seen = (status, headers, text) => {
    Object.assign(hit, { status, answered: headers });
    try {
      hit.json = JSON.parse(text);
    } catch {}
    for (const k of ["access_token", "refresh_token"]) if (hit.json?.[k]) secrets.add(hit.json[k]);
  };
  // Chrome itself repeats a request if a connection it was using again closes before any answer.
  // Without reuse, only what the app sends is counted.
  const headers = { ...q.headers, connection: "close" };
  if (past && q.url === ASK) {
    // From inside Docker's network, byte for byte both ways.
    const through = spawn("docker", [
      "exec",
      "-i",
      DB,
      "bash",
      "-c",
      `exec 3<>/dev/tcp/${RUNTIME}/8081; cat <&3 & cat >&3; wait`,
    ]);
    const out = [];
    through.stdout.on("data", (d) => out.push(d));
    through.on("close", () => {
      const all = Buffer.concat(out),
        [head] = all.toString("latin1").split("\r\n\r\n"),
        [first, ...lines] = head.split("\r\n");
      seen(
        Number(first.split(" ")[1]),
        Object.fromEntries(
          lines.map((l) => [l.split(":")[0].toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]),
        ),
        "",
      );
      r.socket?.end(all);
    });
    const lines = Object.entries(headers).map(([k, v]) => k + ": " + v + "\r\n");
    through.stdin.write(`${q.method} /ask-claude HTTP/1.1\r\n${lines.join("")}\r\n`);
    through.stdin.end(body);
    return;
  }
  const on = request(BASE + q.url, { method: q.method, headers }, async (a) => {
    const back = [];
    for await (const c of a) back.push(c);
    const all = Buffer.concat(back);
    const plain = all.length && unpack[a.headers["content-encoding"]];
    seen(a.statusCode, a.headers, (plain ? plain(all) : all).toString());
    r.writeHead(a.statusCode, { ...a.headers, connection: "close" });
    r.end(all);
  });
  on.on("error", () => r.destroy());
  on.end(body);
});
const sent = (part) => hits.filter((h) => h.method !== "OPTIONS" && h.path.startsWith(part));
const asked = () => sent(ASK);
const bearer = (hit) => hit.headers.authorization.replace("Bearer ", "");

let browser, site, outDir;
async function main() {
  const { A, B, asA } = await prepare();
  await serve({ ANTHROPIC_API_KEY: KEY, CLAUDE_STAND_IN_PORT: await listen(standIn) });
  await new Promise((ok) => relay.listen(0, "127.0.0.1", ok));
  const cloud = "http://127.0.0.1:" + relay.address().port;

  // ---- The build, at the app's own address ------------------------------------------------
  outDir = await mkdtemp(join(tmpdir(), "holovault-claude-app-"));
  const host = new URL(ORIGIN).hostname,
    certificate = join(outDir, "cert.pem"),
    secret = join(outDir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=" + host,
      "-addext",
      "subjectAltName=DNS:" + host,
      "-keyout",
      secret,
      "-out",
      certificate,
    ],
    { stdio: "ignore" },
  );
  // Passes over .local/cloud.json, which names a real project.
  Object.assign(process.env, { HOLO_CLOUD: "env", HOLO_CLOUD_URL: cloud, HOLO_CLOUD_KEY: PUB });
  const config = { logLevel: "error", build: { outDir: join(outDir, "app"), emptyOutDir: true } };
  await build(config);
  const html = await readFile(join(outDir, "app", "index.html"), "utf8");
  assert(html.includes("connect-src 'self' " + cloud), "the build names another cloud");
  assert(!/supabase\.co|anthropic/i.test(html));
  site = await preview({
    ...config,
    preview: {
      host: "127.0.0.1",
      port: 4197,
      strictPort: true,
      allowedHosts: [host],
      https: { cert: await readFile(certificate), key: await readFile(secret) },
    },
  });
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: [
      `--host-resolver-rules=MAP ${host}:443 127.0.0.1:4197, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`,
    ],
  });
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    ignoreHTTPSErrors: true,
  });
  const p = await ctx.newPage();
  p.setDefaultTimeout(20000);
  const errors = [],
    elsewhere = [];
  p.on("pageerror", (e) => errors.push(String(e)));
  p.on("request", (r) => {
    const { origin, protocol } = new URL(r.url());
    if (/^https?:$/.test(protocol) && ![ORIGIN, cloud].includes(origin)) elsewhere.push(r.url());
  });
  p.on("dialog", (d) => d.accept());
  // The shell: it has no key, and is asked for nothing but that.
  const heard = [];
  await ctx.exposeFunction("shellHears", (text) => {
    const m = /^claude:([a-z]+):([0-9a-f]{16})/.exec(text);
    if (!m) return null;
    heard.push(m[1]);
    return `claude:${m[1]}:${m[2]}:${JSON.stringify({ key: false, ...state(0, 0) })}`;
  });
  await ctx.addInitScript(() =>
    addEventListener("load", () => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = async (e) => {
        const out = await window.shellHears(String(e.data));
        if (out) port1.postMessage(out);
      };
      window.postMessage("vault", "*", [port2]);
      // As the shell says at the end of every load: the app is in use.
      window.resumeVaultCamera();
    }),
  );

  // ---- The page ------------------------------------------------------------------------------
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (label) => p.getByLabel(label, { exact: true });
  const text = (t) => p.getByText(t, { exact: true });
  const panel = p.getByRole("region", { name: "Card match" });
  const read = p.getByRole("region", { name: "What Claude read" });
  const sendIt = button("Send this photo to Claude");
  const warned = panel.locator(".askClaude .idWarn");
  const signInButton = button("Sign in to your server");
  const signedIn = text("Signed in to your server");
  const facts = () => read.locator("dd").allInnerTexts();
  // Looks at one table, photos left out. Nothing is done to the app this way, but for the two
  // places that say so.
  const table = (name, change = null) =>
    p.evaluate(
      ([name, change]) =>
        new Promise((ok) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result,
              tx = db.transaction(name, "readwrite"),
              s = tx.objectStore(name);
            if (change)
              s.get(change.id).onsuccess = (g) => s.put({ ...g.target.result, ...change });
            s.getAll().onsuccess = (g) => {
              const rows = g.target.result.map(({ blob, ...r }) => r);
              tx.oncomplete = () => (db.close(), ok(rows));
            };
          };
        }),
      [name, change],
    );
  async function until(what, good) {
    for (let i = 0; i < 400; i++) {
      if (await good()) return;
      await p.waitForTimeout(25);
    }
    assert.fail("never happened: " + what);
  }
  const closed = () => p.locator(".sheet").waitFor({ state: "detached" });
  const close = async () => {
    await field("Close").click();
    await closed();
  };
  const reload = async () => {
    await p.reload();
    await p.locator("nav").waitFor();
  };
  let shots = 0;
  const shot = async (name) => {
    if (process.env.SHOTS)
      await p.screenshot({ path: `${process.env.SHOTS}/app-${++shots}-${name}.png` });
  };
  // One thing after another on one page: after a failure the next starts from a fresh page.
  const step = (name, fn) =>
    check(name, async () => {
      try {
        await fn();
      } catch (e) {
        await shot("failed").catch(() => {});
        past = false;
        await reload();
        throw e;
      }
    });
  // A plain card of one colour, so that the phone can read nothing on it and a picture that has
  // arrived can be told from the others.
  async function add(name, shade) {
    const picture = await p.evaluate(async (shade) => {
      const c = document.createElement("canvas");
      c.width = 1074;
      c.height = 1500;
      const g = c.getContext("2d");
      g.fillStyle = shade;
      g.fillRect(0, 0, 1074, 1500);
      const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
      return [...new Uint8Array(await blob.arrayBuffer())];
    }, shade);
    await button("Scan").click();
    await button("Enter manually").click();
    await p
      .locator(".sheet .links input[type=file]")
      .first()
      .setInputFiles({ name: "card.png", mimeType: "image/png", buffer: Buffer.from(picture) });
    await button("Identify card").waitFor();
    await field("Name").fill(name);
    await button("Save item").click();
    await closed();
  }
  // What a picture that was sent looks like: its size, and its colour in the middle.
  const look = (image) =>
    p.evaluate(async (image) => {
      const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0)),
        img = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" })),
        c = new OffscreenCanvas(img.width, img.height).getContext("2d");
      c.drawImage(img, 0, 0);
      const at = c.getImageData(img.width >> 1, img.height >> 1, 1, 1).data;
      return { size: [img.width, img.height], colour: [...at].slice(0, 3) };
    }, image);
  const rgb = (shade) => [1, 3, 5].map((i) => parseInt(shade.slice(i, i + 2), 16));
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 8);
  const openItem = async (name) => {
    await button("Collection").click();
    await text(name).first().click();
    await button("Identify card").click();
    await panel.waitFor({ timeout: 60000 });
  };
  const settings = async () => {
    await field("Settings").click();
    await p.locator("h2", { hasText: /^Claude$/ }).waitFor();
  };
  const signIn = async ({ email, password }) => {
    await field("Email").fill(email);
    await field("Password").fill(password);
    await signInButton.click();
  };

  // ---- What the server has -----------------------------------------------------------------------
  // Asked directly, in the owner's own other session.
  const direct = async () => {
    const r = await rpc("claude_state", {}, asA);
    assert.equal(r.status, 200, brief(r));
    return r.json;
  };
  const dollars = (nano) =>
    "US$" +
    (nano / 1e9).toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const line = (s) => {
    const [y, m] = s.month.split("-").map(Number);
    const month = new Date(y, m - 1).toLocaleDateString("en-AU", {
      month: "long",
      year: "numeric",
    });
    return `${month}: ${s.requests} ${s.requests === 1 ? "request" : "requests"}, ${dollars(s.spent)} of ${dollars(s.budget)} counted.`;
  };
  // Settings shows what the server has: to the nano-dollar in what the app was told, and as far as
  // it is written out on the screen.
  const shows = async (want) => {
    const now = await direct();
    assert.deepEqual(now, want, "the server's own count");
    const told = () => sent("/rest/v1/rpc/claude_state"),
      n = told().length;
    await settings();
    await signedIn.waitFor();
    // The screen can be right already, from the answer to the last photo. Settings asks anyway.
    await until("the app has asked", () => told().at(n)?.status);
    assert.deepEqual(told().at(n).json, now, "what the app was told");
    await p.getByText(line(now)).waitFor();
    assert.equal(
      await field("Monthly budget in US dollars").inputValue(),
      String(now.budget / 1e9),
    );
    await close();
  };
  let spent = 0,
    requests = 0;
  // One tap on the button, and what the server made of it. counted: in nano-dollars, or null if
  // nothing reached Anthropic's stand-in and nothing was counted.
  const tap = async (reply, counted, budget = DEFAULT) => {
    answers = [reply];
    const n = [asked().length, arrived.length, rows().length],
      more = counted === null ? 0 : 1;
    await sendIt.click();
    await until("it is answered", () => asked().at(n[0])?.status);
    await p.getByText("Claude is reading the photo").waitFor({ state: "detached" });
    assert.deepEqual(
      [asked().length, arrived.length, rows().length],
      [n[0] + 1, n[1] + more, n[2] + more],
      "asked, arrived and counted",
    );
    spent += counted ?? 0;
    requests += more;
    const want = state(spent, requests, budget);
    assert.deepEqual(await direct(), want);
    return want;
  };

  await p.goto(ORIGIN);
  await p.locator("nav").waitFor();
  // The daily price check has run, so any request seen from here on is ours.
  await table("meta", { id: "checked", time: Date.now() });
  await reload();
  elsewhere.length = 0;

  // ---- Signing in ----
  await step(
    "signing in through the app shows the server's own month, and turns nothing else on",
    async () => {
      assert.equal(await p.evaluate(() => location.origin), ORIGIN);
      await add("First", "#5a4a3c");
      await settings();
      await p
        .getByRole("group", { name: "Where your Anthropic key is kept" })
        .getByRole("button", { name: /^On your server/ })
        .click();
      await signInButton.waitFor();
      assert.deepEqual(hits, [], "something was asked before signing in");
      await signIn({ email: A.email, password: "not the password" });
      await text("That email and password were not accepted.").waitFor();
      await signIn(B);
      await text(
        "This account is not the owner of your server, so it is of no use here.",
      ).waitFor();
      await until(
        "the stranger is signed out",
        () => sent("/auth/v1/logout").at(-1)?.status === 204,
      );
      hits.length = 0;
      await signIn(A);
      await signedIn.waitFor();
      await text(A.email).waitFor();
      await shot("signed-in");
      await text("Set up cloud sync").waitFor();
      await close();
      await shows(state(0, 0));
      assert.deepEqual(
        [...new Set(sent("/").map((h) => h.path))],
        ["/auth/v1/token?grant_type=password", "/rest/v1/rpc/claude_state"],
      );
      assert.deepEqual(
        (await table("syncstate")).map((r) => r.id).filter((id) => /^(auth|config|keys)/.test(id)),
        ["auth:session"],
      );
      assert.deepEqual(await table("outbox"), []);
    },
  );
  const vault = () =>
    sql(`select (select count(*) from public.vault_meta where owner = '${A.id}')
      + (select count(*) from public.vault_items where owner = '${A.id}')
      + (select count(*) from public.vault_photos where owner = '${A.id}')
      + (select count(*) from storage.objects where name like '${A.id}/%')`);
  await check("no vault, row or object is made on the server by signing in", () =>
    assert.equal(vault(), "0"),
  );

  // ---- One photo -----
  await step(
    "one photo goes all the way, its reading comes back, and the count moves by its cost",
    async () => {
      await openItem("First");
      await sendIt.waitFor();
      assert.equal(await panel.locator(".idName").count(), 0, "matched before it was read");
      const now = await tap(sends(200, fixture(OPUS)), COST[OPUS]);
      await read.waitFor();
      // What left the phone, and what reached Anthropic's stand-in.
      const [hit] = asked(),
        [q] = arrived,
        { image, ...rest } = JSON.parse(hit.raw);
      assert.deepEqual([hit.status, rest], [200, { model: OPUS, asked: ASKED }]);
      assert.equal(hit.headers.origin, ORIGIN);
      assert.equal(q.method + " " + q.url, "POST /v1/messages");
      assert.equal(q.headers.authorization, "Bearer " + KEY);
      assert.deepEqual(
        JSON.parse(q.body),
        JSON.parse(JSON.stringify(params(OPUS, image, jsonSchemaOutputFormat(SCHEMA)))),
      );
      const { size, colour } = await look(image);
      assert.equal(Math.max(...size), 1400);
      assert(near(colour, rgb("#5a4a3c")), "another photo: " + colour);
      assert.deepEqual(
        q.held.map((r) => [r.aside, r.open]),
        [[asideFor(OPUS, image), true]],
        "set aside before it was sent",
      );
      // What came back, and what the app made of it.
      assert.equal(hit.json.status, "ok");
      assert.deepEqual(hit.json.state, now);
      assert.deepEqual(await facts(), ["Charizard", "4/102", "Base Set", "high"]);
      await read.getByText("Read by Claude Opus 5.6").waitFor();
      assert.equal(await field("Name on the card").inputValue(), "Charizard");
      assert.equal(await field("Number on the card").inputValue(), "4/102");
      await panel.locator(".idName", { hasText: /^Charizard$/ }).waitFor();
      await panel.getByText("Number 4 matches").waitFor();
      await shot("reading");
      await close();
      await shows(now);
    },
  );

  await step("the same photo again is answered from the phone, also after a restart", async () => {
    const n = [asked().length, arrived.length];
    for (const again of [async () => {}, reload]) {
      await again();
      await openItem("First");
      await read.waitFor();
      assert.deepEqual(await facts(), ["Charizard", "4/102", "Base Set", "high"]);
      assert.equal(await sendIt.count(), 0);
      await close();
    }
    assert.deepEqual([asked().length, arrived.length], n);
    await shows(state(spent, requests));
  });

  // ---- The budget ----
  const setBudget = async (amount) => {
    await settings();
    await signedIn.waitFor();
    const box = field("Monthly budget in US dollars");
    await p.getByText(/ counted\. This is your server’s own count/).waitFor();
    await box.fill(String(amount));
    await button("Save budget").click();
    await text("Claude budget saved").waitFor();
    await close();
    await shows(state(spent, requests, amount * 1e9));
  };
  await step(
    "a budget lowered in the app holds on the server, and can be raised again",
    async () => {
      await add("Second", "#3c5a4a");
      await setBudget(0.05);
      assert(asideFor(OPUS, "") > 0.05e9);
      await openItem("Second");
      await tap(reads({}), null, 0.05e9);
      assert.equal(asked().at(-1).json.status, "budget");
      await warned
        .filter({
          hasText:
            "Not enough of this month’s Claude budget of US$0.05 is left for this model, so the photo was not sent to Anthropic and nothing was charged.",
        })
        .waitFor();
      await shot("budget");
      await close();
      await setBudget(5);
    },
  );

  // ---- What can go wrong at Anthropic ----
  await step(
    "a refusal, a released error and a kept one: the right sentence and the right count",
    async () => {
      await openItem("Second");
      const aside = asideFor(OPUS, "");
      for (const [reply, counted, want] of [
        [
          sends(200, changed({ stop_reason: "refusal", content: [] })),
          COST[OPUS],
          "Claude declined to read this photo. The photo was sent and is charged.",
        ],
        [
          sends(429, error("rate_limit_error")),
          0,
          "Anthropic has reached a limit for the key on your server. The photo was sent but not read, and should not be charged.",
        ],
        [
          sends(529, error("overloaded_error")),
          aside,
          "Claude is not available at the moment. The photo was sent but not read, and may still be charged.",
        ],
        [
          sends(400, error("invalid_request_error", "Your credit balance is too low.")),
          0,
          "Anthropic said: “Your credit balance is too low.”",
        ],
      ]) {
        await tap(reply, counted);
        await warned.filter({ hasText: want }).waitFor();
        assert.equal(await read.count(), 0);
      }
      await shot("refused");
      await close();
      await shows(state(spent, requests));
    },
  );

  // ---- Who is asking ----
  await step(
    "a token the function will not have is renewed once, and the photo is read once",
    async () => {
      // As if it had expired: the app's own is damaged, its renewal is left alone.
      const [{ access_token }] = (await table("syncstate")).filter((r) => r.id === "auth:session");
      await table("syncstate", { id: "auth:session", access_token: access_token.slice(0, -6) });
      await openItem("Second");
      const n = hits.length,
        there = arrived.length;
      answers = [sends(200, fixture(OPUS))];
      await sendIt.click();
      await read.waitFor();
      spent += COST[OPUS];
      requests++;
      assert.deepEqual(
        hits
          .slice(n)
          .filter((h) => h.method !== "OPTIONS")
          .map((h) => [h.path, h.status]),
        [
          [ASK, 401],
          ["/auth/v1/token?grant_type=refresh_token", 200],
          [ASK, 200],
        ],
      );
      const [first, second] = asked().slice(-2);
      assert.deepEqual(first.json, { error: "unauthorized" });
      assert.equal(first.raw, second.raw);
      assert.equal(arrived.length, there + 1);
      await close();
      await shows(state(spent, requests));
    },
  );

  await step(
    "Chrome lets the app's page in on the function's own word, without the gateway's",
    async () => {
      await add("Third", "#4a3c5a");
      await openItem("Third");
      // So that Chrome asks for permission anew: what the gateway gave is good for five seconds.
      await p.waitForTimeout(6000);
      const n = hits.length;
      past = true;
      await tap(reads(card("Blastoise", "2")), COST[OPUS]);
      await read.waitFor();
      past = false;
      assert.deepEqual(await facts(), ["Blastoise", "2/102", "Base Set", "high"]);
      const mine = hits.slice(n).filter((h) => h.path === ASK);
      assert.deepEqual(
        mine.map((h) => [h.method, h.status, h.past]),
        [
          ["OPTIONS", 204, true],
          ["POST", 200, true],
        ],
      );
      for (const h of mine) assert.equal(h.answered["access-control-allow-origin"], ORIGIN);
      await close();
      await shows(state(spent, requests));
    },
  );

  // ---- Signed out ----
  const CARDS = [
    ["Card 1", "#203a66", card("Charizard", "4", ["whitening along the top edge"])],
    ["Card 2", "#663a20", card("Venusaur", "15")],
    ["Card 3", "#20663a", card("Alakazam", "1")],
  ];
  await step(
    "a session ended elsewhere: the next photo is stopped, and the app says why",
    async () => {
      for (const [name, shade] of CARDS) await add(name, shade);
      await settings();
      await signedIn.waitFor();
      await p.getByText(line(await direct())).waitFor();
      const token = bearer(sent("/rest/v1/rpc/claude_state").at(-1));
      await close();
      await openItem("Card 1");
      await sendIt.waitFor();
      const out = await req("/auth/v1/logout?scope=local", { method: "POST", bearer: token });
      assert.ok(out.ok, brief(out));
      const n = hits.length,
        there = arrived.length;
      await sendIt.click();
      await warned
        .filter({
          hasText:
            "You are no longer signed in to your server, so the photo was not sent to Anthropic and nothing was charged. Sign in again in Settings.",
        })
        .waitFor();
      assert.deepEqual(
        hits
          .slice(n)
          .filter((h) => h.method !== "OPTIONS")
          .map((h) => [h.path, h.status]),
        [
          [ASK, 401],
          ["/auth/v1/token?grant_type=refresh_token", 400],
        ],
      );
      assert.equal(await sendIt.count(), 0);
      assert.equal(arrived.length, there);
      await shot("ended");
      await close();
      assert.deepEqual(await direct(), state(spent, requests));
    },
  );

  await step(
    "signed out in the app: nothing more is offered or sent, and the token it held is refused",
    async () => {
      await settings();
      await text("You have been signed out of your server. Sign in again to use Claude.").waitFor();
      await signIn(A);
      await signedIn.waitFor();
      await p.getByText(line(await direct())).waitFor();
      const held = { bearer: bearer(sent("/rest/v1/rpc/claude_state").at(-1)) };
      const image = JSON.parse(asked()[0].raw).image;
      const body = { model: OPUS, image, asked: ASKED };
      assert.equal((await rpc("claude_state", {}, held)).status, 200, "good until then");
      await button("Sign out of your server").click();
      await button("Sign out of both").click();
      await signInButton.waitFor();
      await until(
        "the session is ended there too",
        () => sent("/auth/v1/logout").at(-1)?.status === 204,
      );
      await close();
      const n = hits.length,
        there = arrived.length;
      await openItem("Card 2");
      await p.waitForTimeout(500);
      assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
      await close();
      // The photo it was stopped for before still says why.
      await openItem("Card 1");
      await warned.filter({ hasText: "You are no longer signed in to your server" }).waitFor();
      assert.equal(await sendIt.count(), 0);
      await close();
      assert.equal(hits.length, n, "something was sent after signing out");
      const no = await req(ASK, { method: "POST", body, headers: { origin: ORIGIN }, ...held });
      assert.deepEqual([no.status, no.json], [401, { error: "unauthorized" }], brief(no));
      assert.equal((await rpc("claude_state", {}, held)).status, 401);
      assert.equal(arrived.length, there);
      assert.deepEqual(await direct(), state(spent, requests));
    },
  );

  // ---- Many cards ----
  await step(
    "three cards at once: one tap, three photos in order, each answer on its own card",
    async () => {
      await settings();
      await signIn(A);
      await signedIn.waitFor();
      await close();
      const many = p.getByRole("dialog", { name: "Identify cards" }),
        askBox = many.getByRole("group", { name: "Ask Claude" });
      await button("Home").click();
      await p.getByRole("button", { name: /^Identify \d+ cards?/ }).click();
      await many.getByText(/^All \d+ read on this phone$/).waitFor({ timeout: 120000 });
      await button("Send 3 photos to Claude").waitFor();
      await shot("offer");
      // The order on the screen is the order they are to go in.
      const listed = (await many.locator("[data-id] .manyName").allInnerTexts()).filter((t) =>
        t.startsWith("Card "),
      );
      assert.deepEqual(
        [...listed].sort(),
        CARDS.map(([name]) => name),
      );
      const going = listed.map((name) => CARDS.find(([n]) => n === name));
      answers = going.map(([, , out]) => reads(out));
      const n = asked().length,
        there = arrived.length;
      await button("Send 3 photos to Claude").click();
      await askBox.getByText("Claude has been through 3 photos").waitFor({ timeout: 60000 });
      spent += 3 * COST[OPUS];
      requests += 3;
      assert.deepEqual(
        asked()
          .slice(n)
          .map((h) => [h.status, h.json.status]),
        Array(3).fill([200, "ok"]),
      );
      const came = arrived
        .slice(there)
        .map((q) => JSON.parse(q.body).messages[0].content[0].source.data);
      assert.equal(came.length, 3);
      for (const [k, [name, shade]] of going.entries())
        assert(near((await look(came[k])).colour, rgb(shade)), `photo ${k + 1} is not ${name}`);
      for (const [name, , out] of going) {
        const one = many
          .locator("[data-id]")
          .filter({ has: p.locator(".manyName", { hasText: new RegExp(`^${name}$`) }) });
        await one.locator(".idName", { hasText: new RegExp(`^${out.name}$`) }).waitFor();
        await one.getByText("Base Set · #" + out.number, { exact: true }).waitFor();
        await one.getByText("Name and number read by Claude").waitFor();
      }
      await shot("batch");
      await close();
      await shows(state(spent, requests));
    },
  );

  await check(
    "to the end: sync off, no vault, no key asked of the phone, no other host, no errors",
    () => {
      assert.equal(vault(), "0");
      assert.deepEqual(
        sent("/").filter((h) => /vault|pull_|push_|photo_|storage/.test(h.path)),
        [],
      );
      assert.deepEqual(
        [...new Set(heard)].filter((v) => v !== "state"),
        [],
      );
      assert.deepEqual(elsewhere, []);
      assert.deepEqual(errors, []);
    },
  );
}

await run(main, async () => {
  await browser?.close();
  await site?.close();
  closeAll(standIn, relay);
  if (outDir) await rm(outDir, { recursive: true, force: true });
});
