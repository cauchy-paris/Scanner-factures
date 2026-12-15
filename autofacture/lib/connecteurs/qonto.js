// Connecteur Qonto (API, identifiant + clé secrète de l'organisation) : opérations y compris « en attente »,
// justificatif joint à l'opération, factures électroniques reçues, demandes de virement (validées dans Qonto
// par un responsable avec sa double authentification : rien ne part sans lui).
"use strict";
const crypto = require("crypto");
const store = require("../store");

const QONTO = "https://thirdparty.qonto.com/v2";
const cfg = () => store.load().raccordements.banque;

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
async function mouvements(from, to){
  {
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
}

async function joindre(transactionId, buf, mime, name){
  const t = (await qonto("/transactions/" + transactionId)).transaction || {};
  if ((t.attachment_ids || []).length) return { status: "deja" };
  const fd = new FormData(); fd.append("file", new Blob([buf], { type: mime }), name);
  await qonto("/transactions/" + transactionId + "/attachments", { method: "POST", body: fd, headers: { "X-Qonto-Idempotency-Key": idem(transactionId + ":" + name + ":" + buf.length) } });
  return { status: "joint" };
}

// Factures électroniques fournisseurs reçues sur Qonto
const money = v => +((v && v.value) || v || 0);
async function efactures(from){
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
async function fichierEfacture(id){
  const a = (await qonto("/attachments/" + encodeURIComponent(id))).attachment || {};
  if (!a.url) throw new Error("PDF introuvable dans Qonto.");
  const r = await fetch(a.url); if (!r.ok) throw new Error("Téléchargement Qonto impossible (" + r.status + ").");
  return { buf: Buffer.from(await r.arrayBuffer()), type: a.file_content_type || "application/pdf", name: a.file_name || "facture.pdf" };
}

// Demande de virement (à valider par un responsable dans Qonto, avec sa double authentification : rien ne part sans lui)
async function preparerVirement({ iban, nom, montant, reference, note }){
  const body = { request_multi_transfer: { note: note || "Préparé par AutoFacture", transfers: [{ amount: Math.abs(montant).toFixed(2), currency: "EUR",
    credit_iban: String(iban).replace(/\s+/g, ""), credit_account_name: String(nom).slice(0, 140), credit_account_currency: "EUR", reference: String(reference).slice(0, 140) }] } };
  const j = await qonto("/requests/multi_transfers", { method: "POST", headers: { "Content-Type": "application/json", "X-Qonto-Idempotency-Key": idem("vir:" + iban + ":" + montant + ":" + reference) }, body: JSON.stringify(body) });
  return (j.request_multi_transfer || {}).id || "";
}

async function test(){ accounts = null; const a = await qAccounts(); return "Qonto accessible : " + a.map(x => (x.name || "compte") + " (" + (+x.balance || 0).toFixed(2).replace(".", ",") + " €)").join(", ") + "."; }
function reset(){ accounts = null; }

module.exports = {
  id: "qonto", nom: "Qonto", familles: ["banque"],
  capacites: ["mouvements", "justificatif", "efactures", "virement"],
  champs: [{ cle: "login", libelle: "Identifiant de l'organisation" }, { cle: "secret", libelle: "Clé secrète API", secret: true }, { cle: "validationUrl", libelle: "Lien de validation des virements (facultatif)" }],
  mouvements, joindre, efactures, fichierEfacture, preparerVirement, test, reset,
};
