// Deterministic synthetic vault for tests. Browser only (canvas). No imports,
// so it can be injected into any build of the app. Every value is invented.

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DAY = 86400000;
const CATS = ["Pokémon", "Console", "Game", "Beyblade", "Bakugan", "Other"];
const AUTH = ["Accepted", "Unchecked", "Needs review", "Replica"];
const CARD_COND = [
  "Unknown",
  "Near mint",
  "Lightly played",
  "Moderately played",
  "Heavily played",
  "Damaged",
];
const TOY_COND = ["Unknown", "Excellent", "Good", "Fair", "Faulty"];
const NAMES = {
  Pokémon: ["Voltmouse", "Emberdrake", "Tidalotter", "Mosswing", "Gloomcap"],
  Console: ["Pocket Brick DX", "Cube Station", "Handy 3000", "Mega Slab"],
  Game: ["Kart Legends", "Dungeon of Elms", "Sky Racers 2", "Puzzle Atoll"],
  Beyblade: ["Storm Talon", "Iron Vortex", "Flare Hydra"],
  Bakugan: ["Pyro Golem", "Aqua Serpent", "Ventus Hawk"],
  Other: ["Tin robot", "Enamel pin set", "Signed poster"],
};
const NOTES = [
  "",
  "Light whitening on the back edge",
  "Box has a crease — manual included",
  "Tested, boots fine. Battery cover missing",
  'Seller said "near mint" but corner is soft',
  "Café find ☕ kept in sleeve № 4",
  "Tip worn; teeth intact",
];

const pick = (r, a) => a[Math.floor(r() * a.length)];
const id4 = (r) =>
  Array.from({ length: 4 }, () => Math.floor(r() * 4294967296)).join("-");
const cents = (r, lo, hi) => Math.round((lo + r() * (hi - lo)) * 100) / 100;
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

function photoCount(r) {
  const x = r();
  if (x < 0.3) return 0;
  if (x < 0.75) return 1;
  if (x < 0.9) return 2;
  return 3 + Math.floor(r() * 4);
}

// Everything except photo bytes. Photos are rendered on demand by photo().
export function planVault({ items = 150, seed = 1, now = Date.now() } = {}) {
  const r = rng(seed);
  const cards = Array.from({ length: 40 }, (_, n) => {
    const num = String(n + 1).padStart(3, "0");
    const avg30 = cents(r, 0.4, 180);
    return {
      id: "synth-" + num,
      localId: num,
      name: pick(r, NAMES["Pokémon"]) + " " + num,
      set: "Synthetic Set " + (1 + (n % 4)),
      image: "https://assets.tcgdex.net/en/synth/" + num,
      legal: { standard: r() < 0.5, expanded: true },
      pricing: {
        cardmarket: {
          updated: new Date(now - Math.floor(r() * 2 * DAY)).toISOString(),
          unit: "EUR",
          avg7: Math.round(avg30 * (0.8 + r() * 0.5) * 100) / 100,
          avg30,
        },
      },
    };
  });
  const list = [];
  for (let n = 0; n < items; n++) {
    const category = r() < 0.6 ? "Pokémon" : pick(r, CATS);
    // Every fifth item repeats the previous name: intentional duplicate copies.
    const name =
      n % 5 === 4 && list[n - 1]
        ? list[n - 1].name
        : pick(r, NAMES[category]) + " " + (100 + Math.floor(r() * 900));
    const linked = category === "Pokémon" && r() < 0.3 ? pick(r, cards) : null;
    const a = r();
    const item = {
      id: id4(r),
      name,
      category,
      ref: linked ? linked.id : "",
      detail: linked
        ? linked.set + " #" + linked.localId
        : "Variant " + Math.floor(r() * 50),
      auth: a < 0.6 ? AUTH[0] : a < 0.75 ? AUTH[1] : a < 0.9 ? AUTH[2] : AUTH[3],
      condition: pick(r, category === "Pokémon" ? CARD_COND : TOY_COND),
      sales: [],
      notes: pick(r, NOTES),
      created: Math.floor(now - r() * 730 * DAY),
      photoCount: photoCount(r),
    };
    const s = r();
    const sales = s < 0.3 ? 0 : s < 0.5 ? 1 + Math.floor(r() * 2) : s < 0.75 ? 3 + Math.floor(r() * 4) : 0;
    const base = cents(r, 2, 400);
    for (let k = 0; k < sales; k++)
      item.sales.push({
        // Mostly inside the 90-day window, some older, so both paths are used.
        date: isoDay(now - Math.floor(r() * (r() < 0.8 ? 85 : 300)) * DAY - DAY),
        amount: Math.round(base * (0.8 + r() * 0.4) * 100) / 100,
      });
    if (r() < 0.7) item.cost = cents(r, 1, 350);
    if (r() < 0.6) item.manual = cents(r, 1, 500);
    if (r() < 0.08) item.sold = true;
    list.push(item);
  }
  const watch = cards.slice(0, 12).map((c) => ({
    id: c.id,
    target: r() < 0.6 ? cents(r, 1, 120) : 0,
    base: c.pricing.cardmarket.avg7,
    ...(r() < 0.3 ? { kind: "Below target" } : {}),
  }));
  const alerts = cards.slice(0, 20).map((c, n) => ({
    id: c.id + "Below target" + c.pricing.cardmarket.updated + n,
    card: c.id,
    time: Math.floor(now - r() * 60 * DAY),
    text: c.name + " · Below target · A$" + cents(r, 1, 90).toFixed(2),
  }));
  const history = Array.from({ length: 400 }, (_, n) => {
    const time = now - (400 - n) * DAY;
    return {
      id: isoDay(time),
      time,
      total: Math.round((9000 + 14 * n + 350 * Math.sin(n / 9)) * 100) / 100,
    };
  });
  const meta = [
    {
      id: "rates",
      amount: 1,
      base: "AUD",
      date: isoDay(now - DAY),
      rates: { EUR: 0.5712, USD: 0.6689 },
    },
    { id: "checked", time: now - 3600000 },
  ];
  return { items: list, cards, watch, alerts, meta, history };
}

// A card-like JPEG. "full" matches what crops() stores (long edge 1500 px).
export async function photo(seed, n, k, size = "full") {
  const r = rng((seed * 7919 + n * 104729 + k * 1299709) >>> 0);
  const [w, h] = size === "full" ? [1072, 1500] : [143, 200];
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d");
  const hue = Math.floor(r() * 360);
  const bg = g.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, "hsl(" + hue + " 55% 32%)");
  bg.addColorStop(1, "hsl(" + ((hue + 70) % 360) + " 60% 18%)");
  g.fillStyle = bg;
  g.fillRect(0, 0, w, h);
  g.fillStyle = "hsl(" + ((hue + 180) % 360) + " 30% 85%)";
  g.fillRect(w * 0.06, h * 0.1, w * 0.88, h * 0.46);
  for (let i = 0; i < 60; i++) {
    g.fillStyle =
      "hsl(" + Math.floor(r() * 360) + " 70% " + (25 + r() * 50) + "% / .55)";
    g.beginPath();
    g.arc(
      w * (0.08 + r() * 0.84),
      h * (0.12 + r() * 0.42),
      w * (0.01 + r() * 0.09),
      0,
      7,
    );
    g.fill();
  }
  // Fine grain so file size resembles a real phone photo, not flat artwork.
  const grain = new OffscreenCanvas(Math.ceil(w / 2), Math.ceil(h / 2));
  const gg = grain.getContext("2d");
  const px = gg.createImageData(grain.width, grain.height);
  for (let i = 0; i < px.data.length; i += 4) {
    const v = Math.floor(r() * 255);
    px.data[i] = px.data[i + 1] = px.data[i + 2] = v;
    px.data[i + 3] = 34;
  }
  gg.putImageData(px, 0, 0);
  g.drawImage(grain, 0, 0, w, h);
  g.fillStyle = "#fff";
  g.font = "600 " + Math.round(h * 0.035) + "px sans-serif";
  g.fillText("SYNTHETIC " + n + "/" + k, w * 0.07, h * 0.07);
  for (let i = 0; i < 5; i++)
    g.fillRect(w * 0.08, h * (0.62 + i * 0.05), w * (0.4 + r() * 0.44), h * 0.012);
  return c.convertToBlob({ type: "image/jpeg", quality: 0.84 });
}

export const dataURL = (blob) =>
  new Promise((resolve, reject) => {
    const f = new FileReader();
    f.onload = () => resolve(f.result);
    f.onerror = () => reject(f.error);
    f.readAsDataURL(blob);
  });

// Photos for one planned item, as Blobs.
export async function photosFor(plan, n, { seed = 1, size = "full" } = {}) {
  const out = [];
  for (let k = 0; k < plan.items[n].photoCount; k++)
    out.push(await photo(seed, n, k, size));
  return out;
}

const idb = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

// Write the 0.1 / 0.2 layout directly: photos inline as JPEG data URLs.
// The app must have opened once so the stores exist.
export async function writeV1(plan, { seed = 1, size = "full" } = {}) {
  const db = await idb(indexedDB.open("HoloVault"));
  try {
    let photos = 0;
    for (let n = 0; n < plan.items.length; n++) {
      const { photoCount, ...item } = plan.items[n];
      item.photos = [];
      for (const b of await photosFor(plan, n, { seed, size }))
        item.photos.push(await dataURL(b));
      photos += item.photos.length;
      const tx = db.transaction("items", "readwrite");
      tx.objectStore("items").put(item);
      await new Promise((ok, no) => {
        tx.oncomplete = ok;
        tx.onerror = tx.onabort = () => no(tx.error);
      });
    }
    const names = ["cards", "watch", "alerts", "meta", "history"];
    const tx = db.transaction(names, "readwrite");
    for (const t of names)
      for (const row of plan[t]) tx.objectStore(t).put(row);
    await new Promise((ok, no) => {
      tx.oncomplete = ok;
      tx.onerror = tx.onabort = () => no(tx.error);
    });
    return { items: plan.items.length, photos };
  } finally {
    db.close();
  }
}
