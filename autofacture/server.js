// AutoFacture (issu de Scanner) — serveur unique : appli web (dossier public/) + API (/api/…) + traitement planifié.
// Node 20+. Variables d'environnement : APP_SECRET (obligatoire), INSTALL_CODE (code de première installation),
// DATABASE_URL (base Postgres ; sinon fichier JSON dans DATA_DIR), DATA_DIR (disque persistant), PUBLIC_URL (adresse publique, pour les connexions Microsoft/Google), PORT.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const store = require("./lib/store");
const auth = require("./lib/auth");
const oauth = require("./lib/oauth");
const storage = require("./lib/storage");
const mail = require("./lib/mail");
const bank = require("./lib/bank");
const compta = require("./lib/compta");
const connecteurs = require("./lib/connecteurs");
const extract = require("./lib/extract");
const pipeline = require("./lib/pipeline");
const excel = require("./lib/excel");

const PORT = process.env.PORT || 10000;
const PUBLIC = path.join(__dirname, "public");
const MAX_FILE = 25 * 1024 * 1024;

/* ---------- Outils HTTP ---------- */
const SEC = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" };
function send(res, status, body, headers){
  res.writeHead(status, Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, SEC, headers || {}));
  res.end(body === undefined ? "" : JSON.stringify(body));
}
function sendFile(res, buf, type, name, inline){
  res.writeHead(200, Object.assign({ "Content-Type": type || "application/octet-stream", "Content-Length": buf.length, "Cache-Control": "no-store",
    "Content-Disposition": (inline ? "inline" : "attachment") + "; filename*=UTF-8''" + encodeURIComponent(name) }, SEC));
  res.end(buf);
}
async function body(req, max){
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw Object.assign(new Error("Fichier ou requête trop lourd (" + Math.round(max / 1048576) + " Mo maximum)."), { status: 413 }); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function json(req){ const b = await body(req, 200000); try { return b.length ? JSON.parse(b.toString("utf8")) : {}; } catch (e) { throw Object.assign(new Error("Requête illisible."), { status: 400 }); } }
const err = (status, message) => Object.assign(new Error(message), { status });
const ip = req => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();

/* ---------- Vues publiques des données ---------- */
function summary(){
  const db = store.load(), r = db.raccordements;
  return { stockage: r.stockage.type, mail: r.mail.type, banque: r.banque.type, compta: r.compta.type, ia: !!(store.unseal(r.ia.apiKey) || process.env.ANTHROPIC_API_KEY),
    heure: db.reglages.heure, auto: db.reglages.auto, racine: db.reglages.racine, categories: (db.reglages.categories || []).map(c => c.nom), preparerVirements: db.reglages.preparerVirements };
}
function adminConfig(req){
  const db = store.load(), r = db.raccordements;
  return {
    societe: db.societe, reglages: db.reglages,
    raccordements: {
      ia: { modele: r.ia.modele, apiKey: store.mask(r.ia.apiKey) },
      stockage: { type: r.stockage.type, driveId: r.stockage.driveId || "" },
      mail: { type: r.mail.type, imapHost: r.mail.imapHost || "", imapPort: r.mail.imapPort || 993, smtpHost: r.mail.smtpHost || "", smtpPort: r.mail.smtpPort || 465, user: r.mail.user || "", pass: store.mask(r.mail.secret) },
      banque: { type: r.banque.type, login: r.banque.login || "", secret: store.mask(r.banque.secret), validationUrl: r.banque.validationUrl || "" },
      compta: { type: r.compta.type, email: r.compta.email || "", secret: store.mask(r.compta.secret) },
      microsoft: { clientId: r.microsoft.clientId, tenant: r.microsoft.tenant, clientSecret: store.mask(r.microsoft.clientSecret), compte: r.microsoft.compte, redirect: oauth.redirectUri(req, "microsoft") },
      google: { clientId: r.google.clientId, clientSecret: store.mask(r.google.clientSecret), compte: r.google.compte, redirect: oauth.redirectUri(req, "google") },
    },
  };
}
// Mise à jour de la configuration : un secret vide ou masqué garde la valeur actuelle
function applyConfig(b){
  const db = store.load(), r = db.raccordements;
  const secret = (cur, v) => (v === undefined || v === null || /^•+/.test(String(v))) ? cur : (String(v).trim() ? store.seal(String(v).trim()) : null);
  const str = (v, max) => String(v === undefined || v === null ? "" : v).trim().slice(0, max || 200);
  if (b.societe) {
    const s = b.societe; db.societe = { nom: str(s.nom, 120), siren: str(s.siren, 20).replace(/\s/g, ""), tva: str(s.tva, 20), adresse: str(s.adresse, 300),
      alias: (Array.isArray(s.alias) ? s.alias : String(s.alias || "").split(",")).map(x => str(x, 80)).filter(Boolean).slice(0, 10), iban: str(s.iban, 40).replace(/\s/g, "") };
  }
  if (b.reglages) {
    const g = b.reglages, cur = db.reglages;
    if (g.racine !== undefined) { const v = str(g.racine, 200).split("/").map(x => x.trim()).filter(Boolean).join("/"); if (!v) throw err(400, "Dossier racine obligatoire."); cur.racine = v; }
    if (g.heure !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(g.heure)) throw err(400, "Heure invalide (HH:MM)."); cur.heure = g.heure; }
    if (g.auto !== undefined) cur.auto = !!g.auto;
    if (g.joursMail !== undefined) cur.joursMail = Math.max(1, Math.min(365, +g.joursMail || 30));
    if (g.delaiPaiement !== undefined) cur.delaiPaiement = Math.max(0, Math.min(120, +g.delaiPaiement || 7));
    if (g.preparerVirements !== undefined) cur.preparerVirements = !!g.preparerVirements;
    if (g.deuxEtapes !== undefined) { if (!["aucun", "admins", "tous"].includes(g.deuxEtapes)) throw err(400, "Réglage de double authentification inconnu."); cur.deuxEtapes = g.deuxEtapes; }
    if (Array.isArray(g.categories)) cur.categories = g.categories.map(c => ({ nom: str(c.nom, 60), compte: str(c.compte, 12) })).filter(c => c.nom).slice(0, 60);
    if (g.comptes) cur.comptes = { fournisseur: str(g.comptes.fournisseur, 12) || "401000", tva: str(g.comptes.tva, 12) || "445660", journal: str(g.comptes.journal, 6) || "ACH" };
  }
  const x = b.raccordements || {};
  if (x.ia) { if (x.ia.modele) r.ia.modele = str(x.ia.modele, 60); r.ia.apiKey = secret(r.ia.apiKey, x.ia.apiKey); }
  if (x.stockage) { if (["interne", "onedrive", "gdrive"].includes(x.stockage.type)) r.stockage.type = x.stockage.type; if (x.stockage.driveId !== undefined) r.stockage.driveId = str(x.stockage.driveId); }
  if (x.mail) {
    const m = x.mail; if (["aucun", "imap", "microsoft", "google"].includes(m.type)) r.mail.type = m.type;
    for (const k of ["imapHost", "smtpHost", "user"]) if (m[k] !== undefined) r.mail[k] = str(m[k]);
    for (const k of ["imapPort", "smtpPort"]) if (m[k] !== undefined) r.mail[k] = +m[k] || undefined;
    if (m.pass !== undefined && !/^•+/.test(String(m.pass))) {
      let pw = String(m.pass).trim(); if (/gmail|google/i.test(r.mail.imapHost || "")) pw = pw.replace(/\s+/g, "");   // mot de passe d'application Google : 16 lettres sans espaces
      r.mail.secret = pw ? store.seal({ pass: pw }) : null;
    }
  }
  if (x.banque) { if (connecteurs.ids("banque").includes(x.banque.type)) r.banque.type = x.banque.type; if (x.banque.login !== undefined) r.banque.login = str(x.banque.login); r.banque.secret = secret(r.banque.secret, x.banque.secret); if (x.banque.validationUrl !== undefined) r.banque.validationUrl = /^https:\/\//.test(x.banque.validationUrl) ? str(x.banque.validationUrl, 300) : ""; bank.reset(); }
  if (x.compta) { if (connecteurs.ids("compta").includes(x.compta.type)) r.compta.type = x.compta.type; if (x.compta.email !== undefined) r.compta.email = str(x.compta.email); r.compta.secret = secret(r.compta.secret, x.compta.secret); }
  for (const p of ["microsoft", "google"]) if (x[p]) {
    if (x[p].clientId !== undefined) r[p].clientId = str(x[p].clientId); if (x[p].tenant !== undefined) r[p].tenant = str(x[p].tenant) || "common";
    r[p].clientSecret = secret(r[p].clientSecret, x[p].clientSecret);
  }
  if (r.stockage.type === "onedrive" && !r.microsoft.clientId) throw err(400, "OneDrive : renseignez d'abord l'application Microsoft (identifiant et secret), puis connectez le compte.");
  if (r.stockage.type === "gdrive" && !r.google.clientId) throw err(400, "Google Drive : renseignez d'abord l'application Google (identifiant et secret), puis connectez le compte.");
}

async function notifyAdmins(subject, text){
  if (!mail.canSend()) return;
  const to = store.load().users.filter(u => u.role === "admin" && u.statut === "actif").map(u => u.email);
  if (to.length) await mail.send({ to, subject, text }).catch(e => console.error("Notification :", e.message));
}
async function notifyUser(u, subject, text){ if (mail.canSend()) await mail.send({ to: u.email, subject, text }).catch(e => console.error("Notification :", e.message)); }

function visibleRows(u, q){
  const db = store.load(); let rows = db.depenses;
  if (!auth.can(u, "voir_tout")) rows = rows.filter(r => r.deposePar === u.email);
  const from = q.get("from"), to = q.get("to");
  if (from) rows = rows.filter(r => (r.date || "") >= from);
  if (to) rows = rows.filter(r => (r.date || "") <= to);
  return rows.map(r => { const { hash, ...rest } = r; return rest; });
}

/* ---------- Routes ---------- */
async function api(req, res, url){
  const p = url.pathname, m = req.method;
  const db = store.load();

  if (m === "GET" && p === "/api/etat") return send(res, 200, { installe: db.users.some(u => u.role === "admin"), societe: db.societe.nom || "" });

  if (m === "POST" && p === "/api/installation") {
    if (db.users.some(u => u.role === "admin")) throw err(409, "L'appli est déjà installée : connectez-vous.");
    const b = await json(req);
    if (!process.env.INSTALL_CODE || String(b.code || "").trim() !== process.env.INSTALL_CODE) throw err(403, "Code d'installation incorrect (variable INSTALL_CODE du serveur).");
    if (!String(b.societe || "").trim()) throw err(400, "Nom de la société obligatoire.");
    db.societe.nom = String(b.societe).trim().slice(0, 120);
    const u = auth.createUser({ email: b.email, nom: b.nom, password: b.password, role: "admin", statut: "actif" });
    u.valideLe = new Date().toISOString(); u.validePar = "installation";
    store.log(u, "Installation de l'appli pour " + db.societe.nom);
    const token = auth.newSession(u); await store.save();
    return send(res, 200, { token, user: auth.publicUser(u) });
  }
  if (m === "POST" && p === "/api/connexion") {
    const b = await json(req); const r = auth.login(b.email, b.password, ip(req)); await store.save(); return send(res, 200, r);
  }
  if (m === "POST" && p === "/api/connexion/code") {
    const b = await json(req); const r = auth.loginCode(b.defi, b.code, ip(req)); await store.save(); return send(res, 200, r);
  }
  if (m === "POST" && p === "/api/mot-de-passe-oublie") {
    const b = await json(req), r = auth.createReset(b.email, ip(req));
    if (r && mail.canSend()) {
      await store.save();
      await mail.send({ to: r.user.email, subject: "AutoFacture : nouveau mot de passe",
        text: "Bonjour " + r.user.nom + ",\n\nPour choisir un nouveau mot de passe, ouvrez ce lien (valable 1 heure, une seule fois) :\n" + oauth.publicUrl(req) + "/#reinit=" + r.jeton +
          "\n\nSi vous n'avez rien demandé, ignorez ce message : votre mot de passe actuel reste valable." }).catch(e => console.error("Mot de passe oublié :", e.message));
      store.log(r.user, "Demande de nouveau mot de passe");
    }
    // même réponse dans tous les cas : on ne révèle pas si l'adresse a un compte
    return send(res, 200, { ok: true, envoiPossible: mail.canSend() });
  }
  if (m === "POST" && p === "/api/reinitialiser") {
    const b = await json(req); const t = auth.useReset(b.jeton, b.motDePasse); store.log(t, "Nouveau mot de passe par lien e-mail"); await store.save(); return send(res, 200, { ok: true });
  }
  if (m === "POST" && p === "/api/inscription") {
    const b = await json(req);
    if (!db.users.some(u => u.role === "admin")) throw err(409, "L'appli n'est pas encore installée.");
    if (db.users.filter(u => u.statut === "en_attente").length >= 30) throw err(429, "Trop de demandes en attente : contactez directement l'administrateur.");
    const u = auth.createUser({ email: b.email, nom: b.nom, password: b.password, role: "utilisateur", statut: "en_attente" });
    u.message = String(b.message || "").slice(0, 300);
    store.log(u, "Demande de compte"); await store.save();
    notifyAdmins("AutoFacture : demande de compte de " + u.nom, u.nom + " (" + u.email + ") demande un accès à AutoFacture." + (u.message ? "\nMessage : " + u.message : "") + "\n\nValidez ou refusez la demande dans Administration › Utilisateurs : " + oauth.publicUrl(req));
    return send(res, 200, { ok: true });
  }
  const cb = /^\/api\/oauth\/(microsoft|google)\/callback$/.exec(p);
  if (m === "GET" && cb) {
    try { const who = await oauth.callback(req, cb[1], url.searchParams); res.writeHead(302, { Location: "/#admin/raccordements?connecte=" + cb[1] + "&compte=" + encodeURIComponent(who) }); }
    catch (e) { res.writeHead(302, { Location: "/#admin/raccordements?erreur=" + encodeURIComponent(e.message) }); }
    return res.end();
  }

  /* ----- connecté ----- */
  const u = auth.userFromRequest(req);
  if (!u) throw err(401, "Session expirée : reconnectez-vous.");
  // Double authentification imposée par l'admin et pas encore activée : seul l'écran d'activation est ouvert
  const ouvertSans2fa = ["/api/moi", "/api/deconnexion", "/api/mot-de-passe", "/api/2fa/preparer", "/api/2fa/activer"];
  if (auth.missing2fa(u) && !ouvertSans2fa.includes(p)) throw Object.assign(err(403, "Activez d'abord la double authentification (demandée par l'administrateur)."), { code: "2fa_requise" });
  const need = right => { if (!auth.can(u, right)) throw err(403, "Action réservée " + (right === "admin" ? "à l'administrateur." : "aux comptes autorisés.")); };

  if (m === "GET" && p === "/api/moi") return send(res, 200, { user: auth.publicUser(u), societe: db.societe.nom, config: summary(), enAttente: auth.can(u, "admin") ? db.users.filter(x => x.statut === "en_attente").length : 0,
    traitement: pipeline.busy() ? { debut: new Date(pipeline.busy().start).toISOString() } : null, validationUrl: db.raccordements.banque.validationUrl || "" });
  if (m === "POST" && p === "/api/deconnexion") { const t = /^Bearer (\S+)$/.exec(req.headers.authorization)[1]; const h = require("crypto").createHash("sha256").update(t).digest("hex"); db.sessions = db.sessions.filter(s => s.h !== h); await store.save(); return send(res, 200, { ok: true }); }
  if (m === "POST" && p === "/api/mot-de-passe") {
    const b = await json(req); if (!auth.checkPassword(u, b.ancien)) throw err(400, "Mot de passe actuel incorrect.");
    auth.setPassword(u, b.nouveau); u.doitChanger = false; auth.endSessions(u.id, /^Bearer (\S+)$/.exec(req.headers.authorization)[1]); store.log(u, "Changement de mot de passe"); await store.save(); return send(res, 200, { ok: true });
  }

  // Double authentification du compte connecté
  if (m === "POST" && p === "/api/2fa/preparer") { const r = await auth.start2fa(u); await store.save(); return send(res, 200, r); }
  if (m === "POST" && p === "/api/2fa/activer") {
    const b = await json(req); const codes = auth.enable2fa(u, b.code); store.log(u, "Activation de la double authentification"); await store.save();
    return send(res, 200, { codesSecours: codes, user: auth.publicUser(u) });
  }
  if (m === "POST" && (p === "/api/2fa/desactiver" || p === "/api/2fa/codes-secours")) {
    const b = await json(req);
    if (!u.totp) throw err(400, "La double authentification n'est pas activée.");
    if (!auth.checkPassword(u, b.motDePasse) || !auth.checkSecondFactor(u, b.code)) throw err(400, "Mot de passe ou code incorrect.");
    if (p === "/api/2fa/codes-secours") { const codes = auth.newRecoveryCodes(u); store.log(u, "Nouveaux codes de secours"); await store.save(); return send(res, 200, { codesSecours: codes }); }
    if (auth.needs2fa(u)) throw err(400, "L'administrateur impose la double authentification pour votre compte.");
    auth.disable2fa(u); store.log(u, "Désactivation de la double authentification"); await store.save(); return send(res, 200, { user: auth.publicUser(u) });
  }

  // Dépôt d'un justificatif (photo ou fichier) : corps brut, nom dans X-File-Name
  if (m === "POST" && p === "/api/documents") {
    need("scanner");
    const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    let name = "justificatif"; try { name = decodeURIComponent(req.headers["x-file-name"] || "") || name; } catch (e) {}
    const buf = await body(req, MAX_FILE); if (!buf.length) throw err(400, "Fichier vide.");
    const row = await pipeline.submit({ buf, type: pipeline.guessType(name, type), name }, u, String(url.searchParams.get("source") || "Appli").slice(0, 20));
    const { hash, ...rest } = row; return send(res, 200, rest);
  }
  if (m === "GET" && p === "/api/depenses") return send(res, 200, { depenses: visibleRows(u, url.searchParams) });
  let mm = /^\/api\/depenses\/([\w-]+)(\/fichier)?$/.exec(p);
  if (mm) {
    const r = db.depenses.find(x => x.id === mm[1]); if (!r) throw err(404, "Ligne introuvable.");
    if (!auth.can(u, "voir_tout") && r.deposePar !== u.email) throw err(403, "Ce justificatif ne vous appartient pas.");
    if (m === "GET" && mm[2]) { const f = await storage.current().get(r.fichier.id); return sendFile(res, f.buf, r.fichier.type || f.type, r.fichier.nom, true); }
    if (m === "PATCH" && !mm[2]) { need("corriger"); const out = await pipeline.correct(r.id, await json(req), u); const { hash, ...rest } = out; return send(res, 200, rest); }
    if (m === "DELETE" && !mm[2]) { need("corriger"); await pipeline.remove(r.id, u); return send(res, 200, { ok: true }); }
  }
  if (m === "POST" && p === "/api/traitements") {
    need("lancer"); const b = await json(req);
    const day = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "";
    const sources = Array.isArray(b.sources) ? b.sources.filter(s => ["dossier", "mail", "efactures", "rapprochement"].includes(s)) : undefined;
    const t = pipeline.run({ from: day(b.from), to: day(b.to), sources, user: u });
    return send(res, 200, { traitement: t });
  }
  if (m === "GET" && p === "/api/traitements") { need("lancer"); return send(res, 200, { traitements: db.traitements.slice(0, 30), enCours: !!pipeline.busy() }); }
  if (m === "GET" && p === "/api/banque") {
    need("banque");
    const from = url.searchParams.get("from") || new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10), to = url.searchParams.get("to") || new Date().toISOString().slice(0, 10);
    const txs = await bank.listTransactions(from, to);
    const byTx = {}; for (const r of db.depenses) if (r.transaction) byTx[r.transaction.id] = { id: r.id, nom: r.fichier.nom };
    return send(res, 200, { type: bank.type(), operations: txs.sort((a, b) => b.date.localeCompare(a.date)).map(t => ({ ...t, facture: byTx[t.id] || null })) });
  }
  if (m === "POST" && p === "/api/banque/releve") {
    need("banque"); if (!bank.can("import_releve")) throw err(400, "Choisissez d'abord « Relevés importés » comme banque (Administration › Raccordements).");
    const buf = await body(req, 10 * 1024 * 1024); let text = buf.toString("utf8"); if (text.includes("�")) text = buf.toString("latin1");
    const r = bank.importStatement(text, decodeURIComponent(req.headers["x-file-name"] || "relevé")); store.log(u, "Import de relevé : " + r.ajoutees + " opérations"); await store.save();
    return send(res, 200, r);
  }
  if (m === "GET" && p.startsWith("/api/export/")) {
    need("export");
    const rows = visibleRows(u, url.searchParams).filter(r => r.statut !== "Non retenue");
    if (p === "/api/export/excel") { const y = url.searchParams.get("annee") || new Date().getFullYear(); return sendFile(res, await excel.forYear(y), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Dépenses " + y + ".xlsx"); }
    if (p === "/api/export/fec") return sendFile(res, Buffer.from(compta.fec(rows.filter(r => !/vérifier/.test(r.statut))), "utf8"), "text/plain; charset=utf-8", "Ecritures achats " + (url.searchParams.get("from") || "") + "_" + (url.searchParams.get("to") || "") + ".txt");
    if (p === "/api/export/sepa") {
      const list = rows.filter(r => r.statut === "Non payée" && r.iban && r.ttc > 0);
      if (!list.length) throw err(404, "Aucune facture non payée avec un IBAN sur la période.");
      if (!db.societe.iban) throw err(400, "Renseignez l'IBAN de la société (Administration › Société) pour le fichier de virements.");
      return sendFile(res, Buffer.from(compta.sepa(list, db.societe.iban, db.societe.nom), "utf8"), "application/xml", "Virements fournisseurs " + new Date().toISOString().slice(0, 10) + ".xml");
    }
  }

  /* ----- administration ----- */
  if (p.startsWith("/api/admin/")) {
    need("admin");
    if (m === "GET" && p === "/api/admin/utilisateurs") return send(res, 200, { utilisateurs: db.users.map(x => Object.assign(auth.publicUser(x), { message: x.message || "" })) });
    if (m === "POST" && p === "/api/admin/utilisateurs") {
      const b = await json(req); const pw = auth.tempPassword();
      const nu = auth.createUser({ email: b.email, nom: b.nom, password: pw, role: b.role, statut: "actif" });
      nu.valideLe = new Date().toISOString(); nu.validePar = u.email; nu.doitChanger = true;
      store.log(u, "Création du compte " + nu.email + " (" + nu.role + ")"); await store.save();
      notifyUser(nu, "Votre accès à AutoFacture", "Bonjour " + nu.nom + ",\n\nUn compte AutoFacture a été créé pour vous.\nAdresse : " + oauth.publicUrl(req) + "\nIdentifiant : " + nu.email + "\nMot de passe provisoire : " + pw + "\n\nChangez-le à la première connexion (menu Mon compte).");
      return send(res, 200, { user: auth.publicUser(nu), motDePasse: pw });
    }
    mm = /^\/api\/admin\/utilisateurs\/([\w-]+)$/.exec(p);
    if (mm) {
      const t = db.users.find(x => x.id === mm[1]); if (!t) throw err(404, "Compte introuvable.");
      const admins = () => db.users.filter(x => x.role === "admin" && x.statut === "actif" && x.id !== t.id).length;
      if (m === "DELETE") { if (t.id === u.id) throw err(400, "Vous ne pouvez pas supprimer votre propre compte."); if (t.role === "admin" && !admins()) throw err(400, "Il faut garder au moins un administrateur."); db.users = db.users.filter(x => x !== t); auth.endSessions(t.id); store.log(u, "Suppression du compte " + t.email); await store.save(); return send(res, 200, { ok: true }); }
      const b = await json(req); let extra = {};
      if (b.action === "valider") { t.statut = "actif"; t.valideLe = new Date().toISOString(); t.validePar = u.email; if (b.role && auth.ROLES.includes(b.role)) t.role = b.role;
        notifyUser(t, "Votre compte AutoFacture est validé", "Bonjour " + t.nom + ",\n\nVotre compte AutoFacture a été validé. Connectez-vous : " + oauth.publicUrl(req)); }
      else if (b.action === "refuser") { t.statut = "refuse"; auth.endSessions(t.id); }
      else if (b.action === "desactiver") { if (t.id === u.id) throw err(400, "Vous ne pouvez pas désactiver votre propre compte."); if (t.role === "admin" && !admins()) throw err(400, "Il faut garder au moins un administrateur."); t.statut = "desactive"; auth.endSessions(t.id); }
      else if (b.action === "reactiver") t.statut = "actif";
      else if (b.action === "role") { if (!auth.ROLES.includes(b.role)) throw err(400, "Rôle inconnu."); if (t.role === "admin" && b.role !== "admin" && !admins()) throw err(400, "Il faut garder au moins un administrateur."); t.role = b.role; }
      else if (b.action === "reinit2fa") { auth.disable2fa(t); auth.endSessions(t.id); }
      else if (b.action === "motdepasse") { const pw = auth.tempPassword(); auth.setPassword(t, pw); t.doitChanger = true; auth.endSessions(t.id); extra.motDePasse = pw; }
      else throw err(400, "Action inconnue.");
      store.log(u, "Compte " + t.email + " : " + b.action + (b.role ? " (" + b.role + ")" : "")); await store.save();
      return send(res, 200, Object.assign({ user: auth.publicUser(t) }, extra));
    }
    if (m === "GET" && p === "/api/admin/connecteurs") return send(res, 200, connecteurs.catalogue());
    if (m === "GET" && p === "/api/admin/config") return send(res, 200, adminConfig(req));
    if (m === "PUT" && p === "/api/admin/config") { applyConfig(await json(req)); store.log(u, "Modification des réglages"); await store.save(); return send(res, 200, adminConfig(req)); }
    mm = /^\/api\/admin\/test\/(ia|stockage|mail|banque|compta)$/.exec(p);
    if (m === "POST" && mm) {
      const fn = { ia: extract.test, stockage: () => storage.current().test(), mail: mail.test, banque: bank.test, compta: compta.test }[mm[1]];
      try { return send(res, 200, { ok: true, message: await fn() }); } catch (e) { return send(res, 200, { ok: false, message: e.message }); }
    }
    mm = /^\/api\/admin\/oauth\/(microsoft|google)\/(demarrer|deconnecter)$/.exec(p);
    if (m === "POST" && mm) {
      if (mm[2] === "demarrer") { const urlAuth = oauth.startUrl(req, mm[1], u); await store.save(); return send(res, 200, { url: urlAuth }); }
      oauth.disconnect(mm[1]); store.log(u, "Déconnexion du compte " + mm[1]); await store.save(); return send(res, 200, { ok: true });
    }
    if (m === "GET" && p === "/api/admin/journal") return send(res, 200, { journal: db.journal.slice(-300).reverse() });
  }
  throw err(404, "Introuvable.");
}

/* ---------- Fichiers de l'appli ---------- */
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
function staticFile(req, res, url){
  let p = decodeURIComponent(url.pathname); if (p === "/") p = "/index.html";
  const f = path.join(PUBLIC, path.normalize(p));
  if (!f.startsWith(PUBLIC) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404, SEC); return res.end("Introuvable"); }
  res.writeHead(200, Object.assign({ "Content-Type": TYPES[path.extname(f)] || "application/octet-stream", "Cache-Control": /sw\.js|index\.html/.test(f) ? "no-cache" : "public, max-age=300" }, SEC));
  fs.createReadStream(f).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "Méthode refusée." });
    return staticFile(req, res, url);
  } catch (e) {
    if (!e.status || e.status >= 500) console.error(req.method, url.pathname, e);
    if (!res.headersSent) send(res, e.status && e.status < 600 ? e.status : 500, { error: e.message || "Erreur du serveur.", code: e.code });
  }
});

/* ---------- Traitement planifié (heure de Paris) ---------- */
let lastAuto = "";
setInterval(() => {
  try {
    const db = store.load(); if (!db.reglages.auto || !db.users.length) return;
    const now = new Date(), hm = now.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }), d = now.toLocaleDateString("fr-FR", { timeZone: "Europe/Paris" });
    if (hm === db.reglages.heure && lastAuto !== d && !pipeline.busy()) { lastAuto = d; pipeline.run({}); }
  } catch (e) { console.error("Planification :", e.message); }
}, 30000).unref();

if (require.main === module) {
  if (!process.env.APP_SECRET) console.warn("⚠ APP_SECRET absent : les secrets ne pourront pas être enregistrés.");
  store.init().then(() => server.listen(PORT, () => console.log("AutoFacture prêt sur le port " + PORT + (store.pg.enabled() ? " (base Postgres)" : " (fichier " + store.DB_FILE + ")"))))
    .catch(e => { console.error("Démarrage impossible :", e.message); process.exit(1); });
}
module.exports = { server };
