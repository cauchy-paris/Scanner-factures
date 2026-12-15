// Comptes : administrateur(s) et utilisateurs. Un utilisateur qui s'inscrit reste « en attente »
// tant qu'un administrateur ne l'a pas validé. Mots de passe hachés (scrypt), sessions de 30 jours.
// Double authentification facultative (ou imposée par l'admin) par code à 6 chiffres, codes de secours,
// mot de passe oublié par lien envoyé par e-mail (valable 1 heure, une seule fois).
"use strict";
const crypto = require("crypto");
const store = require("./store");
const totp = require("./totp");

const SESSION_DAYS = 30;
const ROLES = ["admin", "comptable", "utilisateur"];
// Droits par rôle : l'administrateur peut tout ; le comptable voit et corrige tout sauf les comptes et raccordements ;
// l'utilisateur envoie ses justificatifs et ne voit que les siens.
const RIGHTS = {
  admin: ["scanner", "voir_tout", "corriger", "lancer", "banque", "export", "admin"],
  comptable: ["scanner", "voir_tout", "corriger", "lancer", "banque", "export"],
  utilisateur: ["scanner"],
};

function hash(password, salt){ return crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString("base64"); }
function checkPassword(u, password){
  const h = Buffer.from(hash(password, u.salt), "base64"), ref = Buffer.from(u.hash, "base64");
  return h.length === ref.length && crypto.timingSafeEqual(h, ref);
}
function passwordProblem(p){
  p = String(p || "");
  if (p.length < 10) return "Le mot de passe doit faire au moins 10 caractères.";
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return "Le mot de passe doit contenir des lettres et des chiffres.";
  return "";
}
const normEmail = e => String(e || "").trim().toLowerCase();
const validEmail = e => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e);

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
// La double authentification est-elle imposée à ce compte ? (réglage de l'admin : aucun | admins | tous)
function needs2fa(u){ const r = store.load().reglages.deuxEtapes; return r === "tous" || (r === "admins" && u.role === "admin"); }
const missing2fa = u => needs2fa(u) && !u.totp;

function publicUser(u){
  return { id: u.id, email: u.email, nom: u.nom, role: u.role, statut: u.statut, droits: RIGHTS[u.role] || [],
    creeLe: u.creeLe, valideLe: u.valideLe || "", validePar: u.validePar || "", derniereConnexion: u.derniereConnexion || "",
    deuxEtapes: !!u.totp, deuxEtapesAActiver: missing2fa(u), codesSecoursRestants: u.totp ? (u.codesSecours || []).length : 0 };
}

function createUser({ email, nom, password, role, statut }){
  const db = store.load();
  email = normEmail(email);
  if (!validEmail(email)) throw Object.assign(new Error("Adresse e-mail invalide."), { status: 400 });
  if (db.users.some(u => u.email === email)) throw Object.assign(new Error("Un compte existe déjà avec cette adresse."), { status: 409 });
  const pb = passwordProblem(password); if (pb) throw Object.assign(new Error(pb), { status: 400 });
  const salt = crypto.randomBytes(16).toString("base64");
  const u = { id: store.id("u_"), email, nom: String(nom || "").trim().slice(0, 80) || email.split("@")[0], role: ROLES.includes(role) ? role : "utilisateur",
    statut: statut || "en_attente", salt, hash: hash(password, salt), creeLe: new Date().toISOString() };
  db.users.push(u);
  return u;
}

function newSession(u){
  const db = store.load();
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  db.sessions = db.sessions.filter(s => s.expire > now);
  db.sessions.push({ h: crypto.createHash("sha256").update(token).digest("hex"), user: u.id, expire: now + SESSION_DAYS * 864e5 });
  u.derniereConnexion = new Date().toISOString();
  return token;
}
function endSessions(userId, exceptToken){
  const db = store.load(); const keep = exceptToken ? crypto.createHash("sha256").update(exceptToken).digest("hex") : "";
  db.sessions = db.sessions.filter(s => s.user !== userId || s.h === keep);
}
function userFromRequest(req){
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || "");
  if (!m) return null;
  const db = store.load(); const h = crypto.createHash("sha256").update(m[1]).digest("hex");
  const s = db.sessions.find(x => x.h === h && x.expire > Date.now());
  if (!s) return null;
  const u = db.users.find(x => x.id === s.user);
  if (!u || u.statut !== "actif") return null;
  return u;
}
const can = (u, right) => !!u && (RIGHTS[u.role] || []).includes(right);

// Anti-force brute : 8 essais ratés par adresse ou par IP en 15 minutes
const fails = new Map();
function tooMany(k){ const f = fails.get(k); return f && f.n >= 8 && Date.now() - f.t < 15 * 60000; }
function fail(k){ const f = fails.get(k); if (!f || Date.now() - f.t > 15 * 60000) fails.set(k, { n: 1, t: Date.now() }); else f.n++; }

// Connexion en deux temps pour les comptes protégés : mot de passe → « défi » de 5 minutes → code à 6 chiffres
const defis = new Map();
function login(email, password, ip){
  email = normEmail(email);
  if (tooMany("e:" + email) || tooMany("ip:" + ip)) throw Object.assign(new Error("Trop d'essais. Réessayez dans 15 minutes."), { status: 429 });
  const u = store.load().users.find(x => x.email === email);
  if (!u || !checkPassword(u, password)) { fail("e:" + email); fail("ip:" + ip); throw Object.assign(new Error("Adresse ou mot de passe incorrect."), { status: 401 }); }
  if (u.statut === "en_attente") throw Object.assign(new Error("Votre compte attend la validation d'un administrateur."), { status: 403, code: "en_attente" });
  if (u.statut === "refuse") throw Object.assign(new Error("Votre demande de compte a été refusée par l'administrateur."), { status: 403 });
  if (u.statut !== "actif") throw Object.assign(new Error("Ce compte est désactivé. Contactez l'administrateur."), { status: 403 });
  fails.delete("e:" + email);
  if (u.totp) {
    const defi = crypto.randomBytes(24).toString("base64url"), now = Date.now();
    for (const [k, v] of defis) if (v.expire < now) defis.delete(k);
    defis.set(sha(defi), { user: u.id, expire: now + 5 * 60000, essais: 0 });
    return { deuxEtapes: true, defi };
  }
  return { token: newSession(u), user: publicUser(u) };
}
function loginCode(defi, code, ip){
  if (tooMany("ip:" + ip)) throw Object.assign(new Error("Trop d'essais. Réessayez dans 15 minutes."), { status: 429 });
  const k = sha(defi || ""), d = defis.get(k);
  if (!d || d.expire < Date.now()) { defis.delete(k); throw Object.assign(new Error("Délai dépassé : saisissez à nouveau votre mot de passe."), { status: 401, code: "defi_expire" }); }
  const u = store.load().users.find(x => x.id === d.user);
  if (!u || u.statut !== "actif" || !u.totp) { defis.delete(k); throw Object.assign(new Error("Compte indisponible."), { status: 403 }); }
  if (!checkSecondFactor(u, code)) {
    fail("ip:" + ip);
    if (++d.essais >= 5) { defis.delete(k); throw Object.assign(new Error("Trop de codes incorrects : saisissez à nouveau votre mot de passe."), { status: 401, code: "defi_expire" }); }
    throw Object.assign(new Error("Code incorrect."), { status: 401 });
  }
  defis.delete(k);
  return { token: newSession(u), user: publicUser(u) };
}
// Code de l'application (6 chiffres, une seule fois) ou code de secours (consommé)
function checkSecondFactor(u, code){
  const c = String(code || "").trim();
  if (/^\d{3}\s?\d{3}$/.test(c)) {
    const s = totp.verify(store.unseal(u.totp), c, u.totpDernier || -1);
    if (s < 0) return false; u.totpDernier = s; return true;
  }
  const h = totp.hashCode(c), i = (u.codesSecours || []).indexOf(h);
  if (i < 0) return false; u.codesSecours.splice(i, 1); return true;
}

/* ---------- Activation de la double authentification ---------- */
async function start2fa(u){
  const secret = totp.newSecret(); u.totpEnCours = store.seal(secret);
  const uri = totp.uri(secret, u.email, "AutoFacture " + (store.load().societe.nom || "")).replace(/%20$/, "");
  const qr = await require("qrcode").toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
  return { secret: secret.replace(/(.{4})/g, "$1 ").trim(), uri, qr: "data:image/svg+xml;base64," + Buffer.from(qr).toString("base64") };
}
function enable2fa(u, code){
  const secret = store.unseal(u.totpEnCours);
  if (!secret) throw Object.assign(new Error("Recommencez l'activation (le code QR a expiré)."), { status: 400 });
  const s = totp.verify(secret, code); if (s < 0) throw Object.assign(new Error("Code incorrect : vérifiez l'heure du téléphone et réessayez."), { status: 400 });
  const codes = totp.recoveryCodes();
  u.totp = u.totpEnCours; u.totpDernier = s; delete u.totpEnCours; u.codesSecours = codes.map(totp.hashCode);
  return codes;
}
function disable2fa(u){ delete u.totp; delete u.totpEnCours; delete u.totpDernier; delete u.codesSecours; }
function newRecoveryCodes(u){ const codes = totp.recoveryCodes(); u.codesSecours = codes.map(totp.hashCode); return codes; }

/* ---------- Mot de passe oublié ---------- */
function resetLimited(email, ip){ if (tooMany("r:" + email) || tooMany("rip:" + ip)) return true; fail("r:" + email); fail("rip:" + ip); return false; }
// Renvoie { user, jeton } si un lien peut être envoyé, sinon null (on ne dit jamais si l'adresse existe)
function createReset(email, ip){
  email = normEmail(email); if (resetLimited(email, ip)) return null;
  const db = store.load(), u = db.users.find(x => x.email === email);
  if (!u || u.statut !== "actif") return null;
  const jeton = crypto.randomBytes(32).toString("base64url"), now = Date.now();
  db.reinits = (db.reinits || []).filter(r => r.expire > now && r.user !== u.id);
  db.reinits.push({ h: sha(jeton), user: u.id, expire: now + 3600e3 });
  return { user: u, jeton };
}
function useReset(jeton, password){
  const db = store.load(), h = sha(jeton || ""), r = (db.reinits || []).find(x => x.h === h && x.expire > Date.now());
  if (!r) throw Object.assign(new Error("Lien expiré ou déjà utilisé : refaites une demande."), { status: 400 });
  const u = db.users.find(x => x.id === r.user);
  if (!u || u.statut !== "actif") throw Object.assign(new Error("Compte indisponible."), { status: 403 });
  setPassword(u, password); u.doitChanger = false;
  db.reinits = db.reinits.filter(x => x.user !== u.id); endSessions(u.id);
  return u;
}

function setPassword(u, password){
  const pb = passwordProblem(password); if (pb) throw Object.assign(new Error(pb), { status: 400 });
  u.salt = crypto.randomBytes(16).toString("base64"); u.hash = hash(password, u.salt);
}
function tempPassword(){ return crypto.randomBytes(6).toString("base64url").replace(/[-_]/g, "x") + "7a"; }

module.exports = { ROLES, RIGHTS, createUser, login, loginCode, needs2fa, missing2fa, start2fa, enable2fa, disable2fa, newRecoveryCodes, checkSecondFactor, createReset, useReset, userFromRequest, can, publicUser, setPassword, tempPassword, newSession, endSessions, checkPassword, normEmail, validEmail, passwordProblem };
