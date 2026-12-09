const fs = require("fs");

const BASE = "https://allertameteo.regione.emilia-romagna.it";
const TARGET_BASINS_POLYGONS = new Set(["Lamone", "Senio", "Santerno", "Sillaro"]);
const KEEP_PLUV_BASINS = new Set([
    "LAMONE", "SENIO", "SANTERNO", "SILLARO",
    "IDICE", "QUADERNA", "RENO", "MONTONE", "RONCO", "FIUMI UNITI",
    "PIANURA RENO", "PIANURA FRA LAMONE E FIUMI UNITI", "PIANURA FRA LAMONE E MONTONE",
    "NAVILE - SAVENA ABBANDONATO", "BEVANO", "PIANURA FRA FIUMI UNITI E BEVANO", "SAVIO", "SAMOGGIA"
]);
const EXCLUDED_PLUV_IDS = new Set([
    "2991",  // Budrio Olmo
    "3155",  // Massarolo
    "6228",  // S. Antonio Arpa
    "2997",  // S. Antonio Renana
    "2308",  // Lavezzola
    "53462", // Ponte Albergone
    "3052"   // Coccolia
]);
const pausa = (ms) => new Promise((r) => setTimeout(r, ms));

function decodificaTesto(str) {
    if (!str) return "";
    return str
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\'/g, "'")
        .replace(/\\"/g, '"')
        .replace(/&apos;|&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .trim();
}

function estraiCampoJS(html, nomeCampo) {
    const reDouble = new RegExp(`["']?${nomeCampo}["']?\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i");
    const m1 = html.match(reDouble);
    if (m1) return decodificaTesto(m1[1]);

    const reSingle = new RegExp(`["']?${nomeCampo}["']?\\s*:\\s*'((?:\\\\.|[^'\\\\])*)'`, "i");
    const m2 = html.match(reSingle);
    if (m2) return decodificaTesto(m2[1]);

    return "";
}

async function leggiMetaDaGrafico(idStazione, variabile = "1,0,900/1,-,-,-/B13011") {
    const oggi = new Date().toISOString().split("T")[0];
    const ieri = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    const url = `${BASE}/web/guest/grafico-sensori?p_p_id=AllertaGraficoPortlet&p_p_lifecycle=0&_AllertaGraficoPortlet_mvcRenderCommandName=%2Fallerta%2Fanimazione%2Fgrafico&r=${encodeURIComponent(idStazione)}/${variabile}/${ieri}/${oggi}&stazione=${encodeURIComponent(idStazione)}&variabile=${variabile}`;

    try {
        const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!res.ok) return { ok: false, html: "" };
        const html = await res.text();
        const bacino = estraiCampoJS(html, "namebasin");
        const sottobacino = estraiCampoJS(html, "namesubbasin");
        const nome = estraiCampoJS(html, "name");
        const mQuota = html.match(/["']?height["']?\s*:\s*([0-9.\-]+)/i);
        const quota = mQuota ? Number(mQuota[1]) : null;
        return { ok: true, bacino, sottobacino, nome, quota, html };
    } catch (e) {
        return { ok: false, html: "", err: e.message };
    }
}

async function avvia() {
    console.log("1. Test preliminare sulla stazione 3044...");
    const test = await leggiMetaDaGrafico("3044", "1,0,900/1,-,-,-/B13011");
    console.log("   Risultato test 3044:", {
        nome: test.nome,
        bacino: test.bacino,
        sottobacino: test.sottobacino,
        quota: test.quota
    });

    if (!test.bacino && !test.sottobacino) {
        console.log("\n❌ Non ho trovato namebasin/namesubbasin con il pattern previsto.");
        const idx = test.html.toLowerCase().indexOf("namebasin");
        if (idx !== -1) {
            console.log("Frammento trovato attorno a namebasin:");
            console.log(test.html.slice(Math.max(0, idx - 200), idx + 300));
        } else {
            console.log("La parola 'namebasin' non compare nell'HTML.");
        }
        return;
    }

    console.log("\n2. Scarico elenco completo pluviometri (B13011) e comuni (get-stations)...");
    const resSt = await fetch(`${BASE}/o/api/allerta/get-stations`);
    const rawStations = await resSt.json();
    const mappaComuni = {};
    (Array.isArray(rawStations) ? rawStations : Object.values(rawStations)).forEach((s) => {
        const id = String(s.id_ ?? s.id ?? "").trim();
        if (id) {
            mappaComuni[id] = {
                nome: s.name || "",
                comune: s.municipality || "",
                quota: s.height ?? null
            };
        }
    });

    const mappaPluv = {};
    const stepMs = 30 * 60 * 1000;
    const oraBase = Math.floor(Date.now() / stepMs) * stepMs;
    const variabili = ["1,0,900/1,-,-,-/B13011", "1,0,3600/1,-,-,-/B13011"];

    for (const v of variabili) {
        for (let i = 1; i <= 2; i++) {
            const url = `${BASE}/o/api/allerta/get-sensor-values-no-time?variabile=${encodeURIComponent(v)}&time=${oraBase - i * stepMs}`;
            const r = await fetch(url);
            if (!r.ok) continue;
            const d = await r.json();
            (d.slice(1) || []).forEach((s) => {
                if (!s || !s.idstazione) return;
                const id = String(s.idstazione).trim();
                if (!mappaPluv[id]) {
                    mappaPluv[id] = {
                        id,
                        nome: s.nomestaz || "",
                        variabile: s.idvariabile || v
                    };
                }
            });
        }
    }

    const listaPluv = Object.values(mappaPluv);
    console.log(`   Trovati ${listaPluv.length} pluviometri unici. Avvio estrazione bacini (lotti da 5)...`);

    const risultato = {};
    const batchSize = 5;
    let conBacino = 0;
    let senzaBacino = [];

    for (let i = 0; i < listaPluv.length; i += batchSize) {
        const lotto = listaPluv.slice(i, i + batchSize);
        await Promise.all(
            lotto.map(async (p) => {
                const info = await leggiMetaDaGrafico(p.id, p.variabile);
                const extra = mappaComuni[p.id] || {};
                const bac = info.bacino || "";
                const sub = info.sottobacino || "";

                if (bac || sub) conBacino++;
                else senzaBacino.push(`${p.id} (${p.nome})`);

                risultato[p.id] = {
                    nome: info.nome || p.nome || extra.nome || "",
                    bacino: bac,
                    sottobacino: sub,
                    comune: extra.comune || "",
                    quota: info.quota !== null ? info.quota : (extra.quota ?? null)
                };
            })
        );

        const fatti = Math.min(i + batchSize, listaPluv.length);
        if (fatti % 50 === 0 || fatti === listaPluv.length) {
            console.log(`   Progresso: ${fatti}/${listaPluv.length} pluviometri elaborati...`);
        }
        if (i + batchSize < listaPluv.length) await pausa(250);
    }

    // Filtra ai soli 4 bacini target + bacini confinanti utili al calcolo IDW (escludendo i pluviometri rimossi)
    const risultatoFiltrato = {};
    Object.entries(risultato).forEach(([id, info]) => {
        if (EXCLUDED_PLUV_IDS.has(String(id))) return;
        if (KEEP_PLUV_BASINS.has((info.bacino || "").toUpperCase())) {
            risultatoFiltrato[id] = info;
        }
    });

    // Salva sia JSON sia JS (compatibile con apertura locale file://)
    fs.writeFileSync("bacini_pluviometri.json", JSON.stringify(risultatoFiltrato, null, 2) + "\n", "utf8");
    fs.writeFileSync("bacini_pluviometri.js", `window.BACINI_PLUVIOMETRI = ${JSON.stringify(risultatoFiltrato)};\n`, "utf8");

    // Scarica i poligoni ufficiali e salva in locale solo i 4 bacini target (Lamone, Senio, Santerno, Sillaro)
    console.log("\n3. Salvo in locale i 4 poligoni ufficiali dei bacini target (poligoni_bacini.js)...");
    const resPol = await fetch(`${BASE}/o/allerta-frontend-js/js/am.data.bacini.js`);
    if (resPol.ok) {
        const txtPol = await resPol.text();
        const parsedPol = new Function(txtPol + "; return typeof bacini !== 'undefined' ? bacini : null;")();
        if (parsedPol && Array.isArray(parsedPol.features)) {
            const filtrati = {
                type: parsedPol.type || "FeatureCollection",
                features: parsedPol.features.filter((f) => TARGET_BASINS_POLYGONS.has(f.properties?.BACINO_AGG))
            };
            fs.writeFileSync("poligoni_bacini.js", `var bacini = ${JSON.stringify(filtrati)};\n`, "utf8");
            console.log(`   ✅ Salvato poligoni_bacini.js (${filtrati.features.length} bacini: ${filtrati.features.map(f => f.properties.BACINO_AGG).join(", ")})`);
        }
    }

    // Riepilogo bacini e sottobacini estratti
    const setBacini = new Set();
    const setSottobacini = new Set();
    Object.values(risultato).forEach((r) => {
        if (r.bacino) setBacini.add(r.bacino);
        if (r.sottobacino) setSottobacini.add(r.sottobacino);
    });

    console.log("\n✅ ESTRAZIONE COMPLETATA!");
    console.log(`   Pluviometri totali: ${listaPluv.length}`);
    console.log(`   Con bacino/sottobacino ufficiale: ${conBacino}`);
    console.log(`   Senza bacino: ${senzaBacino.length}`);
    if (senzaBacino.length > 0) console.log("   Mancanti:", senzaBacino.slice(0, 15).join(", "));
    console.log(`\n   Bacini distinti (${setBacini.size}):`);
    console.log("  ", [...setBacini].sort().join(", "));
    console.log(`\n   Sottobacini distinti (${setSottobacini.size}):`);
    console.log("  ", [...setSottobacini].sort().slice(0, 40).join(", "));
}

avvia();