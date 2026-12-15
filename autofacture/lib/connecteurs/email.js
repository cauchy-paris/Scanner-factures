// Connecteur « adresse de collecte » : la plupart des logiciels comptables (Pennylane, Tiime, Dext, Indy, Axonaut,
// Sage, Cegid, Quickbooks…) donnent une adresse où envoyer les factures d'achat ; le PDF y part depuis la boîte de la société.
"use strict";
const store = require("../store");
const mail = require("../mail");

const cfg = () => store.load().raccordements.compta;
async function envoyerAchat(row, file){
  const to = cfg().email; if (!to) throw new Error("Adresse de collecte du logiciel comptable absente.");
  await mail.send({ to, subject: "Facture " + row.fournisseur + " " + (row.numero || "") + " du " + row.date.split("-").reverse().join("/"),
    text: "Facture fournisseur envoyée par AutoFacture.\nFournisseur : " + row.fournisseur + "\nNuméro : " + (row.numero || "—") + "\nDate : " + row.date + "\nHT : " + row.ht.toFixed(2) + " €  TVA : " + row.tva.toFixed(2) + " €  TTC : " + row.ttc.toFixed(2) + " €\nCatégorie : " + (row.categorie || "—"),
    attachments: [{ name: file.name, type: file.type, data: file.buf }] });
  return "envoyée à " + to;
}
async function test(){ if (!mail.canSend()) throw new Error("La boîte mail raccordée ne permet pas d'envoyer (ajoutez le serveur SMTP)."); return "Les factures seront envoyées à " + cfg().email + "."; }

module.exports = {
  id: "email", nom: "Adresse de collecte du logiciel comptable", familles: ["compta"],
  capacites: ["envoi_achat"], champs: [{ cle: "email", libelle: "Adresse de collecte" }],
  envoyerAchat, test,
};
