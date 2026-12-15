// Base de données de l'appli : un fichier JSON sur le disque persistant du serveur (DATA_DIR).
// Écriture atomique (fichier temporaire puis renommage) et file d'attente : deux écritures ne s'écrasent jamais.
// Les secrets (mots de passe de boîte mail, clés API, jetons OAuth) sont chiffrés en AES-256-GCM avec APP_SECRET.
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const DB_FILE = path.join(DATA_DIR, "scanner.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULT_CATEGORIES = [
  { nom: "Achats de marchandises et matériaux", compte: "601000" },
  { nom: "Sous-traitance", compte: "604000" },
  { nom: "Carburant", compte: "606140" },
  { nom: "Petit équipement et fournitures", compte: "606300" },
  { nom: "Fournitures de bureau", compte: "606400" },
  { nom: "Locations et loyers", compte: "613200" },
  { nom: "Location de matériel", compte: "613500" },
  { nom: "Entretien et réparations", compte: "615000" },
  { nom: "Assurances", compte: "616000" },
  { nom: "Honoraires", compte: "622600" },
  { nom: "Publicité et communication", compte: "623000" },
  { nom: "Transports et déplacements", compte: "625100" },
  { nom: "Restaurants et réceptions", compte: "625700" },
  { nom: "Télécom et internet", compte: "626000" },
  { nom: "Frais bancaires", compte: "627000" },
  { nom: "Logiciels et abonnements", compte: "651100" },
  { nom: "Autres charges", compte: "628000" },
];

function emptyDb(){
  return {
    version: 2,
    societe: { nom: "", siren: "", tva: "", adresse: "", alias: [] },
    users: [], sessions: [], oauthStates: [],
    raccordements: {
      ia: { apiKey: null, modele: "claude-opus-5-5" },
      stockage: { type: "interne" },          // interne | onedrive | gdrive
      mail: { type: "aucun" },                // aucun | imap | microsoft | google
      banque: { type: "aucune" },             // aucune | qonto | releve
      compta: { type: "aucun" },              // aucun | pennylane | email | export
      microsoft: { clientId: "", clientSecret: null, tenant: "common", refresh: null, compte: "" },
      google: { clientId: "", clientSecret: null, refresh: null, compte: "" },
    },
    reglages: {
      racine: "Comptabilité/Factures", heure: "07:30", auto: true, joursMail: 30, delaiPaiement: 7,
      preparerVirements: false, categories: DEFAULT_CATEGORIES, comptes: { fournisseur: "401000", tva: "445660", journal: "ACH" },
    },
    depenses: [], documents: {}, mailsVus: {}, efactures: {}, releve: [], virements: {}, traitements: [], journal: [],
  };
}

let db = null;
function load(){
  if (db) return db;
  try { db = Object.assign(emptyDb(), JSON.parse(fs.readFileSync(DB_FILE, "utf8"))); }
  catch (e) { if (e.code !== "ENOENT") throw new Error("Base illisible (" + DB_FILE + ") : " + e.message); db = emptyDb(); }
  // compléter les réglages ajoutés dans une version plus récente
  const d = emptyDb();
  for (const k of Object.keys(d.raccordements)) db.raccordements[k] = Object.assign({}, d.raccordements[k], db.raccordements[k]);
  db.reglages = Object.assign({}, d.reglages, db.reglages);
  return db;
}

let writing = Promise.resolve();
function save(){
  const snapshot = JSON.stringify(load(), null, 1);
  writing = writing.then(() => new Promise((ok) => {
    const tmp = DB_FILE + "." + process.pid + ".tmp";
    fs.writeFile(tmp, snapshot, err => {
      if (err) { console.error("Écriture de la base impossible :", err.message); return ok(); }
      fs.rename(tmp, DB_FILE, e2 => { if (e2) console.error("Écriture de la base impossible :", e2.message); ok(); });
    });
  }));
  return writing;
}

// Fichiers du stockage interne (quand aucun drive n'est raccordé)
const FILES_DIR = path.join(DATA_DIR, "fichiers");

/* ---------- Chiffrement des secrets ---------- */
function key(){
  const s = process.env.APP_SECRET;
  if (!s || s.length < 16) throw Object.assign(new Error("APP_SECRET manquant ou trop court sur le serveur (16 caractères minimum)."), { status: 500 });
  return crypto.createHash("sha256").update("scanner-societe/v2:" + s).digest();
}
function seal(value){
  if (value === null || value === undefined || value === "") return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return "v2." + Buffer.concat([iv, c.getAuthTag(), data]).toString("base64");
}
function unseal(blob){
  if (!blob) return null;
  const m = /^v2\.([A-Za-z0-9+/=]+)$/.exec(String(blob));
  if (!m) return null;
  try {
    const b = Buffer.from(m[1], "base64"), d = crypto.createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
  } catch (e) { return null; }
}
// Affichage d'un secret sans le révéler
function mask(blob){ const v = unseal(blob); if (!v) return ""; const s = String(typeof v === "object" ? JSON.stringify(v) : v); return "••••" + s.slice(-4); }

function id(prefix){ return (prefix || "") + crypto.randomBytes(9).toString("base64url"); }
function log(user, action){
  const d = load(); d.journal.push({ date: new Date().toISOString(), qui: user ? user.email : "système", action: String(action).slice(0, 500) });
  if (d.journal.length > 2000) d.journal.splice(0, d.journal.length - 2000);
}

module.exports = { load, save, seal, unseal, mask, id, log, DATA_DIR, FILES_DIR, DEFAULT_CATEGORIES };
