// Which cloud address and key a build accepts. Pure Node; every value is made up.
import assert from "node:assert/strict";
import { cloudSettings } from "../../cloud-settings.mjs";

const url = "https://" + "abcdefghij0123456789" + ".supabase.co";
const local = "http://127.0.0.1:54321";
const pub = "sb_publishable_" + "A".repeat(20) + "-_" + "_" + "b".repeat(8);
const part = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const token = (role, more = {}) => [part({ alg: "HS256" }), part({ role, ...more }), "c2ln"].join(".");
const anon = token("anon");

let checked = 0;
const yes = (settings) => {
  assert.deepEqual(cloudSettings(settings), settings);
  checked++;
};
const no = (settings, why) => {
  let error;
  try {
    cloudSettings(settings);
  } catch (e) {
    error = e;
  }
  assert.match(error?.message || "accepted", /refused/, why);
  if (typeof settings.key === "string" && settings.key.length > 8)
    assert(!error.message.includes(settings.key), "the message repeats the key");
  checked++;
};

assert.equal(cloudSettings({}), null);
assert.equal(cloudSettings(), null);
yes({ url, key: pub });
yes({ url: local, key: pub });
yes({ url: local, key: anon });

for (const bad of [
  "", undefined, 5, "http" + url.slice(5), url + "/", url + ".evil.com", url + "\n", " " + url,
  url + ":443", url + "?x", "https://user@" + url.slice(8), url.toUpperCase(),
  "https://short.supabase.co", "http://localhost:54321", "http://127.0.0.1", local + "/",
  "http://127.0.0.1:99999", "http://127.0.0.1:0", "https://127.0.0.1:54321",
])
  no({ url: bad, key: pub }, "address " + JSON.stringify(bad));

const secret = "sb_" + "secret_" + "A".repeat(22) + "_" + "b".repeat(8);
for (const bad of [
  "", undefined, 5, pub + "x", pub.slice(0, -1), pub + "\n", " " + pub, pub + " " + secret,
  pub.replace("_b", "b"), "x" + pub, secret, "sb_publishable_",
  token("service_role"), token("authenticated"), token(["anon"]), token(undefined),
]) {
  no({ url, key: bad }, "hosted key " + checked);
  no({ url: local, key: bad }, "local key " + checked);
}
no({ url, key: anon }, "a legacy key for a hosted project");
for (const bad of [
  anon + ".x", anon.split(".").slice(0, 2).join("."), anon + "=", anon.replace(".", ".."), anon + "\n",
  ["x", part({ role: "anon" }), "c2ln"].join("."), [part({ alg: "HS256" }), part("anon"), "c2ln"].join("."),
  [part({ alg: "HS256" }), part({ role: "anon" }), ""].join("."),
])
  no({ url: local, key: bad }, "malformed token " + checked);

console.log("cloud settings checks passed: " + checked);
