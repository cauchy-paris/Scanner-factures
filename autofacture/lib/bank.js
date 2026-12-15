// Banque raccordée : façade sur le connecteur choisi par l'administrateur (voir lib/connecteurs).
// Sert au rapprochement facture ↔ paiement, au dépôt du justificatif sur l'opération,
// aux factures électroniques reçues et aux demandes de virement à valider par le client.
"use strict";
const store = require("./store");
const connecteurs = require("./connecteurs");
const releve = require("./connecteurs/releve");

const conn = () => connecteurs.actif("banque");
const type = () => store.load().raccordements.banque.type || "aucune";
const can = cap => connecteurs.peut(conn(), cap);

// Opérations entre deux dates (AAAA-MM-JJ), y compris celles « en attente »
async function listTransactions(from, to){ return can("mouvements") ? conn().mouvements(from, to) : []; }
async function attach(transactionId, buf, mime, name){ return can("justificatif") ? conn().joindre(transactionId, buf, mime, name) : { status: "absent" }; }
async function einvoices(from){ return can("efactures") ? conn().efactures(from) : []; }
async function attachmentFile(id){ if (!can("efactures")) throw new Error("La banque raccordée ne fournit pas de factures électroniques."); return conn().fichierEfacture(id); }
async function transferRequest(v){
  if (!can("virement")) throw Object.assign(new Error("La banque raccordée ne prépare pas de virements (utilisez l'export SEPA)."), { status: 400 });
  return conn().preparerVirement(v);
}
function importStatement(text, fileName){ return releve.importer(text, fileName); }
async function test(){ const c = conn(); return c ? c.test() : "Aucune banque raccordée."; }
function reset(){ for (const c of connecteurs.LISTE) if (c.reset) c.reset(); }

module.exports = { type, can, listTransactions, attach, einvoices, attachmentFile, transferRequest, importStatement, test, reset, parseCsv: releve.parseCsv };
