// Tableau des dépenses (Excel) : refait à partir de la base après chaque changement et déposé à la racine du stockage
// (« Dépenses AAAA.xlsx », un fichier par année). Ne pas le modifier à la main : il est reconstruit à chaque passage.
"use strict";
const ExcelJS = require("exceljs");
const store = require("./store");
const storage = require("./storage");

const COLS = [
  ["Date", "date", 12], ["Fournisseur", "fournisseur", 24], ["N° facture", "numero", 16], ["Catégorie", "categorie", 26],
  ["HT", "ht", 12, "num"], ["Taux TVA", "tauxTva", 9, "pct"], ["TVA", "tva", 11, "num"], ["TTC", "ttc", 12, "num"],
  ["Statut", "statut", 20], ["Motif / erreur", "motif", 50], ["Paiement (date)", r => r.transaction ? r.transaction.date : "", 14],
  ["Paiement (libellé)", r => r.transaction ? r.transaction.libelle : "", 30], ["Justificatif", r => r.fichier ? r.fichier.nom : "", 40, "link"],
  ["Source", "source", 11], ["Déposé par", "deposePar", 24], ["Logiciel comptable", r => r.compta ? (r.compta.resultat || "Erreur : " + r.compta.erreur) : "", 26],
  ["Traité le", r => String(r.traiteLe || "").slice(0, 10), 12],
];

async function build(rows, year){
  const wb = new ExcelJS.Workbook(); wb.creator = "AutoFacture"; wb.created = new Date();
  const sheet = (name, list) => {
    const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = COLS.map(([h, , w]) => ({ header: h, width: w }));
    ws.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    ws.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF1F4E79" } };
    for (const r of list) {
      const row = ws.addRow(COLS.map(([, k, , f]) => {
        const v = typeof k === "function" ? k(r) : r[k];
        if (f === "link" && r.fichier && r.fichier.url) return { text: String(v), hyperlink: r.fichier.url };
        if (k === "date" && v) return new Date(v + "T12:00:00Z");
        if (f === "pct") return (+v || 0) / 100;
        return v === undefined || v === null ? "" : v;
      }));
      COLS.forEach(([, , , f], i) => { const c = row.getCell(i + 1); if (f === "num") c.numFmt = "#,##0.00 €"; if (f === "pct") c.numFmt = "0.0%"; if (i === 0) c.numFmt = "dd/mm/yyyy"; });
      const st = r.statut;
      if (/vérifier|valider|Non payée|Erreur/.test(st)) row.getCell(9).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFE699" } };
      if (st === "Rapprochée") row.getCell(9).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC6EFCE" } };
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: COLS.length } };
    if (list.length) {
      const n = list.length + 1, tot = ws.addRow([]);
      tot.getCell(4).value = "Total"; tot.font = { bold: true };
      for (const c of [5, 7, 8]) { const L = String.fromCharCode(64 + c); tot.getCell(c).value = { formula: "SUBTOTAL(9," + L + "2:" + L + n + ")" }; tot.getCell(c).numFmt = "#,##0.00 €"; }
    }
    return ws;
  };
  const kept = rows.filter(r => r.statut !== "Non retenue").sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  sheet("Dépenses " + year, kept);
  sheet("À traiter par vous", kept.filter(r => /vérifier|valider|Non payée|Virement/.test(r.statut)));
  sheet("Non retenus", rows.filter(r => r.statut === "Non retenue"));
  // Récapitulatif par catégorie et par mois
  const ws = wb.addWorksheet("Récapitulatif");
  ws.columns = [{ header: "Catégorie", width: 34 }, ...Array.from({ length: 12 }, (_, i) => ({ header: new Date(2000, i, 1).toLocaleString("fr-FR", { month: "short" }), width: 11 })), { header: "Total HT", width: 13 }];
  ws.getRow(1).font = { bold: true };
  const cats = [...new Set(kept.map(r => r.categorie))].sort();
  for (const c of cats) {
    const m = Array(12).fill(0); for (const r of kept.filter(x => x.categorie === c)) m[+r.date.slice(5, 7) - 1] += r.ht;
    const row = ws.addRow([c, ...m.map(v => +v.toFixed(2)), +m.reduce((a, b) => a + b, 0).toFixed(2)]);
    for (let i = 2; i <= 14; i++) row.getCell(i).numFmt = "#,##0.00";
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function forYear(year){
  const rows = store.load().depenses.filter(r => String(r.date || "").startsWith(String(year)));
  return build(rows, year);
}

// Mise à jour groupée (2 s après le dernier changement) des années touchées
let timer = null, pending = false;
function schedule(){
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; publish().catch(e => console.error("Excel :", e.message)); }, 2000);
}
async function publish(){
  if (pending) return schedule();
  pending = true;
  try {
    const years = [...new Set(store.load().depenses.map(r => String(r.date || "").slice(0, 4)).filter(y => /^\d{4}$/.test(y)))];
    const F = storage.folders();
    for (const y of years) await storage.current().put(F.racine, "Dépenses " + y + ".xlsx", await forYear(y), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", { replace: true });
  } finally { pending = false; }
}

module.exports = { build, forYear, schedule, publish };
