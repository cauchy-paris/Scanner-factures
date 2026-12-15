// Connecteurs : chaque banque ou logiciel comptable est un module qui déclare ce qu'il sait faire (« capacités »).
// Le reste de l'appli ne demande jamais « est-ce Qonto ? » mais « la banque raccordée sait-elle joindre un justificatif ? ».
// Ajouter une banque ou un logiciel = ajouter un fichier ici, sans toucher au traitement des factures.
//
// Interface d'un connecteur :
//   id, nom, familles (["banque"] et/ou ["compta"]), capacites (liste ci-dessous), champs (réglages demandés à l'admin)
//   test()                                   → message lisible si le raccordement marche, sinon lève une erreur
//   mouvements(du, au)                       → [{ id, date, montant (signé), libelle, reference, statut, compte, justificatif }]
//   joindre(idOperation, buf, mime, nom)     → { status: "joint" | "deja" | "absent" }
//   efactures(du), fichierEfacture(id)       → factures électroniques reçues et leur PDF
//   preparerVirement({ iban, nom, montant, reference, note }) → identifiant de la demande (validée par le client chez sa banque)
//   envoyerAchat(ligne, fichier)             → libellé du résultat (facture d'achat transmise au logiciel)
//   importer(texte, nomFichier)              → { lues, ajoutees } (relevé CSV/OFX)
//   reset()                                  → oublie les données en cache après un changement de réglage
"use strict";
const store = require("../store");

const CAPACITES = {
  mouvements: "Lire les opérations bancaires",
  justificatif: "Joindre la facture à l'opération",
  efactures: "Récupérer les factures électroniques reçues",
  virement: "Préparer les virements fournisseurs (validés par le client)",
  envoi_achat: "Envoyer les factures d'achat au logiciel",
  rapprochement: "Rapprocher opérations et factures dans le logiciel",
  vente: "Créer les factures de vente et les situations",
  import_releve: "Importer des relevés CSV/OFX",
  export_fec: "Exporter les écritures (FEC)",
};

const LISTE = [require("./qonto"), require("./releve"), require("./pennylane"), require("./email"), require("./export")];
for (const c of LISTE) for (const k of c.capacites) if (!CAPACITES[k]) throw new Error("Connecteur " + c.id + " : capacité inconnue " + k);

// Raccordements prévus, affichés à l'admin mais pas encore choisissables
const PREVUS = [
  { id: "pennylane-banque", nom: "Pennylane (opérations bancaires et rapprochement)", familles: ["banque"], capacites: ["mouvements", "justificatif", "rapprochement"] },
  { id: "agregateur", nom: "Toutes les banques via un agrégateur agréé (Bridge, Powens, Tink…)", familles: ["banque"], capacites: ["mouvements", "virement"] },
  { id: "pennylane-ventes", nom: "Pennylane : factures de vente et situations", familles: ["compta"], capacites: ["vente", "rapprochement"] },
];

const VIDE = { banque: "aucune", compta: "aucun" };
function parId(id){ return LISTE.find(c => c.id === id) || null; }
function ids(famille){ return [VIDE[famille], ...LISTE.filter(c => c.familles.includes(famille)).map(c => c.id)]; }
// Connecteur raccordé pour une famille (null si aucun)
function actif(famille){ const t = store.load().raccordements[famille].type; const c = parId(t); return c && c.familles.includes(famille) ? c : null; }
const peut = (c, cap) => !!c && c.capacites.includes(cap);
function catalogue(){
  const vue = (c, etat) => ({ id: c.id, nom: c.nom, familles: c.familles, etat, capacites: c.capacites.map(k => ({ id: k, libelle: CAPACITES[k] })), champs: c.champs || [] });
  return { capacites: CAPACITES, connecteurs: [...LISTE.map(c => vue(c, "disponible")), ...PREVUS.map(c => vue(c, "prévu"))] };
}

module.exports = { CAPACITES, LISTE, parId, ids, actif, peut, catalogue };
