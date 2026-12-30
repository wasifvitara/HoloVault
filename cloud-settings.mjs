// Decides which cloud address and key may be built into the app. Anyone holding
// the APK can read both, so only the publishable key is ever acceptable.
// Error messages never repeat the values.
const HOSTED = /^https:\/\/[a-z0-9]{20}\.supabase\.co$/;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9]\d{1,4})$/;
// 22 random characters and an 8 character checksum.
const PUBLISHABLE = /^sb_publishable_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{8}$/;
const PART = /^[A-Za-z0-9_-]+$/;

const isLoopback = (url) => {
  const port = LOOPBACK.exec(url)?.[1];
  return !!port && Number(port) <= 65535;
};
function claimsOf(key) {
  const parts = key.split(".");
  if (parts.length !== 3 || !parts.every((p) => PART.test(p))) return null;
  try {
    const [head, claims] = parts
      .slice(0, 2)
      .map((p) => JSON.parse(Buffer.from(p, "base64url").toString("utf8")));
    return typeof head?.alg === "string" ? claims : null;
  } catch {
    return null;
  }
}

// Returns { url, key }, or null if neither is given. Throws on anything else.
export function cloudSettings({ url, key } = {}) {
  if (!url && !key) return null;
  if (typeof url !== "string" || !(HOSTED.test(url) || isLoopback(url)))
    throw new Error("Cloud address refused: expected https://<project>.supabase.co");
  // A legacy key is a token whose role decides what it may do. The local test
  // stack may still use one; a hosted project must not.
  const good =
    typeof key === "string" &&
    !/secret|service_role/i.test(key) &&
    (PUBLISHABLE.test(key) || (isLoopback(url) && claimsOf(key)?.role === "anon"));
  if (!good)
    throw new Error("Cloud key refused: only the publishable key may be built in");
  return { url, key };
}
