// Comptes : administrateur(s) et utilisateurs. Un utilisateur qui s'inscrit reste « en attente »
// tant qu'un administrateur ne l'a pas validé. Mots de passe hachés (scrypt), sessions de 30 jours.
"use strict";
const crypto = require("crypto");
const store = require("./store");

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

function publicUser(u){
  return { id: u.id, email: u.email, nom: u.nom, role: u.role, statut: u.statut, droits: RIGHTS[u.role] || [],
    creeLe: u.creeLe, valideLe: u.valideLe || "", validePar: u.validePar || "", derniereConnexion: u.derniereConnexion || "" };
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

function login(email, password, ip){
  email = normEmail(email);
  if (tooMany("e:" + email) || tooMany("ip:" + ip)) throw Object.assign(new Error("Trop d'essais. Réessayez dans 15 minutes."), { status: 429 });
  const u = store.load().users.find(x => x.email === email);
  if (!u || !checkPassword(u, password)) { fail("e:" + email); fail("ip:" + ip); throw Object.assign(new Error("Adresse ou mot de passe incorrect."), { status: 401 }); }
  if (u.statut === "en_attente") throw Object.assign(new Error("Votre compte attend la validation d'un administrateur."), { status: 403, code: "en_attente" });
  if (u.statut === "refuse") throw Object.assign(new Error("Votre demande de compte a été refusée par l'administrateur."), { status: 403 });
  if (u.statut !== "actif") throw Object.assign(new Error("Ce compte est désactivé. Contactez l'administrateur."), { status: 403 });
  fails.delete("e:" + email);
  return { token: newSession(u), user: publicUser(u) };
}

function setPassword(u, password){
  const pb = passwordProblem(password); if (pb) throw Object.assign(new Error(pb), { status: 400 });
  u.salt = crypto.randomBytes(16).toString("base64"); u.hash = hash(password, u.salt);
}
function tempPassword(){ return crypto.randomBytes(6).toString("base64url").replace(/[-_]/g, "x") + "7a"; }

module.exports = { ROLES, RIGHTS, createUser, login, userFromRequest, can, publicUser, setPassword, tempPassword, newSession, endSessions, checkPassword, normEmail, validEmail, passwordProblem };
