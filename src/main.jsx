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
} from "./data";
import {
  crops,
  saveItem,
  saveCopy,
  addItems,
  photosOf,
  thumbUrls,
  tend,
} from "./media";
import { backupBusy, discardStaged } from "./backup";
import { post } from "./native";
import { Backup } from "./BackupPanel";
import { Security } from "./SecurityPanel";
import { Sync } from "./SyncPanel";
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
const today = () => new Date().toISOString().slice(0, 10);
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
    [msg, say] = state(""),
    [busy, spin] = state(false),
    [hidden, hide] = state(false),
    [usd, unit] = state(false),
    [filter, choose] = state("All"),
    [q, query] = state(""),
    [tab, pick] = state("Movers"),
    [results, found] = state(null);
  const [closing, setClosing] = state(false);
  const show = (next) => {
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
    setModal(next);
  };
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => {
      setModal(null);
      setClosing(false);
    }, 155);
    return () => clearTimeout(timer);
  }, [closing]);
  // The open item editor reports unsaved edits here. Close, Escape and Android
  // back all go through leave(); saving and deleting close the sheet directly.
  const unsaved = React.useRef(false);
  const leave = () => {
    if (closing || (unsaved.current && !confirm("Discard unsaved changes?")))
      return;
    show(null);
  };
  useEffect(() => {
    window.closeVaultSheet = () => {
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
  }, [modal, page, closing]);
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
  const go = (p) => {
    show(null);
    query("");
    found(null);
    choose("All");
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
    if (data && priced.length)
      db.history.put({ id: today(), time: Date.now(), total });
  }, [total, priced.length]);
  useEffect(() => {
    const t = setTimeout(() => say(""), 4200);
    return () => clearTimeout(t);
  }, [msg]);
  useEffect(() => {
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
  }, [!!modal, closing]);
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
                  {priced.length ? money(total) : hidden ? "••••" : "$0.00"}
                </h1>
                <small>
                  {owned.length} {owned.length === 1 ? "item" : "items"}{" "}
                  &nbsp;·&nbsp; {priced.length} valued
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
                    go("Collection");
                    choose("Review");
                  }}
                >
                  <ShieldCheck />
                  <b className="grow">{review.length} to review</b>
                  <ChevronRight />
                </button>
              )}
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
            key={modal.type + (modal.i?.id || "")}
            kind={modal.type}
            close={leave}
            title={
              {
                settings: "Settings",
                scan: "Add to vault",
                item: "Item details",
                guide: "Card guide",
              }[modal.type]
            }
          >
            {modal.type === "guide" && (
              <Detail {...{ c: modal.c, watch, edit, fx, money, say }} />
            )}
            {modal.type === "scan" && <Scan {...{ say, edit, go, choose }} />}
            {modal.type === "item" && (
              <Item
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
            {modal.type === "settings" && <Settings {...{ say, fx, go }} />}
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
function Photo({ on, label = "Choose photos", camera = false }) {
  return (
    <label className="soft file">
      {camera ? <Camera /> : <ImagePlus />}
      {label}
      <input
        type="file"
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
function Scan({ edit, go, choose, say }) {
  const [mode, set] = state("Single"),
    [pics, setPics] = state([]),
    [skip, toggle] = state([]),
    [busy, spin] = state(false);
  // Pocket previews are object URLs: release the old set whenever it changes.
  const shown = React.useRef([]);
  const put = (next) => {
    shown.current.forEach((p) => URL.revokeObjectURL(p.url));
    shown.current = next;
    setPics(next);
  };
  useEffect(() => () => shown.current.forEach((p) => URL.revokeObjectURL(p.url)), []);
  async function load(files) {
    if (!files.length) return;
    spin(true);
    try {
      if (mode === "Single") {
        const a = [];
        for (const f of files.slice(0, 6))
          for (const blob of await crops(f)) a.push({ id: uid(), blob });
        edit(blank(), a);
      } else {
        const cut = await crops(files[0], mode === "2 × 2" ? 2 : 3, 0.025);
        put(cut.map((blob) => ({ blob, url: URL.createObjectURL(blob) })));
        toggle([]);
      }
    } catch {
      say("Unable to open image");
    } finally {
      spin(false);
    }
  }
  return (
    <>
      <Tabs
        options={["Single", "2 × 2", "3 × 3"]}
        current={mode}
        on={(m) => {
          set(m);
          put([]);
        }}
      />
      {!pics.length && <CaptureGuide mode={mode} busy={busy} />}
      <p>
        {mode === "Single"
          ? "One item per scan. Include the front, back and visible wear. Photos stay on this device."
          : "Fill the frame with one straight binder page. Tap empty or misaligned pockets to skip them."}
      </p>
      <div className="links">
        <Photo label="Camera" camera on={load} />
        <Photo on={load} />
      </div>
      {busy && <p>Processing…</p>}
      <div
        className="pockets"
        style={{
          gridTemplateColumns: "repeat(" + (mode === "2 × 2" ? 2 : 3) + ",1fr)",
        }}
      >
        {pics.map((p, i) => (
          <button
            key={i}
            aria-label={"Pocket " + (i + 1)}
            aria-pressed={!skip.includes(i)}
            onClick={() =>
              toggle(
                skip.includes(i) ? skip.filter((x) => x !== i) : [...skip, i],
              )
            }
          >
            <img alt="" src={p.url} />
            <span>{skip.includes(i) ? <X /> : <Check />}</span>
          </button>
        ))}
      </div>
      {pics.length > 0 && (
        <button
          className="primary wide"
          disabled={busy || pics.length === skip.length}
          onClick={async () => {
            spin(true);
            try {
              await addItems(
                pics
                  .map((p, i) => ({
                    item: {
                      ...blank(),
                      name: "Pocket " + (i + 1),
                      auth: "Needs review",
                    },
                    pics: [{ id: uid(), blob: p.blob }],
                  }))
                  .filter((_, i) => !skip.includes(i)),
              );
              go("Collection");
              choose("Review");
            } catch {
              say("Could not save page");
            } finally {
              spin(false);
            }
          }}
        >
          Save {pics.length - skip.length} for review
        </button>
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
function Item({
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
    [text, read] = state(""),
    [busy, spin] = state(false);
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
  // Photo ids as stored. A fresh capture is stored nowhere yet, so it counts as
  // unsaved from the start.
  const [stored, setStored] = state("");
  const dirty =
    edited(initial, i) ||
    amount !== "" ||
    (!!pics && pics.map((p) => p.id).join() !== stored);
  React.useLayoutEffect(() => {
    unsaved.current = dirty;
    return () => {
      unsaved.current = false;
    };
  }, [dirty]);
  useEffect(() => {
    let live = true;
    if (!captured)
      photosOf(initial).then(
        (list) => {
          if (!live) return;
          setStored(list.map((p) => p.id).join());
          setPics(list.map(view));
        },
        () => live && say("Photos could not be loaded"),
      );
    return () => {
      live = false;
      urls.current.forEach((u) => URL.revokeObjectURL(u));
    };
  }, []);
  const [matches, setMatches] = state([]);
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
  async function save() {
    if (!i.name.trim()) return say("Enter a name first");
    if (
      linked &&
      linked.name !== i.name &&
      !confirm("Name differs from the linked printing. Keep this guide?")
    )
      return;
    if (i.manual < 0 || i.cost < 0) return say("Enter positive amounts");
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
    await store(
      () => saveItem(i, pics, { from: existing ? revision(initial) : "new" }),
      "Saved to vault",
    );
  }
  // Closes the sheet once written. `writing` stays set then, so a second tap
  // while the sheet slides away cannot save twice.
  async function store(write, done) {
    if (writing.current) return;
    writing.current = true;
    try {
      await write();
      unsaved.current = false;
      show(null);
      say(done);
    } catch (e) {
      writing.current = false;
      if (e?.name === "StaleItemError") {
        // An earlier "Saved" message must not sit on top of a refusal.
        say("");
        setClash(e.reason);
      } else say("Save failed. Check device space.");
    }
  }
  const shots = pics || [];
  return (
    <>
      <div className="strip">
        {shots.map((p) => (
          <button
            key={p.id}
            onClick={() => {
              if (confirm("Remove this photo?"))
                setPics(shots.filter((x) => x.id !== p.id));
            }}
          >
            {p.url ? (
              <img className="thumb" src={p.url} alt="" />
            ) : (
              <span className="thumb">
                <Layers />
              </span>
            )}
            Remove
          </button>
        ))}
      </div>
      <div className="links">
        <Photo
          on={async (files) => {
            if (!pics) return say("Photos are still loading");
            try {
              const a = [...pics];
              for (const f of files.slice(0, 6 - a.length))
                for (const blob of await crops(f))
                  a.push(view({ id: uid(), blob }));
              setPics(a);
            } catch {
              say("Photo unavailable");
            }
          }}
        />
        {shots[0]?.blob && (
          <button
            className="soft"
            disabled={busy}
            onClick={async () => {
              spin(true);
              try {
                const t = await readPhoto(shots[0].blob);
                read(t || "No text found");
                const match = starter.find(
                  (c) => t.includes(c.name) && t.includes(c.localId),
                );
                if (
                  match &&
                  confirm("Use " + match.name + " #" + match.localId + "?")
                )
                  patch({
                    name: match.name,
                    ref: match.id,
                    detail: match.set + " #" + match.localId,
                  });
              } catch {
                say("Text recognition failed");
              } finally {
                spin(false);
              }
            }}
          >
            {busy ? "Reading…" : "Read text"}
          </button>
        )}
      </div>
      {text && <textarea value={text} readOnly />}
      {input("Name", "name")}
      {i.category === "Pokémon" && (
        <>
          <button
            className="soft wide"
            onClick={async () => {
              if (!i.name.trim()) return say("Enter a card name");
              try {
                const a = await search(i.name);
                setMatches(a);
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
            {matches.map((c) => (
              <button
                key={c.id}
                onClick={async () => {
                  try {
                    const full = await card(c.id);
                    await db.cards.put(full);
                    patch({
                      ref: c.id,
                      name: c.name,
                      detail: full.set + " #" + c.localId,
                      auth: "Needs review",
                    });
                    setMatches([]);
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
          {linked && (
            <>
              <div className="compare">
                {shots[0]?.url && <img src={shots[0].url} alt="Your photo" />}
                <img src={art(linked)} alt="Catalogue reference" />
              </div>
              <button onClick={() => patch({ ref: "" })}>
                Unlink {linked.name} #{linked.localId}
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
          placeholder="AUD including postage"
          type="number"
          value={amount}
          onChange={(e) => amt(e.target.value)}
        />
        <button
          onClick={() => {
            if (+amount > 0 && date && date <= today()) {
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
            onClick={async () => {
              if (confirm("Delete this copy and photos?")) {
                await removeItem(i.id);
                show(null);
              }
            }}
          >
            <Trash2 /> Delete
          </button>
        </div>
      )}
      {clash ? (
        <>
          <div className="panel row" role="alert">
            <span className="grow">
              <b>{CLASH[clash]}</b>
              <small>Your edits are not saved yet.</small>
            </span>
          </div>
          <button
            className="primary wide"
            onClick={() => {
              if (!i.name.trim()) return say("Enter a name first");
              if (i.manual < 0 || i.cost < 0)
                return say("Enter positive amounts");
              store(() => saveCopy(i, pics), "Saved as a copy to review");
            }}
          >
            Save mine as a copy
          </button>
          <button
            className="wide"
            ref={choices}
            onClick={() => show(null)}
          >
            Discard my edits
          </button>
        </>
      ) : (
        <button className="primary wide" onClick={save}>
          Save item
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
function Settings({ say, fx, go }) {
  return (
    <>
      <Backup say={say} go={go} />
      <Sync say={say} />
      <Security say={say} />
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
        externally. No Claude key or paid service.
      </p>
    </>
  );
}
createRoot(document.getElementById("root")).render(<App />);
