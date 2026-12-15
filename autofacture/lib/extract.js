// Lecture d'un justificatif (PDF, photo) par Claude : est-ce une facture ? fournisseur, date, montants, TVA, catégorie…
// La clé API Anthropic de la société est saisie par l'administrateur (Raccordements › Lecture des factures).
"use strict";
const Anthropic = require("@anthropic-ai/sdk").default;
const store = require("./store");

const SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["est_facture", "type_document", "motif", "fournisseur", "numero", "date", "echeance", "ht", "tva", "ttc", "taux_tva", "devise",
    "categorie", "destinataire", "destinataire_est_la_societe", "iban", "deja_payee", "lisible", "remarque"],
  properties: {
    est_facture: { type: "boolean", description: "true pour une facture, un avoir, un ticket de caisse ou un reçu de paiement ; false pour un devis, des CGV, une publicité, un relevé, un bon de commande ou de livraison, etc." },
    type_document: { type: "string", enum: ["facture", "avoir", "ticket", "recu", "devis", "bon_de_commande", "bon_de_livraison", "releve", "conditions_generales", "publicite", "autre"] },
    motif: { type: "string", description: "Si est_facture est false, ou si un doute subsiste : explication courte en français. Sinon chaîne vide." },
    fournisseur: { type: "string", description: "Nom commercial court du vendeur en MAJUSCULES, sans forme juridique (ex. LEROY MERLIN, AMAZON, TOTALENERGIES)." },
    numero: { type: "string", description: "Numéro de facture ou de ticket, chaîne vide s'il n'y en a pas." },
    date: { type: "string", description: "Date d'émission au format AAAA-MM-JJ, chaîne vide si illisible." },
    echeance: { type: "string", description: "Date d'échéance de paiement AAAA-MM-JJ, chaîne vide si absente." },
    ht: { type: "number", description: "Total hors taxes (négatif pour un avoir)." },
    tva: { type: "number", description: "Montant total de TVA (négatif pour un avoir), 0 si aucune." },
    ttc: { type: "number", description: "Total toutes taxes comprises payé ou à payer (négatif pour un avoir)." },
    taux_tva: { type: "number", description: "Taux principal de TVA en pourcentage (20, 10, 5.5, 2.1 ou 0)." },
    devise: { type: "string", description: "Code ISO de la devise, EUR le plus souvent." },
    categorie: { type: "string", description: "Une des catégories proposées, exactement comme écrite." },
    destinataire: { type: "string", description: "Nom du client facturé tel qu'écrit sur le document, chaîne vide si absent." },
    destinataire_est_la_societe: { type: "boolean", description: "true si le client facturé est la société indiquée (ou si aucun client n'est indiqué, cas des tickets) ; false s'il s'agit clairement d'une autre entreprise ou d'un particulier." },
    iban: { type: "string", description: "IBAN du fournisseur s'il figure sur la facture, sans espaces, sinon chaîne vide." },
    deja_payee: { type: "boolean", description: "true si le document indique qu'il est déjà réglé (ticket, « payé », « acquittée », prélèvement effectué, paiement par carte)." },
    lisible: { type: "boolean", description: "false si le document est trop flou, coupé ou illisible pour lire les montants avec certitude." },
    remarque: { type: "string", description: "Tout point qui mérite une vérification humaine, en une phrase, sinon chaîne vide." },
  },
};

function client(){
  const ia = store.load().raccordements.ia;
  const key = store.unseal(ia.apiKey) || process.env.ANTHROPIC_API_KEY;
  if (!key) throw Object.assign(new Error("Clé API Anthropic absente : Administration › Raccordements › Lecture des factures."), { status: 400 });
  return { c: new Anthropic({ apiKey: key, maxRetries: 3, timeout: 180000 }), model: ia.modele || "claude-opus-5-5" };
}

function prompt(){
  const db = store.load(), s = db.societe;
  const cats = (db.reglages.categories || []).map(c => c.nom);
  return "Tu lis un justificatif d'achat pour la comptabilité de la société « " + (s.nom || "la société") + " »" +
    (s.siren ? " (SIREN " + s.siren + ")" : "") + ((s.alias || []).length ? ", aussi appelée " + s.alias.join(", ") : "") + ".\n" +
    "Extrais les informations demandées. Les montants sont des nombres (point décimal). Vérifie que HT + TVA = TTC ; si le document ne donne pas le HT, calcule-le.\n" +
    "Choisis la catégorie la plus proche parmi : " + cats.join(" ; ") + ".\n" +
    "Si le document n'est pas une facture, un avoir, un ticket ou un reçu, mets est_facture à false et explique pourquoi dans motif.";
}

// Renvoie l'objet extrait (champs du SCHEMA)
async function read(buf, mime){
  if (process.env.SCANNER_FAUSSE_LECTURE) return JSON.parse(process.env.SCANNER_FAUSSE_LECTURE);   // tests automatiques uniquement
  const { c, model } = client();
  const media = mime === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: buf.toString("base64") } }
    : { type: "image", source: { type: "base64", media_type: mime === "image/png" ? "image/png" : mime === "image/webp" ? "image/webp" : "image/jpeg", data: buf.toString("base64") } };
  const req = {
    model, max_tokens: 4000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    system: prompt(),
    messages: [{ role: "user", content: [media, { type: "text", text: "Lis ce justificatif et renvoie le JSON demandé." }] }],
  };
  let r;
  try {
    // repli automatique sur un autre modèle si le premier décline (paramètre « fallbacks »)
    r = await c.beta.messages.create({ ...req, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
  } catch (e) {
    if (e && e.status === 400 && /fallback/i.test(String(e.message))) r = await c.messages.create(req);
    else throw explain(e);
  }
  if (r.stop_reason === "refusal") throw new Error("La lecture automatique a été refusée pour ce document.");
  if (r.stop_reason === "max_tokens") throw new Error("Lecture interrompue (document trop long).");
  const text = (r.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  try { return JSON.parse(text); } catch (e) { throw new Error("Réponse de lecture illisible."); }
}
function explain(e){
  const s = e && e.status;
  if (s === 401) return new Error("Clé API Anthropic refusée : vérifiez-la dans Raccordements.");
  if (s === 429) return new Error("Trop de lectures en même temps : réessai au prochain traitement.");
  if (s === 400 && /credit|billing/i.test(String(e.message))) return new Error("Crédit Anthropic épuisé : rechargez le compte (console.anthropic.com).");
  return new Error("Lecture automatique impossible : " + ((e && e.message) || "erreur inconnue").slice(0, 200));
}

async function test(){
  const { c, model } = client();
  await c.models.retrieve(model);
  return "Lecture des factures prête (modèle " + model + ").";
}

module.exports = { read, test, SCHEMA };
