// The work behind "Identify cards" (IdentifyMany.jsx): reads the first photo of every
// card that has no printing yet, finds the printing it suggests, and asks Claude about
// the photos the owner has agreed to send. Nothing is changed in the vault except by
// confirm() and undo(), which run only on the owner's tap.
//
// It keeps no store of its own. A reading is the one reading.js keeps and an answer the
// one ask.js keeps, by photo, so closing this at any moment loses nothing, and neither
// is done again here or in the single-card panel.
import {
  db,
  card as fetchCard,
  changeItems,
  endReader,
  revision,
  unchangeItems,
} from "./data";
import { backupBusy } from "./backup";
import { appInUse, onCamera, onResume } from "./camera.js";
import { READING } from "./bands.js";
import { explain, meansFor } from "./claude.js";
import { knownByAny, send, spentOn, underWay } from "./ask.js";
import { ownName, printing } from "./identify.js";
import { inApp } from "./native";
import { loadRaw, readingOf } from "./reading.js";

// Cards this is about, oldest first.
export const toIdentify = (items) =>
  items
    .filter(
      (i) =>
        i.category === "Pokémon" &&
        !i.sold &&
        !i.ref &&
        i.photoIds?.length > 0 &&
        // Still in the 0.2 layout: its photo cannot be read from the store yet.
        !Array.isArray(i.photos),
    )
    .sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));

// The owner has decided these himself, or has recorded sales of exactly this card.
// Choosing a printing touches that, so such an item is confirmed on its own, with a
// word about it, and never together with others.
export const settledBefore = (i) =>
  i.auth === "Accepted" || i.auth === "Replica" || i.sales?.length > 0;

// Gaps while something passes by itself.
const LOOK = 1000,
  AGAIN = 30000,
  // After this many in a row it is not passing.
  TRIES = 24,
  // Photos in a row that gave nothing usable: something other than the photos.
  MISSES = 3;
// How often the screen is told at most.
const TELL = 120;

// What a card's suggestion was made from. Changed: it is made again.
const madeFrom = (i) => i.photoIds[0] + "\n" + ownName(i.name);
// By item id, kept between two visits so that coming back from the single-card panel
// shows the list as it was: { from, photo, read, told, unchecked, found }
//   read    "no" | "yes" | "failed" | "absent" (the photo is not on this phone)
//   told    Claude's kept answer, whichever model gave it, or null
//   found   the answer of match.worker.js, or null while it is being worked out
const cards = new Map();
// Full cards fetched for their pictures, by catalogue id. null: there is none to show.
const fetched = new Map();
const readings = (row) =>
  row?.v === READING && Array.isArray(row.name) && Array.isArray(row.number);

// saved   the cards on this phone, as the single-card panel takes them
export function openMany(saved) {
  let queue = [],
    closed = false,
    paused = false,
    // Nobody to ask: no kept answer is used either, as in the single-card panel.
    asks = null, // { server, model }
    waiting = "", // why the phone is not reading: "away" | "backup" | ""
    now = "", // the item being read
    claude = null, // { on, total, done, waiting, stopping, said }
    last = null, // what the latest confirm() changed
    pictures = false;
  const seen = new Set(), // looked up in this visit
    watching = new Set();
  let view = null,
    timer = null;
  const tell = () => {
    timer ??= setTimeout(() => {
      timer = null;
      view = null;
      for (const fn of [...watching]) fn();
    }, TELL);
  };
  const set = (id, change) => {
    const had = cards.get(id);
    if (had) cards.set(id, { ...had, ...change });
    tell();
  };

  // ---- Waiting ---------------------------------------------------------------
  // Hidden, or under the lock cover, which does not hide the page.
  const away = () => document.hidden || (inApp() && !appInUse());
  let wakers = new Set();
  const nap = (ms) =>
    new Promise((ok) => {
      const go = () => {
        clearTimeout(t);
        wakers.delete(go);
        ok();
      };
      const t = setTimeout(go, ms);
      wakers.add(go);
    });
  const wake = () => [...wakers].forEach((go) => go());
  // The reading under way, as readingOf() wants it.
  let user = null;
  const drop = () => {
    if (user) user.current = !(user.gone = true);
  };
  const look = () => {
    if (away()) drop();
    else wake();
  };
  document.addEventListener("visibilitychange", look);
  // The shell stops the camera whenever the app is locked or left, scanner or not.
  const off = [onCamera(() => queueMicrotask(look)), onResume(look)];

  // ---- Matching ----------------------------------------------------------------
  const matcher = new Worker(new URL("./match.worker.js", import.meta.url), {
    type: "module",
  });
  const primed = loadRaw().then((index) => {
    if (!closed)
      matcher.postMessage({
        index,
        saved: saved.map(({ id, localId, name, set }) => ({
          id,
          localId,
          name,
          set,
        })),
      });
  });
  let turn = 0;
  const asked = new Map(); // request -> item id
  async function match(id, reading) {
    const c = cards.get(id);
    if (!c) return;
    const mine = ++turn;
    asked.set(mine, { id, of: c.from, told: c.told });
    await primed;
    if (!closed)
      matcher.postMessage({
        id: mine,
        own: c.from.slice(c.from.indexOf("\n") + 1),
        reading,
        told: c.told,
      });
  }
  matcher.onmessage = ({ data: { id: mine, failed, ...found } }) => {
    const { id, of, told } = asked.get(mine) || {};
    asked.delete(mine);
    const c = cards.get(id);
    // Something newer is on its way.
    if (c?.from !== of || c.told !== told) return;
    set(id, { found: failed ? NOTHING : found });
  };
  matcher.onerror = () => {
    for (const { id } of asked.values()) set(id, { found: NOTHING });
    asked.clear();
  };

  // ---- What is already known -------------------------------------------------------
  let sorting = false;
  async function sortOut() {
    if (sorting) return;
    sorting = true;
    try {
      for (;;) {
        const some = queue
          .filter(
            (i) => !seen.has(i.id) || cards.get(i.id)?.from !== madeFrom(i),
          )
          .slice(0, 40);
        if (!some.length || closed) return;
        const mine = asks,
          rows = await db.checks
            .bulkGet(some.map((i) => "t:" + i.photoIds[0]))
            .catch(() => []),
          told = await Promise.all(
            some.map((i) =>
              mine
                ? knownByAny({ id: i.photoIds[0] }, mine.model.id).catch(
                    () => undefined,
                  )
                : null,
            ),
          );
        if (closed) return;
        // Somebody to ask turned up meanwhile, or went: look again.
        if (mine !== asks) continue;
        some.forEach((i, k) => {
          const from = madeFrom(i),
            had = cards.get(i.id),
            reading = readings(rows[k]) ? rows[k] : null;
          seen.add(i.id);
          const next = {
            from,
            photo: i.photoIds[0],
            read: reading ? "yes" : "no",
            told: told[k] || null,
            // Cannot be told whether there is an answer, so it is not asked for.
            unchecked: told[k] === undefined,
            found: null,
          };
          if (
            had?.found &&
            had.from === from &&
            had.read === next.read &&
            JSON.stringify(had.told) === JSON.stringify(next.told)
          )
            next.found = had.found;
          cards.set(i.id, next);
          if (!next.found && (reading || next.told)) match(i.id, reading);
          // Sent from the single-card panel, and not answered yet.
          const coming = mine && underWay({ id: next.photo });
          coming?.then(
            (r) => answered(i.id, next.photo, r),
            () => tell(),
          );
        });
        tell();
        readOn();
      }
    } finally {
      sorting = false;
    }
  }
  async function answered(id, photo, told) {
    const c = cards.get(id);
    if (closed || c?.photo !== photo) return;
    set(id, { told, unchecked: false, found: null });
    const row = await db.checks.get("t:" + photo).catch(() => null);
    match(id, readings(row) ? row : null);
  }

  // ---- Reading on the phone ------------------------------------------------------------
  let reading = false;
  async function readOn() {
    if (reading) return;
    reading = true;
    try {
      for (;;) {
        const i = queue.find(
          (i) =>
            cards.get(i.id)?.read === "no" &&
            cards.get(i.id).from === madeFrom(i),
        );
        if (!i || paused || closed) return;
        const why = away() ? "away" : backupBusy() ? "backup" : "";
        if (why !== waiting) {
          waiting = why;
          tell();
        }
        if (why) {
          await nap(LOOK);
          continue;
        }
        const photo = i.photoIds[0];
        now = i.id;
        tell();
        let read = "yes",
          out = null;
        try {
          const row = await db.photos.get(photo);
          // Any of these can have changed while that was fetched.
          if (paused || closed || away() || backupBusy()) continue;
          if (!row?.blob) read = "absent";
          else {
            user = { current: true, gone: false };
            out = await readingOf({ id: photo, blob: row.blob }, user, {
              reuse: true,
            });
          }
        } catch {
          // Told to stop: it is read from the start when this goes on.
          if (closed) return;
          if (user?.gone || (user && !user.current)) continue;
          read = "failed";
        } finally {
          user = null;
          now = "";
        }
        if (closed) return;
        if (cards.get(i.id)?.photo !== photo) continue;
        // What Claude's answer alone gave stays on screen until both are in.
        set(i.id, cards.get(i.id).told ? { read } : { read, found: null });
        match(i.id, out);
      }
    } finally {
      reading = false;
      waiting = "";
      tell();
    }
  }

  // ---- Claude ----------------------------------------------------------------------------
  // Still worth sending: the phone could not settle it, and no model has answered.
  const open = (i) => {
    const c = i && cards.get(i.id);
    return (
      !!asks &&
      !!c?.found &&
      c.from === madeFrom(i) &&
      !c.found.certain &&
      !c.told &&
      !c.unchecked &&
      ["yes", "failed"].includes(c.read)
    );
  };
  // The photos that would be sent. One that may have been charged already, or that
  // Claude could not read, is left to the owner, on its own.
  const sendable = (i) =>
    open(i) &&
    !underWay({ id: i.photoIds[0] }) &&
    !spentOn({ id: i.photoIds[0] });
  // list: [{ id, photo }], exactly those the owner was shown the number and the cost
  // of. A photo that has taken the place of one of them since is not.
  async function ask(list) {
    if (claude?.on || !asks) return;
    const { server, model } = asks;
    claude = {
      on: true,
      total: list.length,
      done: 0,
      waiting: "",
      stopping: false,
      said: "",
    };
    const say = (change) => {
      claude = { ...claude, ...change };
      tell();
    };
    const over = () => closed || claude.stopping;
    say({});
    let misses = 0;
    // True once there is no more to be done about this photo, false if it stopped.
    const one = async ({ id, photo }) => {
      const now = () =>
        queue.find((x) => x.id === id && x.photoIds[0] === photo);
      // At the moment it would leave.
      const wanted = () => !over() && !away() && !backupBusy() && open(now());
      for (let tries = 0; ;) {
        while (!over() && (away() || backupBusy())) {
          say({ waiting: away() ? "away" : "backup" });
          await nap(LOOK);
        }
        if (over()) return false;
        say({ waiting: "" });
        // Confirmed, edited, deleted or answered since he tapped: not sent.
        const i = now();
        if (!i || !sendable(i)) return true;
        try {
          const row = await db.photos.get(photo);
          if (over()) return false;
          if (!row?.blob) return true;
          say({ now: id });
          const told = await send(
            { id: photo, blob: row.blob },
            model.id,
            server,
            wanted,
          );
          answered(id, photo, told);
          if (told.unkept) say({ unkept: true });
          misses = 0;
          return true;
        } catch (e) {
          // It never left. The top of the loop knows why.
          if (e?.code === "unwanted") continue;
          const means = meansFor(e?.code, e?.said);
          if (means === "wait" && ++tries < TRIES) {
            say({ now: "", waiting: "pace" });
            if (!over()) await nap(AGAIN);
            continue;
          }
          if (means === "next" && ++misses < MISSES) return true;
          say({ stopping: true, said: explain(e) });
          return means === "next";
        } finally {
          say({ now: "" });
        }
      }
    };
    for (const what of list) {
      if (await one(what)) say({ done: claude.done + 1 });
      if (over()) break;
    }
    say({ on: false, waiting: "", now: "", stopped: claude.stopping });
  }

  // ---- Changing the vault --------------------------------------------------------------------
  // shown: [{ item, found }], both as they were on screen when he tapped. A card whose
  // item or suggestion is another by now is left alone. Resolves with how many were
  // confirmed.
  // all: only what is certain, as the button says
  async function confirm(shown, all = false) {
    const list = [],
      full = [];
    for (const { item: i, found } of shown) {
      const c = cards.get(i.id),
        best = found?.best?.card;
      if (!best || c?.from !== madeFrom(i) || (all && !c.found?.certain))
        continue;
      if (JSON.stringify(c.found) !== JSON.stringify(found)) continue;
      // Fetched for its picture, and kept as the single-card panel keeps one.
      const more = fetched.get(best.id);
      if (more) full.push(more);
      list.push({
        id: i.id,
        from: revision(i),
        change: printing(best),
      });
    }
    if (full.length) await db.cards.bulkPut(full);
    const done = await changeItems(list);
    if (done.length) last = done;
    tell();
    return done.length;
  }
  async function undo() {
    const done = last;
    // Tapped twice.
    if (!done) return null;
    last = null;
    try {
      return await unchangeItems(done);
    } catch (e) {
      last ??= done;
      throw e;
    } finally {
      tell();
    }
  }

  // ---- Pictures, only once the owner has asked for them -----------------------------------------
  const wanted = [];
  let busy = 0;
  function picture(id) {
    if (!pictures || fetched.has(id) || wanted.includes(id)) return;
    wanted.push(id);
    fetchOn();
  }
  async function fetchOn() {
    if (busy >= 3) return;
    busy++;
    while (wanted.length && !closed && pictures) {
      const id = wanted[0];
      fetched.set(id, undefined);
      wanted.shift();
      const c = await fetchCard(id).catch(() => null);
      fetched.set(id, c);
      tell();
    }
    busy--;
  }

  return {
    watch(fn) {
      watching.add(fn);
      return () => watching.delete(fn);
    },
    get: () =>
      (view ??= {
        cards: new Map(cards),
        now,
        waiting,
        paused,
        claude,
        undo: last?.length || 0,
        pictures,
        fetched: new Map(fetched),
      }),
    // items: toIdentify() of the vault as it is now.
    update(items) {
      queue = items;
      const ids = new Set(items.map((i) => i.id));
      for (const id of cards.keys()) if (!ids.has(id)) cards.delete(id);
      for (const id of seen) if (!ids.has(id)) seen.delete(id);
      tell();
      sortOut();
    },
    // to: { server, model }, or null while there is nobody to ask. Once there has been
    // somebody, the answers stay for this visit, even if the sign-in ends.
    asking(to) {
      if (!to || asks) return;
      asks = to;
      seen.clear();
      sortOut();
    },
    sendable,
    pause(on) {
      paused = on;
      if (on) drop();
      tell();
      wake();
      if (!on) readOn();
    },
    ask,
    stopAsking() {
      if (!claude?.on) return;
      claude = { ...claude, stopping: true };
      tell();
      wake();
    },
    confirm,
    undo,
    picture,
    showPictures() {
      pictures = true;
      tell();
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      drop();
      wake();
      off.forEach((stop) => stop());
      document.removeEventListener("visibilitychange", look);
      matcher.terminate();
      endReader();
      // Worth another try next time.
      for (const [id, c] of cards)
        if (c.read === "failed" || c.read === "absent" || !c.found)
          cards.delete(id);
      for (const [id, c] of fetched) if (!c) fetched.delete(id);
    },
  };
}
const NOTHING = {
  best: null,
  kind: "",
  tied: 0,
  doubts: [],
  certain: false,
  name: "",
  number: "",
  nameBy: "",
  numberBy: "",
};
