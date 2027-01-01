// The Android shell's rules for Ask Claude, tested on a computer: what it agrees
// to send, what that may cost, and what reaches the page. The tests are in
// test/shell/ and run the real Main.java. Needs the JDK and the Android SDK, so it
// is not part of npm test. Everything it builds goes to a temporary folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = (path) => fileURLToPath(new URL("../" + path, import.meta.url));
const stop = (why) => {
  console.error(why);
  process.exit(1);
};

// The versions are the ones the app is built with.
const build = await readFile(root("android/build.sh"), "utf8");
const [, platform] = /platforms\/(android-\d+)\/android\.jar/.exec(build) || [];
const [, tools] = /build-tools\/([\d.]+)/.exec(build) || [];
assert(platform && tools, "android/build.sh names its platform and build-tools");

const jdk =
  process.env.JAVA_HOME || "/Applications/Android Studio.app/Contents/jbr/Contents/Home";
const sdk = process.env.ANDROID_HOME || join(homedir(), "Library/Android/sdk");
const jar = join(sdk, "platforms", platform, "android.jar");
const json = join(sdk, "sources", platform, "org/json");
if (!existsSync(join(jdk, "bin/javac"))) stop("No JDK found. Set JAVA_HOME.");
for (const [path, name] of [
  [jar, "platforms;" + platform],
  [join(sdk, "build-tools", tools, "aapt2"), "build-tools;" + tools],
  [json, "sources;" + platform],
])
  if (!existsSync(path)) stop("Missing Android SDK package: " + name);

function run(tool, args) {
  const r = spawnSync(tool, args, { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(tool + " failed\n" + r.stdout + r.stderr);
}
const java = async (dir) =>
  (await readdir(dir)).filter((f) => f.endsWith(".java")).map((f) => join(dir, f));

// Android's JSON source names these markers, which are not in the SDK. They do
// nothing when it runs, so empty ones leave the source as it is.
const ON_TYPES =
  "@java.lang.annotation.Target(java.lang.annotation.ElementType.TYPE_USE) ";
const MARKERS = {
  "android/compat/annotation/UnsupportedAppUsage": "public @interface UnsupportedAppUsage {}",
  "android/annotation/SystemApi":
    "public @interface SystemApi { enum Client { MODULE_LIBRARIES } Client client(); }",
  "libcore/util/NonNull": ON_TYPES + "public @interface NonNull {}",
  "libcore/util/Nullable": ON_TYPES + "public @interface Nullable {}",
};

// The requests the page really makes, one for each model it offers, caught where
// they would be handed to the shell.
async function pageRequests(dir) {
  const page = new EventTarget();
  globalThis.window = page;
  globalThis.fetch = () => assert.fail("a request was made outside the shell");
  const { ask, MODELS } = await import("../src/claude.js");
  let caught;
  const port = {
    postMessage(text) {
      const [, id, rest] = /^claude:send:([0-9a-f]{16}):(.*)$/s.exec(text);
      caught = JSON.parse(rest);
      const answer = JSON.stringify({ status: 0, error: "failed" });
      queueMicrotask(() => port.onmessage({ data: "claude:send:" + id + ":" + answer }));
    },
  };
  page.dispatchEvent(
    Object.assign(new Event("message"), { data: "vault", ports: [port] }),
  );
  // Not a picture. Nothing here looks inside it.
  const photo = new Blob([Uint8Array.from({ length: 300000 }, (_, i) => i * 7919)]);
  const versions = new Set();
  for (const { id } of MODELS) {
    caught = null;
    await ask(id, photo).catch(() => {});
    assert(caught, "the page asks " + id);
    versions.add(caught.version);
    await writeFile(join(dir, id + ".json"), caught.body);
  }
  assert.equal(versions.size, 1, "one API version for every model");
  return { version: [...versions][0], ids: MODELS.map((m) => m.id) };
}

async function test(tmp) {
  const dir = async (name) => {
    await mkdir(join(tmp, name));
    return join(tmp, name);
  };
  const [markers, parser, generated, shell, tests, page] = [
    await dir("markers"),
    await dir("json"),
    await dir("generated"),
    await dir("shell"),
    await dir("tests"),
    await dir("page"),
  ];
  const { version, ids } = await pageRequests(page);
  const javac = join(jdk, "bin/javac");

  // The shell, as android/build.sh compiles it.
  const aapt2 = join(sdk, "build-tools", tools, "aapt2");
  const resources = join(tmp, "res.zip");
  run(aapt2, ["compile", "--dir", root("android/res"), "-o", resources]);
  run(aapt2, [
    ...["link", "-I", jar, "--manifest", root("android/AndroidManifest.xml")],
    ...["--java", generated, "-o", join(tmp, "base.apk"), resources],
  ]);
  run(javac, [
    ...["-source", "11", "-target", "11", "-classpath", jar, "-d", shell],
    ...(await java(root("android/java"))),
    join(generated, "app/holovault/personal/R.java"),
  ]);

  // Android's JSON, which the one in android.jar only outlines.
  const sources = [];
  for (const [name, text] of Object.entries(MARKERS)) {
    const path = join(markers, name + ".java");
    await mkdir(dirname(path), { recursive: true });
    const inside = dirname(name).replaceAll("/", ".");
    await writeFile(path, "package " + inside + ";\n" + text);
    sources.push(path);
  }
  run(javac, ["-nowarn", "-d", parser, ...sources, ...(await java(json))]);

  // android.jar comes last: nothing in it does anything.
  const classes = [parser, shell, tests, jar].join(delimiter);
  run(javac, [
    ...["-encoding", "UTF-8", "-classpath", classes, "-d", tests],
    ...(await java(root("test/shell"))),
  ]);
  const answers = root("test/fixtures/claude");
  const r = spawnSync(
    join(jdk, "bin/java"),
    ["-cp", classes, "ShellTests", page, answers, version, ...ids],
    { stdio: "inherit" },
  );
  if (r.error) throw r.error;
  return r.status === 0;
}

const tmp = await mkdtemp(join(tmpdir(), "holovault-shell-"));
try {
  if (!(await test(tmp))) process.exitCode = 1;
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await rm(tmp, { recursive: true, force: true });
}
