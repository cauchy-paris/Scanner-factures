// Logiciel comptable : envoi de chaque facture traitée.
//  - Pennylane : API (jeton de la société), facture fournisseur importée avec son PDF ;
//  - e-mail de collecte : la plupart des logiciels (Pennylane, Tiime, Dext, Indy, Axonaut, Sage, Cegid, Quickbooks…)
//    donnent une adresse où envoyer les factures d'achat : le PDF y est envoyé depuis la boîte de la société ;
//  - export : fichier d'écritures (format FEC, séparateur « | ») à importer dans Sage, Cegid, EBP, Quadra, ACD…
// Plus, pour toutes les banques, un fichier de virements SEPA (pain.001) des factures à payer.
"use strict";
const store = require("./store");
const mail = require("./mail");

const cfg = () => store.load().raccordements.compta;
const type = () => cfg().type || "aucun";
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
async function pennylane(row, file){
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
async function email(row, file){
  const to = cfg().email; if (!to) throw new Error("Adresse de collecte du logiciel comptable absente.");
  await mail.send({ to, subject: "Facture " + row.fournisseur + " " + (row.numero || "") + " du " + row.date.split("-").reverse().join("/"),
    text: "Facture fournisseur envoyée par Scanner.\nFournisseur : " + row.fournisseur + "\nNuméro : " + (row.numero || "—") + "\nDate : " + row.date + "\nHT : " + row.ht.toFixed(2) + " €  TVA : " + row.tva.toFixed(2) + " €  TTC : " + row.ttc.toFixed(2) + " €\nCatégorie : " + (row.categorie || "—"),
    attachments: [{ name: file.name, type: file.type, data: file.buf }] });
  return "envoyée à " + to;
}
// Renvoie un libellé de résultat, "" si rien à faire (export manuel), ou lève une erreur
async function push(row, file){
  const t = type();
  if (t === "pennylane") return pennylane(row, file);
  if (t === "email") return email(row, file);
  return "";
}

/* ---------- Export des écritures (format FEC, séparateur |) ---------- */
function fec(rows){
  const r = store.load().reglages, comptes = r.comptes || {}, cats = r.categories || [];
  const head = ["JournalCode","JournalLib","EcritureNum","EcritureDate","CompteNum","CompteLib","CompAuxNum","CompAuxLib","PieceRef","PieceDate","EcritureLib","Debit","Credit","EcritureLet","DateLet","ValidDate","Montantdevise","Idevise"];
  const out = [head.join("|")], d = s => String(s || "").replace(/-/g, ""), m = n => Math.abs(n).toFixed(2).replace(".", ",");
  const aux = nom => "F" + String(nom).normalize("NFD").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 16);
  let n = 0;
  for (const x of rows) {
    if (!x.ttc || !x.date) continue;
    n++; const avoir = x.ttc < 0, lib = (x.fournisseur + " " + (x.numero || "")).trim().replace(/\|/g, " ");
    const charge = (cats.find(c => c.nom === x.categorie) || {}).compte || "628000";
    const base = [comptes.journal || "ACH", "Achats", "A" + String(n).padStart(5, "0"), d(x.date)];
    const line = (compte, libC, auxN, auxL, debit, credit) => out.push([...base, compte, libC, auxN, auxL, x.numero || x.id, d(x.date), lib, debit, credit, "", "", d(x.date), "", ""].join("|"));
    const ht = Math.abs(x.ht || (x.ttc - (x.tva || 0))), tva = Math.abs(x.tva || 0), ttc = Math.abs(x.ttc);
    if (!avoir) { line(charge, x.categorie || "Charges", "", "", m(ht), "0,00"); if (tva) line(comptes.tva || "445660", "TVA déductible", "", "", m(tva), "0,00"); line(comptes.fournisseur || "401000", "Fournisseurs", aux(x.fournisseur), x.fournisseur, "0,00", m(ttc)); }
    else { line(charge, x.categorie || "Charges", "", "", "0,00", m(ht)); if (tva) line(comptes.tva || "445660", "TVA déductible", "", "", "0,00", m(tva)); line(comptes.fournisseur || "401000", "Fournisseurs", aux(x.fournisseur), x.fournisseur, m(ttc), "0,00"); }
  }
  return "﻿" + out.join("\r\n") + "\r\n";
}

/* ---------- Virements SEPA (pain.001.001.03), pour toutes les banques ---------- */
const xml = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function sepa(rows, debitIban, debitName){
  const id = "SCAN" + Date.now(), total = rows.reduce((s, x) => s + Math.abs(x.ttc), 0).toFixed(2), today = new Date().toISOString().slice(0, 10);
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03"><CstmrCdtTrfInitn>' +
    "<GrpHdr><MsgId>" + id + "</MsgId><CreDtTm>" + new Date().toISOString().slice(0, 19) + "</CreDtTm><NbOfTxs>" + rows.length + "</NbOfTxs><CtrlSum>" + total + "</CtrlSum><InitgPty><Nm>" + xml(debitName) + "</Nm></InitgPty></GrpHdr>" +
    "<PmtInf><PmtInfId>" + id + "-1</PmtInfId><PmtMtd>TRF</PmtMtd><NbOfTxs>" + rows.length + "</NbOfTxs><CtrlSum>" + total + "</CtrlSum><PmtTpInf><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf><ReqdExctnDt>" + today + "</ReqdExctnDt>" +
    "<Dbtr><Nm>" + xml(debitName) + "</Nm></Dbtr><DbtrAcct><Id><IBAN>" + xml(String(debitIban || "").replace(/\s/g, "")) + "</IBAN></Id></DbtrAcct><DbtrAgt><FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId></DbtrAgt><ChrgBr>SLEV</ChrgBr>" +
    rows.map((x, i) => "<CdtTrfTxInf><PmtId><EndToEndId>" + xml((x.numero || x.id).replace(/[^A-Za-z0-9-]/g, "").slice(0, 35) || "FACT" + i) + "</EndToEndId></PmtId><Amt><InstdAmt Ccy=\"EUR\">" + Math.abs(x.ttc).toFixed(2) + "</InstdAmt></Amt>" +
      "<Cdtr><Nm>" + xml(x.fournisseur.slice(0, 70)) + "</Nm></Cdtr><CdtrAcct><Id><IBAN>" + xml(String(x.iban).replace(/\s/g, "")) + "</IBAN></Id></CdtrAcct><RmtInf><Ustrd>" + xml(("Facture " + (x.numero || "") + " du " + x.date).slice(0, 140)) + "</Ustrd></RmtInf></CdtTrfTxInf>").join("") +
    "</PmtInf></CstmrCdtTrfInitn></Document>\n";
}

async function test(){
  const t = type();
  if (t === "pennylane") { const j = await pl("/me"); return "Pennylane accessible" + (j.company && j.company.name ? " (" + j.company.name + ")" : "") + "."; }
  if (t === "email") { if (!mail.canSend()) throw new Error("La boîte mail raccordée ne permet pas d'envoyer (ajoutez le serveur SMTP)."); return "Les factures seront envoyées à " + cfg().email + "."; }
  if (t === "export") return "Export des écritures disponible dans l'onglet Dépenses.";
  return "Aucun logiciel comptable raccordé.";
}

module.exports = { type, push, fec, sepa, test, vatCode };
