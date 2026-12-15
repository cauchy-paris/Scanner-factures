// Compte bancaire : Qonto (API, clé secrète) ou relevés importés (CSV/OFX) pour toutes les autres banques.
// Sert au rapprochement facture ↔ paiement, au dépôt du justificatif sur l'opération (Qonto),
// aux factures électroniques reçues (Qonto) et aux demandes de virement à valider (Qonto).
"use strict";
const crypto = require("crypto");
const store = require("./store");

const QONTO = "https://thirdparty.qonto.com/v2";
const cfg = () => store.load().raccordements.banque;
const type = () => cfg().type || "aucune";

async function qonto(path, opts = {}){
  const c = cfg(), secret = store.unseal(c.secret);
  if (!c.login || !secret) throw Object.assign(new Error("Clé API Qonto absente : Administration › Raccordements › Banque."), { status: 400 });
  const r = await fetch(QONTO + path, Object.assign({}, opts, { headers: Object.assign({ Authorization: c.login + ":" + secret, Accept: "application/json" }, opts.headers || {}) }));
  if (!r.ok) {
    const j = await r.json().catch(() => null);
    const d = j && ((j.errors && j.errors[0] && (j.errors[0].detail || j.errors[0].code)) || j.message);
    throw Object.assign(new Error(r.status === 401 ? "Qonto refuse la clé API (identifiant ou clé secrète)." : "Qonto a répondu " + r.status + (d ? " : " + d : "")), { status: r.status });
  }
  return r.json().catch(() => ({}));
}
const idem = s => crypto.createHash("sha256").update(s).digest("hex").slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, "$1-$2-$3-$4-$5");

let accounts = null;
async function qAccounts(){ if (!accounts) accounts = ((await qonto("/organization")).organization || {}).bank_accounts || []; return accounts; }

// Opérations entre deux dates (AAAA-MM-JJ), y compris celles « en attente »
async function listTransactions(from, to){
  if (type() === "qonto") {
    const out = [];
    for (const a of await qAccounts()) {
      for (let page = 1; page && page < 60; ) {
        const q = new URLSearchParams({ bank_account_id: a.id, per_page: "100", page: String(page), emitted_at_from: from + "T00:00:00.000Z", emitted_at_to: to + "T23:59:59.999Z" });
        q.append("status[]", "completed"); q.append("status[]", "pending");
        const j = await qonto("/transactions?" + q);
        for (const t of j.transactions || []) {
          const signe = t.side === "debit" ? -1 : 1;
          out.push({ id: t.id, date: String(t.settled_at || t.emitted_at || "").slice(0, 10), montant: +(signe * Math.abs(+t.amount)).toFixed(2),
            libelle: t.label || "", reference: t.reference || "", statut: t.status, compte: a.name || a.iban || "",
            justificatif: (t.attachment_ids || []).length > 0, categorie: t.category || "", operation: t.operation_type || "" });
        }
        page = j.meta && j.meta.next_page;
      }
    }
    return out;
  }
  if (type() === "releve") return store.load().releve.filter(t => t.date >= from && t.date <= to).map(t => ({ ...t, justificatif: !!t.justificatif }));
  return [];
}

async function attach(transactionId, buf, mime, name){
  if (type() === "releve") { const t = store.load().releve.find(x => x.id === transactionId); if (t) t.justificatif = name; return { status: "joint" }; }
  if (type() !== "qonto") return { status: "absent" };
  const t = (await qonto("/transactions/" + transactionId)).transaction || {};
  if ((t.attachment_ids || []).length) return { status: "deja" };
  const fd = new FormData(); fd.append("file", new Blob([buf], { type: mime }), name);
  await qonto("/transactions/" + transactionId + "/attachments", { method: "POST", body: fd, headers: { "X-Qonto-Idempotency-Key": idem(transactionId + ":" + name + ":" + buf.length) } });
  return { status: "joint" };
}

// Factures électroniques fournisseurs reçues sur Qonto
const money = v => +((v && v.value) || v || 0);
async function einvoices(from){
  if (type() !== "qonto") return [];
  const out = [];
  for (let page = 1; page && page < 50; ) {
    const j = await qonto("/supplier_invoices?per_page=100&page=" + page);
    for (const x of j.supplier_invoices || []) {
      if (x.source !== "e_invoicing" && !x.is_einvoice) continue;
      const date = String(x.issue_date || x.created_at || "").slice(0, 10);
      if (from && date < from) continue;
      const s = x.is_credit_note ? -1 : 1, ttc = s * Math.abs(money(x.total_amount)), tva = s * Math.abs(money(x.total_tax_amount));
      out.push({ id: x.id, fournisseur: x.supplier_name || (x.seller && x.seller.name) || "", numero: x.invoice_number || "", date, echeance: String(x.due_date || "").slice(0, 10),
        ttc, tva, ht: x.total_amount_excluding_taxes ? s * Math.abs(money(x.total_amount_excluding_taxes)) : +(ttc - tva).toFixed(2),
        attachmentId: x.display_attachment_id || x.attachment_id || "", iban: (x.supplier_snapshot && x.supplier_snapshot.iban) || x.iban || "" });
    }
    page = j.meta && j.meta.next_page;
  }
  return out;
}
async function attachmentFile(id){
  const a = (await qonto("/attachments/" + encodeURIComponent(id))).attachment || {};
  if (!a.url) throw new Error("PDF introuvable dans Qonto.");
  const r = await fetch(a.url); if (!r.ok) throw new Error("Téléchargement Qonto impossible (" + r.status + ").");
  return { buf: Buffer.from(await r.arrayBuffer()), type: a.file_content_type || "application/pdf", name: a.file_name || "facture.pdf" };
}

// Demande de virement (à valider par un responsable dans Qonto, avec sa double authentification : rien ne part sans lui)
async function transferRequest({ iban, nom, montant, reference, note }){
  if (type() !== "qonto") throw Object.assign(new Error("Demandes de virement disponibles avec Qonto seulement (sinon : export SEPA)."), { status: 400 });
  const body = { request_multi_transfer: { note: note || "Préparé par Scanner", transfers: [{ amount: Math.abs(montant).toFixed(2), currency: "EUR",
    credit_iban: String(iban).replace(/\s+/g, ""), credit_account_name: String(nom).slice(0, 140), credit_account_currency: "EUR", reference: String(reference).slice(0, 140) }] } };
  const j = await qonto("/requests/multi_transfers", { method: "POST", headers: { "Content-Type": "application/json", "X-Qonto-Idempotency-Key": idem("vir:" + iban + ":" + montant + ":" + reference) }, body: JSON.stringify(body) });
  return (j.request_multi_transfer || {}).id || "";
}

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
function importStatement(text, fileName){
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

async function test(){
  if (type() === "qonto") { accounts = null; const a = await qAccounts(); return "Qonto accessible : " + a.map(x => (x.name || "compte") + " (" + (+x.balance || 0).toFixed(2).replace(".", ",") + " €)").join(", ") + "."; }
  if (type() === "releve") return store.load().releve.length + " opérations importées depuis les relevés.";
  return "Aucune banque raccordée.";
}
function reset(){ accounts = null; }

module.exports = { type, listTransactions, attach, einvoices, attachmentFile, transferRequest, importStatement, test, reset, parseCsv };
