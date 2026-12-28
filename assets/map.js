/* SPFIA parcel viewer.
 *
 * MapLibre reads the PMTiles archive over HTTP range requests, so a visitor
 * downloads only the tiles in view rather than the whole 31 MB file. That is
 * what puts a city-wide interactive parcel map on free static hosting with no
 * tile server and no database.
 *
 * Three things here are framing requirements from docs/publication-plan.md §5,
 * and should not be "simplified away":
 *
 *   - the mechanism sentence is in the page shell, always on screen;
 *   - clicking a parcel shows its revenue and expenditure ledger, not a verdict;
 *   - assessed value per resident and per acre are selectable layers, so the
 *     correlation with the deficit pattern is visible rather than implied.
 */

import { initTheme, usd, usdShort, num, useLabel, loadSummary }
  from "./common.js";

const SOURCE_ID = "parcels";
const PMTILES_URL = "data/parcels.pmtiles";
const SOURCE_LAYER = "parcels";
const NEIGHBORHOODS_URL = "data/neighborhoods.geojson";

const BASEMAP = {
  light: "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json",
  dark: "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
};

const HOME = { center: [-77.4605, 37.5305], zoom: 11.1 };

/** How long to wait for the basemap before giving up on it. */
const BASEMAP_TIMEOUT_MS = 7000;

/** A style with no network dependency.
 *
 * The parcels are the content; the basemap is only context. If CARTO is
 * unreachable — a firewall, an offline archive, a reader on a train — the map
 * must still draw, with a note saying what is missing, rather than sitting on
 * "loading" forever. Glyphs are still remote, so neighborhood labels drop out
 * in this mode; nothing else does.
 */
const fallbackStyle = () => ({
  version: 8,
  glyphs: "https://basemaps.cartocdn.com/gl/positron-gl-style/{fontstack}/{range}.pbf",
  sources: {},
  layers: [{
    id: "background", type: "background",
    paint: { "background-color": token("--surface-sunk") },
  }],
});

/* ── Colour ramps, read from the stylesheet so the two themes stay in one
 *    place and the legend can never disagree with the map. ─────────────── */

const token = (name) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

const divergingRamp = () =>
  ["--div-neg-3", "--div-neg-2", "--div-neg-1", "--div-zero",
   "--div-pos-1", "--div-pos-2", "--div-pos-3"].map(token);

const sequentialRamp = () =>
  ["--seq-2", "--seq-3", "--seq-4", "--seq-5", "--seq-6", "--seq-7"].map(token);

/* ── Breaks ──────────────────────────────────────────────────────────────
 * Derived from the distribution the pipeline publishes in summary.json, then
 * rounded to numbers a reader can hold. Deriving them keeps the viewer
 * city-agnostic: another city's build gets another city's breaks, with no
 * JavaScript edit.
 */

/** Round to one significant figure of 1, 2 or 5 — 1878 -> 2000, 77035 -> 75000. */
function nice(x) {
  if (!x) return 0;
  const sign = Math.sign(x);
  const a = Math.abs(x);
  const mag = 10 ** Math.floor(Math.log10(a));
  const r = a / mag;
  const snapped = r < 1.5 ? 1 : r < 3.5 ? 2 : r < 7.5 ? 5 : 10;
  return sign * snapped * mag;
}

/** The next value on the 1-2-5 ladder strictly greater than x. */
function nextNice(x) {
  if (!x) return 1;
  const a = Math.abs(x);
  const mag = 10 ** Math.floor(Math.log10(a));
  if (x > 0) {
    return [1, 2, 5, 10].map((m) => m * mag).find((v) => v > a) ?? 10 * mag;
  }
  // Negative: "greater" means closer to zero, so drop a rung in magnitude.
  const lower = [0.1, 0.2, 0.5, 1].map((m) => m * mag).filter((v) => v < a);
  return -(lower.length ? lower[lower.length - 1] : a / 2);
}

/** Strictly increasing, so MapLibre's `step` never throws on equal stops.
 *
 * A collision has to be resolved onto the ladder, not by adding 1: two adjacent
 * percentiles often round to the same nice number, and a +1 nudge produces a
 * break the legend formats identically to its neighbour — "$200k to $200k".
 */
function monotone(breaks) {
  const out = [];
  for (const b of breaks) {
    const prev = out[out.length - 1];
    out.push(prev === undefined || b > prev ? b : nextNice(prev));
  }
  return out;
}

/* ── View registry ───────────────────────────────────────────────────────────
 *
 * One entry per reading the viewer can show. `group: "primary"` entries become
 * tabs, in order; `group: "diagnostic"` entries go in the panel's selector and
 * override the tab while set. Adding a reading later is one entry here and
 * nothing else — which is the point, since this is meant to grow.
 */

function buildLayers(summary) {
  const q = summary.layers || {};
  const band = summary.status_thresholds?.surplus ?? 500;

  const diverging = (field, key, label, unit, blurb, caveat, group = "diagnostic") => {
    const p = q[field] || {};
    const inner = key === "net" ? band : nice(Math.abs(p.p25 ?? 1000) / 5) || 1000;
    return {
      key, field, label, unit, blurb, caveat, group, kind: "diverging",
      breaks: monotone([
        nice(p.p5 ?? -30000), nice(p.p25 ?? -7500), -inner,
        inner, nice(p.p75 ?? 15000), nice(p.p95 ?? 75000),
      ]),
    };
  };

  /** Mark a view whose field is null for some parcels, so the legend says so. */
  const withNoData = (view) => ({ ...view, hasNoData: true });

  const sequential = (field, key, label, unit, blurb, caveat, group = "diagnostic") => {
    const p = q[field] || {};
    return {
      key, field, label, unit, blurb, caveat, group, kind: "sequential",
      breaks: monotone([p.p5, p.p25, p.p50, p.p75, p.p95].map((v) => nice(v ?? 0))),
    };
  };

  /* Each reading takes its breaks from its own distribution, so each map is
   * resolved across its full range: revenue per acre runs to a p95 of about
   * three times net's, and one shared ladder flattened it into three classes.
   *
   * The consequence has to be said out loud in both tabs, because it is the
   * kind of thing a reader will get wrong silently: the scales now differ, so
   * a colour in one tab does not mean the same number in the other. What still
   * carries across is the *sign* — anything warm in tab 2 is a parcel whose
   * allocated cost outran what it pays in, and nothing in tab 1 is ever warm.
   */
  const scaleNote = "The two tabs are scaled to their own distributions and "
    + "pivot on different break-evens, so a colour here does not mean the same "
    + "dollar figure in the other tab.";

  /* A diverging reading pivoting on a value that is not zero.
   *
   * Revenue per acre has no natural zero — every parcel pays something — so a
   * diverging ramp needs a stated midpoint or its neutral band means nothing.
   * The midpoint used is what an average acre of this city costs to run
   * (citywide expenditure ÷ citywide acreage). Warm is then "pays less per
   * acre than the average acre costs", which is a real claim rather than a
   * decorative one.
   *
   * The neutral band is widened to a round interval containing that figure, so
   * the legend reads in numbers a person can hold.
   */
  const anchored = (field, key, label, anchor, blurb, caveat) => {
    const d = q[field] || {};
    const step = nice(anchor / 6) || 1;
    const low = Math.floor(anchor / step) * step;
    return {
      key, field, label, unit: "per acre", blurb, caveat,
      group: "primary", kind: "diverging", anchor,
      breaks: monotone([
        nice(d.p5 ?? 0), nice(d.p25 ?? 0), low, low + step,
        nice(d.p75 ?? 0), nice(d.p95 ?? 0),
      ]),
    };
  };

  // Citywide cost per acre — the midpoint the revenue reading pivots on.
  // Falls back to the median parcel if the benchmark is unavailable, so the
  // scale is still anchored to something stated rather than to zero.
  const benchmarkExp = summary.per_acre_benchmarks?.expenditure
    || q.rev_per_acre?.p50 || 0;

  // The medians are read from the published distribution rather than written
  // in, so another city's build states its own numbers.
  const medRev = q.rev_per_acre?.p50;
  const medExp = q.exp_per_acre?.p50;
  const residual = medRev && medExp
    ? ` Median revenue per acre is ${usd(medRev)} against ${usd(medExp)} of expenditure — two near-identical distributions, so what survives here is the residual between them.`
    : "";

  return [
    anchored(
      "rev_per_acre", "revenue", "Revenue per acre", benchmarkExp,
      `Every revenue line the model allocates to this parcel, divided by its acreage. Nothing is negative — every parcel pays something — so this scale pivots on ${usd(benchmarkExp)}, which is what an average acre of the city costs to run. Warm parcels pay less per acre than the average acre costs; cool parcels pay more.`,
      `69.5% of revenue is allocated by assessed value, so this is close to a map of assessed value per acre, which reproduces 89.8% of its ordering. Note that it compares each parcel against the city's *average* cost per acre, while Net per acre compares it against its *own* allocated cost — the difference between the two maps is the effect of allocating cost parcel by parcel instead of averaging it. ${scaleNote}`,
    ),
    diverging(
      "net_per_acre_refined", "net_per_acre",
      "Net per acre", "per acre",
      "The same parcels once their allocated share of eleven service-cost lines comes out. Every parcel that turns warm here is one whose allocated cost outran what it pays in." + residual,
      "Per-acre ordering across land uses is stable under every weighting the model sweeps, but not under the choice of allocator itself: charging police cost within a dispatch zone by land area rather than by assessed value moves vacant land from a median surplus to a median deficit, and from ninth of twelve land uses to last. Individual parcel values are less stable still, since they inherit the acreage record. "
      + scaleNote,
      "primary",
    ),
    sequential(
      "exp_per_acre", "exp_per_acre",
      "Service cost per acre", "per acre",
      "The other half of the subtraction: the eleven expenditure lines allocated to this parcel, per acre. Mostly population-driven, so it reads as a map of where people are.",
      "Three of the eleven lines — human services, culture and recreation, and special revenue — are allocated by the same population factor and are therefore the same map at different scales.",
    ),
    diverging(
      "net_fiscal_impact_refined", "net",
      "Net fiscal impact", "total",
      "Revenue minus expenditure for the parcel, in whole dollars. Small lots read as small numbers whatever their intensity.",
      `Parcels within ±${usd(band)} are classed as balanced, which is this project's own definition of break-even.`,
    ),
    withNoData(sequential(
      "av_per_resident", "av_per_resident",
      "Assessed value per resident", "per resident",
      "The mechanism behind the deficit pattern. Compare this layer with net per acre: they are close to the same map, which is the point.",
      "Population is apportioned onto parcels from census blocks by dwelling value, so this is a modelled figure, not a count. Parcels with no apportioned residents have no value here and render as no data.",
    )),
    sequential(
      "av_per_acre", "av_per_acre",
      "Assessed value per acre", "per acre",
      "The value-per-acre framing that dominates this field. Ranking parcels by it reproduces 89.8% of their ordering by revenue per acre and only 39.3% of their ordering by net per acre.",
      "Only 25.7% of parcels fall in the same decile on this measure and on net per acre. Switching between the two layers is the quickest way to see that.",
    ),
    {
      key: "status", field: "fiscal_status_refined", kind: "categorical",
      label: "Surplus, balanced or deficit", unit: "",
      blurb: "The three-way classification used throughout the written findings.",
      caveat: `The balanced band is ±${usd(band)} of net, from the project configuration.`,
      categories: [
        ["deficit", "--div-neg-2", "Deficit"],
        ["balanced", "--div-zero", "Balanced"],
        ["surplus", "--div-pos-2", "Surplus"],
      ],
    },
  ];
}

/** `step` stop list: colour0, break0, colour1, break1, ... */
function rampSteps(breaks, ramp) {
  const stops = [ramp[0]];
  breaks.forEach((b, i) => stops.push(b, ramp[i + 1]));
  return stops;
}

/** Percentile breaks from a loaded array, rounded to legible numbers. */
function quantileBreaks(values, percentiles) {
  const sorted = values
    .filter((v) => v != null && !Number.isNaN(v))
    .sort((a, b) => a - b);
  if (!sorted.length) return [];
  const at = (q) => sorted[Math.min(sorted.length - 1,
    Math.max(0, Math.round((q / 100) * (sorted.length - 1))))];
  return monotone(percentiles.map((q) => nice(at(q))));
}

/** MapLibre paint expression for a layer, including a no-data branch. */
function fillColor(layer) {
  if (layer.kind === "categorical") {
    return ["match", ["get", layer.field],
      ...layer.categories.flatMap(([v, t]) => [v, token(t)]),
      token("--nodata")];
  }
  const ramp = layer.kind === "diverging" ? divergingRamp() : sequentialRamp();
  const steps = [];
  layer.breaks.forEach((b, i) => steps.push(b, ramp[i + 1]));
  return ["case",
    ["==", ["get", layer.field], null], token("--nodata"),
    ["step", ["to-number", ["get", layer.field]], ramp[0], ...steps]];
}

/* ── Boot ────────────────────────────────────────────────────────────────── */

initTheme();

const el = (id) => document.getElementById(id);
const status = el("map-status");
const setStatus = (msg) => {
  if (msg) { status.textContent = msg; status.hidden = false; }
  else status.hidden = true;
};

let LAYERS = [];
let active = null;
let summary = null;
let selectedId = null;
let neighborhoodBreaks = [];
let neighborhoodData = null;
let hoverId = null;
let map = null;

const protocol = new pmtiles.Protocol();
maplibregl.addProtocol("pmtiles", protocol.tile);

loadSummary()
  .then((s) => { summary = s; LAYERS = buildLayers(s); start(); })
  .catch((err) => {
    console.error(err);
    setStatus("Could not load data/summary.json. Run `spfia diagnose publish_web` to generate the map's data, then reload.");
  });

function start() {
  // The panel renders before the map, so a slow or missing basemap never
  // leaves the page blank.
  buildControls();
  wireTheme();
  setStatus("Loading map…");
  resolveStyle(basemapUrl()).then(createMap);
}

/** Which basemap the current theme wants. */
function basemapUrl() {
  const stamped = document.documentElement.getAttribute("data-theme");
  const dark = stamped
    ? stamped === "dark"
    : window.matchMedia("(prefers-color-scheme: dark)").matches;
  return dark ? BASEMAP.dark : BASEMAP.light;
}

/** Fetch the basemap style, so "unavailable" is a fact rather than a guess.
 *
 * This used to be a stopwatch: start the map on the remote style, and if
 * `isStyleLoaded()` was still false after a few seconds, swap to the offline
 * fallback. That conflates "slow" with "broken" — `isStyleLoaded()` stays
 * false until sprite and glyphs resolve too — and the swap was permanent, so
 * one slow load cost the reader their basemap for the whole session. Asking
 * for the style and seeing what comes back removes the guess.
 */
async function resolveStyle(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BASEMAP_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const style = await response.json();
    basemapFailed = false;
    noteBasemap(false);
    return style;
  } catch (err) {
    console.warn("basemap unavailable, using offline fallback:", err);
    basemapFailed = true;
    noteBasemap(true);
    return fallbackStyle();
  } finally {
    clearTimeout(timer);
  }
}

/** Show or clear the "no streets to orient by" note, without duplicating it. */
function noteBasemap(failed) {
  const body = el("panel-controls")?.querySelector(".panel-body");
  if (!body) return;
  const existing = body.querySelector("[data-basemap-note]");
  if (!failed) { existing?.remove(); return; }
  if (existing) return;
  const note = document.createElement("p");
  note.className = "legend-note";
  note.dataset.basemapNote = "true";
  note.style.color = "var(--ink-secondary)";
  note.textContent =
    "Basemap unavailable, so there are no streets to orient by — the parcel "
    + "geometry below is unaffected. Switching theme retries it.";
  body.prepend(note);
}

function createMap(style) {
  map = new maplibregl.Map({
    container: "map",
    style,
    center: HOME.center,
    zoom: HOME.zoom,
    minZoom: 9,
    maxZoom: 17.5,
    hash: "at",
    attributionControl: { compact: true },
  });

  // Exposed deliberately: it makes the map inspectable from a console, which
  // is worth more on a research site than hiding the handle is.
  window.spfiaMap = map;

  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
  map.addControl(new maplibregl.ScaleControl({ unit: "imperial" }), "bottom-right");

  map.on("load", onStyleReady);
  // A theme switch swaps the whole basemap style, which drops our layers.
  // `isStyleLoaded` is the important half of this guard: `styledata` fires
  // while the style is still assembling, and a GeoJSON source added at that
  // point never reaches the worker — the source then reports itself loaded and
  // renders nothing at all.
  map.on("styledata", () => {
    if (map.isStyleLoaded() && !map.getSource(SOURCE_ID)) onStyleReady();
  });

  map.on("error", (e) => {
    const msg = String(e?.error?.message || "");
    if (msg.includes("pmtiles") || msg.includes("parcels.pmtiles")) {
      setStatus("Could not read data/parcels.pmtiles. It is a generated file — run `spfia diagnose publish_web` to build it.");
    }
    console.warn("map error", e?.error || e);
  });

  repaint();
}

let basemapFailed = false;

/** A font stack the active basemap actually serves glyphs for.
 *
 * This matters more than it looks: a symbol layer whose fontstack 404s blocks
 * tile parsing for its entire source, so one wrong font name silently empties
 * the fill and outline layers beside it too. Borrowing the basemap's own stack
 * is the only version of this that survives a change of basemap.
 */
function basemapFont() {
  const stacks = (map.getStyle().layers || [])
    .map((l) => l.layout && l.layout["text-font"])
    .filter((f) => Array.isArray(f) && f.length);
  // The first symbol layer in a basemap is often an italic water label, which
  // is the wrong voice for a neighborhood name.
  return stacks.find((f) => !/italic/i.test(f[0]))
    || stacks[0]
    || ["Open Sans Regular", "Arial Unicode MS Regular"];
}

/** Insert below the basemap's first text layer so street labels stay readable. */
function firstSymbolLayer() {
  for (const l of map.getStyle().layers || []) if (l.type === "symbol") return l.id;
  return undefined;
}

function onStyleReady() {
  if (!map.isStyleLoaded() || map.getSource(SOURCE_ID)) return;
  setStatus("Loading parcels…");

  map.addSource(SOURCE_ID, {
    type: "vector",
    url: `pmtiles://${PMTILES_URL}`,
    promoteId: "parcel_id",
    attribution:
      'Parcel fiscal ledger: <a href="index.html">SPFIA</a> · assessor roll: City of Richmond open data',
  });

  const before = firstSymbolLayer();

  map.addLayer({
    id: "parcel-fill", type: "fill", source: SOURCE_ID,
    "source-layer": SOURCE_LAYER,
    paint: {
      "fill-color": fillColor(active),
      "fill-opacity": ["interpolate", ["linear"], ["zoom"], 9, 0.82, 13, 0.88, 16, 0.92],
    },
  }, before);

  // A hairline boundary, only once parcels are big enough to have one.
  map.addLayer({
    id: "parcel-line", type: "line", source: SOURCE_ID,
    "source-layer": SOURCE_LAYER,
    paint: {
      "line-color": token("--ink-primary"),
      "line-opacity": ["interpolate", ["linear"], ["zoom"], 13.5, 0, 15, 0.18],
      "line-width": 0.5,
    },
  }, before);

  map.addLayer({
    id: "parcel-hover", type: "line", source: SOURCE_ID,
    "source-layer": SOURCE_LAYER,
    paint: { "line-color": token("--ink-primary"), "line-width": 1.5 },
    filter: ["==", ["get", "parcel_id"], ""],
  }, before);

  map.addLayer({
    id: "parcel-selected", type: "line", source: SOURCE_ID,
    "source-layer": SOURCE_LAYER,
    paint: {
      "line-color": token("--accent"), "line-width": 2.5,
      "line-blur": 0.2,
    },
    filter: ["==", ["get", "parcel_id"], ""],
  }, before);

  wireInteraction();

  whenParcelsReady(() => {
    setStatus(null);
    // Deferred until the first parcel tiles are in: the overlay is secondary,
    // and adding a GeoJSON source while the map is still assembling has proved
    // unreliable — the source reports itself loaded with empty tiles.
    addNeighborhoods();
  });
}

/** Run `done` once the parcel tiles are actually in.
 *
 * Not `once("idle")`: on the basemap-fallback path the layers are added after
 * the map has already gone idle, so that event never fires again and the
 * viewer sits on "Loading parcels…" over a map that has finished loading.
 * Checking the condition on every relevant event, and checking it immediately,
 * covers both orders.
 */
function whenParcelsReady(done) {
  let finished = false;
  const check = () => {
    if (finished) return;
    if (!map.getSource(SOURCE_ID) || !map.isSourceLoaded(SOURCE_ID)) return;
    finished = true;
    map.off("idle", check);
    map.off("sourcedata", check);
    done();
  };
  map.on("idle", check);
  map.on("sourcedata", check);
  check();
}

/* The overlay is created and torn down as the reader switches mode.
 *
 * This looks heavier than it needs to be, and is not. A GeoJSON source only has
 * its data parsed by the worker when a *genuinely visible* layer references it
 * at the time it is created. Create it with no layer, or with layers that are
 * `visibility: none` or zero-opacity, and it reports itself loaded, emits no
 * error, and serves empty tiles forever — `setData` afterwards does not revive
 * it. So the source is built together with its layers, and removed with them.
 * It is 147 polygons; rebuilding on a deliberate toggle costs nothing.
 */
function addNeighborhoods() {
  fetch(NEIGHBORHOODS_URL)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((geojson) => {
      neighborhoodData = geojson;
      neighborhoodBreaks = quantileBreaks(
        geojson.features.map((f) => f.properties.net_per_acre),
        [5, 25, 45, 55, 75, 95],
      );
      populateNeighborhoodJump(geojson);
      syncNeighborhoodVisibility();
    })
    .catch((err) => {
      console.warn("neighborhoods unavailable", err);
      const box = el("neighborhood-controls");
      if (box) box.hidden = true;
    });
}

const NEIGHBORHOOD_LAYER_IDS = ["neighborhood-fill", "neighborhood-line",
                                "neighborhood-label"];

function neighborhoodLayer(id) {
  if (id === "neighborhood-fill") {
    return {
      id, type: "fill", source: "neighborhoods",
      paint: {
        "fill-color": ["case",
          ["==", ["get", "net_per_acre"], null], token("--nodata"),
          ["step", ["to-number", ["get", "net_per_acre"]],
            ...rampSteps(neighborhoodBreaks, divergingRamp())]],
        "fill-opacity": 0.9,
      },
    };
  }
  if (id === "neighborhood-line") {
    return {
      id, type: "line", source: "neighborhoods",
      paint: { "line-color": token("--ink-primary"), "line-width": 1.2,
               "line-opacity": 0.55 },
    };
  }
  return {
    id, type: "symbol", source: "neighborhoods",
    layout: {
      "text-field": ["get", "neighborhood"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 11, 10, 14, 13],
      "text-font": basemapFont(),
      "text-allow-overlap": false,
    },
    paint: {
      "text-color": token("--ink-primary"),
      "text-halo-color": token("--surface-1"),
      "text-halo-width": 1.6,
    },
  };
}

function teardownNeighborhoods() {
  for (const id of NEIGHBORHOOD_LAYER_IDS) {
    if (map.getLayer(id)) map.removeLayer(id);
  }
  if (map.getSource("neighborhoods")) map.removeSource("neighborhoods");
}

/** Build source and layers together, in that order, in one tick. */
function buildNeighborhoods(wanted) {
  teardownNeighborhoods();
  if (!wanted.length || !neighborhoodData) return;
  map.addSource("neighborhoods", { type: "geojson", data: neighborhoodData });
  for (const id of wanted) {
    // Labels go on top; fills and outlines below the basemap's own labels.
    const before = id === "neighborhood-label" ? undefined : firstSymbolLayer();
    map.addLayer(neighborhoodLayer(id), before);
  }
}

/* ── Controls ────────────────────────────────────────────────────────────── */

function buildControls() {
  buildViewTabs();
  buildDiagnosticSelect();

  el("class-filter").addEventListener("change", applyFilter);
  el("parcel-search").addEventListener("input", debounce(searchParcel, 220));

  el("neighborhood-mode").addEventListener("change", syncNeighborhoodVisibility);
  el("neighborhood-jump").addEventListener("change", jumpToNeighborhood);

  el("detail-close").addEventListener("click", clearSelection);
  // On a phone the controls start out of the way: the map is the point, and a
  // sheet covering half of it before the reader has asked for one is not.
  const narrow = window.matchMedia("(max-width: 56rem)");
  const setSheet = (collapsed) => {
    el("panel-controls").setAttribute("data-collapsed", String(collapsed));
    const btn = el("panel-toggle");
    btn.textContent = collapsed ? "Layers & legend" : "Hide layers";
    btn.setAttribute("data-open", String(!collapsed));
  };
  setSheet(narrow.matches);
  narrow.addEventListener("change", (e) => setSheet(e.matches));

  el("panel-toggle").addEventListener("click", () => {
    setSheet(el("panel-controls").getAttribute("data-collapsed") !== "true");
  });

  // Land-use filter options come from the published summary, so the control
  // can never list a class the data does not contain.
  const uses = (summary.by_land_use || [])
    .filter((r) => r.parcels >= 20)
    .map((r) => r.land_use)
    .filter((v) => v && String(v).trim());
  el("class-filter").innerHTML =
    `<option value="">All land uses</option>` +
    uses.map((u) => `<option value="${u}">${useLabel(u)}</option>`).join("");

  renderLegend();
}

const primaryViews = () => LAYERS.filter((l) => l.group === "primary");
const diagnosticViews = () => LAYERS.filter((l) => l.group !== "primary");

function buildViewTabs() {
  const tabs = [...document.querySelectorAll(".viewtab")];
  const views = primaryViews();

  // The markup declares the tabs so they are present before the data loads;
  // the registry is what decides whether each one is real.
  for (const tab of tabs) {
    const view = views.find((v) => v.key === tab.dataset.view);
    if (!view) { tab.hidden = true; continue; }
    tab.querySelector(".t-label").textContent = view.label;
    tab.setAttribute("aria-controls", "map");
    tab.addEventListener("click", () => selectView(view.key));
    tab.addEventListener("keydown", (e) => {
      const order = tabs.filter((t) => !t.hidden);
      const i = order.indexOf(tab);
      const next = e.key === "ArrowRight" ? i + 1
        : e.key === "ArrowLeft" ? i - 1
        : e.key === "Home" ? 0
        : e.key === "End" ? order.length - 1 : null;
      if (next == null) return;
      e.preventDefault();
      const target = order[(next + order.length) % order.length];
      target.focus();
      selectView(target.dataset.view);
    });
  }

  const wanted = decodeURIComponent(hashParams().view || "");
  selectView(views.some((v) => v.key === wanted) ? wanted : views[0]?.key);
}

function buildDiagnosticSelect() {
  const select = el("diagnostic-select");
  select.innerHTML = `<option value="">None — use the tab above</option>`
    + diagnosticViews().map((v) =>
        `<option value="${v.key}">${v.label}</option>`).join("");
  select.addEventListener("change", () => {
    if (select.value) setActive(select.value, { fromDiagnostic: true });
    else selectView(currentTabKey());
  });
}

const currentTabKey = () =>
  document.querySelector('.viewtab[aria-selected="true"]')?.dataset.view
  || primaryViews()[0]?.key;

/** Pick a primary view: moves the tab, clears any diagnostic override. */
function selectView(key) {
  for (const tab of document.querySelectorAll(".viewtab")) {
    const on = tab.dataset.view === key;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
  }
  el("diagnostic-select").value = "";
  setActive(key, { fromDiagnostic: false });
}

function setActive(key, { fromDiagnostic }) {
  active = LAYERS.find((l) => l.key === key) || LAYERS[0];
  // While a diagnostic is showing, the tab strip must not keep claiming to be
  // the active reading — the map is showing something else.
  document.querySelector(".viewtabs")
    ?.setAttribute("data-overridden", String(Boolean(fromDiagnostic)));
  el("diagnostic-note").textContent = fromDiagnostic
    ? "Overriding the tab above. Set this back to None to return to it."
    : "";
  if (!fromDiagnostic) setHashParam("view", key);
  repaint();
}

/* The map's own position already lives in the hash under `at`, and MapLibre
 * preserves keys it does not own — so a view is linkable, which matters for
 * citing one in writing. */
function hashParams() {
  const out = {};
  for (const part of location.hash.replace(/^#/, "").split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    if (i < 0) out[part] = "";
    else out[part.slice(0, i)] = part.slice(i + 1);  // kept raw on purpose
  }
  return out;
}

function setHashParam(key, value) {
  const params = hashParams();
  if (value == null || value === "") delete params[key];
  else params[key] = encodeURIComponent(value);
  const next = Object.entries(params)
    .map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join("&");
  history.replaceState(null, "", next ? `#${next}` : location.pathname);
}

function repaint() {
  el("panel-title").textContent = active.label;
  if (map && map.getLayer("parcel-fill")) {
    map.setPaintProperty("parcel-fill", "fill-color", fillColor(active));
  }
  renderLegend();
  if (selectedId) renderDetailFromCache();
}

function applyFilter() {
  if (!map) return;
  const value = el("class-filter").value;
  const filter = value ? ["==", ["get", "land_use"], value] : null;
  for (const id of ["parcel-fill", "parcel-line"]) {
    if (map.getLayer(id)) map.setFilter(id, filter);
  }
}

function neighborhoodMode() {
  return el("neighborhood-mode").value;
}

function syncNeighborhoodVisibility() {
  const mode = neighborhoodMode();

  buildNeighborhoods([
    ...(mode === "shaded" ? ["neighborhood-fill"] : []),
    ...(mode !== "off" ? ["neighborhood-line", "neighborhood-label"] : []),
  ]);

  // Shading the neighborhoods is a different reading, not an overlay on the
  // parcel one, so the parcel fill steps aside rather than showing through.
  // The parcel source keeps loading either way, because the hover and selection
  // outlines still reference it.
  const show = (id, on) => {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
    }
  };
  show("parcel-fill", mode !== "shaded");
  show("parcel-line", mode !== "shaded");

  el("neighborhood-note").textContent = mode === "shaded"
    ? "Aggregated from the same parcels. A neighborhood's net per acre hides "
      + "very wide internal spread — most contain both surpluses and deficits."
    : "";
  renderLegend();
}

function populateNeighborhoodJump(geojson) {
  const names = geojson.features
    .map((f) => f.properties.neighborhood)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  el("neighborhood-jump").innerHTML =
    `<option value="">Jump to a neighborhood…</option>` +
    names.map((n) => `<option value="${n}">${n}</option>`).join("");
  el("neighborhood-jump")._features = geojson.features;
}

function jumpToNeighborhood(e) {
  const name = e.target.value;
  const features = e.target._features || [];
  const f = features.find((x) => x.properties.neighborhood === name);
  if (!f) return;
  const b = new maplibregl.LngLatBounds();
  const walk = (coords) => {
    if (typeof coords[0] === "number") b.extend(coords);
    else coords.forEach(walk);
  };
  walk(f.geometry.coordinates);
  map.fitBounds(b, { padding: 60, maxZoom: 15 });
}

/* ── Legend ──────────────────────────────────────────────────────────────── */

function renderLegend() {
  const host = el("legend");

  if (map && el("neighborhood-mode") && neighborhoodMode() === "shaded"
      && neighborhoodBreaks.length) {
    const ramp = divergingRamp();
    const rows = [
      `<div class="row"><i style="background:${ramp[0]}"></i>under ${usdShort(neighborhoodBreaks[0])}</div>`,
      ...neighborhoodBreaks.slice(0, -1).map((b, i) =>
        `<div class="row"><i style="background:${ramp[i + 1]}"></i>${usdShort(b)} to ${usdShort(neighborhoodBreaks[i + 1])}</div>`),
      `<div class="row"><i style="background:${ramp[ramp.length - 1]}"></i>${usdShort(neighborhoodBreaks[neighborhoodBreaks.length - 1])} and over</div>`,
    ];
    host.innerHTML = `<div class="legend-rows">${rows.join("")}</div>`;
    el("legend-unit").textContent = "Neighborhood net per acre";
    el("layer-blurb").textContent =
      "Neighborhood totals, aggregated from the published parcels. This is the "
      + "scale the written findings are stated at.";
    el("layer-caveat").textContent =
      "A 440,000-dollar-per-acre spread across one city. The deficit cluster is "
      + "the East End and North Side, which by the mechanism above is a map of "
      + "low assessed value per resident.";
    return;
  }

  const l = active;

  if (l.kind === "categorical") {
    host.innerHTML = `
      <div class="legend-rows">
        ${l.categories.map(([, t, label]) =>
          `<div class="row"><i style="background:${token(t)}"></i>${label}</div>`).join("")}
        <div class="row"><i style="background:${token("--nodata")}"></i>No data</div>
      </div>`;
  } else {
    const ramp = l.kind === "diverging" ? divergingRamp() : sequentialRamp();
    const rows = [];
    const fmt = (v) => usdShort(v);
    rows.push(`<div class="row"><i style="background:${ramp[0]}"></i>under ${fmt(l.breaks[0])}</div>`);
    for (let i = 0; i < l.breaks.length - 1; i++) {
      rows.push(`<div class="row"><i style="background:${ramp[i + 1]}"></i>${fmt(l.breaks[i])} to ${fmt(l.breaks[i + 1])}</div>`);
    }
    rows.push(`<div class="row"><i style="background:${ramp[ramp.length - 1]}"></i>${fmt(l.breaks[l.breaks.length - 1])} and over</div>`);
    if (l.hasNoData) {
      rows.push(`<div class="row"><i style="background:${token("--nodata")}"></i>No data</div>`);
    }
    host.innerHTML = `<div class="legend-rows">${rows.join("")}</div>`;
  }

  el("layer-blurb").textContent = l.blurb;
  el("layer-caveat").textContent = l.caveat;
  el("legend-unit").textContent = l.unit ? `Dollars ${l.unit}` : "Classification";
}

/* ── Interaction ─────────────────────────────────────────────────────────── */

const featureCache = new Map();

function wireInteraction() {
  const tip = el("hover-tip");

  map.on("mousemove", "parcel-fill", (e) => {
    const f = e.features?.[0];
    if (!f) return;
    map.getCanvas().style.cursor = "pointer";
    hoverId = f.properties.parcel_id;
    map.setFilter("parcel-hover", ["==", ["get", "parcel_id"], hoverId]);

    const p = f.properties;
    const v = p[active.field];
    tip.hidden = false;
    tip.innerHTML =
      `<b>${useLabel(p.land_use)} · ${num(p.acres, 3)} ac</b>` +
      `<span>${active.label}: ${v == null ? "no data"
        : active.kind === "categorical" ? v : usd(v)}</span>`;
    const r = map.getContainer().getBoundingClientRect();
    const x = Math.min(e.point.x + 14, r.width - tip.offsetWidth - 8);
    const y = Math.min(e.point.y + 14, r.height - tip.offsetHeight - 8);
    tip.style.left = `${Math.max(8, x)}px`;
    tip.style.top = `${Math.max(8, y)}px`;
  });

  map.on("mouseleave", "parcel-fill", () => {
    map.getCanvas().style.cursor = "";
    hoverId = null;
    map.setFilter("parcel-hover", ["==", ["get", "parcel_id"], ""]);
    tip.hidden = true;
  });

  map.on("click", "parcel-fill", (e) => {
    const f = e.features?.[0];
    if (f) select(f.properties);
  });

  map.on("click", (e) => {
    const hits = map.queryRenderedFeatures(e.point, { layers: ["parcel-fill"] });
    if (!hits.length) clearSelection();
  });
}

function select(props) {
  selectedId = props.parcel_id;
  featureCache.set(selectedId, props);
  map.setFilter("parcel-selected", ["==", ["get", "parcel_id"], selectedId]);
  renderDetail(props);
}

function clearSelection() {
  selectedId = null;
  if (map.getLayer("parcel-selected")) {
    map.setFilter("parcel-selected", ["==", ["get", "parcel_id"], ""]);
  }
  el("panel-detail").hidden = true;
}

function renderDetailFromCache() {
  const props = featureCache.get(selectedId);
  if (props) renderDetail(props);
}

/* ── The ledger ──────────────────────────────────────────────────────────── */

const REVENUE_ROWS = [
  ["rev_real_estate", "Real estate tax"],
  ["rev_personal_property", "Personal property tax"],
  ["rev_consumption", "Sales, meals, lodging, admissions"],
  ["rev_intergovernmental", "Intergovernmental"],
  ["rev_licenses_fees", "Licenses, permits, fees, fines"],
  ["rev_utility", "Utility payments in lieu"],
  ["rev_other", "Other revenue"],
];

const EXPENDITURE_ROWS = [
  ["education_cost", "Education"],
  ["police_cost", "Police"],
  ["fire_ems_cost", "Fire and EMS"],
  ["public_works_cost", "Public works"],
  ["general_government_cost", "General government"],
  ["human_services_cost", "Human services"],
  ["culture_recreation_cost", "Culture and recreation"],
  ["non_departmental_cost", "Non-departmental"],
  ["debt_service_cost", "Debt service"],
  ["capital_projects_cost", "Capital projects"],
  ["special_revenue_cost", "Special revenue funds"],
];

function renderDetail(p) {
  const panel = el("panel-detail");
  panel.hidden = false;
  panel.querySelector(".panel-body").scrollTop = 0;

  const revenue = Number(p.total_revenue_refined) || 0;
  const expenditure = Number(p.total_expenditure) || 0;
  const net = Number(p.net_fiscal_impact_refined) || 0;
  const scale = Math.max(revenue, expenditure, 1);

  const sign = net > 0 ? "--div-pos-2" : net < 0 ? "--div-neg-2" : "--ink-secondary";

  const rows = (defs, total) => {
    const body = defs.map(([key, label]) => {
      const v = Number(p[key]) || 0;
      return `<tr class="${v === 0 ? "zero" : ""}"><td>${label}</td><td>${usd(v)}</td></tr>`;
    }).join("");
    return body + `<tr class="total"><td>Total</td><td>${usd(total)}</td></tr>`;
  };

  el("detail-content").innerHTML = `
    <div class="parcel-id">${p.parcel_id}</div>
    <p class="parcel-sub">
      ${useLabel(p.land_use)}${p.property_class ? ` · ${p.property_class}` : ""}
      ${p.neighborhood ? `<br>${p.neighborhood}` : ""}${p.district ? ` · ${p.district}` : ""}
    </p>

    <div class="verdict">
      <div class="v-label">Net fiscal impact</div>
      <div class="v-value" style="color:${token(sign)}">${usd(net)}</div>
      <div class="v-note">
        ${usd(p.net_per_acre_refined)} per acre ·
        classed <b>${p.fiscal_status_refined || "—"}</b>
      </div>
    </div>

    <div class="ledger-compare">
      <div class="cmp">
        <span>Revenue</span>
        <span class="track"><i style="width:${(revenue / scale) * 100}%;background:${token("--div-pos-2")}"></i></span>
        <b>${usd(revenue)}</b>
      </div>
      <div class="cmp">
        <span>Expenditure</span>
        <span class="track"><i style="width:${(expenditure / scale) * 100}%;background:${token("--div-neg-2")}"></i></span>
        <b>${usd(expenditure)}</b>
      </div>
    </div>

    <table class="ledger">
      <tbody>
        <tr><th scope="colgroup" colspan="2">Revenue allocated to this parcel</th></tr>
        ${rows(REVENUE_ROWS, revenue)}
        <tr><th scope="colgroup" colspan="2">Expenditure allocated to this parcel</th></tr>
        ${rows(EXPENDITURE_ROWS, expenditure)}
      </tbody>
    </table>

    <dl class="attr-grid">
      <div><dt>Acres</dt><dd>${num(p.acres, 3)}</dd></div>
      <div><dt>Assessed value</dt><dd>${usd(p.assessed_value)}</dd></div>
      <div><dt>Apportioned residents</dt><dd>${p.residents == null ? "—" : num(p.residents, 1)}</dd></div>
      <div><dt>Value per resident</dt><dd>${p.av_per_resident == null ? "no residents" : usd(p.av_per_resident)}</dd></div>
      <div><dt>Value per acre</dt><dd>${usd(p.av_per_acre)}</dd></div>
      <div><dt>Revenue per acre</dt><dd>${usd(p.rev_per_acre)}</dd></div>
    </dl>

    <p class="detail-foot">
      Every line is this parcel's <b>share of a citywide budget total</b>, not a
      bill and not a measurement. Revenue lines are allocated mostly by assessed
      value; expenditure lines mostly by apportioned population. A parcel reads
      as a deficit when its share of the city's people exceeds its share of the
      city's assessed value.
    </p>`;
}

/* ── Search ──────────────────────────────────────────────────────────────── */

function searchParcel() {
  const raw = el("parcel-search").value.trim().toUpperCase();
  const note = el("search-note");
  if (!raw) { note.textContent = ""; return; }

  const hits = map.querySourceFeatures(SOURCE_ID, {
    sourceLayer: SOURCE_LAYER,
    filter: ["==", ["get", "parcel_id"], raw],
  });

  if (!hits.length) {
    note.textContent = "Not found in the tiles currently loaded. Search matches parcels in view — zoom to the area first.";
    return;
  }
  note.textContent = "";
  select(hits[0].properties);
  const b = new maplibregl.LngLatBounds();
  const walk = (c) => (typeof c[0] === "number" ? b.extend(c) : c.forEach(walk));
  walk(hits[0].geometry.coordinates);
  map.fitBounds(b, { padding: 140, maxZoom: 17 });
}

/* ── Theme ───────────────────────────────────────────────────────────────── */

function wireTheme() {
  window.addEventListener("spfia:themechange", async (e) => {
    renderLegend();
    if (selectedId) renderDetailFromCache();
    if (!map) return;
    // Re-resolve rather than trusting an earlier failure: a theme switch is
    // the reader's one way back to a basemap that was down at load time.
    const url = e.detail === "dark" ? BASEMAP.dark : BASEMAP.light;
    // Swapping the style drops our layers; `styledata` re-adds them.
    map.setStyle(await resolveStyle(url));
  });
}

/* ── Utilities ───────────────────────────────────────────────────────────── */

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}
