// Connecteur « relevés importés » : toutes les banques, par fichier CSV ou OFX téléchargé depuis l'espace client.
"use strict";
const crypto = require("crypto");
const store = require("../store");

/* ---------- Relevés importés (toutes banques) ---------- */
function num(s){ s = String(s || "").replace(/\s| |€/g, ""); if (/,\d{1,2}$/.test(s)) s = s.replace(/\./g, "").replace(",", "."); return +s || 0; }
function day(s){
  s = String(s || "").trim(); let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s))) return m[1] + "-" + m[2] + "-" + m[3];
  if ((m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s))) return (m[3].length === 2 ? "20" + m[3] : m[3]) + "-" + m[2].padStart(2, "0") + "-" + m[1].padStart(2, "0");
  if ((m = /^(\d{4})(\d{2})(\d{2})/.exec(s))) return m[1] + "-" + m[2] + "-" + m[3];
  return "";
}
function parseCsv(text){
  const first = text.split(/\r?\n/).find(l => l.trim()) || "";
  const sep = [";", ",", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === sep) { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cur); if (row.some(c => c.trim())) rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  row.push(cur); if (row.some(c => c.trim())) rows.push(row);
  return rows;
}
// Reconnaît les colonnes usuelles des exports bancaires (date, libellé, débit/crédit ou montant)
function importer(text, fileName){
  const lines = [];
  if (/<OFX>|<STMTTRN>/i.test(text)) {
    for (const b of text.split(/<STMTTRN>/i).slice(1)) {
      const g = t => ((new RegExp("<" + t + ">([^<\\r\\n]*)", "i").exec(b) || [])[1] || "").trim();
      lines.push({ date: day(g("DTPOSTED")), montant: num(g("TRNAMT")), libelle: [g("NAME"), g("MEMO")].filter(Boolean).join(" "), ref: g("FITID") });
    }
  } else {
    const rows = parseCsv(text.replace(/^﻿/, ""));
    const hi = rows.findIndex(r => r.some(c => /date/i.test(c)) && r.some(c => /libell|label|description|intitul|op[ée]ration|d[ée]tail/i.test(c)));
    if (hi < 0) throw Object.assign(new Error("Colonnes non reconnues : il faut au moins Date, Libellé et Montant (ou Débit/Crédit)."), { status: 400 });
    const h = rows[hi].map(c => c.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase());
    const col = re => h.findIndex(c => re.test(c));
    const cD = col(/^date( d.?op| operation| comptable)?|^date$/) >= 0 ? col(/^date( d.?op| operation| comptable)?|^date$/) : col(/date/), cL = col(/libelle|label|description|intitule|operation|detail/),
      cM = col(/^montant|amount|^somme/), cDe = col(/debit/), cCr = col(/credit/);
    for (const r of rows.slice(hi + 1)) {
      const montant = cM >= 0 ? num(r[cM]) : (num(r[cCr]) - Math.abs(num(r[cDe])));
      const d = day(r[cD]); if (!d || !montant) continue;
      lines.push({ date: d, montant, libelle: String(r[cL] || "").trim() });
    }
  }
  const db = store.load(); let added = 0;
  for (const l of lines) {
    if (!l.date || !l.montant) continue;
    const id = "rel_" + crypto.createHash("sha256").update([l.date, l.montant.toFixed(2), l.libelle, l.ref || ""].join("|")).digest("hex").slice(0, 16);
    if (db.releve.some(x => x.id === id)) continue;
    db.releve.push({ id, date: l.date, montant: +l.montant.toFixed(2), libelle: l.libelle, reference: "", statut: "completed", compte: fileName || "relevé", justificatif: "" }); added++;
  }
  db.releve.sort((a, b) => a.date.localeCompare(b.date));
  return { lues: lines.length, ajoutees: added };
}

async function mouvements(from, to){ return store.load().releve.filter(t => t.date >= from && t.date <= to).map(t => ({ ...t, justificatif: !!t.justificatif })); }
// Pas d'envoi possible vers la banque : la facture est notée comme justificatif de l'opération dans Scanner
async function joindre(transactionId, buf, mime, name){ const t = store.load().releve.find(x => x.id === transactionId); if (t) t.justificatif = name; return { status: "joint" }; }
async function test(){ return store.load().releve.length + " opérations importées depuis les relevés."; }

module.exports = {
  id: "releve", nom: "Relevés importés (CSV/OFX, toutes banques)", familles: ["banque"],
  capacites: ["mouvements", "justificatif", "import_releve"], champs: [],
  mouvements, joindre, importer, test, parseCsv,
};
