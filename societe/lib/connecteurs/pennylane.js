// Connecteur Pennylane (API v2, jeton API de la société : Paramètres › Connectivité › Développeurs).
// Aujourd'hui : envoi de chaque facture d'achat avec son PDF. Prévu (étape 3) : lecture des mouvements
// bancaires et rapprochement opération ↔ facture (matched_transactions), factures de vente.
"use strict";
const store = require("../store");

const cfg = () => store.load().raccordements.compta;
const PL = "https://app.pennylane.com/api/external/v2";

async function pl(path, opts = {}){
  const token = store.unseal(cfg().secret);
  if (!token) throw Object.assign(new Error("Jeton Pennylane absent : Administration › Raccordements › Logiciel comptable."), { status: 400 });
  const r = await fetch(PL + path, Object.assign({}, opts, { headers: Object.assign({ Authorization: "Bearer " + token, Accept: "application/json" }, opts.headers || {}) }));
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(r.status === 401 ? "Pennylane refuse le jeton API." : "Pennylane a répondu " + r.status + " : " + (j.message || j.error || JSON.stringify(j).slice(0, 200))), { status: r.status });
  return j;
}
const vatCode = taux => { const t = Math.round((+taux || 0) * 10); return t ? "FR_" + t : "exempt"; };   // 20 % → FR_200, 5,5 % → FR_55
async function plSupplier(nom){
  const f = encodeURIComponent(JSON.stringify([{ field: "name", operator: "eq", value: nom }]));
  const j = await pl("/suppliers?filter=" + f);
  const s = (j.items || j.suppliers || [])[0];
  if (s) return s.id;
  return (await pl("/suppliers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: nom }) })).id;
}
async function envoyerAchat(row, file){
  if (!/pdf/.test(file.type)) throw new Error("Pennylane n'accepte que des PDF : envoi par e-mail de collecte conseillé pour les photos.");
  const fd = new FormData(); fd.append("file", new Blob([file.buf], { type: "application/pdf" }), file.name);
  const att = await pl("/file_attachments", { method: "POST", body: fd });
  const t = vatCode(row.tauxTva);
  const body = { file_attachment_id: att.id, supplier_id: await plSupplier(row.fournisseur), date: row.date, deadline: row.echeance || row.date,
    invoice_number: row.numero || undefined, currency: "EUR", currency_amount_before_tax: row.ht.toFixed(2), currency_tax: row.tva.toFixed(2), currency_amount: row.ttc.toFixed(2),
    invoice_lines: [{ currency_amount: row.ttc.toFixed(2), currency_tax: row.tva.toFixed(2), vat_rate: t, label: row.categorie || row.fournisseur }] };
  const j = await pl("/supplier_invoices/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return "Pennylane n° " + (j.id || "?");
}
async function test(){ const j = await pl("/me"); return "Pennylane accessible" + (j.company && j.company.name ? " (" + j.company.name + ")" : "") + "."; }

module.exports = {
  id: "pennylane", nom: "Pennylane", familles: ["compta"],
  capacites: ["envoi_achat"],
  champs: [{ cle: "secret", libelle: "Jeton API de la société", secret: true }],
  envoyerAchat, test, vatCode, pl,
};
