// Suggests the exact printing of a Pokémon card from its first photo. Shows what
// the suggestion rests on and fills nothing in: `on` runs only from "Use this
// printing".
import React, {
  useDeferredValue,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, Globe, Layers, TriangleAlert, X } from "lucide-react";
import { db, art, card, search, readCard, READING } from "./data";
import {
  finishes,
  finishIn,
  openIndex,
  parse,
  pickNumbers,
  rank,
  setName,
  typedNumber,
  withFinish,
} from "./identify.js";
import "./identify.css";

// Full cards looked up after one search: the suggestion and its alternatives.
const LOOKUPS = 5;
// The strips shown back to the owner, a little taller than what is read.
const NAME = [0, 0.015, 1, 0.1],
  LEFT = [0.02, 0.915, 0.48, 0.07],
  RIGHT = [0.5, 0.915, 0.48, 0.07];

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
async function readingOf(photo) {
  const row = await db.checks.get("t:" + photo.id).catch(() => null);
  if (
    row?.v === READING &&
    Array.isArray(row.name) &&
    Array.isArray(row.number)
  )
    return row;
  let reading = held.get(photo.blob);
  if (!reading) {
    // One read per photo, even if the panel is closed and opened meanwhile.
    reading = readCard(photo.blob, (r) => pickNumbers(r.number).length > 0);
    held.set(photo.blob, reading);
    reading.catch(() => held.delete(photo.blob));
  }
  const done = await reading;
  await keep(photo.id, done);
  return done;
}

// Rendered for as long as the editor shows the photo. A new photo is usually
// read before it is saved, so its reading is stored when the editor closes.
export function Remember({ photo }) {
  useEffect(
    () => () => {
      held.get(photo.blob)?.then(
        (r) => keep(photo.id, r),
        () => {},
      );
    },
    [],
  );
  return null;
}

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
          left: (-100 * x) / w + "%",
          top: (-100 * y) / h + "%",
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

export function Identify({ photo, name: typed, catalog, on }) {
  const [reading, setReading] = useState(null),
    [parsed, setParsed] = useState(null),
    [error, setError] = useState(""),
    [name, setName_] = useState(""),
    // Whether each box holds the owner's own words or what was read.
    [ownName, setOwnName] = useState(false),
    [ownNumber, setOwnNumber] = useState(false),
    [number, setNumber] = useState(""),
    [found, setFound] = useState([]),
    [note, setNote] = useState(""),
    [asking, setAsking] = useState(false),
    [refused, refuse] = useState([]),
    [pick, setPick] = useState("");
  const live = useRef(true),
    hint = useId();
  const [listed, setListed] = useState([]);
  const local = useMemo(
    () => [...catalog.values(), ...listed],
    [catalog.size, listed],
  );

  useEffect(() => {
    live.current = true;
    // "Pocket 3" is what the binder scan calls a card it knows nothing about.
    const own = /^(Pocket \d+)?$/.test(typed.trim()) ? "" : typed.trim();
    const cards = loadIndex();
    // Its set totals help judge what was read, so it comes first.
    cards
      .then(() => readingOf(photo))
      .then(
        async (r) => {
          const more = await cards;
          if (!live.current) return;
          const p = parse(r, [...local, ...more]);
          setListed(more);
          setReading(r);
          setParsed(p);
          setName_(own || p.name);
          setOwnName(!!own);
          setNumber(p.numbers[0]?.text || "");
        },
        async () => {
          const more = await cards;
          if (!live.current) return;
          setListed(more);
          setError(
            "This photo could not be read. Type the name and number instead.",
          );
          setParsed({ name: "", from: "", numbers: [] });
          setName_(own);
          setOwnName(!!own);
        },
      );
    return () => {
      live.current = false;
    };
  }, []);

  const n = typedNumber(number);
  const sure = ownName || (parsed?.from === "known" && !ownNumber);
  const query = useDeferredValue(
    JSON.stringify([name.replace(/#/g, " ").trim(), sure, number]),
  );
  const result = useMemo(() => {
    const [name, sure, number] = JSON.parse(query);
    const no = new Set(refused);
    return rank(
      { name, sure, number: typedNumber(number) },
      [...found, ...local].filter((c) => !no.has(c.id)),
    );
  }, [query, refused, found, local]);
  const all = result.best ? [result.best, ...result.others] : [];
  const shown = all.find((x) => x.card.id === pick) || result.best;

  if (!parsed)
    return (
      <div className="panel idPanel" role="status">
        <b>Reading the card</b>
        <p>This takes a few seconds and happens on this phone.</p>
      </div>
    );

  // Different words are a new question: earlier refusals no longer apply.
  const fresh = () => {
    setPick("");
    refuse([]);
    setNote("");
  };
  const asked = name.replace(/#/g, " ").replace(/[’‘]/g, "'").trim();
  const badNumber = !!number.trim() && !n;
  async function online() {
    if (navigator.onLine === false)
      return setNote(
        "You are offline, so nothing was sent. Cards on this phone can still be matched.",
      );
    setAsking(true);
    setNote("");
    try {
      const list = await search(asked + (n ? " #" + n.number : ""));
      // Ranked on name, number and set first, so few full cards are needed.
      const r = rank({ name: asked, sure: true, number: n }, list);
      const want = r.best ? [r.best, ...r.others].slice(0, LOOKUPS) : [];
      const got = await Promise.allSettled(want.map((x) => card(x.card.id)));
      if (!live.current) return;
      const cards = got
        .filter((x) => x.status === "fulfilled")
        .map((x) => x.value);
      if (want.length && !cards.length) throw Error("No cards");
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
    } catch {
      if (live.current)
        setNote(
          "Could not reach TCGdex. Check your connection. Cards on this phone can still be matched.",
        );
    } finally {
      if (live.current) setAsking(false);
    }
  }
  async function use() {
    try {
      await on(shown.card, found.includes(shown.card));
    } catch {
      if (live.current) setNote("This printing could not be saved. Try again.");
    }
  }
  const numbers = parsed.numbers;
  const side = !numbers.length
    ? [LEFT, RIGHT]
    : [
        (reading?.number || [])
          .slice(-2)
          .some((t) =>
            pickNumbers([t, t]).some((x) => x.text === numbers[0].text),
          )
          ? RIGHT
          : LEFT,
      ];

  return (
    <section className="panel idPanel" aria-label="Card match">
      {error && (
        <p className="idWarn" role="alert">
          <TriangleAlert /> {error}
        </p>
      )}
      <label>
        Name on the card
        <input
          type="text"
          value={name}
          autoCapitalize="words"
          onChange={(e) => {
            setName_(e.target.value);
            setOwnName(true);
            fresh();
          }}
        />
      </label>
      {reading && (
        <>
          <Strip
            url={photo.url}
            size={reading}
            box={NAME}
            label="Top of your photo, where the name was read"
          />
          <small>
            {parsed.name
              ? "Possibly “" + parsed.name + "”. Check it against the card."
              : "No name could be read here."}
          </small>
        </>
      )}
      <label>
        Number on the card
        <input
          type="text"
          value={number}
          placeholder="173/165"
          autoComplete="off"
          autoCapitalize="characters"
          aria-describedby={hint}
          onChange={(e) => {
            setNumber(e.target.value);
            setOwnNumber(true);
            // The right number can settle a name that was only half legible.
            if (reading && !ownName)
              setName_(parse(reading, local, typedNumber(e.target.value)).name);
            fresh();
          }}
        />
      </label>
      {reading && (
        <div className="idSides">
          {side.map((b) => (
            <Strip
              key={b[0]}
              url={photo.url}
              size={reading}
              box={b}
              label={
                "Bottom " +
                (b === LEFT ? "left" : "right") +
                " of your photo, where the number is printed"
              }
            />
          ))}
        </div>
      )}
      <small id={hint}>
        {badNumber
          ? "That does not look like a card number. "
          : numbers.length > 1
            ? "Read as " +
              numbers
                .slice(0, 3)
                .map((x) => x.text)
                .join(" or ") +
              ". Check it against the card. "
            : numbers.length
              ? "Possibly " + numbers[0].text + ". Check it against the card. "
              : "No number could be read, so type it in. "}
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
          <button type="button" className="primary wide" onClick={use}>
            <Check /> Use this printing
          </button>
          <button
            type="button"
            className="wide"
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
        disabled={!asked || badNumber || asking}
        onClick={online}
      >
        <Globe />
        <span className="grow">
          {asking
            ? "Looking online"
            : asked
              ? "Send “" +
                asked +
                (n ? "” and “" + n.number : "") +
                "” to TCGdex"
              : "Look online"}
        </span>
      </button>
      <small>
        {asked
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
