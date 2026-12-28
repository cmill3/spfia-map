/* SPFIA — the 3D cost-of-service view.
 *
 * This page renders the same kepler layer that `spfia diagnose kepler_cos`
 * writes out as a standalone file, and it does so by loading that file's
 * configuration rather than declaring its own. Four files come out of that
 * command:
 *
 *   data/parcel_cos.csv                 one row per clean-set parcel, WKT
 *   data/parcel_cos_kepler_config.json  the layer, the scales, the camera
 *   data/parcel_cos_kepler_map.json     both of the above in one droppable file
 *   data/parcel_cos_meta.json           the breaks, the cap and the totals
 *
 * This page reads the first, second and fourth. Anyone rendering stills takes
 * the third to https://kepler.gl/demo instead. There is no second definition
 * of the layer anywhere: a view tuned here and a view published from the
 * pipeline would otherwise drift, and only one of them would be reproducible.
 *
 * Everything the page states in words — the cap, how many parcels reach it,
 * where the median parcel sits on the scale — is read out of the meta file.
 * The site's standing rule is that no figure on any page is typed into the
 * markup, because a figure typed once is a figure that goes stale silently.
 */

import { usd, usdShort, num } from "./common.js";

const {
  KeplerGl, keplerGlReducer, addDataToMap, processCsvData,
  enhanceReduxMiddleware,
} = window.KeplerGl;
const { createStore, combineReducers, applyMiddleware } = window.Redux;
const { Provider } = window.ReactRedux;
const h = window.React.createElement;

const DATA_ID = "parcel_cos";
const CSV_URL = "data/parcel_cos.csv";
const CONFIG_URL = "data/parcel_cos_kepler_config.json";
const META_URL = "data/parcel_cos_meta.json";

/* Fit-to-bounds margins, matching the pipeline's own (kepler_cos.py). The
 * published camera is fitted for a 16:10 window, because a file dropped into
 * kepler.gl gets no say in the matter; this page knows its real viewport, so
 * it refits on load and the city fills the frame at any window size. */
const EDGE_PADDING_PX = 56;
const ZOOM_MARGIN = 0.15;
const TILT_GAIN = 1.25;

/* ── The opening camera ─────────────────────────────────────────────────── */

/** Web Mercator's y, in units of a full world. */
const mercatorY = (lat) =>
  Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI);

/** Centre and zoom that put `bounds` inside a width x height viewport. */
function fitBounds([west, south, east, north], width, height) {
  const fitWidth = Math.max(width - EDGE_PADDING_PX * 2, 1);
  /* A tilted camera looks toward the horizon, so it covers more north-south
   * ground than a flat one at the same zoom. TILT_GAIN is the correction, and
   * it is tuned rather than derived — see the note in kepler_cos.py. */
  const fitHeight =
    Math.max(height - EDGE_PADDING_PX * 2, 1) * TILT_GAIN;
  const spanX = (east - west) / 360;
  const spanY = mercatorY(north) - mercatorY(south);
  /* 512 px is one world at zoom 0 — the convention MapLibre and deck.gl share. */
  const zoom = Math.min(Math.log2(fitWidth / 512 / spanX),
                        Math.log2(fitHeight / 512 / spanY)) - ZOOM_MARGIN;
  /* The Mercator midpoint, not the arithmetic one: at Richmond's latitude the
   * two differ by about 100 m, which is visible. */
  const midY = (mercatorY(north) + mercatorY(south)) / 2;
  const latitude =
    (Math.atan(Math.exp(midY * 2 * Math.PI)) - Math.PI / 4) * (360 / Math.PI);
  return { longitude: (west + east) / 2, latitude, zoom };
}

/* ── The notes the page states in words ─────────────────────────────────── */

function fillNotes(meta) {
  const cap = meta.height;
  const cpa = meta.cost_per_acre;

  document.getElementById("cap-note").textContent =
    `The scale is cut off at ${usd(cap.cap_value)} an acre — the ` +
    `${cap.cap_percentile}th percentile. Cost per acre runs to ` +
    `${usdShort(cpa.max)} on one downtown parcel, and a linear scale that ` +
    `reached it would render the other ${num(meta.parcels - 1)} as a car ` +
    `park. ${num(cap.clipped_parcels)} parcels stand at the ceiling and are ` +
    `shown at the ceiling's height, not their own; their true figure is in ` +
    `the popup. Volume is dollars for the other ` +
    `${num(meta.parcels - cap.clipped_parcels)}.`;

  document.getElementById("scale-note").textContent =
    `The median parcel costs ${usd(cpa.median)} an acre and reaches ` +
    `${(cap.median_share_of_full_height * 100).toFixed(0)}% of full height. ` +
    `Across all ${num(meta.acres, 0)} acres of the clean set the city spends ` +
    `${usdShort(meta.total_cost_of_service)}, an average of ` +
    `${usd(cpa.mean)} an acre.`;

  document.getElementById("status-detail").textContent =
    `${num(meta.parcels)} parcels. The first frame takes a few seconds.`;
}

function wireDrawer() {
  const button = document.querySelector(".how");
  const notes = document.getElementById("notes");
  button.addEventListener("click", () => {
    const open = notes.hasAttribute("hidden");
    notes.toggleAttribute("hidden", !open);
    button.setAttribute("aria-expanded", String(open));
  });
}

/* ── Boot ───────────────────────────────────────────────────────────────── */

function makeStore() {
  const reducer = combineReducers({
    keplerGl: keplerGlReducer.initialState({
      /* No "add data" modal: this map arrives with its data. The side panel
       * starts collapsed so the map leads; the arrow at its edge opens it,
       * and the notes drawer says what is in there. */
      uiState: { currentModal: null, activeSidePanel: null },
    }),
  });
  return createStore(reducer, {},
    applyMiddleware(...enhanceReduxMiddleware([])));
}

function mount(store, host) {
  const root = window.ReactDOM.createRoot(host);

  const render = () => root.render(
    h(Provider, { store },
      h(KeplerGl, {
        id: "cos",
        appName: "SPFIA — cost of service",
        mapboxApiAccessToken: "",
        width: host.clientWidth,
        height: host.clientHeight,
      })),
  );

  render();
  window.addEventListener("resize", render);
}

function fail(message) {
  const status = document.getElementById("status");
  status.dataset.state = "error";
  status.hidden = false;
  document.getElementById("status-text").textContent = message;
  document.getElementById("status-detail").textContent =
    "Rebuild it with:  spfia diagnose kepler_cos -c examples/richmond/spfia.toml";
}

async function main() {
  wireDrawer();

  const store = makeStore();
  /* Kepler owns this element outright — React's root wipes whatever is in its
   * container, so the loading state has to be a sibling, not a child. */
  const host = document.getElementById("kepler");
  mount(store, host);
  /* A handle on kepler's own state, for anyone checking the map against the
   * numbers from a console rather than taking the layer's word for it. */
  window.keplerStore = store;

  let meta, config, csv;
  try {
    const responses = await Promise.all(
      [META_URL, CONFIG_URL, CSV_URL].map((url) => fetch(url)));
    if (responses.some((r) => !r.ok)) throw new Error("not found");
    [meta, config, csv] = await Promise.all([
      responses[0].json(), responses[1].json(), responses[2].text(),
    ]);
  } catch {
    fail("The parcel table is missing. web/data/ is generated, not in git.");
    return;
  }

  fillNotes(meta);

  document.getElementById("status-text").textContent = "Building the layer…";
  /* Yield once so the browser paints that line before processCsvData blocks
   * the main thread for several seconds on 67,656 rows of WKT. */
  await new Promise((resolve) => setTimeout(resolve, 0));

  /* The one thing this page changes about the published configuration: the
   * camera, refitted to the window it actually has. */
  config.config.mapState = {
    ...config.config.mapState,
    ...fitBounds(meta.bounds, host.clientWidth, host.clientHeight),
  };

  store.dispatch(addDataToMap({
    datasets: {
      info: { id: DATA_ID, label: "Richmond parcels, FY2025" },
      data: processCsvData(csv),
    },
    options: { centerMap: false, readOnly: false },
    config,
  }));

  document.getElementById("status").hidden = true;
}

main().catch((error) => {
  console.error(error);
  fail(`The map failed to start: ${error.message}`);
});
