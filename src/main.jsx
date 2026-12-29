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
  crops,
  readPhoto,
} from "./data";
import "@fontsource-variable/manrope";
import "./style.css";
import { Sheet, Chart, CaptureGuide } from "./Motion";
const cats = ["Pokémon", "Console", "Game", "Beyblade", "Bakugan", "Other"];
const blank = (c, photos = []) => ({
  id: uid(),
  name: c?.name || "",
  category: "Pokémon",
  ref: c?.id || "",
  detail: c ? c.set + " #" + c.localId : "",
  photos,
  auth: "Unchecked",
  condition: "Unknown",
  sales: [],
  notes: "",
  created: Date.now(),
});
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
function Thumb({ c }) {
  return art(c) ? (
    <img className="thumb" src={art(c)} alt="" loading="lazy" />
  ) : (
    <span className="thumb">
      <Layers />
    </span>
  );
}
let nativePort;
window.addEventListener("message", (e) => {
  if (e.data === "vault" && e.ports.length && !nativePort) {
    nativePort = e.ports[0];
    window.dispatchEvent(new Event("connected"));
  }
});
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
  useEffect(() => {
    window.closeVaultSheet = () => {
      if (modal) {
        show(null);
        return true;
      }
      if (page !== "Home") {
        go("Home");
        return true;
      }
      return false;
    };
  }, [modal, page]);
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
  const watches = JSON.stringify(watch);
  useEffect(() => {
    const send = () => {
      if (data) nativePort?.postMessage("watch:" + watches);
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
  const edit = (i) => show({ type: "item", i });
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
    if (busy || !data) return;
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
      if (e.key === "Escape") show(null);
    };
    window.addEventListener("keydown", close);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", close);
    };
  }, [!!modal]);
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
                          <Thumb c={i.photos.length ? i : catalog.get(i.ref)} />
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
                Guide prices via TCGdex · {cm(movers[0])?.updated.slice(0, 10)}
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
                    <Thumb c={i.photos.length ? i : catalog.get(i.ref)} />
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
            close={() => show(null)}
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
                {...{ initial: modal.i, items, say, show, money, catalog, fx }}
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
            encodeURIComponent(name) +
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
        Cardmarket via TCGdex · {cm(c)?.updated?.slice(0, 10) || "Unpriced"}{" "}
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
    [pics, put] = state([]),
    [skip, toggle] = state([]),
    [busy, spin] = state(false);
  async function load(files) {
    if (!files.length) return;
    spin(true);
    try {
      if (mode === "Single") {
        const a = [];
        for (const f of files.slice(0, 6)) a.push(...(await crops(f)));
        edit(blank(null, a));
      } else {
        put(await crops(files[0], mode === "2 × 2" ? 2 : 3, 0.025));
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
            <img alt="" src={p} />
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
              await db.items.bulkAdd(
                pics
                  .map((p, i) => ({
                    ...blank(null, [p]),
                    name: "Pocket " + (i + 1),
                    auth: "Needs review",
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
function Item({ initial, items, say, show, money, catalog, fx }) {
  const [i, set] = state(initial),
    [amount, amt] = state(""),
    [date, day] = state(today()),
    [text, read] = state(""),
    [busy, spin] = state(false);
  const patch = (o) => set((prev) => ({ ...prev, ...o }));
  const [matches, setMatches] = state([]);
  const saved = items.some((x) => x.id === i.id);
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
      !saved &&
      items.some((x) => x.name.toLowerCase() === i.name.toLowerCase()) &&
      !confirm("Already in your vault. Add another copy?")
    )
      return;
    if (
      i.sales.length &&
      saved &&
      initial.sales.length &&
      ["condition", "detail", "name"].some((k) => initial[k] !== i[k]) &&
      !confirm("Details changed. Are these sales still comparable?")
    )
      return;
    try {
      await db.items.put(i);
      show(null);
      say("Saved to vault");
    } catch {
      say("Save failed. Check device space.");
    }
  }
  return (
    <>
      <div className="strip">
        {i.photos.map((p, j) => (
          <button
            key={j}
            onClick={() => {
              if (confirm("Remove this photo?"))
                patch({ photos: i.photos.filter((_, k) => j !== k) });
            }}
          >
            <img className="thumb" src={p} />
            Remove
          </button>
        ))}
      </div>
      <div className="links">
        <Photo
          on={async (files) => {
            try {
              const a = [...i.photos];
              for (const f of files.slice(0, 6 - a.length))
                a.push(...(await crops(f)));
              patch({ photos: a });
            } catch {
              say("Photo unavailable");
            }
          }}
        />
        {i.photos.length > 0 && (
          <button
            className="soft"
            disabled={busy}
            onClick={async () => {
              spin(true);
              try {
                const t = await readPhoto(i.photos[0]);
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
                {i.photos.length > 0 && (
                  <img src={i.photos[0]} alt="Your photo" />
                )}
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
                await db.items.delete(i.id);
                show(null);
              }
            }}
          >
            <Trash2 /> Delete
          </button>
        </div>
      )}
      <button className="primary wide" onClick={save}>
        Save item
      </button>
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
      <p>
        HoloVault stores your collection on this phone. Uninstalling or clearing
        storage deletes it. Back up regularly and protect the exported file.
        Exports are unencrypted and include photos and values. Use a private
        destination.
      </p>
      <button
        className="soft wide"
        onClick={async () => {
          const data = { version: 1 };
          for (const t of db.tables) data[t.name] = await t.toArray();
          if (nativePort)
            return nativePort.postMessage("backup:" + JSON.stringify(data));
          const file = new File(
            [JSON.stringify(data)],
            "HoloVault.backup.json",
            { type: "application/json" },
          );
          if (navigator.canShare?.({ files: [file] }))
            await navigator.share({ files: [file] });
          else {
            const a = document.createElement("a");
            a.download = file.name;
            a.href = URL.createObjectURL(file);
            a.click();
          }
        }}
      >
        Export backup
      </button>
      <label className="file soft wide">
        Restore backup
        <input
          type="file"
          accept=".json,application/json"
          onChange={async (e) => {
            try {
              const b = JSON.parse(await e.target.files[0].text());
              if (
                !db.tables.every(
                  (t) =>
                    Array.isArray(b[t.name]) &&
                    b[t.name].every((r) => typeof r.id === "string"),
                ) ||
                !b.cards.every(
                  (c) =>
                    typeof c.name === "string" &&
                    typeof c.set === "string" &&
                    (!c.image || typeof c.image === "string"),
                ) ||
                !b.watch.every(
                  (w) =>
                    typeof w.base === "number" && typeof w.target === "number",
                ) ||
                !b.alerts.every((a) => typeof a.text === "string") ||
                !b.meta.every(
                  (m) =>
                    m.id === "checked" ||
                    (m.id === "rates" && m.rates?.EUR > 0 && m.rates.USD > 0),
                )
              )
                throw Error();
              if (
                b.version !== 1 ||
                !Array.isArray(b.items) ||
                !b.items.every(
                  (i) =>
                    typeof i.name === "string" &&
                    typeof i.detail === "string" &&
                    typeof i.notes === "string" &&
                    [i.cost, i.manual].every(
                      (x) => x == null || Number.isFinite(x),
                    ) &&
                    Array.isArray(i.sales) &&
                    i.sales.every(
                      (s) =>
                        Number.isFinite(s.amount) && typeof s.date === "string",
                    ) &&
                    i.photos.every((p) =>
                      p.startsWith("data:image/jpeg;base64,"),
                    ),
                )
              )
                throw Error();
              if (
                !confirm(
                  "Replace all local data with " +
                    b.items.length +
                    " backed-up items?",
                )
              )
                return;
              await db.transaction("rw", db.tables, async () => {
                for (const t of db.tables) {
                  await t.clear();
                  await t.bulkPut(b[t.name]);
                }
              });
              go("Home");
              say("Restored");
            } catch {
              say("Invalid backup");
            }
          }}
        />
      </label>
      <h2>Motion</h2>
      <MotionSettings />
      <h2>Android notifications</h2>
      <p>
        Optional daily background checks for watched cards. Android controls
        timing. Only card IDs are sent to TCGdex.
      </p>
      <div className="links">
        <button
          className="soft"
          onClick={() => nativePort?.postMessage("enable")}
        >
          Enable alerts
        </button>
        <button onClick={() => nativePort?.postMessage("disable")}>
          Turn off
        </button>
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
