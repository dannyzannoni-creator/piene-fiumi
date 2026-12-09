/**
 * scarica_pioggia_eventi.js
 * ----------------------------------------------------------------------------
 * Scarica in streaming dagli archivi ufficiali OpenData ARPAE-SIMC
 * (https://dati-simc.arpae.it/opendata/osservati/meteo/storico/)
 * le precipitazioni reali a 15 minuti (B13011, timerange [1,0,900]) per tutti
 * gli eventi storici presenti in "Eventi Precedenti/" (inclusi 3 giorni di
 * pioggia antecedente per stimare la saturazione del suolo).
 *
 * Calcola le serie areali IDW a 15 minuti sui 4 bacini ufficiali
 * (Lamone, Senio, Santerno, Sillaro) con gli stessi parametri IDW dell'app
 * (power=2.5, maxDist=0.45°, kMax=10) e salva il risultato in
 * "Eventi Precedenti/pioggia_eventi_storici.json".
 *
 * Utilizzo:
 *   node scarica_pioggia_eventi.js
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const readline = require("readline");
const { Readable } = require("stream");

const ARCHIVE_BASE = "https://dati-simc.arpae.it/opendata/osservati/meteo/storico";
const OUT_PATH = path.join(__dirname, "Eventi Precedenti", "pioggia_eventi_storici.json");
const POLIGONI_PATH = path.join(__dirname, "poligoni_bacini.js");

const EXCLUDED_NAMES = new Set([
    "budrio olmo",
    "massarolo",
    "s antonio arpa",
    "s antonio renana",
    "lavezzola",
    "ponte albergone",
    "coccolia"
]);

const EVENTS_WINDOWS = [
    {
        key: "19 Settembre 2024",
        monthFile: "2024-09.json.gz",
        startIso: "2024-09-14T22:00:00Z",
        endIso: "2024-09-20T00:00:00Z"
    },
    {
        key: "14 Marzo 2025",
        monthFile: "2025-03.json.gz",
        startIso: "2025-03-10T23:00:00Z",
        endIso: "2025-03-16T00:00:00Z"
    },
    {
        key: "25 Dicembre 2025",
        monthFile: "2025-12.json.gz",
        startIso: "2025-12-20T23:00:00Z",
        endIso: "2025-12-27T00:00:00Z"
    },
    {
        key: "12 novembre 2026",
        monthFile: "2026-11.json.gz",
        startIso: "2026-11-08T23:00:00Z",
        endIso: "2026-11-13T07:00:00Z"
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

function loadPolygons() {
    const code = fs.readFileSync(POLIGONI_PATH, "utf8");
    const b = new Function(code + "; return bacini;")();
    return b.features;
}

function inRing(lon, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const xi = ring[i][0], yi = ring[i][1];
        const xj = ring[j][0], yj = ring[j][1];
        if (((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}

function inFeature(lon, lat, feat) {
    const g = feat.geometry;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    for (const poly of polys) {
        if (inRing(lon, lat, poly[0])) {
            let hole = false;
            for (let h = 1; h < poly.length; h++) {
                if (inRing(lon, lat, poly[h])) { hole = true; break; }
            }
            if (!hole) return true;
        }
    }
    return false;
}

function buildBasinSampleGrids(features) {
    // Griglia regolare ~1.5 km dentro ciascuno dei 4 poligoni ufficiali + 5 sottobacini di testata
    const grids = {};
    const stepLat = 0.015;
    const stepLon = 0.020;

    for (const feat of features) {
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
                if (inFeature(lon, lat, feat)) {
                    cells.push({ lat, lon, areaW });
                }
            }
        }
        grids[name] = cells;
    }

    // Sottobacini montani di testata (celle a monte di ciascuna delle 5 stazioni di testa)
    if (grids.Lamone) {
        grids.hw_3037 = grids.Lamone.filter(c => c.lat <= 44.11 && c.lon <= 11.66); // Alto Lamone (Marradi)
        grids.hw_3195 = grids.Lamone.filter(c => c.lat <= 44.17 && c.lon >= 11.67); // Alto Marzeno (Modigliana)
    }
    if (grids.Senio) {
        grids.hw_5563 = grids.Senio.filter(c => c.lat <= 44.23);                    // Alto Senio (Casola Valsenio)
    }
    if (grids.Santerno) {
        grids.hw_13040 = grids.Santerno.filter(c => c.lat <= 44.16);                // Alto Santerno (Firenzuola)
    }
    if (grids.Sillaro) {
        grids.hw_53224 = grids.Sillaro.filter(c => c.lat <= 44.33);                 // Alto Sillaro (Marzocchina)
    }
    return grids;
}

function stimaIDW(lon, lat, pts, cosMid) {
    const maxDist2 = 0.45 * 0.45;
    const kMax = 10;
    const power = 2.5;
    const vicini = [];

    for (let i = 0; i < pts.length; i++) {
        const dLat = lat - pts[i].lat;
        const dLon = (lon - pts[i].lon) * cosMid;
        const d2 = dLat * dLat + dLon * dLon;
        if (d2 < 1e-6) return pts[i].v;
        if (d2 <= maxDist2) vicini.push({ d2, v: pts[i].v });
    }
    if (vicini.length === 0) return 0;
    if (vicini.length > kMax) vicini.sort((a, b) => a.d2 - b.d2);
    const lim = Math.min(vicini.length, kMax);
    let sumW = 0, sumWV = 0;
    for (let j = 0; j < lim; j++) {
        const w = 1 / Math.pow(vicini[j].d2, power / 2);
        sumW += w;
        sumWV += w * vicini[j].v;
    }
    return sumW > 0 ? sumWV / sumW : 0;
}

async function processEventArchive(ev, basinGrids) {
    const url = `${ARCHIVE_BASE}/${ev.monthFile}`;
    const startMs = Date.parse(ev.startIso);
    const endMs = Date.parse(ev.endIso);
    const startTick = Math.round((startMs / 86400000 + 25569) * 96);
    const endTick = Math.round((endMs / 86400000 + 25569) * 96);

    console.log(`\n🌧️  Scaricamento streaming ${ev.monthFile} (${ev.key}: ${ev.startIso} .. ${ev.endIso})...`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} su ${url}`);

    const gunzip = zlib.createGunzip();
    const nodeStream = Readable.fromWeb(res.body);
    nodeStream.pipe(gunzip);

    const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });

    // Mappa stazioni (chiave = "lat_lon") -> { name, lat, lon, vals15: Map(tick -> mm), vals60: Map(tick -> mm) }
    const stations = new Map();
    let totalLines = 0;
    let matchedRecords = 0;

    // Bounding box 4 bacini + margine IDW 0.48°
    const MIN_LAT = 43.48, MAX_LAT = 44.95, MIN_LON = 10.60, MAX_LON = 12.60;

    for await (const line of rl) {
        totalLines++;
        if (!line || !line.includes("B13011")) continue;

        let rec;
        try { rec = JSON.parse(line); } catch (e) { continue; }
        if (!rec.date || !rec.lat || !rec.lon) continue;

        const lat = rec.lat > 1000 ? rec.lat / 100000 : rec.lat;
        const lon = rec.lon > 1000 ? rec.lon / 100000 : rec.lon;
        if (lat < MIN_LAT || lat > MAX_LAT || lon < MIN_LON || lon > MAX_LON) continue;

        const tsMs = Date.parse(rec.date);
        if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs > endMs) continue;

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
            stObj = { name: stName || stKey, lat, lon, vals15: new Map(), vals60: new Map() };
            stations.set(stKey, stObj);
        } else if (stName && stObj.name === stKey) {
            stObj.name = stName;
        }

        const tick = Math.round((tsMs / 86400000 + 25569) * 96);
        if (rain15 !== null) stObj.vals15.set(tick, rain15);
        if (rain60 !== null) stObj.vals60.set(tick, rain60);
        matchedRecords++;
    }

    // Per stazioni che riportano solo orario (vals60) senza vals15, suddivide uniformemente su 4 tick da 15 min
    for (const st of stations.values()) {
        if (st.vals15.size < 10 && st.vals60.size >= 10) {
            for (const [tk, v60] of st.vals60.entries()) {
                const v15 = v60 / 4;
                for (let d = 0; d < 4; d++) {
                    if (!st.vals15.has(tk - d)) st.vals15.set(tk - d, v15);
                }
            }
        }
    }

    const activeStations = [...stations.values()].filter(s => s.vals15.size >= 20);
    console.log(`   ✅ Letti ${totalLines} record • ${matchedRecords} misure B13011 utili • ${activeStations.length} pluviometri attivi nell'area`);

    // Calcola la serie temporale areale IDW a 15 min per ciascuno dei 4 bacini ufficiali
    const cosMid = Math.cos(44.21 * Math.PI / 180);
    const basinAreal15m = {};
    const basinNames = Object.keys(basinGrids);
    basinNames.forEach(b => { basinAreal15m[b] = {}; });

    for (let tk = startTick; tk <= endTick; tk++) {
        const pts = [];
        for (let i = 0; i < activeStations.length; i++) {
            const v = activeStations[i].vals15.get(tk);
            if (v !== undefined) {
                pts.push({ lat: activeStations[i].lat, lon: activeStations[i].lon, v });
            }
        }
        if (pts.length < 5) continue;

        const hasRain = pts.some(p => p.v > 0);
        for (const bName of basinNames) {
            if (!hasRain) {
                basinAreal15m[bName][tk] = 0;
                continue;
            }
            const cells = basinGrids[bName];
            let sumW = 0, sumWV = 0;
            for (let c = 0; c < cells.length; c++) {
                const cell = cells[c];
                const vEst = stimaIDW(cell.lon, cell.lat, pts, cosMid);
                sumW += cell.areaW;
                sumWV += cell.areaW * vEst;
            }
            basinAreal15m[bName][tk] = Number((sumWV / sumW).toFixed(3));
        }
    }

    // Riepilogo cumulate totali evento per bacino
    const summary = {};
    for (const bName of basinNames) {
        const vals = Object.values(basinAreal15m[bName]);
        const tot = vals.reduce((a, b) => a + b, 0);
        const max15 = vals.length > 0 ? Math.max(...vals) : 0;
        summary[bName] = { totalMm: Number(tot.toFixed(1)), max15mMm: Number(max15.toFixed(2)), nTicks: vals.length };
        console.log(`   📊 ${bName.padEnd(10)}: cumulata areale = ${tot.toFixed(1)} mm (picco 15m = ${max15.toFixed(2)} mm su ${vals.length} step)`);
    }

    return {
        key: ev.key,
        monthFile: ev.monthFile,
        startIso: ev.startIso,
        endIso: ev.endIso,
        startTick,
        endTick,
        stationCount: activeStations.length,
        summary,
        basinAreal15m
    };
}

async function main() {
    const features = loadPolygons();
    const basinGrids = buildBasinSampleGrids(features);
    console.log("Griglie IDW pronte:", Object.entries(basinGrids).map(([k, v]) => `${k}=${v.length} celle`).join(", "));

    const result = {
        generatedAt: new Date().toISOString(),
        source: ARCHIVE_BASE,
        events: {}
    };

    for (const ev of EVENTS_WINDOWS) {
        const data = await processEventArchive(ev, basinGrids);
        result.events[ev.key] = data;
    }

    fs.writeFileSync(OUT_PATH, JSON.stringify(result), "utf8");
    const sizeKb = (fs.statSync(OUT_PATH).size / 1024).toFixed(1);
    console.log(`\n✅ Salvato ${OUT_PATH} (${sizeKb} KB)`);
}

main().catch(err => {
    console.error("❌ Errore:", err);
    process.exit(1);
});

