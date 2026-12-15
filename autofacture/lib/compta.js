// Logiciel comptable : façade sur le connecteur choisi (voir lib/connecteurs) pour l'envoi de chaque facture traitée,
//  - Pennylane : API (jeton de la société), facture fournisseur importée avec son PDF ;
//  - e-mail de collecte : la plupart des logiciels (Pennylane, Tiime, Dext, Indy, Axonaut, Sage, Cegid, Quickbooks…)
//    donnent une adresse où envoyer les factures d'achat : le PDF y est envoyé depuis la boîte de la société ;
//  - export : fichier d'écritures (format FEC, séparateur « | ») à importer dans Sage, Cegid, EBP, Quadra, ACD…
// Plus, pour toutes les banques, un fichier de virements SEPA (pain.001) des factures à payer.
"use strict";
const store = require("./store");

const connecteurs = require("./connecteurs");
const type = () => store.load().raccordements.compta.type || "aucun";
const conn = () => connecteurs.actif("compta");

// Renvoie un libellé de résultat, "" si rien à faire (export manuel), ou lève une erreur
async function push(row, file){ const c = conn(); return connecteurs.peut(c, "envoi_achat") ? c.envoyerAchat(row, file) : ""; }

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

async function test(){ const c = conn(); return c ? c.test() : "Aucun logiciel comptable raccordé."; }

module.exports = { type, push, fec, sepa, test, vatCode: require("./connecteurs/pennylane").vatCode };
