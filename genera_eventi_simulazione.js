/**
 * genera_eventi_simulazione.js
 * ----------------------------------------------------------------------------
 * Genera il file locale `eventi_simulazione.js` contenente i dati REALI
 * (pluviometri orari/15m + idrometri a 15m + serie areali IDW per il modello Nash)
 * dei 4 eventi storici usati per calibrare il modello di piene:
 *   1. 19 Settembre 2024
 *   2. 14 Marzo 2025
 *   3. 25 Dicembre 2025
 *   4. 12 Novembre 2026
 *
 * I dati di pioggia provengono dagli archivi ufficiali OpenData ARPAE-SIMC
 * (https://dati-simc.arpae.it/opendata/osservati/meteo/storico/) e i livelli
 * idrometrici dai file .xlsx presenti in "Eventi Precedenti/".
 *
 * Utilizzo:
 *   node genera_eventi_simulazione.js
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const readline = require("readline");
const vm = require("vm");
const { Readable } = require("stream");

const ARCHIVE_BASE = "https://dati-simc.arpae.it/opendata/osservati/meteo/storico";
const EVENTI_DIR = path.join(__dirname, "Eventi Precedenti");
const PLUV_META_PATH = path.join(__dirname, "bacini_pluviometri.json");
const IDRO_META_PATH = path.join(__dirname, "bacini_idrometri.json");
const POLIGONI_PATH = path.join(__dirname, "poligoni_bacini.js");
const OUT_JS_PATH = path.join(__dirname, "eventi_simulazione.js");

const EXCLUDED_NAMES = new Set([
    "budrio olmo",
    "massarolo",
    "s antonio arpa",
    "s antonio renana",
    "lavezzola",
    "ponte albergone",
    "coccolia"
]);

const ANTE_HOURS = 48; // 48 ore prima dell'inizio evento per cumulate 24h/48h e saturazione suolo

const EVENTS_SPECS = [
    {
        id: "2024-09-19",
        folderKey: "19 Settembre 2024",
        label: "19 Settembre 2024",
        shortLabel: "19 Set 2024",
        subtitle: "Alluvione Romagna (±48h dal picco) • Lamone 261 mm, Senio 253 mm, Santerno 202 mm",
        monthFile: "2024-09.json.gz",
        startIso: "2024-09-16T21:00:00Z",
        endIso: "2024-09-20T21:00:00Z",
        peakIso: "2024-09-18T21:00:00Z"
    },
    {
        id: "2025-03-14",
        folderKey: "14 Marzo 2025",
        label: "14 Marzo 2025",
        shortLabel: "14 Mar 2025",
        subtitle: "Piena Primavera (±48h dal picco) • Alto Lamone 207 mm, Alto Santerno 177 mm",
        monthFile: "2025-03.json.gz",
        startIso: "2025-03-12T19:00:00Z",
        endIso: "2025-03-16T19:00:00Z",
        peakIso: "2025-03-14T19:00:00Z"
    },
    {
        id: "2025-12-25",
        folderKey: "25 Dicembre 2025",
        label: "25 Dicembre 2025",
        shortLabel: "25 Dic 2025",
        subtitle: "Piena Natale 4 bacini (±48h dal picco) • Senio 159 mm, Lamone 151 mm, Sillaro 147 mm",
        monthFile: "2025-12.json.gz",
        startIso: "2025-12-23T19:00:00Z",
        endIso: "2025-12-27T19:00:00Z",
        peakIso: "2025-12-25T19:00:00Z"
    },
    {
        id: "2026-11-12",
        folderKey: "12 novembre 2026",
        label: "12 Novembre 2026",
        shortLabel: "12 Nov 2026",
        subtitle: "Evento Santerno (±48h dal picco) • Alto Santerno 160 mm, Santerno 121 mm",
        monthFile: "2026-11.json.gz",
        startIso: "2026-11-11T00:00:00Z",
        endIso: "2026-11-15T00:00:00Z",
        peakIso: "2026-11-13T00:00:00Z"
    }
];

function normName(s) {
    return String(s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

// Riusa il parser XLSX puro Node da addestra_modello_piene.js
function loadXlsxParser() {
    const code = fs.readFileSync(path.join(__dirname, "addestra_modello_piene.js"), "utf8").replace(/main\(\);\s*$/, "");
    const box = { require, __dirname, console, fs, path, process, Map, Set, Array, Object, Number, String, Math, JSON };
    vm.createContext(box);
    vm.runInContext(code, box);
    return { parseArpaeXlsx: box.parseArpaeXlsx, findXlsxFiles: box.findXlsxFiles };
}

async function fetchArpaeStationMetadata(pluvMeta, idroMeta) {
    const hydroMeta = {};
    const pluvCoords = [];
    try {
        const tsNow = Math.floor(Date.now() / 900000) * 900000 - 1800000;
        const urlIdro = `https://allertameteo.regione.emilia-romagna.it/o/api/allerta/get-sensor-values-no-time?variabile=${encodeURIComponent("254,0,0/1,-,-,-/B13215")}&time=${tsNow}`;
        const r = await fetch(urlIdro);
        if (r.ok) {
            const d = await r.json();
            if (Array.isArray(d) && d.length > 1) {
                for (const s of d.slice(1)) {
                    const id = String(s.idstazione || "").trim();
                    if (!id || !idroMeta[id]) continue;
                    const lat = s.lat > 1000 ? s.lat / 100000 : Number(s.lat);
                    const lon = s.lon > 1000 ? s.lon / 100000 : Number(s.lon);
                    hydroMeta[id] = {
                        id,
                        nome: idroMeta[id].nome || s.nomestaz || id,
                        bacino: idroMeta[id].bacino,
                        ordinamento: idroMeta[id].ordinamento ?? null,
                        lat: Number(lat.toFixed(5)),
                        lon: Number(lon.toFixed(5)),
                        s1: s.soglia1 !== null && s.soglia1 !== undefined ? Number(s.soglia1) : null,
                        s2: s.soglia2 !== null && s.soglia2 !== undefined ? Number(s.soglia2) : null,
                        s3: s.soglia3 !== null && s.soglia3 !== undefined ? Number(s.soglia3) : null
                    };
                }
            }
        }
    } catch (e) {
        console.warn("⚠️  Impossibile scaricare soglie/coordinate B13215:", e.message);
    }

    try {
        const rSt = await fetch("https://allertameteo.regione.emilia-romagna.it/o/api/allerta/get-stations");
        if (rSt.ok) {
            const raw = await rSt.json();
            const arr = Array.isArray(raw) ? raw : Object.values(raw);
            for (const st of arr) {
                const id = String(st.id_ ?? st.id ?? "").trim();
                if (!id || !pluvMeta[id]) continue;
                const lat = Number(st.lat) > 1000 ? Number(st.lat) / 100000 : Number(st.lat);
                const lon = Number(st.lon) > 1000 ? Number(st.lon) / 100000 : Number(st.lon);
                if (Number.isFinite(lat) && Number.isFinite(lon)) {
                    pluvCoords.push({ id, lat, lon, nome: pluvMeta[id].nome });
                }
            }
        }
    } catch (e) {
        console.warn("⚠️  Impossibile scaricare coordinate get-stations:", e.message);
    }

    console.log(`🧭 Metadati ARPAE caricati: ${Object.keys(hydroMeta).length} idrometri (lat/lon/soglie), ${pluvCoords.length} pluviometri (coord match)`);
    return { hydroMeta, pluvCoords };
}

function loadBasinSampleGrids() {
    const code = fs.readFileSync(POLIGONI_PATH, "utf8");
    const b = new Function(code + "; return bacini;")();
    const inRing = (lon, lat, ring) => {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
            if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
        }
        return inside;
    };
    const inFeat = (lon, lat, feat) => {
        const g = feat.geometry;
        const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
        for (const poly of polys) {
            if (inRing(lon, lat, poly[0])) {
                let hole = false;
                for (let h = 1; h < poly.length; h++) if (inRing(lon, lat, poly[h])) { hole = true; break; }
                if (!hole) return true;
            }
        }
        return false;
    };
    const grids = {};
    const stepLat = 0.015, stepLon = 0.020;
    for (const feat of b.features) {
        const name = feat.properties.BACINO_AGG;
        let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
        const scan = (c) => {
            if (typeof c[0] === "number") {
                if (c[0] < minLon) minLon = c[0];
                if (c[0] > maxLon) maxLon = c[0];
                if (c[1] < minLat) minLat = c[1];
                if (c[1] > maxLat) maxLat = c[1];
            } else c.forEach(scan);
        };
        scan(feat.geometry.coordinates);
        const cells = [];
        for (let lat = minLat + stepLat / 2; lat <= maxLat; lat += stepLat) {
            const areaW = Math.cos(lat * Math.PI / 180);
            for (let lon = minLon + stepLon / 2; lon <= maxLon; lon += stepLon) {
                if (inFeat(lon, lat, feat)) cells.push({ lat, lon, areaW });
            }
        }
        grids[name] = cells;
    }
    if (grids.Lamone) {
        grids.hw_3037 = grids.Lamone.filter(c => c.lat <= 44.11 && c.lon <= 11.66);
        grids.hw_3195 = grids.Lamone.filter(c => c.lat <= 44.17 && c.lon >= 11.67);
    }
    if (grids.Senio) grids.hw_5563 = grids.Senio.filter(c => c.lat <= 44.23);
    if (grids.Santerno) grids.hw_13040 = grids.Santerno.filter(c => c.lat <= 44.16);
    if (grids.Sillaro) grids.hw_53224 = grids.Sillaro.filter(c => c.lat <= 44.33);
    return grids;
}

function computeBasinRain15mFromStream(startMs, endMs, stByTick15, basinGrids) {
    const rainStartMs = startMs - 36 * 3600 * 1000;
    const rainStartTick = Math.round((rainStartMs / 86400000 + 25569) * 96);
    const endTick = Math.round((endMs / 86400000 + 25569) * 96);
    const len = endTick - rainStartTick + 1;

    const cosMid = Math.cos(44.2 * Math.PI / 180);
    const maxDist2 = 0.45 * 0.45;
    const kMax = 10;
    const series = {};
    const gridKeys = Object.keys(basinGrids);
    for (const k of gridKeys) series[k] = new Array(len).fill(0);

    for (let i = 0; i < len; i++) {
        const tick = rainStartTick + i;
        const pts = stByTick15.get(tick);
        if (!pts || pts.length < 3) continue;
        // Skip IDW completely if every station has 0 mm in this 15-min tick
        let hasPos = false;
        for (let p = 0; p < pts.length; p++) if (pts[p].v > 0) { hasPos = true; break; }
        if (!hasPos) continue;

        for (const k of gridKeys) {
            const cells = basinGrids[k];
            let sumWArea = 0, sumVArea = 0;
            for (let c = 0; c < cells.length; c++) {
                const cell = cells[c];
                const vicini = [];
                let exact = -1;
                for (let p = 0; p < pts.length; p++) {
                    const dLat = cell.lat - pts[p].lat;
                    const dLon = (cell.lon - pts[p].lon) * cosMid;
                    const d2 = dLat * dLat + dLon * dLon;
                    if (d2 < 1e-6) { exact = pts[p].v; break; }
                    if (d2 <= maxDist2) vicini.push({ d2, v: pts[p].v });
                }
                let est = 0;
                if (exact >= 0) {
                    est = exact;
                } else if (vicini.length > 0) {
                    if (vicini.length > kMax) vicini.sort((a, b) => a.d2 - b.d2);
                    const lim = Math.min(vicini.length, kMax);
                    let sw = 0, swv = 0;
                    for (let j = 0; j < lim; j++) {
                        const w = 1 / Math.pow(vicini[j].d2, 1.25);
                        sw += w;
                        swv += w * vicini[j].v;
                    }
                    est = sw > 0 ? swv / sw : 0;
                }
                sumVArea += est * cell.areaW;
                sumWArea += cell.areaW;
            }
            series[k][i] = Math.round((sumWArea > 0 ? sumVArea / sumWArea : 0) * 100);
        }
    }
    return { rainStartTick, len, series };
}

async function extractEventRainStations(ev, pluvNameToId, pluvCoords, basinGrids) {
    const startMs = Date.parse(ev.startIso);
    const endMs = Date.parse(ev.endIso);
    const fetchStartMs = startMs - ANTE_HOURS * 3600 * 1000;
    const nHours = Math.round((endMs - startMs) / 3600000) + 1;
    const totalHours = ANTE_HOURS + nHours;

    // Bounding box 4 bacini + margine IDW (identico a index.html: minLat 43.48..44.95, minLon 10.60..12.60)
    const MIN_LAT = 43.48, MAX_LAT = 44.95, MIN_LON = 10.60, MAX_LON = 12.60;

    const url = `${ARCHIVE_BASE}/${ev.monthFile}`;
    console.log(`\n🌧️  Streaming ${ev.monthFile} per "${ev.label}" (${totalHours}h incl. ${ANTE_HOURS}h antec.)...`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);

    const gunzip = zlib.createGunzip();
    Readable.fromWeb(res.body).pipe(gunzip);
    const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });

    const stations = new Map();
    const stByTick15 = new Map();
    const rainArealStartMs = startMs - 36 * 3600 * 1000;
    let lines = 0;

    for await (const line of rl) {
        lines++;
        if (!line || !line.includes("B13011")) continue;
        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; }
        if (!rec.date || !rec.lat || !rec.lon) continue;

        const lat = rec.lat > 1000 ? rec.lat / 100000 : rec.lat;
        const lon = rec.lon > 1000 ? rec.lon / 100000 : rec.lon;
        if (lat < MIN_LAT || lat > MAX_LAT || lon < MIN_LON || lon > MAX_LON) continue;

        const tsMs = Date.parse(rec.date);
        if (!Number.isFinite(tsMs) || tsMs < fetchStartMs || tsMs > endMs) continue;

        let stName = "";
        let rain15 = null;
        let rain60 = null;

        for (const item of rec.data || []) {
            if (item.vars && item.vars.B01019 && item.vars.B01019.v) {
                stName = String(item.vars.B01019.v).trim();
            }
            if (item.vars && item.vars.B13011 && item.vars.B13011.v !== null && item.vars.B13011.v !== undefined && Array.isArray(item.timerange)) {
                const tr = item.timerange;
                const val = Number(item.vars.B13011.v);
                if (!Number.isFinite(val) || val < 0 || val > 300) continue;
                if (tr[0] === 1 && tr[1] === 0 && tr[2] === 900) rain15 = val;
                else if (tr[0] === 1 && tr[1] === 0 && tr[2] === 3600) rain60 = val;
            }
        }

        if (rain15 === null && rain60 === null) continue;
        if (stName && EXCLUDED_NAMES.has(normName(stName))) continue;

        const stKey = `${Math.round(lat * 10000)}_${Math.round(lon * 10000)}`;
        let stObj = stations.get(stKey);
        if (!stObj) {
            stObj = {
                name: stName || stKey,
                lat: Number(lat.toFixed(5)),
                lon: Number(lon.toFixed(5)),
                h1Sum15: new Float64Array(totalHours),
                h1Cnt15: new Uint8Array(totalHours),
                h1Direct: new Float64Array(totalHours).fill(-1),
                q15: new Int16Array(nHours).fill(-1),
                obsCount: 0
            };
            stations.set(stKey, stObj);
        } else if (stName && stObj.name === stKey) {
            stObj.name = stName;
        }

        const relMs = tsMs - fetchStartMs;
        const minsFromStart = Math.round(relMs / 60000);
        // L'ora hIdx (0..totalHours-1) rappresenta la cumulata dell'ora terminante a fetchStartMs + hIdx*3600s
        if (rain60 !== null && minsFromStart % 60 === 0) {
            const hIdx = Math.round(minsFromStart / 60);
            if (hIdx >= 0 && hIdx < totalHours) {
                stObj.h1Direct[hIdx] = rain60;
                stObj.obsCount++;
            }
        }
        if (rain15 !== null) {
            const hIdx = Math.ceil(minsFromStart / 60);
            if (hIdx >= 0 && hIdx < totalHours) {
                stObj.h1Sum15[hIdx] += rain15;
                stObj.h1Cnt15[hIdx]++;
                stObj.obsCount++;
            }
            // Registra anche il dato 15 min esattamente all'ora intera dell'evento
            if (tsMs >= startMs && minsFromStart % 60 === 0) {
                const evH = Math.round((tsMs - startMs) / 3600000);
                if (evH >= 0 && evH < nHours) {
                    stObj.q15[evH] = Math.round(rain15 * 10);
                }
            }
            // Accumula per serie areale IDW a 15 min sui 4 bacini + 5 testate sull'intera finestra ±48h (+36h antec.)
            if (tsMs >= rainArealStartMs && tsMs <= endMs) {
                const tick15 = Math.round((tsMs / 86400000 + 25569) * 96);
                let arrTick = stByTick15.get(tick15);
                if (!arrTick) { arrTick = []; stByTick15.set(tick15, arrTick); }
                arrTick.push({ lat: stObj.lat, lon: stObj.lon, v: rain15 });
            }
        }
    }

    // Mappa gli ID ufficiali da bacini_pluviometri.json e filtra stazioni con dati sufficienti
    const rainStations = [];
    const usedIds = new Set();
    let synthIdx = 1;

    for (const st of stations.values()) {
        if (st.obsCount < 20) continue;
        const nKey = normName(st.name);
        if (EXCLUDED_NAMES.has(nKey)) continue;

        let id = pluvNameToId[nKey] || null;
        if (!id && pluvCoords && pluvCoords.length > 0) {
            let bestId = null, bestD2 = 0.00015; // ~1.2 km
            for (const pc of pluvCoords) {
                if (usedIds.has(pc.id)) continue;
                const d2 = (pc.lat - st.lat) ** 2 + (pc.lon - st.lon) ** 2;
                if (d2 < bestD2) { bestD2 = d2; bestId = pc.id; }
            }
            if (bestId) id = bestId;
        }
        if (!id || usedIds.has(id)) {
            id = `sim_${ev.id.replace(/-/g, "")}_${synthIdx++}`;
        }
        usedIds.add(id);

        const h1 = new Array(totalHours);
        for (let i = 0; i < totalHours; i++) {
            let v = 0;
            if (st.h1Direct[i] >= 0) v = st.h1Direct[i];
            else if (st.h1Cnt15[i] > 0) v = st.h1Sum15[i];
            h1[i] = Math.round(Math.max(0, v) * 10); // decimi di mm
        }

        const q15 = new Array(nHours);
        for (let i = 0; i < nHours; i++) {
            if (st.q15[i] >= 0) q15[i] = st.q15[i];
            else q15[i] = Math.round(h1[ANTE_HOURS + i] / 4);
        }

        rainStations.push({
            id: String(id),
            name: st.name,
            lat: st.lat,
            lon: st.lon,
            h1,
            q15
        });
    }

    const basinRain15m = computeBasinRain15mFromStream(startMs, endMs, stByTick15, basinGrids);
    console.log(`   ✅ ${lines} righe lette • ${rainStations.length} pluviometri estratti (${nHours}h ±48h dal picco) • ${basinRain15m.len} tick areali 15m per "${ev.label}"`);
    return { startMs, endMs, nHours, rainStations, basinRain15m };
}

function extractEventHydrometers(ev, idroMeta, idroNameToId, parseArpaeXlsx, findXlsxFiles) {
    const folder = path.join(EVENTI_DIR, ev.folderKey);
    const files = findXlsxFiles(folder);
    const startMs = Date.parse(ev.startIso);
    const endMs = Date.parse(ev.endIso);
    const startTick = Math.round((startMs / 86400000 + 25569) * 96);
    const endTick = Math.round((endMs / 86400000 + 25569) * 96);
    const nTicks = endTick - startTick + 1;

    const hydroStations = {};
    for (const f of files) {
        const serByName = parseArpaeXlsx(f);
        for (const [stName, mapPts] of Object.entries(serByName)) {
            const id = idroNameToId[normName(stName)];
            if (!id) continue;
            const arr = new Array(nTicks);
            let validCount = 0;
            for (let i = 0; i < nTicks; i++) {
                const v = mapPts.get(startTick + i);
                if (v !== undefined && Number.isFinite(v)) {
                    arr[i] = Math.round(v * 100); // centimetri (intero compatto)
                    validCount++;
                } else {
                    arr[i] = null;
                }
            }
            if (validCount > 10) {
                hydroStations[id] = {
                    name: idroMeta[id].nome,
                    h15: arr
                };
            }
        }
    }
    console.log(`   🌊 ${Object.keys(hydroStations).length} idrometri storici a 15-min caricati da ${files.length} file .xlsx`);
    return { startTick, nTicks, hydroStations };
}

async function main() {
    const pluvMeta = JSON.parse(fs.readFileSync(PLUV_META_PATH, "utf8"));
    const idroMeta = JSON.parse(fs.readFileSync(IDRO_META_PATH, "utf8"));
    const basinGrids = loadBasinSampleGrids();

    const pluvNameToId = {};
    for (const [id, info] of Object.entries(pluvMeta)) {
        pluvNameToId[normName(info.nome)] = id;
    }
    const idroNameToId = {};
    for (const [id, info] of Object.entries(idroMeta)) {
        idroNameToId[normName(info.nome)] = id;
    }

    const { parseArpaeXlsx, findXlsxFiles } = loadXlsxParser();
    const { hydroMeta, pluvCoords } = await fetchArpaeStationMetadata(pluvMeta, idroMeta);

    const payload = {
        generatedAt: new Date().toISOString(),
        anteHours: ANTE_HOURS,
        hydroMeta,
        events: []
    };

    for (const ev of EVENTS_SPECS) {
        const rainRes = await extractEventRainStations(ev, pluvNameToId, pluvCoords, basinGrids);
        const hydroRes = extractEventHydrometers(ev, idroMeta, idroNameToId, parseArpaeXlsx, findXlsxFiles);

        const peakMs = Date.parse(ev.peakIso);
        const defaultHourIdx = Math.max(0, Math.min(rainRes.nHours - 1, Math.round((peakMs - rainRes.startMs) / 3600000)));

        payload.events.push({
            id: ev.id,
            label: ev.label,
            shortLabel: ev.shortLabel,
            subtitle: ev.subtitle,
            startMs: rainRes.startMs,
            endMs: rainRes.endMs,
            nHours: rainRes.nHours,
            defaultHourIdx,
            startTick: hydroRes.startTick,
            rainStations: rainRes.rainStations,
            hydroStations: hydroRes.hydroStations,
            basinRain15m: rainRes.basinRain15m
        });
    }

    const jsOut = `window.EVENTI_SIMULAZIONE = ${JSON.stringify(payload)};\n`;
    fs.writeFileSync(OUT_JS_PATH, jsOut, "utf8");
    const sizeKb = (fs.statSync(OUT_JS_PATH).size / 1024).toFixed(1);
    console.log(`\n✅ Generato ${OUT_JS_PATH} (${sizeKb} KB) con ${payload.events.length} eventi reali completi!`);
}

main().catch(err => {
    console.error("❌ Errore:", err);
    process.exit(1);
});
