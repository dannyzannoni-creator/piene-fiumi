/**
 * addestra_modello_piene.js (v3.0 — Afflussi-Deflussi Nash + Routing Muskingum)
 * ----------------------------------------------------------------------------
 * Script offline di addestramento del modello idrologico-idraulico di propagazione
 * piene sui bacini di Lamone (+ Marzeno), Senio, Santerno e Sillaro.
 *
 * Usa:
 *   1. Tutti gli idrogrammi reali a 15 minuti in "Eventi Precedenti/<evento>/*.xlsx"
 *   2. Le precipitazioni areali IDW reali a 15 minuti in
 *      "Eventi Precedenti/pioggia_eventi_storici.json" (scaricate da OpenData ARPAE-SIMC
 *      tramite `node scarica_pioggia_eventi.js`)
 *
 * Calibra:
 *   - Modello Afflussi-Deflussi (Nash 2-serbatoi con saturazione del suolo S50)
 *     per le 5 sezioni montane di testa bacino (Marradi, Modigliana, Casola Valsenio,
 *     Firenzuola idro, Marzocchina) sui rispettivi sottobacini di testata
 *   - Modello Muskingum-Potenza Monte -> Valle per tutte le tratte di valle e la
 *     confluenza multi-asta Strada Casale + Rivalta RA -> Faenza
 *   - Apporto laterale da pioggia interbacino sulle tratte dove migliora realmente
 *     la validazione incrociata Leave-One-Event-Out (LOOCV)
 *
 * Utilizzo:
 *   node addestra_modello_piene.js
 *
 * Output:
 *   - modello_piene_er.js   (caricato automaticamente da index.html)
 *   - modello_piene_er.json (versione JSON leggibile)
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const EVENTI_DIR = path.join(__dirname, "Eventi Precedenti");
const RAIN_DATA_PATH = path.join(EVENTI_DIR, "pioggia_eventi_storici.json");
const IDRO_META_PATH = path.join(__dirname, "bacini_idrometri.json");
const OUT_JS_PATH = path.join(__dirname, "modello_piene_er.js");
const OUT_JSON_PATH = path.join(__dirname, "modello_piene_er.json");

// ============================================================================
// 1. PARSER ZIP / XLSX PURE NODE (ZERO DIPENDENZE ESTERNE)
// ============================================================================
function readZipEntries(buffer) {
    const entries = {};
    let eocdOffset = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65558); i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) {
            eocdOffset = i;
            break;
        }
    }
    if (eocdOffset === -1) throw new Error("ZIP non valido (EOCD non trovato)");

    const cdSize = buffer.readUInt32LE(eocdOffset + 12);
    const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

    let pos = cdOffset;
    const cdEnd = cdOffset + cdSize;
    while (pos < cdEnd) {
        if (buffer.readUInt32LE(pos) !== 0x02014b50) break;
        const compMethod = buffer.readUInt16LE(pos + 10);
        const compSize = buffer.readUInt32LE(pos + 20);
        const nameLen = buffer.readUInt16LE(pos + 28);
        const extraLen = buffer.readUInt16LE(pos + 30);
        const commentLen = buffer.readUInt16LE(pos + 32);
        const localHeaderOffset = buffer.readUInt32LE(pos + 42);
        const fileName = buffer.toString("utf8", pos + 46, pos + 46 + nameLen);

        const lNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
        const lExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        const compData = buffer.subarray(dataStart, dataStart + compSize);

        if (compMethod === 0) entries[fileName] = compData;
        else if (compMethod === 8) entries[fileName] = zlib.inflateRawSync(compData);

        pos += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
}

function decodeXmlEntities(str) {
    if (!str) return "";
    return str
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&apos;|&#39;/g, "'")
        .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function parseSharedStrings(xml) {
    const out = [];
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(xml)) !== null) {
        let text = "";
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tm;
        while ((tm = tRe.exec(m[1])) !== null) text += decodeXmlEntities(tm[1]);
        out.push(text);
    }
    return out;
}

function parseSheetRows(xml, sharedStrings) {
    const rows = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null) {
        const rowObj = {};
        const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let cm;
        while ((cm = cellRe.exec(rm[1])) !== null) {
            const attrs = cm[1];
            const body = cm[2] || "";
            const refM = attrs.match(/\br="([A-Z]+)\d+"/);
            if (!refM) continue;
            const col = refM[1];
            const typeM = attrs.match(/\bt="([^"]+)"/);
            const type = typeM ? typeM[1] : "";

            let val = null;
            if (type === "s") {
                const vm = body.match(/<v>([\s\S]*?)<\/v>/);
                if (vm) val = sharedStrings[Number(vm[1])] ?? null;
            } else if (type === "inlineStr") {
                let text = "";
                const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
                let tm;
                while ((tm = tRe.exec(body)) !== null) text += decodeXmlEntities(tm[1]);
                val = text;
            } else {
                const vm = body.match(/<v>([\s\S]*?)<\/v>/);
                if (vm) val = decodeXmlEntities(vm[1]);
            }
            if (val !== null) rowObj[col] = val;
        }
        rows.push(rowObj);
    }
    return rows;
}

function parseArpaeXlsx(filePath) {
    const buf = fs.readFileSync(filePath);
    const entries = readZipEntries(buf);
    const sharedStrings = entries["xl/sharedStrings.xml"]
        ? parseSharedStrings(entries["xl/sharedStrings.xml"].toString("utf8"))
        : [];

    const wbXml = entries["xl/workbook.xml"].toString("utf8");
    const relsXml = entries["xl/_rels/workbook.xml.rels"].toString("utf8");

    const relMap = {};
    const relRe = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"[^>]*\/?>/g;
    let relM;
    while ((relM = relRe.exec(relsXml)) !== null) relMap[relM[1]] = relM[2];

    let dataSheetPath = null;
    const sheetRe = /<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"[^>]*\/?>/g;
    let shM;
    while ((shM = sheetRe.exec(wbXml)) !== null) {
        const sName = decodeXmlEntities(shM[1]);
        let target = (relMap[shM[2]] || "").replace(/^\/+/, "");
        if (!target.startsWith("xl/")) target = "xl/" + target;
        if (sName.toLowerCase().includes("dati") || !dataSheetPath) {
            dataSheetPath = target;
            if (sName.toLowerCase().includes("dati")) break;
        }
    }

    if (!dataSheetPath || !entries[dataSheetPath]) {
        throw new Error(`Foglio dati non trovato in ${filePath}`);
    }

    const rows = parseSheetRows(entries[dataSheetPath].toString("utf8"), sharedStrings);
    const raw = {};
    let curStation = null;

    for (const r of rows) {
        const a = r.A, b = r.B, c = r.C;
        if (a === undefined && b !== undefined && c === undefined) {
            curStation = String(b).trim();
            if (!raw[curStation]) raw[curStation] = new Map();
            continue;
        }
        if (a !== undefined && c !== undefined && curStation) {
            const tNum = Number(a);
            const vNum = Number(c);
            if (Number.isFinite(tNum) && Number.isFinite(vNum)) {
                raw[curStation].set(Math.round(tNum * 96), vNum);
            }
        }
    }

    const series = {};
    for (const [stName, mapPts] of Object.entries(raw)) {
        const ticks = [...mapPts.keys()].sort((x, y) => x - y);
        const resampled = new Map(mapPts);
        for (let i = 0; i < ticks.length - 1; i++) {
            const t0 = ticks[i], t1 = ticks[i + 1];
            const dt = t1 - t0;
            if (dt > 1 && dt <= 3) {
                const v0 = mapPts.get(t0), v1 = mapPts.get(t1);
                for (let k = 1; k < dt; k++) {
                    resampled.set(t0 + k, v0 + (v1 - v0) * (k / dt));
                }
            }
        }
        // Rimozione spike isolati da disturbo sensore (es. Imola -2.38m tra 2.17m e 2.04m, Sarna/Tebano)
        const allTicks = [...resampled.keys()].sort((x, y) => x - y);
        if (allTicks.length >= 5) {
            const cleaned = new Map(resampled);
            for (let i = 0; i < allTicks.length; i++) {
                const tk = allTicks[i];
                const v = resampled.get(tk);
                const nbrs = [];
                for (let d = -2; d <= 2; d++) {
                    if (d === 0) continue;
                    const j = i + d;
                    if (j >= 0 && j < allTicks.length && Math.abs(allTicks[j] - tk) <= 4) {
                        nbrs.push(resampled.get(allTicks[j]));
                    }
                }
                if (nbrs.length >= 2) {
                    nbrs.sort((x, y) => x - y);
                    const med = nbrs[Math.floor(nbrs.length / 2)];
                    if (Math.abs(v - med) > 1.1) {
                        cleaned.set(tk, med);
                    }
                }
            }
            series[stName] = cleaned;
        } else {
            series[stName] = resampled;
        }
    }
    return series;
}

function findXlsxFiles(dir) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name.startsWith("~$")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...findXlsxFiles(full));
        else if (entry.name.toLowerCase().endsWith(".xlsx")) out.push(full);
    }
    return out.sort();
}

// ============================================================================
// 2. STRUMENTI NUMERICI: MUSKINGUM, NASH AFFLUSSI-DEFLUSSI, OLS+RIDGE, LOOCV
// ============================================================================
function normKey(s) {
    return String(s || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function smoothSeriesMuskingum(mapPts, kHours) {
    if (!kHours || kHours <= 0) return mapPts;
    const ticks = [...mapPts.keys()].sort((a, b) => a - b);
    if (ticks.length === 0) return new Map();
    const alpha = 1 - Math.exp(-0.25 / kHours);
    const out = new Map();
    let prevTk = null, prevVal = null;
    for (const tk of ticks) {
        const v = mapPts.get(tk);
        if (prevTk === null || (tk - prevTk) > 2) prevVal = v;
        else prevVal = alpha * v + (1 - alpha) * prevVal;
        out.set(tk, prevVal);
        prevTk = tk;
    }
    return out;
}

/**
 * Modello concettuale afflussi-deflussi Nash a 2 serbatoi lineari in serie
 * con saturazione antecedente del suolo (S50, memoria Tsoil ore) e ritardo puro tauTicks.
 */
function computeNashRunoff(rainMapObj, startTick, endTick, s50, tSoilH, tauTicks, tResH) {
    const decaySoil = Math.exp(-0.25 / Math.max(4, tSoilH));
    const alphaR = 1 - Math.exp(-0.25 / Math.max(0.25, tResH));
    const eff = new Map();
    let S = 0;
    for (let tk = startTick; tk <= endTick; tk++) {
        const p = Number(rainMapObj[tk]) || 0;
        S = S * decaySoil + p;
        const phi = s50 > 0 ? (S / (S + s50)) : 1.0;
        eff.set(tk, phi * p);
    }

    const out = new Map();
    let R1 = 0, R2 = 0;
    for (let tk = startTick; tk <= endTick; tk++) {
        const pe = eff.get(tk - tauTicks) || 0;
        R1 = alphaR * pe + (1 - alphaR) * R1;
        R2 = alphaR * R1 + (1 - alphaR) * R2;
        out.set(tk, R2);
    }
    return out;
}

function fitLinearMulti(X, y, ridge = 1e-4) {
    const n = y.length;
    const m = X[0].length;
    const XtX = Array.from({ length: m }, () => new Array(m).fill(0));
    const Xty = new Array(m).fill(0);

    for (let r = 0; r < n; r++) {
        const row = X[r];
        const yi = y[r];
        for (let i = 0; i < m; i++) {
            Xty[i] += row[i] * yi;
            for (let j = 0; j < m; j++) XtX[i][j] += row[i] * row[j];
        }
    }
    for (let i = 1; i < m; i++) XtX[i][i] += ridge;

    const A = XtX.map((row, i) => [...row, Xty[i]]);
    for (let i = 0; i < m; i++) {
        let piv = i;
        for (let r = i + 1; r < m; r++) {
            if (Math.abs(A[r][i]) > Math.abs(A[piv][i])) piv = r;
        }
        if (piv !== i) [A[i], A[piv]] = [A[piv], A[i]];
        const div = A[i][i];
        if (Math.abs(div) < 1e-12) return null;
        for (let j = i; j <= m; j++) A[i][j] /= div;
        for (let r = 0; r < m; r++) {
            if (r === i) continue;
            const fac = A[r][i];
            for (let j = i; j <= m; j++) A[r][j] -= fac * A[i][j];
        }
    }

    const beta = A.map(row => row[m]);
    let sse = 0, sumY = 0;
    for (let r = 0; r < n; r++) {
        let pred = 0;
        for (let j = 0; j < m; j++) pred += beta[j] * X[r][j];
        const err = y[r] - pred;
        sse += err * err;
        sumY += y[r];
    }
    const meanY = sumY / n;
    let syy = 0;
    for (let r = 0; r < n; r++) syy += (y[r] - meanY) ** 2;

    return { beta, rmse: Math.sqrt(sse / n), r2: syy > 1e-9 ? 1 - sse / syy : 0 };
}

// ============================================================================
// 3. CALIBRAZIONE SEZIONI DI TESTA BACINO (MODELLO AFFLUSSI-DEFLUSSI NASH)
// ============================================================================
function calibrateHeadwaterRainRunoff(stationId, stationName, rainKey, basinName, eventsData, rainData) {
    // Prima stima la costante di esaurimento e il range storico dalle code di piena
    const taus = [];
    let hMin = Infinity, hMax = -Infinity;
    const evList = [];

    for (const ev of eventsData) {
        const d = ev.byId[stationId];
        if (!d || d.size < 20) continue;
        const ticks = [...d.keys()].sort((a, b) => a - b);
        const vals = ticks.map(t => d.get(t));
        const base = Math.min(...vals.slice(0, Math.min(24, vals.length)));
        let pkIdx = 0;
        for (let i = 1; i < vals.length; i++) if (vals[i] > vals[pkIdx]) pkIdx = i;
        const pkVal = vals[pkIdx];
        if (base < hMin) hMin = base;
        if (pkVal > hMax) hMax = pkVal;
        const rise = pkVal - base;
        if (rise >= 0.4) {
            const halfLevel = base + rise * 0.5;
            for (let i = pkIdx + 1; i < vals.length; i++) {
                if (vals[i] <= halfLevel) {
                    const dtH = (ticks[i] - ticks[pkIdx]) * 0.25;
                    if (dtH >= 0.5 && dtH <= 36) taus.push(dtH / Math.LN2);
                    break;
                }
            }
        }
        const rd = rainData?.events?.[ev.evKey];
        if (rd && rd.basinAreal15m && rd.basinAreal15m[rainKey]) {
            evList.push({ label: ev.label, evKey: ev.evKey, dv: d, rd });
        }
    }

    const recessionTauH = taus.length > 0
        ? Math.max(2.5, Math.min(18, Number((taus.reduce((a, b) => a + b, 0) / taus.length).toFixed(2))))
        : 6.5;

    const baseResult = {
        stationId,
        stationName,
        basinName,
        rainKey,
        recessionTauH,
        hMinObs: Number.isFinite(hMin) ? Number(hMin.toFixed(2)) : null,
        hMaxObs: Number.isFinite(hMax) ? Number(hMax.toFixed(2)) : null,
        nEvents: evList.length,
        rainRunoff: null
    };

    if (evList.length === 0) return baseResult;

    let best = null;
    for (const tSoilH of [24, 48]) {
        for (const s50 of [20, 45, 80, 130]) {
            for (const tauH of [0, 0.5, 1.0, 1.5, 2.5]) {
                const tauTicks = Math.round(tauH * 4);
                for (const tResH of [0.75, 1.5, 2.5, 4.0, 6.5]) {
                    const rMaps = evList.map(ev =>
                        computeNashRunoff(ev.rd.basinAreal15m[rainKey], ev.rd.startTick, ev.rd.endTick, s50, tSoilH, tauTicks, tResH)
                    );
                    const rawR = [], ys = [];
                    evList.forEach((ev, idx) => {
                        for (const [tk, vy] of ev.dv.entries()) {
                            const rv = rMaps[idx].get(tk);
                            if (rv !== undefined) { rawR.push(rv); ys.push(vy); }
                        }
                    });
                    if (ys.length < 30) continue;

                    for (const gamma of [0.75, 1.0, 1.25]) {
                        const X = rawR.map(r => [1.0, Math.pow(Math.max(0, r), gamma)]);
                        const fit = fitLinearMulti(X, ys, 1e-6);
                        if (!fit || fit.beta[1] <= 0.05) continue;
                        const score = fit.rmse * (1 + 0.03 * Math.abs(gamma - 1.0));
                        if (!best || score < best.score) {
                            best = {
                                score,
                                rmse: fit.rmse,
                                r2: fit.r2,
                                intercept: fit.beta[0],
                                coef: fit.beta[1],
                                s50,
                                tSoilH,
                                tauH,
                                tResH,
                                gamma,
                                nPoints: ys.length,
                                rMaps
                            };
                        }
                    }
                }
            }
        }
    }

    if (!best) return baseResult;

    // Peak MAE & LOOCV
    const pkErrs = [];
    evList.forEach((ev, idx) => {
        let obsMax = -Infinity, predMax = -Infinity;
        for (const [tk, vy] of ev.dv.entries()) {
            const rv = best.rMaps[idx].get(tk);
            if (rv === undefined) continue;
            const pr = best.intercept + best.coef * Math.pow(Math.max(0, rv), best.gamma);
            if (vy > obsMax) obsMax = vy;
            if (pr > predMax) predMax = pr;
        }
        if (obsMax > -Infinity) pkErrs.push(Math.abs(predMax - obsMax));
    });
    const peakMae = pkErrs.length > 0 ? Number((pkErrs.reduce((a, b) => a + b, 0) / pkErrs.length).toFixed(3)) : null;

    let loocvRmse = null;
    if (evList.length >= 2) {
        let sq = 0, n = 0;
        for (let hold = 0; hold < evList.length; hold++) {
            const tx = [], ty = [];
            evList.forEach((ev, idx) => {
                if (idx === hold) return;
                for (const [tk, vy] of ev.dv.entries()) {
                    const rv = best.rMaps[idx].get(tk);
                    if (rv !== undefined) { tx.push([1.0, Math.pow(Math.max(0, rv), best.gamma)]); ty.push(vy); }
                }
            });
            const lf = fitLinearMulti(tx, ty, 1e-6);
            if (!lf || lf.beta[1] <= 0) continue;
            for (const [tk, vy] of evList[hold].dv.entries()) {
                const rv = best.rMaps[hold].get(tk);
                if (rv !== undefined) {
                    const pr = lf.beta[0] + lf.beta[1] * Math.pow(Math.max(0, rv), best.gamma);
                    sq += (vy - pr) ** 2;
                    n++;
                }
            }
        }
        if (n > 0) loocvRmse = Number(Math.sqrt(sq / n).toFixed(3));
    }

    baseResult.rainRunoff = {
        rainKey,
        s50: best.s50,
        tSoilH: best.tSoilH,
        tauHours: Number(best.tauH.toFixed(2)),
        tResH: Number(best.tResH.toFixed(2)),
        gamma: Number(best.gamma.toFixed(2)),
        intercept: Number(best.intercept.toFixed(4)),
        coef: Number(best.coef.toFixed(4)),
        r2: Number(best.r2.toFixed(4)),
        rmse: Number(best.rmse.toFixed(3)),
        loocvRmse,
        peakMae,
        nEvents: evList.length,
        nPoints: best.nPoints
    };
    return baseResult;
}

// ============================================================================
// 4. CALIBRAZIONE TRATTE MONTE -> VALLE (MUSKINGUM + APPORTO LATERALE PIOGGIA)
// ============================================================================
function fitSingleInputNode(targetId, targetName, parentId, parentName, eventsData, lagRangeTicks, basinName = null, rainData = null) {
    const evPairs = [];
    for (const ev of eventsData) {
        const du = ev.byId[parentId];
        const dv = ev.byId[targetId];
        if (du && dv && du.size > 20 && dv.size > 20) {
            evPairs.push({ label: ev.label, evKey: ev.evKey, du, dv });
        }
    }
    if (evPairs.length === 0) return null;

    let uMin = Infinity, vMin = Infinity, vMax = -Infinity;
    for (const p of evPairs) {
        for (const v of p.du.values()) if (v < uMin) uMin = v;
        for (const v of p.dv.values()) { if (v < vMin) vMin = v; if (v > vMax) vMax = v; }
    }
    const hRef = Number((uMin - 0.05).toFixed(3));

    const kCandidates = [0.0, 0.5, 1.0, 1.5, 2.5];
    const gammaCandidates = [0.55, 0.65, 0.75, 0.85, 0.95, 1.00, 1.10];
    const [lagMin, lagMax] = lagRangeTicks;

    const evalPeakMae1D = (pairs, lagTicks, gamma, intercept, coef) => {
        let sumE = 0, cntE = 0;
        for (const p of pairs) {
            let obsM = -Infinity, predM = -Infinity;
            for (const [tk, vy] of p.dv.entries()) {
                const ux = p.du.get(tk - lagTicks);
                if (ux === undefined) continue;
                const pr = intercept + coef * Math.pow(Math.max(0, ux - hRef), gamma);
                if (vy > obsM) obsM = vy;
                if (pr > predM) predM = pr;
            }
            if (obsM > -Infinity && predM > -Infinity) { sumE += Math.abs(predM - obsM); cntE++; }
        }
        return cntE > 0 ? sumE / cntE : 0;
    };

    let best = null;
    for (const kH of kCandidates) {
        const smPairs = evPairs.map(p => ({ ...p, du: smoothSeriesMuskingum(p.du, kH) }));
        for (let lag = lagMin; lag <= lagMax; lag++) {
            const rawX = [], ys = [];
            for (const p of smPairs) {
                for (const [tk, vy] of p.dv.entries()) {
                    const ux = p.du.get(tk - lag);
                    if (ux !== undefined) { rawX.push(ux); ys.push(vy); }
                }
            }
            if (ys.length < 25) continue;

            for (const gamma of gammaCandidates) {
                const X = rawX.map(ux => [1.0, Math.pow(Math.max(0, ux - hRef), gamma)]);
                const fit = fitLinearMulti(X, ys, 1e-4);
                if (!fit || fit.beta[1] <= 0.05) continue;
                const pkMae = evalPeakMae1D(smPairs, lag, gamma, fit.beta[0], fit.beta[1]);
                const score = (0.72 * fit.rmse + 0.28 * pkMae) * (1 + 0.02 * Math.abs(gamma - 1.0));
                if (!best || score < best.score) {
                    best = { score, rmse: fit.rmse, pkMae, r2: fit.r2, intercept: fit.beta[0], coef: fit.beta[1], lagTicks: lag, kHours: kH, gamma, nPoints: ys.length };
                }
            }
        }
    }
    if (!best) return null;

    const smPairs = evPairs.map(p => ({ ...p, du: smoothSeriesMuskingum(p.du, best.kHours) }));

    // LOOCV solo idrometro
    const evalLoocv1D = (pairs, lagTicks, gamma) => {
        if (pairs.length < 2) return null;
        let sq = 0, n = 0;
        for (let hold = 0; hold < pairs.length; hold++) {
            const tx = [], ty = [];
            for (let j = 0; j < pairs.length; j++) {
                if (j === hold) continue;
                for (const [tk, vy] of pairs[j].dv.entries()) {
                    const ux = pairs[j].du.get(tk - lagTicks);
                    if (ux !== undefined) { tx.push([1.0, Math.pow(Math.max(0, ux - hRef), gamma)]); ty.push(vy); }
                }
            }
            const lf = fitLinearMulti(tx, ty, 1e-4);
            if (!lf || lf.beta[1] <= 0) continue;
            for (const [tk, vy] of pairs[hold].dv.entries()) {
                const ux = pairs[hold].du.get(tk - lagTicks);
                if (ux !== undefined) {
                    const pr = lf.beta[0] + lf.beta[1] * Math.pow(Math.max(0, ux - hRef), gamma);
                    sq += (vy - pr) ** 2; n++;
                }
            }
        }
        return n > 0 ? Number(Math.sqrt(sq / n).toFixed(3)) : null;
    };

    let baseLoocv = evalLoocv1D(smPairs, best.lagTicks, best.gamma);
    let lateralRain = null;
    let finalIntercept = best.intercept;
    let finalCoef = best.coef;
    let finalKnee = 0;
    let finalBend = 0;
    let finalRmse = best.rmse;
    let finalR2 = best.r2;
    let finalLoocv = baseLoocv;
    let finalRMaps = null;
    let finalSmPairs = smPairs;
    let finalLagTicks = best.lagTicks;
    let finalKHours = best.kHours;
    let finalGamma = best.gamma;

    // Prova curva di sezione composta (alveo inciso + golena arginata):
    // h = intercept + coef * eff - bend * max(0, eff - knee), strettamente monotona (coef - bend >= 0.08 * coef).
    // Accettata SOLO se migliora LOOCV e RMSE/picco rispetto alla singola legge di potenza!
    let uMax = -Infinity;
    for (const p of evPairs) for (const v of p.du.values()) if (v > uMax) uMax = v;
    const uSpan = uMax - hRef;
    if (uSpan > 0.8 && evPairs.length >= 2) {
        let bestGolena = null;
        for (const kH of [0.5, 1.5, 2.5, 3.5]) {
            const gPairs = evPairs.map(p => ({ ...p, du: smoothSeriesMuskingum(p.du, kH) }));
            for (let lag = lagMin; lag <= lagMax; lag++) {
                const rawX = [], ys = [];
                for (const p of gPairs) {
                    for (const [tk, vy] of p.dv.entries()) {
                        const ux = p.du.get(tk - lag);
                        if (ux !== undefined) { rawX.push(ux); ys.push(vy); }
                    }
                }
                if (ys.length < 30) continue;
                for (const kFrac of [0.45, 0.55, 0.65, 0.75, 0.85]) {
                    const knee = Number((uSpan * kFrac).toFixed(3));
                    const X = rawX.map(ux => {
                        const e = Math.max(0, ux - hRef);
                        return [1.0, e, -Math.max(0, e - knee)];
                    });
                    const fit = fitLinearMulti(X, ys, 1e-3);
                    if (!fit || fit.beta[1] <= 0.10 || fit.beta[2] <= 0.05 || (fit.beta[1] - fit.beta[2]) < 0.08 * fit.beta[1]) continue;
                    let pkSum = 0, pkCnt = 0;
                    for (const p of gPairs) {
                        let om = -Infinity, pm = -Infinity;
                        for (const [tk, vy] of p.dv.entries()) {
                            const ux = p.du.get(tk - lag);
                            if (ux === undefined) continue;
                            const e = Math.max(0, ux - hRef);
                            const pr = fit.beta[0] + fit.beta[1] * e - fit.beta[2] * Math.max(0, e - knee);
                            if (vy > om) om = vy;
                            if (pr > pm) pm = pr;
                        }
                        if (om > -Infinity && pm > -Infinity) { pkSum += Math.abs(pm - om); pkCnt++; }
                    }
                    const pkMae = pkCnt > 0 ? pkSum / pkCnt : 0;
                    const score = 0.65 * fit.rmse + 0.35 * pkMae;
                    if (!bestGolena || score < bestGolena.score) {
                        bestGolena = { score, kH, lag, knee, rmse: fit.rmse, r2: fit.r2, pkMae, beta: fit.beta, gPairs, nPoints: ys.length };
                    }
                }
            }
        }
        if (bestGolena && bestGolena.rmse < best.rmse * 0.985 && bestGolena.pkMae <= best.pkMae * 0.95 + 0.02) {
            let sq = 0, n = 0;
            for (let hold = 0; hold < bestGolena.gPairs.length; hold++) {
                const tx = [], ty = [];
                for (let j = 0; j < bestGolena.gPairs.length; j++) {
                    if (j === hold) continue;
                    for (const [tk, vy] of bestGolena.gPairs[j].dv.entries()) {
                        const ux = bestGolena.gPairs[j].du.get(tk - bestGolena.lag);
                        if (ux !== undefined) {
                            const e = Math.max(0, ux - hRef);
                            tx.push([1.0, e, -Math.max(0, e - bestGolena.knee)]);
                            ty.push(vy);
                        }
                    }
                }
                const lf = fitLinearMulti(tx, ty, 1e-3);
                if (!lf || lf.beta[1] <= 0 || (lf.beta[1] - Math.max(0, lf.beta[2])) <= 0) continue;
                for (const [tk, vy] of bestGolena.gPairs[hold].dv.entries()) {
                    const ux = bestGolena.gPairs[hold].du.get(tk - bestGolena.lag);
                    if (ux !== undefined) {
                        const e = Math.max(0, ux - hRef);
                        const pr = lf.beta[0] + lf.beta[1] * e - Math.max(0, lf.beta[2]) * Math.max(0, e - bestGolena.knee);
                        sq += (vy - pr) ** 2; n++;
                    }
                }
            }
            const gLoocv = n > 0 ? Number(Math.sqrt(sq / n).toFixed(3)) : null;
            if (gLoocv !== null && baseLoocv !== null && gLoocv < baseLoocv * 0.99) {
                finalIntercept = bestGolena.beta[0];
                finalCoef = bestGolena.beta[1];
                finalKnee = bestGolena.knee;
                finalBend = bestGolena.beta[2];
                finalRmse = bestGolena.rmse;
                finalR2 = bestGolena.r2;
                finalLoocv = gLoocv;
                finalSmPairs = bestGolena.gPairs;
                finalLagTicks = bestGolena.lag;
                finalKHours = bestGolena.kH;
                finalGamma = 1.0;
                baseLoocv = gLoocv;
                best.pkMae = bestGolena.pkMae;
                best.rmse = bestGolena.rmse;
                best.nPoints = bestGolena.nPoints;
            }
        }
    }

    // Prova ad aggiungere apporto laterale da pioggia interbacino (accettato SOLO se migliora davvero RMSE e LOOCV!)
    const canTestRain = finalKnee === 0 && basinName && rainData && finalSmPairs.every(p => rainData.events?.[p.evKey]?.basinAreal15m?.[basinName]);
    if (canTestRain && best.r2 < 0.985) {
        let bestHybrid = null;
        for (const s50 of [25, 60, 100]) {
            for (const tauH of [0.5, 1.5, 3.0]) {
                const tauTicks = Math.round(tauH * 4);
                for (const tResH of [1.5, 3.0, 5.0]) {
                    const rMaps = smPairs.map(p => {
                        const rd = rainData.events[p.evKey];
                        return computeNashRunoff(rd.basinAreal15m[basinName], rd.startTick, rd.endTick, s50, 48, tauTicks, tResH);
                    });
                    const X = [], ys = [];
                    smPairs.forEach((p, idx) => {
                        for (const [tk, vy] of p.dv.entries()) {
                            const ux = p.du.get(tk - best.lagTicks);
                            const rv = rMaps[idx].get(tk);
                            if (ux !== undefined && rv !== undefined) {
                                X.push([1.0, Math.pow(Math.max(0, ux - hRef), best.gamma), rv]);
                                ys.push(vy);
                            }
                        }
                    });
                    if (ys.length < 30) continue;
                    const fit = fitLinearMulti(X, ys, 1e-4);
                    if (!fit || fit.beta[1] <= 0.10 || fit.beta[2] <= 0.05) continue;
                    if (!bestHybrid || fit.rmse < bestHybrid.rmse) {
                        bestHybrid = { rmse: fit.rmse, r2: fit.r2, beta: fit.beta, s50, tauH, tResH, rMaps };
                    }
                }
            }
        }

        if (bestHybrid && bestHybrid.rmse < best.rmse * 0.96) {
            let hybLoocv = null;
            if (smPairs.length >= 2) {
                let sq = 0, n = 0;
                for (let hold = 0; hold < smPairs.length; hold++) {
                    const tx = [], ty = [];
                    smPairs.forEach((p, idx) => {
                        if (idx === hold) return;
                        for (const [tk, vy] of p.dv.entries()) {
                            const ux = p.du.get(tk - best.lagTicks);
                            const rv = bestHybrid.rMaps[idx].get(tk);
                            if (ux !== undefined && rv !== undefined) {
                                tx.push([1.0, Math.pow(Math.max(0, ux - hRef), best.gamma), rv]);
                                ty.push(vy);
                            }
                        }
                    });
                    const lf = fitLinearMulti(tx, ty, 1e-4);
                    if (!lf || lf.beta[1] <= 0 || lf.beta[2] < 0) continue;
                    for (const [tk, vy] of smPairs[hold].dv.entries()) {
                        const ux = smPairs[hold].du.get(tk - best.lagTicks);
                        const rv = bestHybrid.rMaps[hold].get(tk);
                        if (ux !== undefined && rv !== undefined) {
                            const pr = lf.beta[0] + lf.beta[1] * Math.pow(Math.max(0, ux - hRef), best.gamma) + lf.beta[2] * rv;
                            sq += (vy - pr) ** 2; n++;
                        }
                    }
                }
                if (n > 0) hybLoocv = Number(Math.sqrt(sq / n).toFixed(3));
            }

            // Calcola errore colmo della versione ibrida per evitare che lateralRain peggiori i picchi!
            let hybPkSum = 0, hybPkCnt = 0;
            smPairs.forEach((p, idx) => {
                let obsM = -Infinity, predM = -Infinity;
                for (const [tk, vy] of p.dv.entries()) {
                    const ux = p.du.get(tk - best.lagTicks);
                    if (ux === undefined) continue;
                    const rv = bestHybrid.rMaps[idx].get(tk) || 0;
                    const pr = bestHybrid.beta[0] + bestHybrid.beta[1] * Math.pow(Math.max(0, ux - hRef), best.gamma) + bestHybrid.beta[2] * rv;
                    if (vy > obsM) obsM = vy;
                    if (pr > predM) predM = pr;
                }
                if (obsM > -Infinity && predM > -Infinity) { hybPkSum += Math.abs(predM - obsM); hybPkCnt++; }
            });
            const hybPeakMae = hybPkCnt > 0 ? hybPkSum / hybPkCnt : Infinity;

            // Criterio rigoroso anti-overfitting: accetta solo se migliora LOOCV E non peggiora l'errore al colmo
            const loocvOk = (baseLoocv !== null && hybLoocv !== null)
                ? (hybLoocv < baseLoocv * 0.98)
                : (bestHybrid.rmse < best.rmse * 0.92);
            const peakOk = hybPeakMae <= best.pkMae + 0.08;

            if (loocvOk && peakOk) {
                finalIntercept = bestHybrid.beta[0];
                finalCoef = bestHybrid.beta[1];
                finalRmse = bestHybrid.rmse;
                finalR2 = bestHybrid.r2;
                finalLoocv = hybLoocv;
                finalRMaps = bestHybrid.rMaps;
                lateralRain = {
                    rainKey: basinName,
                    s50: bestHybrid.s50,
                    tSoilH: 48,
                    tauHours: Number(bestHybrid.tauH.toFixed(2)),
                    tResH: Number(bestHybrid.tResH.toFixed(2)),
                    coef: Number(bestHybrid.beta[2].toFixed(4))
                };
            }
        }
    }

    // Calcola diagnostiche colmo
    const peakErrs = [];
    const eventDiagnostics = [];
    finalSmPairs.forEach((p, idx) => {
        let obsMaxV = -Infinity, obsMaxTk = 0, predMaxV = -Infinity, predMaxTk = 0;
        for (const [tk, vy] of p.dv.entries()) {
            const ux = p.du.get(tk - finalLagTicks);
            if (ux === undefined) continue;
            const eff = Math.max(0, ux - hRef);
            let pred = finalIntercept + finalCoef * (finalGamma === 1.0 ? eff : Math.pow(eff, finalGamma));
            if (finalKnee > 0 && finalBend > 0 && eff > finalKnee) {
                pred -= finalBend * (eff - finalKnee);
            }
            if (lateralRain && finalRMaps) {
                const rv = finalRMaps[idx].get(tk);
                if (rv === undefined) continue;
                pred += lateralRain.coef * rv;
            }
            if (vy > obsMaxV) { obsMaxV = vy; obsMaxTk = tk; }
            if (pred > predMaxV) { predMaxV = pred; predMaxTk = tk; }
        }
        if (obsMaxV > -Infinity && predMaxV > -Infinity) {
            peakErrs.push(Math.abs(predMaxV - obsMaxV));
            eventDiagnostics.push({
                event: p.label,
                obsPeak: Number(obsMaxV.toFixed(2)),
                predPeak: Number(predMaxV.toFixed(2)),
                peakErr: Number((predMaxV - obsMaxV).toFixed(2)),
                dtPeakPredH: Number(((predMaxTk - obsMaxTk) * 0.25).toFixed(2))
            });
        }
    });

    const lagHours = finalLagTicks * 0.25;
    const tauEffectiveHours = Number((lagHours + 0.7 * finalKHours).toFixed(2));
    const parentSpec = {
        id: parentId,
        name: parentName,
        lagHours: Number(lagHours.toFixed(2)),
        kHours: Number(finalKHours.toFixed(2)),
        gamma: Number(finalGamma.toFixed(2)),
        hRef,
        coef: Number(finalCoef.toFixed(4))
    };
    if (finalKnee > 0 && finalBend > 0) {
        parentSpec.knee = Number(finalKnee.toFixed(3));
        parentSpec.bend = Number(finalBend.toFixed(4));
    }

    return {
        targetId,
        targetName,
        mode: lateralRain ? "hybrid_muskingum_rain" : (finalKnee > 0 ? "compound_golena_muskingum" : "single_muskingum_power"),
        parents: [parentSpec],
        lateralRain,
        intercept: Number(finalIntercept.toFixed(4)),
        tauEffectiveHours,
        rmse: Number(finalRmse.toFixed(3)),
        loocvRmse: finalLoocv,
        r2: Number(finalR2.toFixed(4)),
        peakMae: peakErrs.length > 0 ? Number((peakErrs.reduce((a, b) => a + b, 0) / peakErrs.length).toFixed(3)) : null,
        nEvents: evPairs.length,
        nPoints: best.nPoints,
        hMinObs: Number(vMin.toFixed(2)),
        hMaxObs: Number(vMax.toFixed(2)),
        events: evPairs.map(p => p.label),
        diagnostics: eventDiagnostics
    };
}

function fitConfluence2InputNode(targetId, targetName, p1, p2, eventsData) {
    const evTrips = [];
    for (const ev of eventsData) {
        const d1 = ev.byId[p1.id];
        const d2 = ev.byId[p2.id];
        const dv = ev.byId[targetId];
        if (d1 && d2 && dv && d1.size > 20 && d2.size > 20 && dv.size > 20) {
            evTrips.push({ label: ev.label, d1, d2, dv });
        }
    }
    if (evTrips.length === 0) return null;

    let u1Min = Infinity, u2Min = Infinity, vMin = Infinity, vMax = -Infinity;
    for (const t of evTrips) {
        for (const v of t.d1.values()) if (v < u1Min) u1Min = v;
        for (const v of t.d2.values()) if (v < u2Min) u2Min = v;
        for (const v of t.dv.values()) { if (v < vMin) vMin = v; if (v > vMax) vMax = v; }
    }
    const hRef1 = Number((u1Min - 0.05).toFixed(3));
    const hRef2 = Number((u2Min - 0.05).toFixed(3));

    const kCandidates = [0.0, 0.5, 1.0, 1.5];
    let best = null;
    for (const k1 of kCandidates) {
        for (const k2 of kCandidates) {
            const sm = evTrips.map(t => ({ label: t.label, d1: smoothSeriesMuskingum(t.d1, k1), d2: smoothSeriesMuskingum(t.d2, k2), dv: t.dv }));
            for (let l1 = p1.lagRange[0]; l1 <= p1.lagRange[1]; l1++) {
                for (let l2 = p2.lagRange[0]; l2 <= p2.lagRange[1]; l2++) {
                    const X = [], ys = [];
                    for (const t of sm) {
                        for (const [tk, vy] of t.dv.entries()) {
                            const u1 = t.d1.get(tk - l1), u2 = t.d2.get(tk - l2);
                            if (u1 !== undefined && u2 !== undefined) {
                                X.push([1.0, Math.max(0, u1 - hRef1), Math.max(0, u2 - hRef2)]);
                                ys.push(vy);
                            }
                        }
                    }
                    if (ys.length < 60) continue;
                    const fit = fitLinearMulti(X, ys, 1e-3);
                    if (!fit || fit.beta[1] < 0.15 || fit.beta[2] < 0.15) continue;
                    if (!best || fit.rmse < best.rmse) {
                        best = { rmse: fit.rmse, r2: fit.r2, intercept: fit.beta[0], c1: fit.beta[1], c2: fit.beta[2], l1, l2, k1, k2, nPoints: ys.length };
                    }
                }
            }
        }
    }
    if (!best) return null;

    const sm = evTrips.map(t => ({ label: t.label, d1: smoothSeriesMuskingum(t.d1, best.k1), d2: smoothSeriesMuskingum(t.d2, best.k2), dv: t.dv }));
    const peakErrs = [];
    const eventDiagnostics = [];
    for (const t of sm) {
        let obsMaxV = -Infinity, obsMaxTk = 0, predMaxV = -Infinity, predMaxTk = 0;
        for (const [tk, vy] of t.dv.entries()) {
            const u1 = t.d1.get(tk - best.l1), u2 = t.d2.get(tk - best.l2);
            if (u1 === undefined || u2 === undefined) continue;
            const pred = best.intercept + best.c1 * Math.max(0, u1 - hRef1) + best.c2 * Math.max(0, u2 - hRef2);
            if (vy > obsMaxV) { obsMaxV = vy; obsMaxTk = tk; }
            if (pred > predMaxV) { predMaxV = pred; predMaxTk = tk; }
        }
        if (obsMaxV > -Infinity && predMaxV > -Infinity) {
            peakErrs.push(Math.abs(predMaxV - obsMaxV));
            eventDiagnostics.push({
                event: t.label,
                obsPeak: Number(obsMaxV.toFixed(2)),
                predPeak: Number(predMaxV.toFixed(2)),
                peakErr: Number((predMaxV - obsMaxV).toFixed(2)),
                dtPeakPredH: Number(((predMaxTk - obsMaxTk) * 0.25).toFixed(2))
            });
        }
    }

    let loocvRmse = null;
    if (sm.length >= 2) {
        let sq = 0, n = 0;
        for (let hold = 0; hold < sm.length; hold++) {
            const tx = [], ty = [];
            for (let j = 0; j < sm.length; j++) {
                if (j === hold) continue;
                for (const [tk, vy] of sm[j].dv.entries()) {
                    const u1 = sm[j].d1.get(tk - best.l1), u2 = sm[j].d2.get(tk - best.l2);
                    if (u1 !== undefined && u2 !== undefined) {
                        tx.push([1.0, Math.max(0, u1 - hRef1), Math.max(0, u2 - hRef2)]);
                        ty.push(vy);
                    }
                }
            }
            const lf = fitLinearMulti(tx, ty, 1e-3);
            if (!lf || lf.beta[1] <= 0 || lf.beta[2] <= 0) continue;
            for (const [tk, vy] of sm[hold].dv.entries()) {
                const u1 = sm[hold].d1.get(tk - best.l1), u2 = sm[hold].d2.get(tk - best.l2);
                if (u1 !== undefined && u2 !== undefined) {
                    const pr = lf.beta[0] + lf.beta[1] * Math.max(0, u1 - hRef1) + lf.beta[2] * Math.max(0, u2 - hRef2);
                    sq += (vy - pr) ** 2; n++;
                }
            }
        }
        if (n > 0) loocvRmse = Number(Math.sqrt(sq / n).toFixed(3));
    }

    const lag1H = best.l1 * 0.25, lag2H = best.l2 * 0.25;
    return {
        targetId,
        targetName,
        mode: "confluence_muskingum",
        parents: [
            { id: p1.id, name: p1.name, lagHours: Number(lag1H.toFixed(2)), kHours: Number(best.k1.toFixed(2)), gamma: 1.0, hRef: hRef1, coef: Number(best.c1.toFixed(4)) },
            { id: p2.id, name: p2.name, lagHours: Number(lag2H.toFixed(2)), kHours: Number(best.k2.toFixed(2)), gamma: 1.0, hRef: hRef2, coef: Number(best.c2.toFixed(4)) }
        ],
        lateralRain: null,
        intercept: Number(best.intercept.toFixed(4)),
        tauEffectiveHours: Number(Math.min(lag1H + 0.7 * best.k1, lag2H + 0.7 * best.k2).toFixed(2)),
        rmse: Number(best.rmse.toFixed(3)),
        loocvRmse,
        r2: Number(best.r2.toFixed(4)),
        peakMae: peakErrs.length > 0 ? Number((peakErrs.reduce((a, b) => a + b, 0) / peakErrs.length).toFixed(3)) : null,
        nEvents: evTrips.length,
        nPoints: best.nPoints,
        hMinObs: Number(vMin.toFixed(2)),
        hMaxObs: Number(vMax.toFixed(2)),
        events: evTrips.map(t => t.label),
        diagnostics: eventDiagnostics
    };
}

// ============================================================================
// 5. PIPELINE PRINCIPALE DI ADDESTRAMENTO
// ============================================================================
function main() {
    const idroMeta = JSON.parse(fs.readFileSync(IDRO_META_PATH, "utf8"));
    const nameToId = {};
    for (const [id, info] of Object.entries(idroMeta)) nameToId[normKey(info.nome)] = id;

    const rainData = fs.existsSync(RAIN_DATA_PATH)
        ? JSON.parse(fs.readFileSync(RAIN_DATA_PATH, "utf8"))
        : null;

    if (rainData) {
        console.log(`🌧️  Caricate precipitazioni storiche 15-min ARPAE-SIMC (${Object.keys(rainData.events).length} eventi)`);
    } else {
        console.warn("⚠️  pioggia_eventi_storici.json non trovato: eseguire prima `node scarica_pioggia_eventi.js` per calibrare anche afflussi-deflussi.");
    }

    const files = findXlsxFiles(EVENTI_DIR);
    if (files.length === 0) {
        console.error("❌ Nessun file .xlsx trovato in", EVENTI_DIR);
        process.exit(1);
    }

    console.log(`📂 Trovati ${files.length} file idrometrici storici in "Eventi Precedenti/":`);
    const eventsData = [];
    for (const f of files) {
        const rel = path.relative(EVENTI_DIR, f);
        const evKey = rel.split(path.sep)[0];
        const seriesByName = parseArpaeXlsx(f);
        const byId = {};
        let mappedCount = 0;
        for (const [stName, mapPts] of Object.entries(seriesByName)) {
            const id = nameToId[normKey(stName)];
            if (id) { byId[id] = mapPts; mappedCount++; }
        }
        console.log(`   • ${rel} -> ${mappedCount} idrometri caricati`);
        eventsData.push({ label: rel, evKey, byId });
    }

    const nameOf = (id) => idroMeta[id]?.nome || id;

    const topologicalOrder = [
        // Lamone + Marzeno
        "3037", "3217", "3214", "3195", "3176", "3189", "3204", "3200", "53462", "3194",
        // Senio
        "5563", "3057", "3105", "53229", "3135", "3136", "3137",
        // Santerno
        "13040", "5439", "3103", "3143", "3140", "3133", "3134",
        // Sillaro
        "53224", "3102", "3156", "3131", "3132", "5304"
    ];

    // [targetId, parentId, lagRangeTicks, basinNameForLateralRain]
    const singleSpecs = [
        // Lamone + Marzeno
        ["3217", "3037", [1, 20], "Lamone"],
        ["3214", "3217", [1, 20], "Lamone"],
        ["3176", "3195", [1, 24], "Lamone"],
        ["3204", "3189", [1, 16], "Lamone"],
        ["3200", "3204", [1, 16], "Lamone"],
        // Mezzano (3194) calibrato separatamente escludendo l'anomalia di rotta arginale Traversara 19/09/2024
        // Senio
        ["3057", "5563", [1, 24], "Senio"],
        ["3105", "3057", [1, 20], "Senio"],
        ["53229", "3105", [1, 20], "Senio"],
        ["3135", "53229", [1, 20], "Senio"],
        ["3136", "3135", [1, 24], "Senio"],
        ["3137", "3136", [1, 20], "Senio"],
        // Santerno
        ["5439", "13040", [1, 20], "Santerno"],
        ["3103", "5439", [1, 16], "Santerno"],
        // Imola (3143) calibrata multi-stazione (Codrignano + Borgo Tossignano) -> -40% errore LOOCV!
        ["3140", "3143", [2, 28], "Santerno"],
        ["3133", "3140", [1, 24], "Santerno"],
        ["3134", "3133", [1, 24], "Santerno"],
        // Sillaro
        ["3102", "53224", [1, 16], "Sillaro"],
        ["3156", "3102", [2, 28], "Sillaro"],
        ["3131", "3102", [2, 28], "Sillaro"],
        ["3132", "3131", [1, 24], "Sillaro"],
        ["5304", "3132", [1, 20], "Sillaro"]
    ];

    // 1) Calibra le 5 sezioni di testa bacino (Afflussi-Deflussi Nash su sottobacino montano)
    const headwaterSpecs = [
        ["3037", "hw_3037", "Lamone"],
        ["3195", "hw_3195", "Lamone"],
        ["5563", "hw_5563", "Senio"],
        ["13040", "hw_13040", "Santerno"],
        ["53224", "hw_53224", "Sillaro"]
    ];

    const headwaters = {};
    console.log("\n🌧️  Calibrazione Afflussi-Deflussi Nash (5 sezioni montane di testa bacino):");
    console.log("---------------------------------------------------------------------------------------------------");
    console.log("TESTATA          | SOTTOB.  | EV | S50 | TAU(h) | Tr(h) | GAM  |  R2   | RMSE  | LOOCV | PK_MAE");
    console.log("---------------------------------------------------------------------------------------------------");
    for (const [hid, rainKey, basinName] of headwaterSpecs) {
        const hw = calibrateHeadwaterRainRunoff(hid, nameOf(hid), rainKey, basinName, eventsData, rainData);
        headwaters[hid] = hw;
        const rr = hw.rainRunoff;
        if (rr) {
            console.log(
                `${hw.stationName.padEnd(16)} | ${rainKey.padEnd(8)} | ${String(rr.nEvents).padStart(2)} | ` +
                `${String(rr.s50).padStart(3)} | ${rr.tauHours.toFixed(2).padStart(6)} | ${rr.tResH.toFixed(2).padStart(5)} | ` +
                `${rr.gamma.toFixed(2).padStart(4)} | ${rr.r2.toFixed(3)} | ${rr.rmse.toFixed(2).padStart(5)} | ` +
                `${(rr.loocvRmse !== null ? rr.loocvRmse.toFixed(2) : "  N/A").padStart(5)} | ${(rr.peakMae !== null ? rr.peakMae.toFixed(2) : "N/A")}m`
            );
        }
    }

    // 2) Calibra le tratte Monte -> Valle (Muskingum + eventuale apporto laterale da pioggia)
    const nodes = {};
    let hybridRainCount = 0;

    console.log("\n🌊 Calibrazione Tratte Monte -> Valle (Muskingum + Apporto Laterale Pioggia validato LOOCV):");
    console.log("-------------------------------------------------------------------------------------------------------------");
    console.log("TARGET                      | GENITORE/I                      | TIPO   | EV |  R2   | RMSE  | LOOCV | PK_MAE");
    console.log("-------------------------------------------------------------------------------------------------------------");

    for (const [targetId, parentId, lagRange, basinName] of singleSpecs) {
        const res = fitSingleInputNode(targetId, nameOf(targetId), parentId, nameOf(parentId), eventsData, lagRange, basinName, rainData);
        if (res) {
            nodes[targetId] = res;
            if (res.lateralRain) hybridRainCount++;
            const p = res.parents[0];
            const tag = res.lateralRain ? "+PIOG." : "IDRO  ";
            console.log(
                `${res.targetName.padEnd(27)} | ${p.name.padEnd(31)} | ${tag} | ${String(res.nEvents).padStart(2)} | ` +
                `${res.r2.toFixed(3)} | ${res.rmse.toFixed(2).padStart(5)} | ${(res.loocvRmse !== null ? res.loocvRmse.toFixed(2) : "  N/A").padStart(5)} | ` +
                `${(res.peakMae !== null ? res.peakMae.toFixed(2) : "N/A")}m`
            );
        }
    }

    // Mezzano (3194): calibrato su eventi a argini integri (esclude la rotta di Traversara del 19/09/2024
    // che aveva laminato/ritardato l'onda di >6h distorcendo la propagazione in alveo integro)
    const eventsNoTraversaraBreach = eventsData.filter(e => !e.label.includes("19_09_2024"));
    const mezzanoClean = fitSingleInputNode("3194", nameOf("3194"), "3200", nameOf("3200"), eventsNoTraversaraBreach, [2, 24], "Lamone", rainData);
    if (mezzanoClean) {
        mezzanoClean.note = "Calibrato su eventi ad argini integri (esclusa rotta Traversara 19/09/2024)";
        nodes["3194"] = mezzanoClean;
        const p = mezzanoClean.parents[0];
        console.log(
            `${mezzanoClean.targetName.padEnd(27)} | ${(p.name + " (no rotta)").padEnd(31)} | IDRO   | ${String(mezzanoClean.nEvents).padStart(2)} | ` +
            `${mezzanoClean.r2.toFixed(3)} | ${mezzanoClean.rmse.toFixed(2).padStart(5)} | ${(mezzanoClean.loocvRmse !== null ? mezzanoClean.loocvRmse.toFixed(2) : "  N/A").padStart(5)} | ` +
            `${(mezzanoClean.peakMae !== null ? mezzanoClean.peakMae.toFixed(2) : "N/A")}m`
        );
    }

    // Imola (3143): modello multi-stazione Codrignano (3103) + Borgo Tossignano (5439) -> LOOCV da 0.49m a 0.30m!
    const imolaMulti = fitConfluence2InputNode(
        "3143",
        nameOf("3143"),
        { id: "3103", name: nameOf("3103"), lagRange: [1, 16] },
        { id: "5439", name: nameOf("5439"), lagRange: [2, 20] },
        eventsData
    );
    if (imolaMulti) {
        imolaMulti.mode = "multi_upstream_muskingum";
        imolaMulti.fallbacks = [];
        const fbCod = fitSingleInputNode("3143", nameOf("3143"), "3103", nameOf("3103"), eventsData, [1, 20], "Santerno", rainData);
        const fbBt = fitSingleInputNode("3143", nameOf("3143"), "5439", nameOf("5439"), eventsData, [1, 24], "Santerno", rainData);
        if (fbCod) imolaMulti.fallbacks.push(fbCod);
        if (fbBt) imolaMulti.fallbacks.push(fbBt);
        nodes["3143"] = imolaMulti;
        const pTxt = `${imolaMulti.parents[0].name} + ${imolaMulti.parents[1].name}`;
        console.log(
            `${imolaMulti.targetName.padEnd(27)} | ${pTxt.padEnd(31)} | MULTI  | ${String(imolaMulti.nEvents).padStart(2)} | ` +
            `${imolaMulti.r2.toFixed(3)} | ${imolaMulti.rmse.toFixed(2).padStart(5)} | ${(imolaMulti.loocvRmse !== null ? imolaMulti.loocvRmse.toFixed(2) : "  N/A").padStart(5)} | ` +
            `${(imolaMulti.peakMae !== null ? imolaMulti.peakMae.toFixed(2) : "N/A")}m`
        );
    }

    // Confluenza Faenza (3189): Strada Casale (3217) + Rivalta RA (3176)
    const faenzaConf = fitConfluence2InputNode(
        "3189",
        nameOf("3189"),
        { id: "3217", name: nameOf("3217"), lagRange: [4, 24] },
        { id: "3176", name: nameOf("3176"), lagRange: [2, 20] },
        eventsData
    );
    if (faenzaConf) {
        faenzaConf.fallbacks = [];
        const fbRivalta = fitSingleInputNode("3189", nameOf("3189"), "3176", nameOf("3176"), eventsData, [2, 20], "Lamone", rainData);
        const fbSarna = fitSingleInputNode("3189", nameOf("3189"), "3214", nameOf("3214"), eventsData, [1, 16], "Lamone", rainData);
        const fbStrada = fitSingleInputNode("3189", nameOf("3189"), "3217", nameOf("3217"), eventsData, [4, 24], "Lamone", rainData);
        if (fbRivalta) faenzaConf.fallbacks.push(fbRivalta);
        if (fbSarna) faenzaConf.fallbacks.push(fbSarna);
        if (fbStrada) faenzaConf.fallbacks.push(fbStrada);
        nodes["3189"] = faenzaConf;

        const pTxt = `${faenzaConf.parents[0].name} + ${faenzaConf.parents[1].name}`;
        console.log(
            `${faenzaConf.targetName.padEnd(27)} | ${pTxt.padEnd(31)} | CONFL. | ${String(faenzaConf.nEvents).padStart(2)} | ` +
            `${faenzaConf.r2.toFixed(3)} | ${faenzaConf.rmse.toFixed(2).padStart(5)} | ${(faenzaConf.loocvRmse !== null ? faenzaConf.loocvRmse.toFixed(2) : "  N/A").padStart(5)} | ` +
            `${(faenzaConf.peakMae !== null ? faenzaConf.peakMae.toFixed(2) : "N/A")}m`
        );
    }

    // Ponte Albergone (53462): diretto se nei file storici, altrimenti interpolato lungo Pieve Cesato -> Mezzano
    const paDirect = fitSingleInputNode("53462", nameOf("53462"), "3200", nameOf("3200"), eventsData, [1, 20], "Lamone", rainData);
    if (paDirect) {
        nodes["53462"] = paDirect;
    } else if (nodes["3194"]) {
        const refMez = nodes["3194"];
        nodes["53462"] = {
            targetId: "53462",
            targetName: nameOf("53462"),
            mode: "interpolated_reach",
            interpolatedFrom: "3200->3194",
            parents: [{ id: "3200", name: nameOf("3200"), lagHours: 1.0, kHours: 1.0, gamma: 0.90, hRef: refMez.parents[0].hRef, coef: 1.45 }],
            lateralRain: null,
            intercept: 0.15,
            tauEffectiveHours: 1.7,
            rmse: 0.45,
            loocvRmse: null,
            r2: refMez.r2,
            peakMae: null,
            nEvents: refMez.nEvents,
            nPoints: 0,
            hMinObs: 0.9,
            hMaxObs: 9.5,
            events: refMez.events,
            diagnostics: []
        };
    }

    // Fallback multi-salto
    const extraFallbacks = [
        ["3133", "3143", [3, 36], "Santerno"],
        ["3134", "3140", [3, 36], "Santerno"],
        ["3135", "3105", [2, 32], "Senio"],
        ["3200", "3189", [2, 24], "Lamone"],
        ["3132", "3102", [3, 36], "Sillaro"],
        ["3143", "5439", [1, 24], "Santerno"]
    ];
    for (const [targetId, fbParentId, lagRange, bName] of extraFallbacks) {
        if (!nodes[targetId]) continue;
        const fb = fitSingleInputNode(targetId, nameOf(targetId), fbParentId, nameOf(fbParentId), eventsData, lagRange, bName, rainData);
        if (fb) {
            nodes[targetId].fallbacks = nodes[targetId].fallbacks || [];
            nodes[targetId].fallbacks.push(fb);
        }
    }

    // 3) Calibrazione empirica dell'incertezza operativa σ(Δt) con assimilazione AR(1) + pendenza locale
    //    su rolling hindcast reali (tutti i 10 file storici, passo 1 ora)
    const sigmaProfiles = calibrateEmpiricalSigmaProfiles(topologicalOrder, headwaters, nodes, eventsData, rainData);

    const trainedNodesList = Object.values(nodes).filter(n => n.mode !== "interpolated_reach");
    const avgR2 = trainedNodesList.reduce((a, b) => a + b.r2, 0) / trainedNodesList.length;
    const avgRmse = trainedNodesList.reduce((a, b) => a + b.rmse, 0) / trainedNodesList.length;
    const peakMaes = trainedNodesList.map(n => n.peakMae).filter(v => v !== null);
    const avgPeakMae = peakMaes.reduce((a, b) => a + b, 0) / peakMaes.length;
    const hwCalibCount = Object.values(headwaters).filter(h => Boolean(h.rainRunoff)).length;

    const modelPayload = {
        version: "3.1-hybrid-rain-muskingum-calibrated-sigma",
        trainedAt: new Date().toISOString(),
        sourceDir: "Eventi Precedenti",
        rainfallSource: rainData ? "OpenData ARPAE-SIMC (B13011 15-min IDW)" : null,
        eventsFiles: files.map(f => path.relative(EVENTI_DIR, f)),
        summary: {
            totalFiles: files.length,
            trainedNodes: Object.keys(nodes).length,
            directCalibratedNodes: trainedNodesList.length,
            headwatersRainCalibrated: hwCalibCount,
            hybridRainReaches: hybridRainCount,
            avgR2: Number(avgR2.toFixed(4)),
            avgRmseMeters: Number(avgRmse.toFixed(3)),
            avgPeakMaeMeters: Number(avgPeakMae.toFixed(3))
        },
        topologicalOrder,
        headwaters,
        nodes,
        sigmaProfiles
    };

    fs.writeFileSync(OUT_JSON_PATH, JSON.stringify(modelPayload, null, 2) + "\n", "utf8");
    fs.writeFileSync(OUT_JS_PATH, `window.MODELLO_PIENE_ER = ${JSON.stringify(modelPayload)};\n`, "utf8");

    console.log("-------------------------------------------------------------------------------------------------------------");
    console.log(`✅ Modello v3.1 salvato in modello_piene_er.js e modello_piene_er.json`);
    console.log(`   • ${hwCalibCount}/5 sezioni di testa calibrate su pioggia reale 15-min (Nash Afflussi-Deflussi)`);
    console.log(`   • ${trainedNodesList.length} tratte idrometriche calibrate (di cui ${hybridRainCount} ibride +pioggia, Imola multi-staz., Mezzano no-rotta)`);
    console.log(`   • R² medio tratte: ${avgR2.toFixed(3)} • RMSE medio: ${avgRmse.toFixed(2)} m • Errore medio sul colmo: ${avgPeakMae.toFixed(2)} m`);
    console.log(`   • Profili empirici di incertezza σ(Δt) calibrati per ${Object.keys(sigmaProfiles).length} stazioni.`);
}

function calibrateEmpiricalSigmaProfiles(topologicalOrder, headwaters, nodes, eventsData, rainData) {
    const LEADS_H = [0.5, 1, 2, 3, 4, 6, 8, 10, 12, 14];
    const PAST_STEPS = 48;
    const FUT_STEPS = 56;
    const TOTAL_LEN = PAST_STEPS + 1 + FUT_STEPS;
    const CLAY_MEMORY_H = 336;

    const smoothArr = (arr, kHours) => {
        if (!kHours || kHours <= 0) return arr;
        const alpha = 1 - Math.exp(-0.25 / kHours);
        const out = new Array(arr.length);
        out[0] = arr[0];
        for (let i = 1; i < arr.length; i++) out[i] = alpha * arr[i] + (1 - alpha) * out[i - 1];
        return out;
    };

    const runNashOnWindow = (rm, cutTk, params) => {
        const s50 = Math.max(10, params.s50 || 60);
        const tResH = Math.max(0.25, params.tResH || 2.0);
        const tauTicks = Math.max(0, Math.round((params.tauHours || 0) * 4));
        const decaySoil = Math.exp(-0.25 / CLAY_MEMORY_H);
        const alphaR = 1 - Math.exp(-0.25 / tResH);

        // Saturazione iniziale coerente con 50% + pioggia 24h antecedente
        let ante24 = 0;
        for (let t = cutTk - PAST_STEPS - 96; t < cutTk - PAST_STEPS; t++) ante24 += (rm[t] || 0);
        let S = s50 + ante24 * Math.exp(-12 / CLAY_MEMORY_H);

        const eff = new Array(TOTAL_LEN).fill(0);
        for (let i = 0; i < TOTAL_LEN; i++) {
            const p = i <= PAST_STEPS ? (rm[cutTk - (PAST_STEPS - i)] || 0) : 0;
            S = S * decaySoil + p;
            eff[i] = (S / (S + s50)) * p;
        }
        const out = new Array(TOTAL_LEN).fill(0);
        let R1 = 0, R2 = 0;
        for (let i = 0; i < TOTAL_LEN; i++) {
            const pe = (i - tauTicks >= 0) ? eff[i - tauTicks] : 0;
            R1 = alphaR * pe + (1 - alphaR) * R1;
            R2 = alphaR * R1 + (1 - alphaR) * R2;
            out[i] = R2;
        }
        return out;
    };

    // Accumulatori errori quadratici per stazione
    const acc = {};
    topologicalOrder.forEach(id => {
        acc[id] = { calmSq: [], floodByLead: {} };
        LEADS_H.forEach(lh => { acc[id].floodByLead[lh] = []; });
    });

    for (const ev of eventsData) {
        const rd = rainData?.events?.[ev.evKey];
        if (!rd) continue;
        let minTk = Infinity, maxTk = -Infinity;
        Object.values(ev.byId).forEach(m => {
            for (const tk of m.keys()) { if (tk < minTk) minTk = tk; if (tk > maxTk) maxTk = tk; }
        });

        // Rolling hindcast ogni 1 ora (4 tick) lungo tutto l'evento
        for (let cutTk = minTk + 16; cutTk <= maxTk - 8; cutTk += 4) {
            const fullSeriesById = {};
            const obsNowById = {};
            const rate1hById = {};

            for (const id of topologicalOrder) {
                const mapPts = ev.byId[id];
                if (!mapPts) continue;
                const vNow = mapPts.get(cutTk);
                if (vNow === undefined) continue;
                obsNowById[id] = vNow;

                const pastArr = new Array(PAST_STEPS + 1);
                for (let k = 0; k <= PAST_STEPS; k++) {
                    pastArr[k] = mapPts.get(cutTk - (PAST_STEPS - k)) ?? vNow;
                }
                const rate1h = vNow - pastArr[PAST_STEPS - 4];
                rate1hById[id] = rate1h;
                const hBase = Math.min(...pastArr);
                const fullArr = new Array(TOTAL_LEN);
                for (let k = 0; k <= PAST_STEPS; k++) fullArr[k] = pastArr[k];

                const nodeSpec = nodes[id];
                let activeSpec = null;
                if (nodeSpec) {
                    if (nodeSpec.parents.every(p => Boolean(fullSeriesById[p.id]))) activeSpec = nodeSpec;
                    else if (Array.isArray(nodeSpec.fallbacks)) {
                        activeSpec = nodeSpec.fallbacks.find(fb => fb.parents.every(p => Boolean(fullSeriesById[p.id]))) || null;
                    }
                }

                if (activeSpec) {
                    const rawRouted = new Array(TOTAL_LEN).fill(activeSpec.intercept);
                    for (const p of activeSpec.parents) {
                        const uSm = smoothArr(fullSeriesById[p.id], p.kHours);
                        const lagTicks = Math.max(0, Math.round(p.lagHours * 4));
                        const gamma = p.gamma || 1.0;
                        for (let i = 0; i < TOTAL_LEN; i++) {
                            const eff = Math.max(0, uSm[Math.max(0, i - lagTicks)] - p.hRef);
                            let contrib = p.coef * (gamma === 1.0 ? eff : Math.pow(eff, gamma));
                            if (p.knee > 0 && p.bend > 0 && eff > p.knee) contrib -= p.bend * (eff - p.knee);
                            rawRouted[i] += contrib;
                        }
                    }
                    if (activeSpec.lateralRain && rd.basinAreal15m[activeSpec.lateralRain.rainKey]) {
                        const rSer = runNashOnWindow(rd.basinAreal15m[activeSpec.lateralRain.rainKey], cutTk, activeSpec.lateralRain);
                        for (let i = 0; i < TOTAL_LEN; i++) rawRouted[i] += activeSpec.lateralRain.coef * rSer[i];
                    }

                    const rawNow = rawRouted[PAST_STEPS];
                    const rawRate1h = rawNow - rawRouted[PAST_STEPS - 4];
                    const slopeDiff = Math.max(-0.8, Math.min(0.8, rate1h - rawRate1h));
                    const residualNow = vNow - rawNow;
                    const tauEff = Math.max(0.5, activeSpec.tauEffectiveHours || 1.5);
                    const minAllowed = Math.min(hBase, vNow) - 0.35;

                    for (let step = 1; step <= FUT_STEPS; step++) {
                        const dtH = step * 0.25;
                        const rawDelta = rawRouted[PAST_STEPS + step] - rawNow;
                        const waveWeight = Math.max(0, Math.min(0.65, (Math.abs(rawDelta) - 0.15) / 1.8));
                        const assimOffset = residualNow * (1 - waveWeight * (1 - Math.exp(-dtH / Math.max(2.0, tauEff))));
                        // Riconciliazione morbida della pendenza locale a brevissimo termine (0..2.5h)
                        const slopeCorr = 0.35 * slopeDiff * dtH * Math.exp(-dtH / 1.25);
                        let hPred = rawNow + rawDelta + assimOffset + slopeCorr;
                        if (hPred < minAllowed) hPred = minAllowed;
                        fullArr[PAST_STEPS + step] = hPred;
                    }
                } else {
                    const hw = headwaters[id];
                    const rr = hw?.rainRunoff;
                    if (rr && rd.basinAreal15m[rr.rainKey]) {
                        const rSer = runNashOnWindow(rd.basinAreal15m[rr.rainKey], cutTk, rr);
                        const rawNash = rSer.map(rv => rr.intercept + rr.coef * Math.pow(Math.max(0, rv), rr.gamma || 1.0));
                        const rawNow = rawNash[PAST_STEPS];
                        const residualNow = vNow - rawNow;
                        const minAllowed = Math.min(hBase, vNow) - 0.25;
                        const inertiaAdd = Math.min(0.45, Math.max(0, rate1h) * 0.50);

                        for (let step = 1; step <= FUT_STEPS; step++) {
                            const dtH = step * 0.25;
                            const rawDelta = rawNash[PAST_STEPS + step] - rawNow;
                            const shortInertia = inertiaAdd * (dtH <= 1.25 ? Math.sin((dtH / 1.25) * (Math.PI / 2)) : Math.exp(-(dtH - 1.25) / 2.0));
                            const waveWeight = Math.max(0, Math.min(0.45, (Math.abs(rawDelta) - 0.12) / 1.5));
                            const assimOffset = residualNow * (1 - waveWeight * (1 - Math.exp(-dtH / Math.max(2.0, rr.tResH))));
                            let hPred = rawNow + rawDelta + shortInertia + assimOffset;
                            if (hPred < minAllowed) hPred = minAllowed;
                            fullArr[PAST_STEPS + step] = hPred;
                        }
                    } else {
                        for (let step = 1; step <= FUT_STEPS; step++) fullArr[PAST_STEPS + step] = vNow;
                    }
                }

                fullSeriesById[id] = fullArr;

                // Esclude la rotta di Traversara 19/09/2024 dal profilo di errore ad argini integri di Mezzano
                if (id === "3194" && ev.label.includes("19_09_2024")) continue;

                // Valuta errori operativi reali a ciascun orizzonte temporale
                for (const lh of LEADS_H) {
                    const step = Math.round(lh * 4);
                    const obsFut = mapPts.get(cutTk + step);
                    if (obsFut === undefined) continue;
                    const predFut = fullArr[PAST_STEPS + step];
                    const err2 = (predFut - obsFut) ** 2;
                    const isCalm = Math.abs(predFut - vNow) < 0.20 && Math.abs(rate1h) < 0.08 && Math.abs(obsFut - vNow) < 0.20;
                    if (isCalm && lh <= 4) {
                        acc[id].calmSq.push(err2);
                    } else {
                        acc[id].floodByLead[lh].push(err2);
                    }
                }
            }
        }
    }

    const profiles = {};
    console.log("\n📏 Profili empirici di incertezza operativa ±σ(Δt) con assimilazione AR(1):");
    console.log("---------------------------------------------------------------------------------------");
    console.log("STAZIONE                  | CALMO |  +1h  |  +2h  |  +3h  |  +4h  |  +6h  |  +8h  | +12h");
    console.log("---------------------------------------------------------------------------------------");

    for (const id of topologicalOrder) {
        const node = nodes[id];
        const hw = headwaters[id];
        const fallbackBase = (node ? (node.rmse || 0.28) : (hw?.rainRunoff?.rmse || 0.28));

        const calmRaw = acc[id].calmSq.length >= 5
            ? Math.sqrt(acc[id].calmSq.reduce((a, b) => a + b, 0) / acc[id].calmSq.length)
            : Math.min(0.10, fallbackBase * 0.25);
        const calm = Number(Math.max(0.04, Math.min(0.14, calmRaw)).toFixed(2));

        // Costruisce curva flood monotona non decrescente per orizzonte
        const floodVals = [];
        for (let idx = 0; idx < LEADS_H.length; idx++) {
            const lh = LEADS_H[idx];
            const arr = acc[id].floodByLead[lh];
            let val;
            if (arr && arr.length >= 6) {
                val = Math.sqrt(arr.reduce((a, b) => a + b, 0) / arr.length);
            } else {
                // Fallback regolare (es. per Ponte Albergone interpolato)
                val = fallbackBase * (0.28 + 0.72 * Math.min(1.25, Math.sqrt(lh / 4.0)));
            }
            if (idx > 0 && val < floodVals[idx - 1]) val = floodVals[idx - 1];
            floodVals.push(Number(Math.max(calm, Math.min(1.15, val)).toFixed(2)));
        }

        profiles[id] = { calm, leads: LEADS_H, flood: floodVals };

        const name = (node?.targetName || hw?.stationName || id).padEnd(25);
        const fAt = (h) => floodVals[LEADS_H.indexOf(h)].toFixed(2).padStart(5);
        console.log(`${name} | ${calm.toFixed(2).padStart(5)} | ${fAt(1)} | ${fAt(2)} | ${fAt(3)} | ${fAt(4)} | ${fAt(6)} | ${fAt(8)} | ${fAt(12)}`);
    }

    return profiles;
}

main();
