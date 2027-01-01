// Suggests the exact printing of a Pokémon card from its first photo. Shows what
// the suggestion rests on and fills nothing in: `on` runs only from "Use this
// printing".
import React, {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, Globe, Layers, TriangleAlert, X } from "lucide-react";
import { db, art, card, search, readCard } from "./data";
import { BANDS, READING } from "./bands.js";
import { AskClaude } from "./ClaudePanel";
import { keyOf } from "./checks";
import {
  finishes,
  finishIn,
  NAME_MAX,
  NUMBER_MAX,
  numbersIn,
  openIndex,
  parse,
  pickNumbers,
  rank,
  setName,
  typedNumber,
  withFinish,
} from "./identify.js";
import "./identify.css";

// What the phone has read before it has read anything.
const NOTHING = parse({}, []);
// Full cards looked up after one search: the suggestion and its alternatives.
const LOOKUPS = 5;
// Where each text of a reading came from, in the same order.
const boxes = (of) => BANDS.filter((b) => b.of === of).map((b) => b.box);
const NAMES = boxes("name"),
  NUMBERS = boxes("number");
const onRight = ([x]) => x >= 0.5;
// The tallest strip on each side: where to look when no number was read.
const tallest = (list) => list.reduce((a, b) => (b[3] > a[3] ? b : a));
const CORNERS = [
  tallest(NUMBERS.filter((b) => !onRight(b))),
  tallest(NUMBERS.filter(onRight)),
];

// The index of English cards is loaded the first time it is needed. Without it
// saved and starter cards still work, and the next panel tries again.
let index = null;
const loadIndex = () =>
  (index ??= import("./catalogue.json").then(
    (m) => openIndex(m.default),
    () => {
      index = null;
      return [];
    },
  ));
// Readings under way, by photo: { done, users }. A photo is read once however
// often the panel or the editor is closed and opened meanwhile.
const running = new Map();
// Readings of photos not saved yet, for as long as the photo is in memory.
const held = new WeakMap();
// Kept only for a photo in the vault. Readings of deleted photos go at the same
// time, so the text of a card does not outlive it for long.
const keep = (photo, reading) =>
  db
    .transaction("rw", db.photos, db.checks, async () => {
      if (!(await db.photos.where("id").equals(photo).count())) return;
      const rows = await db.checks.where("id").startsWith("t:").primaryKeys();
      const live = new Set(
        await db.photos
          .where("id")
          .anyOf(rows.map((k) => k.slice(2)))
          .primaryKeys(),
      );
      await db.checks.bulkDelete(rows.filter((k) => !live.has(k.slice(2))));
      await db.checks.put({ id: "t:" + photo, v: READING, ...reading });
    })
    .catch(() => {});
// user: a ref that is true while the panel that asked is still there. Nothing is
// started for one that has gone.
async function readingOf(photo, user) {
  const row = await db.checks.get("t:" + photo.id).catch(() => null);
  if (
    row?.v === READING &&
    Array.isArray(row.name) &&
    Array.isArray(row.number)
  )
    return row;
  const key = keyOf(photo);
  for (;;) {
    if (!user.current) throw Error("Closed");
    let done = held.get(photo.blob);
    if (!done) {
      let run = running.get(key);
      if (!run) {
        const users = new Set();
        run = {
          users,
          done: readCard(
            photo.blob,
            (r) => pickNumbers(r.number).length > 0,
            () => [...users].some((u) => u.current),
          ).finally(() => running.delete(key)),
        };
        running.set(key, run);
      }
      run.users.add(user);
      try {
        done = await run.done;
      } catch (e) {
        // Given up on because the panel before this one had closed.
        if (e?.closed && user.current) continue;
        throw e;
      }
      held.set(photo.blob, done);
    }
    await keep(photo.id, done);
    return done;
  }
}

// Rendered for as long as the editor shows the photo. A new photo is usually
// read before it is saved, so its reading is stored when the editor closes.
export function Remember({ photo }) {
  useEffect(
    () => () => {
      Promise.resolve(held.get(photo.blob) || running.get(keyOf(photo))?.done)
        .then((r) => r && keep(photo.id, r))
        .catch(() => {});
    },
    [],
  );
  return null;
}

// Exactly the part of the photo that was read. The picture is moved by a share of
// its own size: a share of the frame's height would magnify any border or
// rounding by how far down the card the strip is.
function Strip({ url, size, box: [x, y, w, h], label }) {
  return (
    <div
      className="idStrip"
      role="img"
      aria-label={label}
      style={{ aspectRatio: (size.width * w) / (size.height * h) }}
    >
      <img
        src={url}
        alt=""
        style={{
          width: 100 / w + "%",
          transform: "translate(" + -100 * x + "%," + -100 * y + "%)",
        }}
      />
    </div>
  );
}

// A picture from the catalogue is a request, so before the owner has asked to
// look online only the bundled ones are shown.
// One that is missing or fails to load leaves words, not a broken image.
export function Picture({ c, online, alt = "" }) {
  const url = art(c),
    [failed, fail] = useState("");
  return url && url !== failed && (online || url.startsWith("/")) ? (
    <img src={url} alt={alt} onError={() => fail(url)} />
  ) : (
    <span className="idBlank">
      <Layers />
      <small>No picture on this phone</small>
    </span>
  );
}

export function Identify({ photo, name: typed, notes, onNotes, catalog, on }) {
  // "Pocket 3" is what the binder scan calls a card it knows nothing about.
  const [own] = useState(() =>
    /^(Pocket \d+)?$/.test(typed.trim()) ? "" : typed.trim().slice(0, NAME_MAX),
  );
  const [reading, setReading] = useState(null),
    // What the phone made of the photo. null until it has finished or failed.
    [phone, setParsed] = useState(null),
    [error, setError] = useState(""),
    [name, setName_] = useState(own),
    // Whether each box holds the owner's own words or what was read.
    [ownName, setOwnName] = useState(!!own),
    [ownNumber, setOwnNumber] = useState(false),
    // What Claude read, if it was put in the boxes: { name, number, confidence }.
    [told, setTold] = useState(null),
    [number, setNumber] = useState(""),
    [found, setFound] = useState([]),
    [note, setNote] = useState(""),
    [asking, setAsking] = useState(false),
    [filling, setFilling] = useState(false),
    [refused, refuse] = useState([]),
    [pick, setPick] = useState("");
  const live = useRef(true),
    // Raised whenever the boxes change: an answer to earlier words is dropped.
    question = useRef(0),
    storing = useRef(false),
    // Boxes the owner or Claude has filled: the phone's reading leaves them be.
    taken = useRef({ name: !!own, number: false }),
    hint = useId();
  const [connected, setConnected] = useState(navigator.onLine !== false);
  useEffect(() => {
    const check = () => {
      setConnected(navigator.onLine !== false);
      setNote("");
    };
    window.addEventListener("online", check);
    window.addEventListener("offline", check);
    return () => {
      window.removeEventListener("online", check);
      window.removeEventListener("offline", check);
    };
  }, []);
  // A layout effect, so this is false before anything else can run.
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [listed, setListed] = useState([]);
  const local = useMemo(
    () => [...catalog.values(), ...listed],
    [catalog.size, listed],
  );

  useEffect(() => {
    const cards = loadIndex();
    // Claude's reading may be there before the phone's, and is matched with these.
    cards.then((more) => live.current && setListed(more));
    // Its set totals help judge what was read, so it comes first.
    cards
      .then(() => readingOf(photo, live))
      .then(
        async (r) => {
          const more = await cards;
          if (!live.current) return;
          const p = parse(r, [...local, ...more]);
          setReading(r);
          setParsed(p);
          if (!taken.current.name) setName_(p.name);
          if (!taken.current.number) setNumber(p.numbers[0]?.text || "");
        },
        (e) => {
          if (!live.current) return;
          setError(
            (e?.slow
              ? "Reading took longer than a minute, so it was stopped."
              : "This photo could not be read.") +
              " Type the name and number instead.",
          );
          setParsed(NOTHING);
        },
      );
  }, []);

  // The boxes are there as soon as either reading has something for them.
  const byClaude = !!(told?.name || told?.number),
    parsed = phone ?? (byClaude ? NOTHING : null);
  // As read until the owner touches the box, then exactly as typed.
  const n = ownNumber ? typedNumber(number) : (parsed?.numbers[0] ?? null);
  // A box still holding Claude's words. They are matched as typed ones are, except
  // that a name Claude was less sure of does not rule a card out.
  const claudeName = ownName && !!told?.name && told.name === name,
    claudeNumber = ownNumber && !!told?.number && told.number === number;
  const sure = ownName
    ? !claudeName || told.confidence === "high"
    : parsed?.from === "known" && !ownNumber;
  const heard =
    !ownName && parsed?.from === "known" && !parsed.exact
      ? parsed.read.slice(0, 40)
      : "";
  // Worked out with every change and not a moment later, so what is shown always
  // belongs to what is in the boxes.
  const result = useMemo(() => {
    const no = new Set(refused);
    return rank(
      { name: name.replace(/#/g, " ").trim(), sure, number: n, heard },
      [...found, ...local].filter((c) => !no.has(c.id)),
    );
  }, [name, sure, number, ownNumber, parsed, heard, refused, found, local]);
  const all = result.best ? [result.best, ...result.others] : [];
  const shown = all.find((x) => x.card.id === pick) || result.best;

  // Different words are a new question: earlier refusals no longer apply.
  const fresh = () => {
    question.current++;
    setAsking(false);
    setPick("");
    refuse([]);
    setNote("");
  };
  const asked = name.replace(/#/g, " ").replace(/[’‘]/g, "'").trim();
  const badNumber = !!number.trim() && !n;
  async function online() {
    if (navigator.onLine === false) return setConnected(false);
    const mine = ++question.current;
    const current = () => live.current && question.current === mine;
    setAsking(true);
    setNote("");
    try {
      const list = await search(asked + (n ? " #" + n.number : ""));
      if (!current()) return;
      // Ranked on name, number and set first, so few full cards are needed.
      const r = rank({ name: asked, sure: true, number: n }, list);
      const want = r.best ? [r.best, ...r.others].slice(0, LOOKUPS) : [];
      const got = await Promise.allSettled(want.map((x) => card(x.card.id)));
      if (!current()) return;
      const cards = got
        .filter((x) => x.status === "fulfilled")
        .map((x) => x.value);
      if (want.length && !cards.length)
        throw (
          got.find((x) => x.reason.message === "Card unavailable")?.reason ||
          Error("No cards")
        );
      setFound((was) => [
        ...cards,
        ...was.filter((c) => !cards.some((x) => x.id === c.id)),
      ]);
      setPick("");
      setNote(
        !want.length
          ? "TCGdex has no card that fits. Check the number, or try just the Pokémon name."
          : !n && list.length > cards.length
            ? "TCGdex lists " +
              (list.length < 80 ? list.length : "80 or more") +
              " cards with this name. Showing " +
              cards.length +
              "."
            : "",
      );
    } catch (e) {
      if (current())
        setNote(
          (e?.message === "Card unavailable"
            ? "Card unavailable: TCGdex sent details this app cannot use."
            : "Could not reach TCGdex. Check your connection.") +
            " Cards on this phone can still be matched.",
        );
    } finally {
      if (current()) setAsking(false);
    }
  }
  // Whether the boxes are still as they were when Claude was asked.
  const begin = () => {
    const mine = question.current;
    return () => live.current && !storing.current && question.current === mine;
  };
  // Where Claude read nothing, the box stays as it is. So does a name the owner
  // gave, unless they have just asked.
  const takeReading = (r, asked) => {
    fresh();
    setTold(r);
    if (r.name && (asked || !ownName)) {
      setName_(r.name);
      setOwnName(true);
      taken.current.name = true;
    }
    if (r.number) {
      setNumber(r.number);
      setOwnNumber(true);
      taken.current.number = true;
    }
  };
  // The boxes and the choice are held while this is stored.
  async function use() {
    if (filling) return;
    const mine = question.current;
    storing.current = true;
    setFilling(true);
    try {
      await on(
        shown.card,
        found.includes(shown.card),
        () => live.current && question.current === mine,
      );
    } catch {
      if (live.current) setNote("This printing could not be saved. Try again.");
    } finally {
      storing.current = false;
      if (live.current) setFilling(false);
    }
  }
  // Independent of the phone's own reading, which can take a while. Always the same
  // place in the panel, so an answer on its way is not lost when that one arrives.
  const claude = (
    <AskClaude
      key="claude"
      photo={photo}
      notes={notes}
      onNotes={onNotes}
      begin={begin}
      onReading={takeReading}
      used={
        !!told && (!told.name || claudeName) && (!told.number || claudeNumber)
      }
      disabled={filling}
    />
  );
  const waiting = (
    <div role="status">
      <b>Reading the card</b>
      <p>This takes a few seconds and happens on this phone.</p>
    </div>
  );
  if (!parsed)
    return (
      <section className="panel idPanel">
        {claude}
        {waiting}
      </section>
    );
  const numbers = parsed.numbers;
  // The other readings worth naming: not the same digits with a stray letter.
  const readings = numbers.filter(
    (x, k) => !k || !x.digits || x.digits !== numbers[0].digits,
  );
  // The strip whose text gave the number. Nothing read: both corners, as the
  // place to look. Read somewhere else in the photo: neither.
  const from = (reading?.number || []).findIndex((t) =>
    numbersIn(t).some((x) => x.text === numbers[0]?.text),
  );
  const side = !numbers.length
    ? CORNERS
    : parsed.numbersIn === "whole" || from < 0
      ? []
      : [NUMBERS[from]];
  const nameFrom = Math.max(
    0,
    (reading?.name || []).findIndex((t) => t.includes(parsed.read || "\n\n")),
  );

  return (
    <section className="panel idPanel" aria-label="Card match">
      {error && !byClaude && (
        <p className="idWarn" role="alert">
          <TriangleAlert /> {error}
        </p>
      )}
      {claude}
      {!phone && waiting}
      <label>
        Name on the card
        <input
          type="text"
          value={name}
          maxLength={NAME_MAX}
          disabled={filling}
          autoCapitalize="words"
          onChange={(e) => {
            setName_(e.target.value);
            setOwnName(true);
            taken.current.name = true;
            fresh();
          }}
        />
      </label>
      {reading && parsed.nameIn !== "whole" && (
        <Strip
          url={photo.url}
          size={reading}
          box={NAMES[nameFrom]}
          label={
            "Top of your photo, where the name " +
            (parsed.name ? "was read" : "is printed")
          }
        />
      )}
      {(reading || claudeName) && (
        <small>
          {claudeName
            ? "Read by Claude. Check it against the card."
            : ownName
              ? "Using the name you entered. "
              : !parsed.name
                ? "No name could be read. "
                : parsed.exact
                  ? "Possibly “" + parsed.name + "”. "
                  : "Read as “" +
                    parsed.read.slice(0, 40) +
                    "”. The closest card name is " +
                    parsed.name +
                    ". "}
          {!ownName &&
            parsed.nameIn === "whole" &&
            "This came from the text of the whole photo, not the top of the card. "}
          {!ownName && parsed.name && "Check it against the card."}
        </small>
      )}
      <label>
        Number on the card
        <input
          type="text"
          value={number}
          maxLength={NUMBER_MAX}
          disabled={filling}
          placeholder="173/165"
          autoComplete="off"
          autoCapitalize="characters"
          aria-describedby={hint}
          onChange={(e) => {
            setNumber(e.target.value);
            setOwnNumber(true);
            taken.current.number = true;
            // The right number can settle a name that was only half legible.
            if (reading && !ownName) {
              const p = parse(reading, local, typedNumber(e.target.value));
              setName_(p.name);
              // Only the name is taken from this: the numbers stay as read.
              setParsed({
                ...p,
                numbers: parsed.numbers,
                numbersIn: parsed.numbersIn,
              });
            }
            fresh();
          }}
        />
      </label>
      {reading && side.length > 0 && (
        <div className="idSides">
          {side.map((b) => (
            <Strip
              key={b.join()}
              url={photo.url}
              size={reading}
              box={b}
              label={
                "Bottom " +
                (onRight(b) ? "right" : "left") +
                " of your photo, where the number " +
                (numbers.length ? "was read" : "is printed")
              }
            />
          ))}
        </div>
      )}
      <small id={hint}>
        {badNumber
          ? "That does not look like a card number. "
          : ownNumber
            ? n
              ? claudeNumber
                ? "Read by Claude. Check it against the card. "
                : "Using the number you typed. "
              : "Type the number. "
            : readings.length > 1
              ? "Read as " +
                readings
                  .slice(0, 3)
                  .map((x) => x.text)
                  .join(" or ") +
                ". Check it against the card. "
              : numbers.length
                ? "Possibly " +
                  numbers[0].text +
                  ". Check it against the card. "
                : "No number could be read, so type it in. "}
        {!ownNumber &&
          parsed.numbersIn === "whole" &&
          "This came from the text of the whole photo. "}
        It is in small print at the bottom left, like 173/165, or bottom right
        on older cards.
      </small>

      <p className="idHead" role="status">
        {result.kind === "number"
          ? "Possible match"
          : result.kind === "loose"
            ? "Only the number fits: check the name and picture"
            : result.kind === "name"
              ? all.length > 1
                ? "Several printings share this name: add the number to narrow it"
                : "Name matches, but the number is needed to tell printings apart"
              : refused.length
                ? "Nothing else fits"
                : asked || n
                  ? "Nothing on this phone fits " +
                    [asked && "“" + asked + "”", n?.text]
                      .filter(Boolean)
                      .join(" ")
                  : "Type the name and number to find this card"}
      </p>
      {shown && (
        <>
          <div className="compare">
            <img src={photo.url} alt="Your photo" />
            <Picture
              c={shown.card}
              online={found.includes(shown.card)}
              alt={"Catalogue picture of " + shown.card.name}
            />
          </div>
          <b className="idName">{shown.card.name}</b>
          <small>
            {setName(shown.card)} · #{shown.card.localId}
          </small>
          <ul className="idFacts" aria-label="Why this was suggested">
            {shown.evidence.map((e) => (
              <li key={e.text} className={e.ok ? "ok" : "check"}>
                {e.ok ? <Check /> : <TriangleAlert />} {e.text}
              </li>
            ))}
            {result.kind !== "name" && result.tied > 1 && (
              <li className="check">
                <TriangleAlert /> {result.tied} printings fit equally well.
                {!n?.total && " Add the total after the slash."}
              </li>
            )}
          </ul>
          <p>
            A suggestion only. Compare the picture, set and number with your
            card. It says nothing about whether the card is genuine.
          </p>
          <button
            type="button"
            className="primary wide"
            disabled={filling}
            onClick={use}
          >
            <Check /> Use this printing
          </button>
          <button
            type="button"
            className="wide"
            disabled={filling}
            onClick={() => {
              refuse([...refused, shown.card.id]);
              setPick("");
            }}
          >
            <X /> Not this one
          </button>
          {all.length > 1 && (
            <>
              <h3>Other possibilities</h3>
              {all
                .filter((x) => x !== shown)
                .map((x) => (
                  <button
                    type="button"
                    key={x.card.id}
                    className="row idOther"
                    disabled={filling}
                    onClick={() => setPick(x.card.id)}
                  >
                    <Picture c={x.card} online={found.includes(x.card)} />
                    <span className="grow">
                      <b>{x.card.name}</b>
                      <small>
                        {setName(x.card)} · #{x.card.localId}
                      </small>
                      <small className="idApart">{x.detail}</small>
                    </span>
                  </button>
                ))}
            </>
          )}
        </>
      )}
      <button
        type="button"
        className="soft wide"
        disabled={!connected || !asked || badNumber || asking || filling}
        onClick={online}
      >
        <Globe />
        <span className="grow">
          {!connected
            ? "Offline: online search unavailable"
            : asking
              ? "Looking online"
              : asked
                ? "Send “" +
                  asked +
                  (n ? "” and “" + n.number : "") +
                  "” to TCGdex"
                : "Look online"}
        </span>
      </button>
      <small role="status">
        {!connected
          ? "You are offline, so nothing can be sent. Cards on this phone can still be matched."
          : asked
            ? "Searches the public TCGdex catalogue, then gets up to " +
              LOOKUPS +
              " matching cards with their pictures and finishes. Your photo is not sent."
            : "Type a name to look online."}
      </small>
      {note && (
        <p className="idWarn" role="status">
          <TriangleAlert /> {note}
        </p>
      )}
    </section>
  );
}

// Asked once a printing is chosen, and only if the catalogue lists more than one
// finish for it.
export function Finish({ card: c, detail, on }) {
  const list = finishes(c),
    now = finishIn(detail, list),
    top = useRef(null);
  // In braces: newer Chrome returns a promise here, which is not a clean-up.
  useEffect(() => {
    top.current?.scrollIntoView({ block: "center" });
  }, []);
  if (list.length < 2) return null;
  return (
    <div className="panel idPanel" role="group" aria-label="Finish" ref={top}>
      <b>Which finish is your card?</b>
      <small>
        {c.name} #{c.localId} was printed in more than one. Leave this if you
        are not sure.
      </small>
      <div className="tabs choices">
        {list.map((f) => (
          <button
            type="button"
            key={f}
            className={f === now ? "active" : ""}
            aria-pressed={f === now}
            onClick={() => on(withFinish(detail, f))}
          >
            {f === now && <Check />} {f}
          </button>
        ))}
      </div>
    </div>
  );
}
