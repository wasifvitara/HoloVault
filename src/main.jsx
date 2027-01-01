import React, { useEffect, useState as state } from "react";
import { createRoot } from "react-dom/client";
import { useLiveQuery } from "dexie-react-hooks";
import {
  House,
  Layers,
  ScanLine,
  ChartNoAxesCombined,
  Bell,
  Settings2,
  Eye,
  EyeOff,
  Star,
  ScanSearch,
  Search,
  X,
  Plus,
  ArrowUpRight,
  RefreshCw,
  ChevronRight,
  Camera,
  ImagePlus,
  ArrowDownRight,
  Check,
  TrendingUp,
  ArrowLeftRight,
  ShieldCheck,
  ExternalLink,
  WalletCards,
  Trash2,
} from "lucide-react";
import {
  db,
  uid,
  DAY,
  starter,
  rates,
  price,
  fresh,
  change,
  cm,
  art,
  card,
  search,
  refresh,
  value,
  median,
  readPhoto,
  hasPhoto,
  removeItem,
  revision,
  urlText,
  today,
} from "./data";
import {
  crops,
  saveItem,
  saveCopy,
  photosOf,
  thumbUrls,
  tend,
  finishMove,
  movePhotos,
  dataBlob,
} from "./media";
import { backupBusy, discardStaged } from "./backup";
import { createPage, savePage, MAX_PAGES } from "./pages";
import { usePhotoIssues } from "./checks";
import {
  Flag,
  PhotoNotice,
  PagePhoto,
  PagesInProgress,
  BinderPage,
  usePages,
  useReplacing,
} from "./ScanParts";
import { LiveEntry, LiveScan } from "./LiveScan";
import { post } from "./native";
import { Backup } from "./BackupPanel";
import { Security } from "./SecurityPanel";
import { Sync } from "./SyncPanel";
import { Claude } from "./ClaudePanel";
import { configured } from "./claudeserver.js";
import { Identify, Finish, Picture, Remember } from "./Identify.jsx";
import { printing } from "./identify.js";
import { Many } from "./IdentifyMany.jsx";
import { toIdentify } from "./many.js";
import "@fontsource-variable/manrope";
import "./style.css";
import { Sheet, Chart, CaptureGuide } from "./Motion";
const cats = ["Pokémon", "Console", "Game", "Beyblade", "Bakugan", "Other"];
const blank = (c) => ({
  id: uid(),
  name: c?.name || "",
  category: "Pokémon",
  ref: c?.id || "",
  detail: c ? c.set + " #" + c.localId : "",
  photoIds: [],
  auth: "Unchecked",
  condition: "Unknown",
  sales: [],
  notes: "",
  created: Date.now(),
});
const updated = (c, fallback) =>
  typeof cm(c)?.updated === "string" && cm(c).updated
    ? cm(c).updated.slice(0, 10)
    : fallback;
// Set just before the reload that follows a restore, shown once after it.
const NOTICE = "notice";
function notice() {
  try {
    const text = sessionStorage.getItem(NOTICE);
    sessionStorage.removeItem(NOTICE);
    return text || "";
  } catch {
    return "";
  }
}
function Tabs({ options, current, on }) {
  return (
    <div className="tabs">
      {options.map((x) => (
        <button
          key={x}
          className={x === current ? "active" : ""}
          aria-pressed={x === current}
          onClick={(e) => {
            e.currentTarget.scrollIntoView({
              block: "nearest",
              inline: "nearest",
            });
            on(x);
          }}
        >
          {x}
        </button>
      ))}
    </div>
  );
}
function Guide({ c, open, money, fx }) {
  const delta = change(c);
  return (
    <button className="row quote" onClick={() => open(c)}>
      <Thumb c={c} />
      <span className="grow">
        <b>{c.name}</b>
        <small>
          {typeof c.set === "string" ? c.set : c.id.split("-")[0]} · #
          {c.localId}
        </small>
      </span>
      <span className="right">
        <b>{money(price(c, fx))}</b>
        <small className={delta == null ? "" : delta < 0 ? "down" : "up"}>
          {delta != null && (delta < 0 ? <ArrowDownRight /> : <ArrowUpRight />)}
          {delta != null
            ? (delta >= 0 ? "+" : "") + delta.toFixed(1) + "%"
            : "View card"}
        </small>
      </span>
    </button>
  );
}
// src: an owner photo thumbnail. c: a catalogue card to fall back on.
function Thumb({ c, src }) {
  const url = src || art(c);
  return url ? (
    <img className="thumb" src={url} alt="" loading="lazy" decoding="async" />
  ) : (
    <span className="thumb">
      <Layers />
    </span>
  );
}
function App() {
  const [page, setPage] = state("Home"),
    [modal, setModal] = state(null),
    [msg, say] = state(notice),
    [busy, spin] = state(false),
    [hidden, hide] = state(false),
    [usd, unit] = state(false),
    [filter, choose] = state("All"),
    [q, query] = state(""),
    [tab, pick] = state("Movers"),
    [results, found] = state(null);
  const [closing, setClosing] = state(false);
  // `at` is raised whenever a sheet opens, is replaced or closes, and on every
  // page change. Each render's show() and go() keep the `at` they were made
  // with, so a result that arrives after the owner has moved on is dropped.
  const [at, setAt] = state(0);
  const place = React.useRef(0);
  const move = () => setAt(++place.current);
  // The open item editor reports unsaved edits here. Close, Escape and Android
  // back all go through leave(); saving and deleting close the sheet directly.
  const unsaved = React.useRef(false);
  // While a restore replaces the vault nothing opens, closes or changes page.
  const held = React.useRef(false);
  const swap = (on, done) => {
    if (!on && done) {
      // Start again: no editor, query or revision may outlive the old vault.
      try {
        sessionStorage.setItem(NOTICE, done);
      } catch {}
      location.reload();
      // Should the page somehow still be here, never leave it held.
      setTimeout(() => {
        held.current = false;
        say(notice() || done);
      }, 4000);
      return;
    }
    held.current = on;
  };
  // discard: the owner chose to drop the edits in the open editor.
  const show = (next, discard = false) => {
    if (held.current || at !== place.current) return;
    if (next && unsaved.current && !discard) return;
    // An item opened from "Identify cards" closes to where it was opened from.
    if (!closing && modal?.back)
      next = next
        ? { back: modal.back, seek: false, ...next }
        : modal.back;
    move();
    if (
      !next &&
      modal &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      document.documentElement.dataset.motion !== "off"
    ) {
      setClosing(true);
      return;
    }
    setClosing(false);
    setModal(next && { ...next, n: place.current });
  };
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => {
      setModal(null);
      setClosing(false);
    }, 155);
    return () => clearTimeout(timer);
  }, [closing]);
  // false means the sheet stays open, so a drag can spring back.
  const leave = () => {
    if (held.current) return false;
    if (closing) return;
    if (unsaved.current && !confirm("Discard unsaved changes?")) return false;
    show(null);
  };
  React.useLayoutEffect(() => {
    window.closeVaultSheet = () => {
      if (held.current) return true;
      if (modal) {
        leave();
        return true;
      }
      if (page !== "Home") {
        go("Home");
        return true;
      }
      return false;
    };
  }, [modal, page, closing, at]);
  const data = useLiveQuery(async () =>
    Promise.all([
      db.items.orderBy("id").toArray(),
      db.cards.toArray(),
      db.watch.toArray(),
      db.alerts.toArray(),
      db.meta.get("rates"),
      db.history.orderBy("id").toArray(),
    ]),
  );
  const [
    items = [],
    extras = [],
    watch = [],
    alerts = [],
    fx = rates,
    history = [],
  ] = data || [];
  // Thumbnails are small Blobs in their own table, so item rows stay light.
  const thumbRows = useLiveQuery(() => db.thumbs.toArray());
  const thumbs = React.useMemo(() => thumbUrls(thumbRows || []), [thumbRows]);
  // An item's own photo: its thumbnail, or the inline 0.2 photo until moved.
  const shot = (i) => thumbs.get(i.id)?.url || i.photos?.[0];
  const cover = (i) => (
    <Thumb src={shot(i)} c={hasPhoto(i) ? null : catalog.get(i.ref)} />
  );
  useEffect(() => {
    // Leftovers from a restore that was interrupted, then photo upkeep.
    discardStaged()
      .catch(() => {})
      .then(() => tend())
      .catch(() => {});
  }, []);
  // Only what the background check reads. Android stores an empty list if this
  // is ever refused.
  const watches = JSON.stringify(
    watch.slice(0, 2000).map(({ id, target, base }) => ({ id, target, base })),
  );
  useEffect(() => {
    const send = () => {
      if (data) post("watch:" + watches);
    };
    send();
    window.addEventListener("connected", send);
    return () => window.removeEventListener("connected", send);
  }, [watches, !!data]);
  const catalog = new Map([...starter, ...extras].map((c) => [c.id, c])),
    cards = [...catalog.values()];
  const owned = items.filter((i) => !i.sold),
    priced = owned.filter((i) => value(i) != null),
    total = priced.reduce((s, i) => s + value(i), 0);
  const linkedGuides = owned
    .filter((i) => i.auth === "Accepted")
    .map((i) => catalog.get(i.ref))
    .filter((c) => fresh(c, fx) && price(c, fx));
  const needs = (i) => i.auth === "Unchecked" || i.auth === "Needs review";
  const review = owned.filter(needs);
  const unknown = React.useMemo(() => toIdentify(items), [items]);
  const identify = unknown.length > 0 && (
    <button className="row panel" onClick={() => show({ type: "many" })}>
      <ScanSearch />
      <span className="grow">
        <b>Identify {unknown.length === 1 ? "1 card" : unknown.length + " cards"}</b>
        <small>Photos with no printing chosen yet</small>
      </span>
      <ChevronRight />
    </button>
  );
  const money = (n) =>
    hidden
      ? "••••"
      : n == null
        ? "—"
        : (usd ? "US$" : "A$") +
          (n * (usd ? fx.rates.USD : 1)).toLocaleString("en-AU", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });
  const go = (p, only = "All") => {
    if (held.current || at !== place.current) return;
    show(null);
    query("");
    found(null);
    choose(only);
    setPage(p);
    window.scrollTo(0, 0);
  };
  // pics: freshly captured photos for an item that is not saved yet.
  const edit = (i, pics) => show({ type: "item", i, pics });
  const open = async (c) => {
    if (catalog.has(c.id)) return show({ type: "guide", c: catalog.get(c.id) });
    try {
      say("Fetching details…");
      const full = await card(c.id);
      await db.cards.put(full);
      say("");
      show({ type: "guide", c: full });
    } catch {
      say("Could not load this card. Try again online.");
    }
  };
  async function sync(manual = false) {
    if (busy || !data || backupBusy()) return;
    spin(true);
    try {
      const n = await refresh([
        ...starter.map((c) => c.id),
        ...watch.map((w) => w.id),
        ...owned.map((i) => i.ref).filter(Boolean),
      ]);
      if (manual) say(n + " guides checked");
    } catch {
      if (manual) say("Refresh failed. Saved guides are still available.");
    } finally {
      spin(false);
    }
  }
  useEffect(() => {
    if (!data) return;
    const run = async () => {
      if (
        !document.hidden &&
        Date.now() - ((await db.meta.get("checked"))?.time || 0) > DAY
      )
        sync();
    };
    run();
    document.addEventListener("visibilitychange", run);
    const timer = setInterval(run, 3600000);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [!!data, watch.length, items.length]);
  useEffect(() => {
    // Only a new day or a new total: an unchanged vault stays unchanged.
    if (
      data &&
      priced.length &&
      history.find((h) => h.id === today())?.total !== total
    )
      db.history.put({ id: today(), time: Date.now(), total });
  }, [total, priced.length]);
  useEffect(() => {
    const t = setTimeout(() => say(""), 4200);
    return () => clearTimeout(t);
  }, [msg]);
  React.useLayoutEffect(() => {
    if (!modal) return;
    document.body.style.overflow = "hidden";
    const close = (e) => {
      if (e.key === "Escape") leave();
    };
    window.addEventListener("keydown", close);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", close);
    };
  }, [!!modal, closing, at]);
  const movers = cards
    .filter((c) => change(c) != null)
    .sort((a, b) => change(b) - change(a));
  const guides =
    tab === "Watching"
      ? watch.map((w) => catalog.get(w.id)).filter(Boolean)
      : tab === "Playable"
        ? movers.filter((c) => c.legal?.standard)
        : movers;
  const visible = items
    .filter(
      (i) =>
        (filter === "Sold"
          ? i.sold
          : !i.sold &&
            (filter === "All" ||
              filter === i.category ||
              (filter === "Review" && needs(i)) ||
              (filter === "Unpriced" && value(i) == null))) &&
        [i.name, i.detail, i.notes]
          .join(" ")
          .toLowerCase()
          .includes(q.toLowerCase()),
    )
    .sort((a, b) => b.created - a.created);
  const scan = () => show({ type: "scan" });
  const market = () => {
    pick("Movers");
    go("Market");
  };
  const list = (a) =>
    a.map((c) => <Guide key={c.id} {...{ c, open, money, fx }} />);
  const searchBox = (
    <form
      className="search"
      onSubmit={async (e) => {
        e.preventDefault();
        if (page !== "Market" || !q.trim()) return;
        try {
          say("Searching TCGdex…");
          found(await search(q));
          say("");
        } catch {
          say("Search unavailable. Showing saved cards.");
        }
      }}
    >
      <Search />
      <input
        aria-label="Search"
        value={q}
        placeholder={
          page === "Market"
            ? "Pokémon name or Pikachu #173"
            : "Search your collection"
        }
        onChange={(e) => {
          query(e.target.value);
          found(null);
        }}
      />
      {q && (
        <button
          type="button"
          onClick={() => {
            query("");
            found(null);
          }}
        >
          <X />
        </button>
      )}
      {page === "Market" && <button>Find</button>}
    </form>
  );
  return (
    <>
      <main inert={!!modal}>
        <header>
          <button className="brand" onClick={() => go("Home")}>
            <span className="logo">
              <Layers />
            </span>
            HoloVault
          </button>
          <div>
            <button aria-label="Currency" onClick={() => unit(!usd)}>
              <span>
                {usd ? "USD" : "AUD"} <ArrowLeftRight />
              </span>
            </button>
            <button
              aria-label="Settings"
              onClick={() => show({ type: "settings" })}
            >
              <Settings2 />
            </button>
          </div>
        </header>
        <div className="page" key={page}>
          {page === "Home" && (
            <>
              <section className="hero">
                <svg
                  className="foil"
                  aria-hidden="true"
                  viewBox="0 0 420 220"
                  preserveAspectRatio="none"
                >
                  {Array.from({ length: 22 }, (_, i) => (
                    <path
                      key={i}
                      d={
                        "M " +
                        (60 + i * 8) +
                        " 240 Q 285 " +
                        (190 - i * 8) +
                        " 461 " +
                        (100 - i * 9)
                      }
                    />
                  ))}
                </svg>
                <div className="stack" aria-hidden="true">
                  {[starter[3], starter[1], starter[0]].map((c) => (
                    <img key={c.id} src={art(c)} alt="" />
                  ))}
                </div>
                <div className="caption">
                  Portfolio value{" "}
                  <button
                    aria-label="Toggle privacy"
                    onClick={() => hide(!hidden)}
                  >
                    {hidden ? <EyeOff /> : <Eye />}
                  </button>
                </div>
                <h1
                  className={
                    money(total).length > 10
                      ? "compact"
                      : money(total).length > 7
                        ? "medium"
                        : ""
                  }
                  key={String(usd) + hidden + total}
                >
                  {/* Nothing until the vault has been read: an empty total here
                      would look, for a moment, like an empty vault. */}
                  {!data
                    ? "\u00a0"
                    : priced.length
                      ? money(total)
                      : hidden
                        ? "••••"
                        : "$0.00"}
                </h1>
                <small>
                  {data ? (
                    <>
                      {owned.length} {owned.length === 1 ? "item" : "items"}{" "}
                      &nbsp;·&nbsp; {priced.length} valued
                    </>
                  ) : (
                    "\u00a0"
                  )}
                </small>
                <button className="primary" onClick={scan}>
                  <Plus /> Add item
                </button>
                {history.length > 1 && !hidden && (
                  <Chart history={history} money={money} />
                )}
              </section>
              {linkedGuides.length > 0 && (
                <button className="row panel" onClick={market}>
                  <span className="grow">
                    <b>Card guide · {linkedGuides.length}</b>
                    <small>Separate from portfolio value</small>
                  </span>
                  <b>
                    {money(linkedGuides.reduce((s, c) => s + price(c, fx), 0))}
                  </b>
                </button>
              )}
              {review.length > 0 && (
                <button
                  className="row panel"
                  onClick={() => {
                    go("Collection", "Review");
                  }}
                >
                  <ShieldCheck />
                  <b className="grow">{review.length} to review</b>
                  <ChevronRight />
                </button>
              )}
              {identify}
              {owned.length > 0 && (
                <>
                  <div className="heading">
                    <h2>Recently added</h2>
                    <button onClick={() => go("Collection")}>
                      View all <ChevronRight />
                    </button>
                  </div>
                  <div className="strip">
                    {owned
                      .sort((a, b) => b.created - a.created)
                      .slice(0, 6)
                      .map((i) => (
                        <button key={i.id} onClick={() => edit(i)}>
                          {cover(i)}
                          <b>{i.name}</b>
                          <small>{money(value(i))}</small>
                        </button>
                      ))}
                  </div>
                </>
              )}
              <div className="heading">
                <h2 className="marketTitle">
                  <TrendingUp /> Pokémon movers
                </h2>
                <button onClick={market}>
                  View all <ChevronRight />
                </button>
              </div>
              <small>Cardmarket · 7-day vs 30-day average</small>
              <div className="panel quotes">{list(movers.slice(0, 5))}</div>
              <p>
                Guide prices via TCGdex ·{" "}
                {updated(movers[0], "Date unavailable")}
                <br />
                Converted from EUR. Australian sold prices may differ.
              </p>
            </>
          )}
          {page === "Collection" && (
            <>
              <div className="heading">
                <h2>Collection · {owned.length}</h2>
                <button onClick={scan}>
                  <Plus /> Add
                </button>
              </div>
              {searchBox}
              <Tabs
                options={["All", "Review", "Unpriced", ...cats, "Sold"]}
                current={filter}
                on={choose}
              />
              {filter === "Review" && identify}
              <div className="grid" key={filter}>
                {visible.map((i) => (
                  <button key={i.id} onClick={() => edit(i)}>
                    {cover(i)}
                    <b>{i.name}</b>
                    <small>
                      {i.sold
                        ? "Sold"
                        : needs(i)
                          ? "Review"
                          : i.auth === "Replica"
                            ? "Replica"
                            : value(i) == null
                              ? "Unpriced"
                              : money(value(i))}
                    </small>
                  </button>
                ))}
              </div>
              {!visible.length && (
                <Empty
                  text={
                    items.length
                      ? "No matching items"
                      : "Ready for your first item?"
                  }
                  action={scan}
                  label="Add item"
                />
              )}
            </>
          )}
          {page === "Market" && (
            <>
              <div className="heading">
                <h2>Pokémon market</h2>
                <button onClick={() => sync(true)} disabled={busy}>
                  <RefreshCw className={busy ? "spin" : ""} />
                  {busy ? "Checking" : "Refresh"}
                </button>
              </div>
              {searchBox}
              <Tabs
                options={["Movers", "Watching", "Playable"]}
                current={tab}
                on={(x) => {
                  pick(x);
                  query("");
                  found(null);
                }}
              />
              <p>
                {tab === "Playable" ? "Standard legal per TCGdex · " : ""}Saved
                cards · Cardmarket 7-day vs 30-day average. Tap Find to search
                online.
              </p>
              <div className="panel quotes" key={tab}>
                {list(
                  results ||
                    guides.filter((c) =>
                      (c.name + " #" + c.localId)
                        .toLowerCase()
                        .includes(q.toLowerCase()),
                    ),
                )}
              </div>
              {!q && !guides.length && (
                <Empty
                  text="Open a card to save it to your watchlist."
                  action={() => pick("Movers")}
                  label="Browse cards"
                />
              )}
              {results?.length === 0 && (
                <p>No matches. Try just the Pokémon name.</p>
              )}
            </>
          )}
          {page === "Alerts" && (
            <>
              <h2>Price alerts</h2>
              <p>
                Get alerts when a watched card rises 10% or reaches your AUD
                target.
              </p>
              {!alerts.length && (
                <Empty
                  text="No price alerts yet"
                  label="Manage watchlist"
                  action={() => {
                    go("Market");
                    pick("Watching");
                  }}
                />
              )}
              {alerts
                .sort((a, b) => b.time - a.time)
                .map((a) => (
                  <button
                    key={a.id}
                    className="row panel"
                    onClick={() => open(catalog.get(a.card))}
                  >
                    <Bell />
                    <span>
                      {a.text}
                      <small>{new Date(a.time).toLocaleString()}</small>
                    </span>
                  </button>
                ))}
            </>
          )}
        </div>
      </main>
      <nav inert={!!modal} aria-label="Main navigation">
        <div className="navTrack" aria-hidden="true">
          <i
            style={{
              translate:
                ["Home", "Collection", "Scan", "Market", "Alerts"].indexOf(
                  page,
                ) *
                  100 +
                "% 0",
            }}
          />
        </div>
        {[
          [House, "Home"],
          [Layers, "Collection"],
          [ScanLine, "Scan"],
          [ChartNoAxesCombined, "Market"],
          [Bell, "Alerts"],
        ].map(([Icon, label]) => (
          <button
            aria-current={page === label ? "page" : undefined}
            key={label}
            className={
              label === "Scan" ? "scanAction" : label === page ? "active" : ""
            }
            onClick={() => (label === "Scan" ? scan() : go(label))}
          >
            <span>
              <Icon />
            </span>
            {label}
          </button>
        ))}
      </nav>
      {modal && (
        <div
          className={closing ? "shade closing" : "shade"}
          onClick={(e) => {
            if (e.target === e.currentTarget && modal.type !== "item")
              show(null);
          }}
        >
          <Sheet
            key={modal.n}
            kind={modal.type}
            close={leave}
            title={
              {
                settings: "Settings",
                scan: "Add to vault",
                live: "Live scan",
                item: "Item details",
                many: "Identify cards",
                guide: "Card guide",
              }[modal.type]
            }
          >
            {modal.type === "guide" && (
              <Detail {...{ c: modal.c, watch, edit, fx, money, say }} />
            )}
            {modal.type === "scan" && (
              <Scan {...{ say, edit, go }} live={() => show({ type: "live" })} />
            )}
            {modal.type === "live" && (
              <LiveScan {...{ say, go, blank, closing }} back={scan} />
            )}
            {modal.type === "many" && (
              <Many
                items={unknown}
                near={modal.near}
                ready={!!data}
                closing={closing}
                {...{ catalog, shot, say }}
                open={(i, near) =>
                  show({
                    type: "item",
                    i,
                    seek: true,
                    back: { type: "many", near },
                  })
                }
              />
            )}
            {modal.type === "item" && (
              <Item
                seeking={modal.seek}
                {...{
                  initial: modal.i,
                  captured: modal.pics,
                  items,
                  say,
                  show,
                  money,
                  catalog,
                  fx,
                  unsaved,
                }}
              />
            )}
            {modal.type === "settings" && <Settings {...{ say, fx, swap }} />}
          </Sheet>
        </div>
      )}
      {msg && (
        <aside key={msg} role="status">
          {/saved|restored/i.test(msg) && <Check />}
          {msg}
        </aside>
      )}
    </>
  );
}
function Empty({ text, label, action }) {
  return (
    <div className="empty">
      <WalletCards />
      <p>{text}</p>
      <button className="soft" onClick={action}>
        {label}
      </button>
    </div>
  );
}
function Ebay({ name }) {
  return (
    <div className="links">
      {["Listings", "Sold"].map((s, i) => (
        <a
          key={s}
          href={
            "https://www.ebay.com.au/sch/i.html?_nkw=" +
            urlText(name) +
            (i ? "&LH_Sold=1&LH_Complete=1" : "&LH_BIN=1")
          }
        >
          {s} on eBay <ExternalLink size={14} />
        </a>
      ))}
    </div>
  );
}
function Detail({ c, watch, edit, fx, money, say }) {
  const w = watch.find((x) => x.id === c.id),
    [target, set] = state(w?.target || "");
  return (
    <>
      <div className="showcase">
        <img className="full" src={art(c)} alt={c.name} />
      </div>
      <h2>{c.name}</h2>
      <small>
        {c.set} · #{c.localId} · English
      </small>
      <div className="panel row">
        <span className="grow">7-day average</span>
        <b>{money(price(c, fx))}</b>
      </div>
      <p>
        Cardmarket via TCGdex ·{" "}
        {updated(c, price(c, fx) ? "Date unavailable" : "Unpriced")}{" "}
        {fresh(c, fx) ? "" : "· Check freshness"}
        <br />
        European guide across conditions. Confirm finish and condition before
        using Australian sales.
      </p>
      <Ebay name={c.name + " " + c.set + " " + c.localId} />
      <label>
        Buy target in AUD (optional)
        <input
          type="number"
          inputMode="decimal"
          value={target}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      <button
        className="soft wide"
        onClick={async () => {
          if (target && !(+target > 0)) return say("Enter a positive target");
          await db.watch.put({
            id: c.id,
            target: +target,
            base: w?.base || cm(c)?.avg7 || 0,
          });
          say("Watch saved");
        }}
      >
        <Star key={String(!!w)} fill={w ? "currentColor" : "none"} />
        {w ? "Update watch" : "Watch card"}
      </button>
      {w && (
        <button onClick={() => db.watch.delete(c.id)}>Stop watching</button>
      )}
      <button className="primary wide" onClick={() => edit(blank(c))}>
        <Plus /> Add to collection
      </button>
    </>
  );
}
function Photo({ on, label = "Choose photos", camera = false, disabled }) {
  return (
    <label
      className="soft file"
      style={disabled ? { opacity: 0.55 } : undefined}
    >
      {camera ? <Camera /> : <ImagePlus />}
      {label}
      <input
        type="file"
        disabled={disabled}
        accept="image/*"
        multiple={!camera}
        capture={camera ? "environment" : undefined}
        onChange={(e) => {
          on([...e.target.files]);
          e.target.value = "";
        }}
      />
    </label>
  );
}
const FULL =
  "You have " + MAX_PAGES + " pages in progress. Save or discard one to scan another.";
function Scan({ edit, go, say, live }) {
  const [mode, set] = state("Single"),
    [page, turn] = state(null),
    [busy, spin] = state(false);
  const pages = usePages() || [];
  const full = mode !== "Single" && pages.length >= MAX_PAGES;
  // A replacement photo on its way to the open page holds the page open too.
  const taking = useReplacing(page),
    held = busy || taking;
  // Raised by every import and every change of mode or page, so a result is
  // used only where it was asked for.
  const request = React.useRef(0);
  const move = (m, id) => {
    request.current++;
    set(m);
    turn(id);
  };
  useEffect(() => () => void request.current++, []);
  async function load(files) {
    if (!files.length) return;
    if (held) return say("Still working on the last photo. Try again in a moment.");
    const mine = ++request.current;
    spin(true);
    try {
      if (mode === "Single") {
        const a = [];
        for (const f of files.slice(0, 6))
          for (const blob of await crops(f)) a.push({ id: uid(), blob });
        if (request.current === mine) edit(blank(), a);
      } else {
        // Stored either way: if it is not opened here, it is in the list.
        const id = await createPage(files[0], mode === "2 × 2" ? 2 : 3);
        if (request.current === mine) turn(id);
      }
    } catch (e) {
      say(
        e?.name === "PageLimitError"
          ? FULL
          : /Quota/.test(e?.name + e?.inner?.name)
            ? "Could not keep this page. Check device space."
            : "Unable to open image",
      );
    } finally {
      spin(false);
    }
  }
  async function save(id) {
    spin(true);
    try {
      // The list is newest first, so Pocket 1 gets the latest time.
      const now = Date.now();
      const { saved, why } = await savePage(id, (i) => ({
        ...blank(),
        name: "Pocket " + (i + 1),
        created: now - i,
        auth: "Needs review",
      }));
      // Still busy while the sheet closes, so the page is not shown as gone.
      if (saved) return go("Collection", "Review");
      say(
        why === "empty"
          ? "Nothing was saved: no pockets are selected"
          : "This page was already saved or discarded",
      );
    } catch {
      say("Could not save page");
    }
    spin(false);
  }
  return (
    <>
      {!page && <LiveEntry open={live} disabled={held} />}
      <fieldset
        disabled={held}
        style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
      >
        <Tabs
          options={["Single", "2 × 2", "3 × 3"]}
          current={mode}
          // An open page is already stored: it goes back to the list.
          on={(m) => m !== mode && move(m, null)}
        />
      </fieldset>
      {!page && <CaptureGuide mode={mode} busy={busy} />}
      <p>
        {mode === "Single"
          ? "One item per scan. Include the front, back and visible wear. Photos stay on this device unless you have turned on cloud sync."
          : "Fill the frame with one straight binder page. Tap empty or misaligned pockets to skip them."}
      </p>
      {full && <p role="status">{FULL}</p>}
      <div className="links">
        <Photo label="Camera" camera on={load} disabled={full || held} />
        {mode === "Single" ? (
          <Photo on={load} disabled={held} />
        ) : (
          <PagePhoto on={load} disabled={full || held} />
        )}
      </div>
      {busy && <p>Processing…</p>}
      {page ? (
        <BinderPage key={page} id={page} close={() => turn(null)} {...{ save, busy, say }} />
      ) : (
        <PagesInProgress
          pages={pages}
          say={say}
          disabled={busy}
          open={(p) => move(p.grid === 2 ? "2 × 2" : "3 × 3", p.id)}
        />
      )}
      <button className="wide" onClick={() => edit(blank())}>
        Enter manually
      </button>
      <button className="wide" onClick={() => go("Market")}>
        Find a Pokémon card
      </button>
    </>
  );
}
// Fields that differ from the version the editor opened with. An empty field and
// a missing one are the same to the owner; photos are compared separately.
const LAYOUT = ["photos", "photoIds", "v"];
const plain = (v) => JSON.stringify(v == null || v === false ? "" : v);
const edited = (a, b) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].some(
    (k) => !LAYOUT.includes(k) && plain(a[k]) !== plain(b[k]),
  );
const CLASH = {
  changed: "This item changed while you were editing",
  deleted: "This item was deleted while you were editing",
  exists: "This item is already saved",
};
const PHOTOS = 6;
const LOCKED = "Photos cannot be changed for this item at the moment";
// An inline 0.2 photo shown as it is, for an item that could not be moved.
const inline = (url, k) => {
  let blob = null;
  try {
    blob = dataBlob(url);
  } catch {}
  return { id: "inline-" + k, url, blob };
};
// seeking: open with the card match showing, as soon as the photos are there.
function Item({
  seeking,
  initial,
  captured,
  items,
  say,
  show,
  money,
  catalog,
  fx,
  unsaved,
}) {
  const [i, set] = state(initial),
    [amount, amt] = state(""),
    [date, day] = state(today()),
    // Text read from a photo, and which one: { of, text }.
    [text, read] = state(null),
    [busy, spin] = state(false),
    // The photo whose suggestions are showing, and the printing chosen here.
    [seek, look] = state(""),
    [chosen, choose] = state("");
  // The item and first photo as they are right now, to compare after a wait.
  const now = React.useRef(i);
  now.current = i;
  const spot = () => now.current.category + " " + latest.current?.[0]?.id;
  const patch = (o) => set((prev) => ({ ...prev, ...o }));
  // The item's photos in order: { id, blob, url, row? }. null until a saved
  // item's photos have loaded, and saving then leaves its photos untouched.
  const urls = React.useRef([]);
  const view = (p) => {
    const url = p.blob ? URL.createObjectURL(p.blob) : "";
    if (url) urls.current.push(url);
    return { ...p, url };
  };
  const [pics, setPics] = state(() => (captured ? captured.map(view) : null));
  // Every change starts from the latest list, never from a rendered one, so
  // crops that finish late cannot undo a removal or each other.
  const latest = React.useRef(pics);
  const change = (list) => {
    latest.current = list;
    setPics(list);
  };
  // "moving" while 0.2 inline photos are moved and verified, "locked" if that
  // was not possible: the photos are then shown from the inline originals.
  const [hold, setHold] = state(
    !captured && Array.isArray(initial.photos) ? "moving" : "",
  );
  const [lost, setLost] = state(0);
  const [adding, setAdding] = state(0);
  // "save" or "delete" while that write runs. The editor is frozen meanwhile.
  const [work, setWork] = state("");
  // Photo ids as stored. A fresh capture is stored nowhere yet, so it counts as
  // unsaved from the start.
  const [stored, setStored] = state("");
  const reshot = !!pics && pics.map((p) => p.id).join() !== stored;
  const dirty =
    edited(initial, i) ||
    amount !== "" ||
    reshot ||
    adding > 0 ||
    work === "save";
  React.useLayoutEffect(() => {
    unsaved.current = dirty;
    return () => {
      unsaved.current = false;
    };
  }, [dirty]);
  const live = React.useRef(true);
  useEffect(() => {
    live.current = true;
    const load = async () => {
      let it = initial;
      if (hold) {
        it = await finishMove(initial.id);
        if (!live.current) return;
        // Not moved, or no longer the version opened here: show the originals.
        if (
          !it ||
          Array.isArray(it.photos) ||
          revision(it) !== revision(initial)
        ) {
          const list = initial.photos.map(inline);
          setStored(list.map((p) => p.id).join());
          change(list);
          return setHold("locked");
        }
        const { photoIds } = it;
        set(({ photos, ...prev }) => ({ ...prev, photoIds }));
      }
      const list = await photosOf(it);
      if (!live.current) return;
      setStored(list.map((p) => p.id).join());
      setLost((it.photoIds?.length || 0) - list.length);
      change(list.map(view));
      setHold("");
      if (seeking && it.category === "Pokémon" && list[0]?.blob) look(list[0].id);
    };
    if (!captured)
      load().catch(() => live.current && say("Photos could not be loaded"));
    return () => {
      live.current = false;
      urls.current.forEach((u) => URL.revokeObjectURL(u));
    };
  }, []);
  // Printings found online, and the name they were found for.
  const [matches, setMatches] = state({ of: "", list: [] });
  const saved = items.some((x) => x.id === i.id);
  // Fixed at opening: an item deleted meanwhile must not turn into a new one.
  const [existing] = state(saved);
  const [clash, setClash] = state(null);
  const writing = React.useRef(false);
  // The refusal appears where Save was: bring both choices into view.
  const choices = React.useRef(null);
  useEffect(() => {
    if (clash) choices.current?.scrollIntoView({ block: "nearest" });
  }, [clash]);
  const linked = catalog.get(i.ref);
  const input = (label, key, num = false) => (
    <label>
      {label}
      <input
        type={num ? "number" : "text"}
        inputMode={num ? "decimal" : undefined}
        value={i[key] ?? ""}
        onChange={(e) =>
          patch({
            [key]: num
              ? e.target.value
                ? +e.target.value
                : null
              : e.target.value,
          })
        }
      />
    </label>
  );
  const select = (label, key, opts) => (
    <label>
      {label}
      <select
        value={i[key]}
        onChange={(e) =>
          patch({
            [key]: e.target.value,
            ...(key === "category" ? { ref: "" } : {}),
          })
        }
      >
        {opts.map((x) => (
          <option key={x}>{x}</option>
        ))}
      </select>
    </label>
  );
  // The item to write, including a sale typed but not added yet. null, with a
  // message, if that entry cannot be used.
  const saleBox = React.useRef(null);
  const goodSale = () => +amount > 0 && !!date && date <= today();
  const whole = () => {
    const box = saleBox.current;
    // A number field reports half-typed text such as "-" as empty.
    if (amount === "" && !box?.validity.badInput) return i;
    if (goodSale()) return { ...i, sales: [...i.sales, { date, amount: +amount }] };
    box?.closest("details")?.setAttribute("open", "");
    box?.focus();
    say(
      "Finish or clear the sale: it needs an amount above zero and a date no later than today",
    );
    return null;
  };
  async function save() {
    if (work || adding) return;
    if (!i.name.trim()) return say("Enter a name first");
    if (
      linked &&
      linked.name !== i.name &&
      !confirm("Name differs from the linked printing. Keep this guide?")
    )
      return;
    if (i.manual < 0 || i.cost < 0) return say("Enter positive amounts");
    const next = whole();
    if (!next) return;
    if (
      !existing &&
      items.some((x) => x.name.toLowerCase() === i.name.toLowerCase()) &&
      !confirm("Already in your vault. Add another copy?")
    )
      return;
    if (
      i.sales.length &&
      existing &&
      initial.sales.length &&
      ["condition", "detail", "name"].some((k) => initial[k] !== i[k]) &&
      !confirm("Details changed. Are these sales still comparable?")
    )
      return;
    await store(async () => {
      // An untouched photo list is not written, so it stays exactly as stored.
      await saveItem(next, existing && !reshot ? null : pics, {
        from: existing ? revision(initial) : "new",
      });
      return "Saved to vault";
    });
  }
  const copy = () => {
    if (!i.name.trim()) return say("Enter a name first");
    if (i.manual < 0 || i.cost < 0) return say("Enter positive amounts");
    const next = whole();
    if (!next) return;
    store(async () => {
      const r = await saveCopy(next, hold ? null : pics);
      const left = r.left + (hold || !pics ? 0 : lost);
      return (
        "Saved as a copy to review" +
        (left
          ? " · " +
            left +
            (left === 1 ? " photo" : " photos") +
            " not on this phone left out"
          : "")
      );
    });
  };
  const remove = () => {
    if (confirm("Delete this copy and photos?"))
      store(
        () => removeItem(i.id, { from: revision(initial) }),
        "delete",
      );
  };
  // Replaces this editor with the item as it is stored now.
  async function reopen() {
    try {
      const cur = await db.items.get(i.id);
      if (cur) return show({ type: "item", i: cur }, true);
      show(null);
      say("This item is no longer in your vault");
    } catch {
      say("Could not load this item");
    }
  }
  // Closes the sheet once written, unless another one is open by then: show()
  // here belongs to this editor. It stays frozen, so a second tap while the
  // sheet slides away cannot save twice. write resolves with the message.
  async function store(write, kind = "save") {
    if (writing.current) return;
    writing.current = true;
    setWork(kind);
    try {
      const done = await write();
      show(null);
      if (done) say(done);
    } catch (e) {
      writing.current = false;
      setWork("");
      if (e?.name === "StaleItemError") {
        // An earlier "Saved" message must not sit on top of a refusal.
        say("");
        setClash({ kind, reason: e.reason });
      } else if (e?.name === "PhotoListError")
        say(e.reason === "inline" ? LOCKED : "The photos could not be saved");
      else
        say(
          kind === "delete"
            ? "Could not delete this item. Try again."
            : "Save failed. Check device space.",
        );
    }
  }
  // Late answers must not alter an editor that is being saved or has closed.
  const open = () => live.current && !writing.current;
  async function add(files) {
    if (!files.length) return;
    if (!latest.current) return say("Photos are still loading");
    setAdding((n) => n + 1);
    let failed = false,
      full = false;
    for (const f of files) {
      full = latest.current.length >= PHOTOS;
      if (full || !live.current) break;
      try {
        for (const blob of await crops(f)) {
          if (!live.current) return;
          full = latest.current.length >= PHOTOS;
          if (!full) change([...latest.current, view({ id: uid(), blob })]);
        }
      } catch {
        failed = true;
      }
    }
    if (!live.current) return;
    setAdding((n) => n - 1);
    if (failed) say("Photo unavailable");
    else if (full) say("An item holds up to " + PHOTOS + " photos");
  }
  // Puts a new photo in the place of one, once it is ready.
  async function retake(id, file) {
    if (!open() || !latest.current) return;
    setAdding((n) => n + 1);
    let failed = false;
    try {
      const [blob] = await crops(file);
      if (!live.current) return;
      change(latest.current.map((p) => (p.id === id ? view({ id: uid(), blob }) : p)));
    } catch {
      failed = true;
    }
    if (!live.current) return;
    setAdding((n) => n - 1);
    if (failed) say("Photo unavailable");
  }
  const shots = pics || [];
  // Nothing to offer while the photos cannot be changed, so nothing is said.
  const [issues, keep] = usePhotoIssues(hold ? [] : shots);
  const form = (
    <>
      {hold === "moving" && <p role="status">Preparing photos</p>}
      {hold === "locked" && (
        <p role="status">{LOCKED}. Everything else can still be edited.</p>
      )}
      <div className="strip">
        {shots.map((p, k) => (
          <button
            key={p.id}
            className="shot"
            aria-label={(hold ? "Photo " : "Remove photo ") + (k + 1)}
            disabled={!!hold}
            onClick={() => {
              if (confirm("Remove this photo?"))
                change(latest.current.filter((x) => x.id !== p.id));
            }}
          >
            {p.url ? (
              <img className="thumb" src={p.url} alt="" />
            ) : (
              <span className="thumb">
                <Layers />
              </span>
            )}
            <Flag issues={issues.get(p.id)} />
            {!hold && "Remove"}
          </button>
        ))}
      </div>
      {shots.map(
        (p, k) =>
          issues.get(p.id)?.length > 0 && (
            <PhotoNotice
              key={p.id}
              name={"Photo " + (k + 1)}
              issues={issues.get(p.id)}
              on={(file) => retake(p.id, file)}
              keep={() => keep(p.id)}
            />
          ),
      )}
      <div className="links">
        <Photo on={add} disabled={!!hold} />
        {shots[0]?.blob && i.category === "Pokémon" && (
          <button
            className="soft"
            aria-expanded={seek === shots[0].id}
            onClick={() => look(seek === shots[0].id ? "" : shots[0].id)}
          >
            {seek === shots[0].id ? "Hide card match" : "Identify card"}
          </button>
        )}
        {shots[0]?.blob && i.category !== "Pokémon" && (
          <button
            className="soft"
            disabled={busy}
            onClick={async () => {
              spin(true);
              const of = shots[0].id;
              try {
                const t = await readPhoto(shots[0].blob);
                if (open()) read({ of, text: t.trim() ? t : "No text found" });
              } catch (e) {
                if (live.current)
                  say(
                    e?.slow
                      ? "Reading took longer than a minute, so it was stopped"
                      : "Text recognition failed",
                  );
              } finally {
                spin(false);
              }
            }}
          >
            {busy ? "Reading…" : "Read text"}
          </button>
        )}
      </div>
      {shots[0]?.blob && <Remember key={shots[0].id} photo={shots[0]} />}
      {i.category === "Pokémon" && shots[0]?.blob && seek === shots[0].id && (
        <Identify
          key={seek}
          photo={shots[0]}
          name={i.name}
          notes={i.notes}
          onNotes={(notes) => patch({ notes })}
          catalog={catalog}
          on={async (c, fetched, asked) => {
            const at = spot();
            if (fetched) await db.cards.put(c);
            if (!open() || !asked() || spot() !== at) return;
            patch(printing(c));
            choose(c.id);
            setMatches({ of: "", list: [] });
            look("");
            say("Filled in " + c.name + ". Check it, then save.");
          }}
        />
      )}
      {i.category === "Pokémon" && linked && chosen === i.ref && (
        <Finish
          key={i.ref}
          card={linked}
          detail={i.detail}
          on={(detail) => patch({ detail })}
        />
      )}
      {text && text.of === shots[0]?.id && i.category !== "Pokémon" && (
        <textarea
          aria-label="Text read from the photo"
          value={text.text}
          readOnly
        />
      )}
      {input("Name", "name")}
      {i.category === "Pokémon" && (
        <>
          <button
            className="soft wide"
            onClick={async () => {
              if (!i.name.trim()) return say("Enter a card name");
              try {
                const of = i.name,
                  a = await search(of);
                if (now.current.name !== of) return;
                setMatches({ of, list: a });
                if (!a.length) say("No matching cards");
              } catch {
                say("Could not search TCGdex");
              }
            }}
          >
            <Search />
            Match printing online
          </button>
          <div className="strip">
            {(matches.of === i.name ? matches.list : []).map((c) => (
              <button
                key={c.id}
                onClick={async () => {
                  const at = spot() + i.name;
                  try {
                    const full = await card(c.id);
                    await db.cards.put(full);
                    if (!open() || spot() + now.current.name !== at) return;
                    patch({
                      ref: c.id,
                      name: c.name,
                      detail: full.set + " #" + c.localId,
                      auth: "Needs review",
                    });
                    choose(c.id);
                    setMatches({ of: "", list: [] });
                  } catch {
                    say("Card unavailable");
                  }
                }}
              >
                <Thumb c={c} />
                <small>{c.id}</small>
              </button>
            ))}
          </div>
          {i.ref && (
            <>
              <div className="compare">
                {shots[0]?.url && <img src={shots[0].url} alt="Your photo" />}
                <Picture c={linked} online alt="Catalogue reference" />
              </div>
              {!linked && (
                <p>
                  Linked to catalogue card {i.ref}. Its price guide and picture
                  are not on this phone until guides are refreshed online.
                </p>
              )}
              <button onClick={() => patch({ ref: "" })}>
                Unlink {linked ? linked.name + " #" + linked.localId : i.ref}
              </button>
            </>
          )}
        </>
      )}
      {select("Category", "category", cats)}
      {input("Set, number, finish or model", "detail")}
      {select("Condition", "condition", [
        "Unknown",
        "Near mint",
        "Lightly played",
        "Moderately played",
        "Heavily played",
        "Damaged",
        "Excellent",
        "Good",
        "Fair",
        "Faulty",
      ])}
      {select("Authenticity", "auth", [
        "Unchecked",
        "Needs review",
        "Accepted",
        "Replica",
      ])}
      <p>
        Only owner-accepted items count toward value. Check print, foil and
        markings against a trusted reference. A photo cannot prove authenticity.
      </p>
      {input("Wear, tests, missing parts or concerns", "notes")}
      <div className="links">
        {input("Paid (AUD)", "cost", true)}
        {input("My value (AUD)", "manual", true)}
      </div>
      {linked && (
        <p>
          Cardmarket guide · {money(price(linked, fx))} · {linked.name} #
          {linked.localId}
        </p>
      )}
      <Ebay name={i.name + " " + i.detail} />
      <details>
        <summary>
          Comparable sales ({i.sales.length}) · {money(median(i))}
        </summary>
        <p>
          Enter delivered AUD totals for distinct, matching sold copies. The
          median of at least three within 90 days overrides your value.
        </p>
        {i.sales.map((s, j) => (
          <button
            key={j}
            className="row"
            onClick={() => patch({ sales: i.sales.filter((_, k) => k !== j) })}
          >
            {s.date} · A${s.amount} <X />
          </button>
        ))}
        <input
          type="date"
          max={today()}
          value={date}
          onChange={(e) => day(e.target.value)}
        />
        <input
          ref={saleBox}
          placeholder="AUD including postage"
          type="number"
          value={amount}
          onChange={(e) => amt(e.target.value)}
        />
        <button
          onClick={() => {
            if (goodSale()) {
              patch({ sales: [...i.sales, { date, amount: +amount }] });
              amt("");
            }
          }}
        >
          + Add sale
        </button>
      </details>
      {saved && (
        <div className="links">
          <button onClick={() => patch({ sold: !i.sold })}>
            {i.sold ? "Restore to owned" : "Mark sold"}
          </button>
          <button
            className="down"
            onClick={remove}
          >
            <Trash2 /> Delete
          </button>
        </div>
      )}
    </>
  );
  return (
    <>
      <fieldset
        disabled={!!work}
        style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
      >
        {form}
      </fieldset>
      {clash?.kind === "delete" ? (
        <>
          <div className="panel row" role="alert">
            <span className="grow">
              <b>
                {clash.reason === "deleted"
                  ? "This item was already deleted while it was open"
                  : "This item changed while it was open"}
              </b>
              <small>
                Nothing was deleted. Showing the current version drops any edits
                made here.
              </small>
            </span>
          </div>
          <button className="primary wide" onClick={reopen}>
            Show the current version
          </button>
          <button
            className="wide"
            ref={choices}
            onClick={() => setClash(null)}
          >
            Cancel
          </button>
        </>
      ) : clash ? (
        <>
          <div className="panel row" role="alert">
            <span className="grow">
              <b>{CLASH[clash.reason]}</b>
              <small>Your edits are not saved yet.</small>
            </span>
          </div>
          <button
            className="primary wide"
            disabled={!!work || adding > 0}
            onClick={copy}
          >
            {work === "save"
              ? "Saving"
              : adding
                ? "Adding photos"
                : "Save mine as a copy"}
          </button>
          <button
            className="wide"
            ref={choices}
            disabled={!!work}
            onClick={() => show(null)}
          >
            Discard my edits
          </button>
        </>
      ) : (
        <button
          className="primary wide"
          disabled={!!work || adding > 0}
          onClick={save}
        >
          {work === "save" ? "Saving" : adding ? "Adding photos" : "Save item"}
        </button>
      )}
    </>
  );
}
document.documentElement.dataset.motion =
  localStorage.getItem("motion") || "system";
function MotionSettings() {
  const [mode, set] = state(document.documentElement.dataset.motion);
  return (
    <Tabs
      options={["Use device setting", "Reduce motion"]}
      current={mode === "off" ? "Reduce motion" : "Use device setting"}
      on={(v) => {
        const key = v === "Reduce motion" ? "off" : "system";
        document.documentElement.dataset.motion = key;
        localStorage.setItem("motion", key);
        set(key);
      }}
    />
  );
}
function Settings({ say, fx, swap }) {
  return (
    <>
      <Backup say={say} swap={swap} />
      <Sync say={say} />
      <Security say={say} />
      <Claude say={say} />
      <h2>Motion</h2>
      <MotionSettings />
      <h2>Android notifications</h2>
      <p>
        Optional daily background checks for watched cards. Android controls
        timing. Only card IDs are sent to TCGdex.
      </p>
      <div className="links">
        <button className="soft" onClick={() => post("enable")}>
          Enable alerts
        </button>
        <button onClick={() => post("disable")}>Turn off</button>
      </div>
      <p>
        Prices and card art from TCGdex. Currency via Frankfurter · {fx.date}.
        Online checks send card IDs and search terms. eBay searches open
        externally. Nothing here costs money unless you{" "}
        {configured ? "send photos to Claude" : "add a Claude key"}.
      </p>
    </>
  );
}
// Moves photos from the 0.2 layout first if there are any, with nothing else on
// screen, then mounts the app even if a few items could not be moved.
function Start() {
  const [ready, setReady] = state(false),
    [progress, setProgress] = state(null);
  useEffect(() => {
    movePhotos(setProgress)
      .catch((e) => console.error("Photo move stopped", e?.name || e))
      .then(() => setReady(true));
  }, []);
  if (ready) return <App />;
  if (!progress) return null;
  const { done, total } = progress;
  return (
    <main
      style={{
        minHeight: "100dvh",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        paddingBottom: 0,
      }}
    >
      <div className="empty">
        <Layers />
        <h2>Preparing your collection</h2>
        <p role="status">
          {total
            ? "Moving photos: " + done + " of " + total + " items"
            : "Checking your photos"}
        </p>
        <div className="meter" aria-hidden="true">
          <i style={{ width: (total ? (100 * done) / total : 0) + "%" }} />
        </div>
        <p>
          This happens once after the update. Your photos stay on this phone. If
          you close HoloVault, it carries on next time.
        </p>
      </div>
    </main>
  );
}
// A picture that cannot be loaded (offline, or a reference with no artwork)
// leaves a clean gap instead of the browser's broken-image mark. These events
// do not bubble, so they are caught on the way down.
document.addEventListener(
  "error",
  (e) => {
    if (e.target?.tagName === "IMG") e.target.style.visibility = "hidden";
  },
  true,
);
document.addEventListener(
  "load",
  (e) => {
    if (e.target?.tagName === "IMG") e.target.style.visibility = "";
  },
  true,
);
createRoot(document.getElementById("root")).render(<Start />);
