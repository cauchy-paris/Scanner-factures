/* ---------- Dépôt des factures sur Chorus Pro par l'API officielle (PISTE) ----------
   Variables d'environnement Render (jamais dans le code ni dans le chat) :
     CHORUS_CLIENT_ID, CHORUS_CLIENT_SECRET   application PISTE (OAuth client_credentials)
     CHORUS_TECH_LOGIN, CHORUS_TECH_PASSWORD  compte technique Chorus Pro (en-tête cpro-account)
     CHORUS_SANDBOX=1                         facultatif : bac à sable PISTE (qualification)
     CHORUS_COORD_BANC_ID                     facultatif : coordonnées bancaires à utiliser s'il y en a plusieurs
   Valeurs par défaut = factures ITS Ville de Paris (skill depot-chorus-factures-ville-de-paris). */

const SANDBOX = /^(1|true|oui|yes)$/i.test(process.env.CHORUS_SANDBOX || "");
const OAUTH_URL = SANDBOX ? "https://sandbox-oauth.piste.gouv.fr/api/oauth/token" : "https://oauth.piste.gouv.fr/api/oauth/token";
const API_URL = SANDBOX ? "https://sandbox-api.piste.gouv.fr/" : "https://api.piste.gouv.fr/";

const DEFAULTS = {
  siretFournisseur: "91062207500018",     // GROUPE CAUCHY
  siretDestinataire: "21750001600019",    // VILLE DE PARIS
  numeroMarche: "20242024T12085",
  cadre: "A6_ETAT_ACOMPTE_VALIDE_FOURNISSEUR",
  typeTva: "TVA_SUR_ENCAISSEMENT",        // choix de Farid du 09/12/2026
  modePaiement: "VIREMENT"
};

function configured(){
  return !!(process.env.CHORUS_CLIENT_ID && process.env.CHORUS_CLIENT_SECRET && process.env.CHORUS_TECH_LOGIN && process.env.CHORUS_TECH_PASSWORD);
}
function fail(msg, status, extra){ const e = new Error(msg); e.status = status || 502; if (extra) e.detail = extra; return e; }

let tok = null, tokExp = 0;
async function token(){
  if (tok && Date.now() < tokExp) return tok;
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: process.env.CHORUS_CLIENT_ID, client_secret: process.env.CHORUS_CLIENT_SECRET, scope: "openid" });
  let r;
  try { r = await fetch(OAUTH_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body }); }
  catch (e) { throw fail("PISTE injoignable."); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw fail("PISTE refuse l'application (" + r.status + ") : vérifiez CHORUS_CLIENT_ID et CHORUS_CLIENT_SECRET" + (SANDBOX ? " (bac à sable)" : "") + "." + (j.error_description ? " " + j.error_description : ""), 502);
  tok = j.access_token; tokExp = Date.now() + Math.max(60, (+j.expires_in || 3600) - 60) * 1000;
  return tok;
}

// Appel d'une API Chorus Pro ; renvoie la réponse JSON, ou lève une erreur lisible
async function call(path, body){
  const account = Buffer.from(process.env.CHORUS_TECH_LOGIN + ":" + process.env.CHORUS_TECH_PASSWORD).toString("base64");
  const send = async () => fetch(API_URL + path, { method: "POST", body: JSON.stringify(body || {}), headers: {
    Authorization: "Bearer " + await token(), "cpro-account": account, "Content-Type": "application/json;charset=utf-8", Accept: "application/json" } });
  let r;
  try { r = await send(); if (r.status === 401) { tok = null; r = await send(); } }
  catch (e) { if (e.status) throw e; throw fail("Chorus Pro injoignable."); }
  const text = await r.text(); let j = {};
  try { j = text ? JSON.parse(text) : {}; } catch (e) { j = { libelle: text.slice(0, 300) }; }
  if (!r.ok || (j.codeRetour !== undefined && +j.codeRetour !== 0)) {
    const why = j.libelle || j.message || j.error || (j.httpMessage ? j.httpMessage + " " + (j.moreInformation || "") : "") || text.slice(0, 300);
    const hint = r.status === 401 || r.status === 403 ? " (compte technique ou abonnement PISTE à l'API Chorus Pro à vérifier)" : "";
    throw fail("Chorus Pro (" + path.replace(/^cpro\//, "") + ", " + r.status + ") : " + why + hint, r.status === 400 ? 400 : 502, j);
  }
  return j;
}

// Données fixes du compte, gardées en mémoire 1 h
let ctx = null, ctxExp = 0;
async function context(){
  if (ctx && Date.now() < ctxExp) return ctx;
  const four = await call("cpro/transverses/v1/recuperer/structures/actives/fournisseur", {});
  const list = four.listeStructures || [];
  const me = list.find(s => (s.identifiantStructure || s.identifiant) === DEFAULTS.siretFournisseur) || list[0];
  if (!me) throw fail("Le compte technique n'est rattaché à aucune structure fournisseur dans Chorus Pro.");
  const banc = await call("cpro/transverses/v1/recuperer/coordbanc/valides", { idStructure: me.idStructureCPP }).catch(e => ({ erreur: e.message }));
  const coords = banc.listeCoordonneeBancaire || [];
  const wanted = +process.env.CHORUS_COORD_BANC_ID || 0;
  const coord = coords.find(c => +c.idCoordonneeBancaire === wanted) || (coords.length === 1 ? coords[0] : null);
  const pj = await call("cpro/transverses/v1/recuperer/typespj", { codeLangue: "fr" }).catch(() => ({}));
  const types = pj.listeTypePieceJointe || [];
  const bcType = types.find(t => /bon.*commande/i.test(t.libelleTypePieceJointe || "")) || types.find(t => /COMMANDE/i.test(t.codeTypePieceJointe || ""));
  ctx = { fournisseur: { id: me.idStructureCPP, siret: me.identifiantStructure || me.identifiant || "", nom: me.designationStructure || me.raisonSociale || "" },
    coordonnees: coords.map(c => ({ id: c.idCoordonneeBancaire, nom: c.nomCoordonneeBancaire })), coord, coordErreur: banc.erreur || "",
    typeBC: bcType ? bcType.codeTypePieceJointe : "", typesPJ: types.map(t => t.codeTypePieceJointe + " = " + t.libelleTypePieceJointe) };
  ctxExp = Date.now() + 3600000;
  return ctx;
}

// Recherche des factures déjà déposées sous ce numéro (anti-doublon).
// Les factures de travaux (cadre A6) sont des « demandes de paiement » : on interroge les deux recherches.
const AUCUN = /GDP_MSG_11\.0(46|61)|aucun r[ée]sultat|aucune demande de paiement/i;
async function search(path, body){
  try { return await call(path, body); }
  catch (e) { if (AUCUN.test(e.message)) return {}; throw e; }
}
async function dejaDeposee(numero){
  const N = numero.toUpperCase(), out = [];
  const dp = await search("cpro/factures/v1/rechercher/demandePaiement", { numeroFacture: numero, roleUtilisateur: "FOURNISSEUR" });
  for (const f of dp.listeDemandePaiement || []) if (String(f.numeroDemandePaiement || f.numeroFacture || "").trim().toUpperCase() === N)
    out.push({ id: f.idDemandePaiement, numero: f.numeroDemandePaiement, statut: f.etatCourant || "", dateDepot: f.dateDepot || "", type: f.typeDemandePaiement || "", motif: String(f.commentaireEtatCourant || "").trim() });
  const fo = await search("cpro/factures/v1/rechercher/fournisseur", { numeroFacture: numero });
  for (const f of fo.listeFactures || []) if (String(f.numeroFacture || "").trim().toUpperCase() === N)
    out.push({ id: f.idFacture, numero: f.numeroFacture, statut: f.statut || f.statutFacture || "", dateDepot: f.dateDepot || "" });
  return out;
}

// Garde-fou : la recherche anti-doublon doit retrouver une facture que l'on sait déposée (F-2026-252, déposée à la main le 11/12/2026),
// sinon on ne dépose rien (une recherche muette laisserait passer des doublons).
const TEMOIN = process.env.CHORUS_FACTURE_TEMOIN || "F-2026-252";
let rechercheFiable = false;
async function verifierRecherche(){
  if (rechercheFiable) return;
  const r = await dejaDeposee(TEMOIN);
  if (!r.length) throw fail("Contrôle anti-doublon non fiable : la recherche Chorus ne retrouve pas " + TEMOIN + " (déjà déposée). Dépôt bloqué par sécurité.", 503);
  rechercheFiable = true;
}

// Test sans effet : jeton, structure, coordonnées bancaires, destinataire Ville de Paris
async function test(){
  const c = await context();
  const dest = await call("cpro/structures/v1/rechercher", { restreindreStructuresPrivees: false,
    structure: { identifiantStructure: DEFAULTS.siretDestinataire, typeIdentifiantStructure: "SIRET" }, parametres: { nbResultatsParPage: 5, pageResultatDemandee: 1 } }).catch(e => ({ erreur: e.message }));
  const d = (dest.listeStructures || [])[0];
  // contrôle de la recherche anti-doublon sur une facture déjà déposée à la main (F-2026-252, 11/12/2026)
  const recherche = await dejaDeposee("F-2026-252").catch(e => ({ erreur: e.message }));
  return { rechercheF2026_252: recherche, ok: true, environnement: SANDBOX ? "bac à sable" : "production", fournisseur: c.fournisseur, coordonneesBancaires: c.coordonnees,
    coordonneesChoisies: c.coord ? c.coord.idCoordonneeBancaire : (c.coordonnees.length > 1 ? "plusieurs : définir CHORUS_COORD_BANC_ID" : "aucune (champ omis au dépôt)"),
    coordErreur: c.coordErreur || undefined, typePieceJointeBC: c.typeBC || "introuvable", typesPJ: c.typesPJ,
    destinataire: d ? { siret: d.identifiantStructure, nom: d.designationStructure, id: d.idStructureCPP } : { erreur: dest.erreur || "Ville de Paris introuvable" } };
}

const n2 = v => Math.round(+String(v).replace(",", ".") * 100) / 100;
const isPdf = b => b.length > 4 && b.slice(0, 4).toString("latin1") === "%PDF";
// Chorus refuse certains PDF/A générés par ITS : neutralisation de même longueur (comme en dépôt manuel)
function unPdfA(buf){
  let s = buf.toString("latin1");
  if (!/pdfaid|\/pdfa\/ns\/id\//.test(s)) return buf;
  s = s.replace(/pdfaid/g, "pdfxxd").replace(/\/pdfa\/ns\/id\//g, "/xxxx/ns/id/");
  return Buffer.from(s, "latin1");
}
async function addFile(buf, name){
  const j = await call("cpro/transverses/v1/ajouter/fichier", { pieceJointeFichier: buf.toString("base64"), pieceJointeNom: name,
    pieceJointeTypeMime: "application/pdf", pieceJointeExtension: "PDF" });
  if (!j.pieceJointeId) throw fail("Chorus Pro n'a pas renvoyé d'identifiant pour " + name + ".");
  return j.pieceJointeId;
}

/* Dépôt d'une facture. b = { numeroFacture, dateFacture (AAAA-MM-JJ ou JJ/MM/AAAA), montantHT, montantTVA, montantTTC, numeroBC,
   objet?, facture: { nom, base64 }, bc: { nom, base64 }, verifier? (true = tout contrôler sans rien envoyer), force? } */
async function deposer(b){
  const numero = String(b.numeroFacture || "").trim();
  if (!/^[A-Z0-9][\w\-\/]{2,30}$/i.test(numero)) throw fail("Numéro de facture invalide.", 400);
  let date = String(b.dateFacture || "").trim();
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date); if (m) date = m[3] + "-" + m[2] + "-" + m[1];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw fail("Date de facture invalide (AAAA-MM-JJ).", 400);
  const bcNum = String(b.numeroBC || "").replace(/\s+/g, "");
  if (!/^\d{6,12}$/.test(bcNum)) throw fail("Numéro de bon de commande (engagement) manquant ou invalide : jamais de dépôt sans BC.", 400);
  const ht = n2(b.montantHT), tva = n2(b.montantTVA), ttc = n2(b.montantTTC);
  if (!(ht > 0) || !(tva >= 0) || !(ttc > 0)) throw fail("Montants invalides.", 400);
  if (Math.abs(ht + tva - ttc) > 0.011) throw fail("Contrôle HT + TVA = TTC en échec (" + ht + " + " + tva + " ≠ " + ttc + ").", 400);
  const fac = Buffer.from(String((b.facture && b.facture.base64) || ""), "base64");
  const bc = Buffer.from(String((b.bc && b.bc.base64) || ""), "base64");
  if (!isPdf(fac)) throw fail("PDF de la facture absent ou illisible.", 400);
  if (!isPdf(bc)) throw fail("PDF du bon de commande absent ou illisible : jamais de dépôt sans BC.", 400);
  const rate = Math.round(tva / ht * 1000) / 10; // 20, 10, 5.5…

  const c = await context();
  // Coordonnées bancaires : facultatives (aucune n'est enregistrée dans Chorus pour Groupe Cauchy au 11/12/2026, comme en dépôt manuel)
  if (!c.coord && c.coordonnees.length > 1) throw fail("Plusieurs coordonnées bancaires dans Chorus Pro : définir CHORUS_COORD_BANC_ID dans Render.", 409);
  if (!c.typeBC) throw fail("Type de pièce jointe « Bon de commande » introuvable dans Chorus Pro.", 502);

  await verifierRecherche();
  const deja = await dejaDeposee(numero);
  if (deja.length && !b.force) return { ok: false, deja: true, numeroFacture: numero, factures: deja, message: "Facture " + numero + " déjà déposée sur Chorus Pro : rien n'a été envoyé." };

  const facName = (String((b.facture && b.facture.nom) || numero).replace(/\.pdf$/i, "").replace(/[^\w\- .]+/g, "_").slice(0, 80) || numero) + ".pdf";
  const bcName = ("BC " + bcNum).replace(/\s/g, "_") + ".pdf";
  // Factures de travaux : API FacturesTravaux (cpro/facturesTravaux/v1/soumettre). factures/v1/soumettre refuse les cadres A4 à A8.
  // La facture part en base64 dans pieceJointePrincipale ; le BC est d'abord ajouté par transverses/ajouter/fichier.
  const body = {
    cadreDeFacturation: { cadreFacturation: b.cadre || DEFAULTS.cadre },
    deposant: { idStructureDeposant: c.fournisseur.id, roleDeposant: "FOURNISSEUR" },
    destinataire: { codeDestinataire: b.siretDestinataire || DEFAULTS.siretDestinataire },
    formatDepot: "PDF_NON_SIGNE",
    fournisseur: Object.assign({ idStructureFournisseur: c.fournisseur.id }, c.coord ? { idCoordonneesBancairesFournisseur: c.coord.idCoordonneeBancaire } : {}),
    identification: { dateFacture: date, numeroFactureSaisi: numero },
    ligneTva: [{ ligneTvaTauxManuel: rate, ligneTvaMontantBaseHtParTaux: ht, ligneTvaMontantTvaParTaux: tva }],
    montantsTotaux: { montantHtTotal: ht, montantTVA: tva, montantTtcTotal: ttc, montantAPayer: ttc },
    pieceJointePrincipale: { pieceJointePrincipaleDesignation: facName, fichierPieceJointePrincipale: "" },
    pieceJointeComplementaire: [{ pieceJointeComplementaireDesignation: "BC " + bcNum, pieceJointeComplementaireType: c.typeBC, pieceJointeComplementaireId: 0 }],
    references: { deviseFactureTravaux: "EUR", modePaiement: DEFAULTS.modePaiement, typeTva: b.typeTva || DEFAULTS.typeTva,
      numeroMarche: b.numeroMarche || DEFAULTS.numeroMarche, numeroBonCommande: bcNum }
  };
  if (b.verifier) return { ok: true, verifier: true, environnement: SANDBOX ? "bac à sable" : "production", message: "Contrôles réussis, rien n'a été envoyé.", requete: body };

  body.pieceJointeComplementaire[0].pieceJointeComplementaireId = await addFile(bc, bcName);
  body.pieceJointePrincipale.fichierPieceJointePrincipale = unPdfA(fac).toString("base64");
  const r = await call("cpro/facturesTravaux/v1/soumettre", body);
  return { ok: true, environnement: SANDBOX ? "bac à sable" : "production", numeroFacture: numero, idFactureTravaux: r.idFactureTravaux,
    numeroChorus: r.numeroFactureTravaux, statut: r.statutFactureTravaux, dateDepot: r.dateDepotFactureTravaux, empreinteCertificatDepot: r.empreinteCertificatDepot || "" };
}

// Motif d'un rejet, d'une suspension… : commentaire laissé par le destinataire dans l'historique des statuts (« Suivi de traitement » du site)
const BLOQUE = /SUSPEN|REJET|REFUS|RECYCL|ANNUL/i;
async function motifHistorique(id, statutCourant){
  const h = await call("cpro/factures/v1/consulter/historique", { idFacture: id });
  const list = ((h.historiquesDesStatuts || {}).histoStatut || []).filter(x => String(x.histoStatutCommentaire || "").trim());
  const memes = list.filter(x => x.histoStatutCode === statutCourant), choix = memes.length ? memes : list.filter(x => BLOQUE.test(x.histoStatutCode || ""));
  // le passage le plus récent dans ce statut
  choix.sort((a, b) => (Date.parse(b.histoStatutDatePassage) || 0) - (Date.parse(a.histoStatutDatePassage) || 0) || (+b.histoStatutId || 0) - (+a.histoStatutId || 0));
  return choix.length ? { motif: String(choix[0].histoStatutCommentaire).trim(), motifDate: choix[0].histoStatutDatePassage || "" } : {};
}

// Factures déjà déposées (pour suivi) : statut d'une facture par numéro, avec le motif si elle est rejetée, suspendue…
async function statut(numero){
  const factures = await dejaDeposee(numero);
  for (const f of factures) {
    if (!BLOQUE.test(f.statut) || !f.id) continue;
    try { const m = await motifHistorique(f.id, f.statut); if (m.motif) Object.assign(f, m); else f.motif = f.motif || ""; }
    catch (e) { f.motif = f.motif || ""; if (!f.motif) f.motifErreur = e.message; }   // le statut reste utile même sans le motif
  }
  return { numeroFacture: numero, factures };
}

module.exports = { configured, test, deposer, statut, SANDBOX };
