// Tests de bout en bout sans service externe : stockage interne, banque « relevés importés », lecture simulée.
// Base : fichier JSON par défaut ; avec TEST_DATABASE_URL, les mêmes tests tournent sur Postgres (tables vidées avant).
"use strict";
const assert = require("assert");
const fs = require("fs"), os = require("os"), path = require("path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scanner-test-"));
Object.assign(process.env, { DATA_DIR: dir, APP_SECRET: "secret-de-test-assez-long", INSTALL_CODE: "1234-abcd", PORT: "0" });
const today = new Date().toISOString().slice(0, 10);
process.env.SCANNER_FAUSSE_LECTURE = JSON.stringify({ est_facture: true, type_document: "facture", motif: "", fournisseur: "Leroy Merlin SAS", numero: "F-001", date: today, echeance: "",
  ht: 100, tva: 20, ttc: 120, taux_tva: 20, devise: "EUR", categorie: "Petit équipement et fournitures", destinataire: "Test SARL", destinataire_est_la_societe: true, iban: "", deja_payee: true, lisible: true, remarque: "" });
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { server } = require("../server.js");
const store = require("../lib/store"), storage = require("../lib/storage"), auth = require("../lib/auth"), totp = require("../lib/totp");
const F = ["Comptabilité", "Factures"];
const files = async folder => (await storage.current().list(folder)).map(f => f.name);

(async () => {
  if (store.pg.enabled()) { await store.pg.migrate(); await store.pg.query("TRUNCATE scanner_etat, scanner_fichiers"); }
  await store.init();
  await new Promise(ok => server.listen(0, ok));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (p, o = {}, token) => {
    const h = Object.assign({}, o.headers || {}); if (token) h.Authorization = "Bearer " + token;
    let body = o.body; if (body && !Buffer.isBuffer(body) && typeof body === "object") { h["Content-Type"] = "application/json"; body = JSON.stringify(body); }
    const r = await fetch(base + p, { method: o.method || (body ? "POST" : "GET"), headers: h, body });
    const ct = r.headers.get("content-type") || ""; return { status: r.status, body: ct.includes("json") ? await r.json() : Buffer.from(await r.arrayBuffer()), headers: r.headers };
  };
  let r;
  r = await call("/api/etat"); assert.strictEqual(r.body.installe, false);
  r = await call("/api/installation", { body: { code: "mauvais", societe: "Test SARL", email: "admin@test.fr", nom: "Admin", password: "motdepasse123" } }); assert.strictEqual(r.status, 403);
  r = await call("/api/installation", { body: { code: "1234-abcd", societe: "Test SARL", email: "admin@test.fr", nom: "Admin", password: "motdepasse123" } }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const admin = r.body.token;
  r = await call("/api/installation", { body: { code: "1234-abcd", societe: "X", email: "b@test.fr", nom: "B", password: "motdepasse123" } }); assert.strictEqual(r.status, 409);
  // inscription → en attente → refus de connexion → validation → connexion
  r = await call("/api/inscription", { body: { email: "jean@test.fr", nom: "Jean", password: "court" } }); assert.strictEqual(r.status, 400);
  r = await call("/api/inscription", { body: { email: "jean@test.fr", nom: "Jean", password: "jeanjean2026", message: "chantier A" } }); assert.strictEqual(r.status, 200);
  r = await call("/api/connexion", { body: { email: "jean@test.fr", password: "jeanjean2026" } }); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, "en_attente");
  r = await call("/api/moi", {}, admin); assert.strictEqual(r.body.enAttente, 1);
  r = await call("/api/admin/utilisateurs", {}, admin); const jean = r.body.utilisateurs.find(u => u.email === "jean@test.fr"); assert.strictEqual(jean.statut, "en_attente");
  r = await call("/api/admin/utilisateurs/" + jean.id, { body: { action: "valider", role: "utilisateur" } }, admin); assert.strictEqual(r.body.user.statut, "actif");
  r = await call("/api/connexion", { body: { email: "jean@test.fr", password: "jeanjean2026" } }); assert.strictEqual(r.status, 200); const tJean = r.body.token;
  // droits : un utilisateur n'accède pas à l'administration ni au lancement
  r = await call("/api/admin/config", {}, tJean); assert.strictEqual(r.status, 403);
  r = await call("/api/traitements", { body: {} }, tJean); assert.strictEqual(r.status, 403);
  // configuration : banque par relevés, secrets masqués
  r = await call("/api/admin/config", { method: "PUT", body: { raccordements: { banque: { type: "releve" }, ia: { apiKey: "sk-ant-test-0000wxyz" } }, societe: { nom: "Test SARL", siren: "123456789", alias: "Test, TS" } } }, admin);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.raccordements.ia.apiKey, "••••wxyz");
  await store.save();
  const brut = store.pg.enabled() ? JSON.stringify(await store.pg.query("SELECT valeur FROM scanner_etat")) : fs.readFileSync(path.join(dir, "scanner.json"), "utf8");
  assert(brut.includes("••••") || brut.includes("v2."), "secret chiffré présent"); assert(!brut.includes("sk-ant-test"), "la clé ne doit pas être en clair");
  // relevé CSV avec le paiement correspondant
  const csv = "Date;Libellé;Débit;Crédit\n" + today.split("-").reverse().join("/") + ";CB LEROY MERLIN 75;-120,00;\n" + today.split("-").reverse().join("/") + ";VIR CLIENT;;500,00\n";
  r = await call("/api/banque/releve", { body: Buffer.from(csv), headers: { "Content-Type": "text/plain", "X-File-Name": "releve.csv" } }, admin); assert.deepStrictEqual(r.body, { lues: 2, ajoutees: 2 });
  r = await call("/api/banque/releve", { body: Buffer.from(csv), headers: { "Content-Type": "text/plain" } }, admin); assert.strictEqual(r.body.ajoutees, 0);
  // dépôt d'une photo par Jean
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]);
  r = await call("/api/documents?source=Photo", { body: jpg, headers: { "Content-Type": "image/jpeg", "X-File-Name": "photo.jpg" } }, tJean);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const ymd = today.replace(/-/g, "");
  assert.strictEqual(r.body.fichier.nom, ymd + "_LEROY MERLIN_120,00€TTC.jpg"); assert.strictEqual(r.body.statut, "Rapprochée", r.body.motif);
  const row = r.body;
  assert((await files([...F, "Fournisseurs", "LEROY MERLIN", today.slice(0, 4)])).includes(row.fichier.nom));
  // doublon
  r = await call("/api/documents", { body: jpg, headers: { "Content-Type": "image/jpeg", "X-File-Name": "photo2.jpg" } }, tJean); assert.strictEqual(r.body.statut, "Doublon");
  // facture mal additionnée → À vérifier
  process.env.SCANNER_FAUSSE_LECTURE = JSON.stringify(Object.assign(JSON.parse(process.env.SCANNER_FAUSSE_LECTURE), { fournisseur: "Castorama", ht: 10, tva: 2, ttc: 15, numero: "C-9" }));
  r = await call("/api/documents", { body: Buffer.concat([jpg, Buffer.from("x")]), headers: { "Content-Type": "image/jpeg", "X-File-Name": "b.jpg" } }, admin);
  assert.strictEqual(r.body.statut, "À vérifier"); assert(/HT \+ TVA/.test(r.body.motif)); const bad = r.body;
  // pas une facture → Non retenue
  process.env.SCANNER_FAUSSE_LECTURE = JSON.stringify(Object.assign(JSON.parse(process.env.SCANNER_FAUSSE_LECTURE), { est_facture: false, type_document: "devis", motif: "C'est un devis." }));
  r = await call("/api/documents", { body: Buffer.from("%PDF-1.4 devis"), headers: { "Content-Type": "application/pdf", "X-File-Name": "devis.pdf" } }, admin);
  assert.strictEqual(r.body.statut, "Non retenue"); assert.strictEqual(r.body.motif, "C'est un devis.");
  // Jean ne voit que ses dépôts ; l'admin voit tout
  r = await call("/api/depenses", {}, tJean); assert.strictEqual(r.body.depenses.length, 1);
  r = await call("/api/depenses", {}, admin); assert.strictEqual(r.body.depenses.length, 3);
  r = await call("/api/depenses/" + bad.id + "/fichier", {}, tJean); assert.strictEqual(r.status, 403);
  r = await call("/api/depenses/" + row.id + "/fichier", {}, tJean); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.length, jpg.length);
  // correction par l'admin : TTC corrigé → renommé, rangé
  r = await call("/api/depenses/" + bad.id, { method: "PATCH", body: { ttc: "12", ht: "10", tva: "2" } }, admin);
  assert.strictEqual(r.status, 200, JSON.stringify(r.body)); assert.strictEqual(r.body.fichier.nom, ymd + "_CASTORAMA_12,00€TTC.jpg"); assert.notStrictEqual(r.body.statut, "À vérifier");
  // exports
  r = await call("/api/export/excel?annee=" + today.slice(0, 4), {}, admin); assert.strictEqual(r.status, 200); assert.strictEqual(r.body.slice(0, 2).toString(), "PK");
  r = await call("/api/export/fec?from=" + today.slice(0, 4) + "-01-01", {}, admin); assert(r.body.toString().includes("|401000|Fournisseurs|FLEROYMERLIN|LEROY MERLIN|"), r.body.toString());
  r = await call("/api/export/excel", {}, tJean); assert.strictEqual(r.status, 403);
  // banque : l'opération est reliée à la facture
  r = await call("/api/banque?from=" + today + "&to=" + today, {}, admin); assert.strictEqual(r.body.operations.find(o => o.montant === -120).facture.id, row.id);
  // traitement complet (dossier « À traiter » vide sauf un fichier déposé)
  process.env.SCANNER_FAUSSE_LECTURE = JSON.stringify(Object.assign(JSON.parse(process.env.SCANNER_FAUSSE_LECTURE), { est_facture: true, fournisseur: "Orange", ht: 50, tva: 10, ttc: 60, numero: "O-1", deja_payee: false }));
  await storage.current().put([...F, "À traiter"], "facture orange.pdf", Buffer.from("%PDF-1.4 orange"), "application/pdf");
  r = await call("/api/traitements", { body: {} }, admin); assert.strictEqual(r.status, 200);
  r = await call("/api/traitements", { body: {} }, admin); assert.strictEqual(r.status, 429);
  for (let i = 0; i < 50; i++) { r = await call("/api/traitements", {}, admin); if (!r.body.enCours) break; await new Promise(ok => setTimeout(ok, 100)); }
  const t = r.body.traitements[0]; assert(t.fin, "traitement terminé"); assert(t.lignes.some(l => /facture orange\.pdf → En attente de paiement/.test(l)), t.lignes.join("\n"));
  assert.strictEqual((await files([...F, "À traiter"])).length, 0);
  // gestion des comptes : nouveau mot de passe, rôle, désactivation, dernier admin protégé
  r = await call("/api/admin/utilisateurs/" + jean.id, { body: { action: "motdepasse" } }, admin); assert(r.body.motDePasse);
  r = await call("/api/moi", {}, tJean); assert.strictEqual(r.status, 401, "sessions coupées après nouveau mot de passe");
  r = await call("/api/admin/utilisateurs", { body: { email: "compta@test.fr", nom: "Compta", role: "comptable" } }, admin); assert.strictEqual(r.body.user.role, "comptable");
  r = await call("/api/connexion", { body: { email: "compta@test.fr", password: r.body.motDePasse } }); const tC = r.body.token;
  r = await call("/api/depenses", {}, tC); assert.strictEqual(r.body.depenses.length, 4);
  r = await call("/api/admin/utilisateurs", {}, tC); assert.strictEqual(r.status, 403);
  const me = (await call("/api/moi", {}, admin)).body.user;
  r = await call("/api/admin/utilisateurs/" + me.id, { body: { action: "role", role: "utilisateur" } }, admin); assert.strictEqual(r.status, 400);
  // excel déposé dans le stockage
  await new Promise(ok => setTimeout(ok, 2600));
  assert((await files(F)).includes("Dépenses " + today.slice(0, 4) + ".xlsx"), "Excel déposé");

  // ---------- Connecteurs ----------
  r = await call("/api/admin/connecteurs", {}, admin); assert.strictEqual(r.status, 200);
  const qo = r.body.connecteurs.find(c => c.id === "qonto"); assert(qo.capacites.some(c => c.id === "virement")); assert(r.body.connecteurs.some(c => c.etat === "prévu"));
  r = await call("/api/admin/config", { method: "PUT", body: { raccordements: { banque: { type: "inconnue" } } } }, admin); assert.strictEqual(r.body.raccordements.banque.type, "releve", "type inconnu ignoré");

  // ---------- Mot de passe oublié ----------
  r = await call("/api/mot-de-passe-oublie", { body: { email: "personne@test.fr" } }); assert.deepStrictEqual(r.body, { ok: true, envoiPossible: false });
  r = await call("/api/mot-de-passe-oublie", { body: { email: "jean@test.fr" } }); assert.strictEqual(r.status, 200);
  const lien = auth.createReset("jean@test.fr", "1.2.3.4"); assert(lien && lien.jeton);
  r = await call("/api/reinitialiser", { body: { jeton: lien.jeton, motDePasse: "court" } }); assert.strictEqual(r.status, 400);
  r = await call("/api/reinitialiser", { body: { jeton: lien.jeton, motDePasse: "nouveauJean2027" } }); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  r = await call("/api/reinitialiser", { body: { jeton: lien.jeton, motDePasse: "nouveauJean2028" } }); assert.strictEqual(r.status, 400, "lien à usage unique");
  r = await call("/api/connexion", { body: { email: "jean@test.fr", password: "nouveauJean2027" } }); assert.strictEqual(r.status, 200); const tJean2 = r.body.token;

  // ---------- Double authentification ----------
  r = await call("/api/2fa/preparer", { method: "POST" }, admin); assert(r.body.qr.startsWith("data:image/svg+xml;base64,")); assert(r.body.uri.startsWith("otpauth://totp/"));
  const secret = r.body.secret.replace(/\s/g, ""), now = totp.step();
  r = await call("/api/2fa/activer", { body: { code: "000000" === totp.code(secret, now) ? "111111" : "000000" } }, admin); assert.strictEqual(r.status, 400);
  r = await call("/api/2fa/activer", { body: { code: totp.code(secret, now) } }, admin); assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const secours = r.body.codesSecours; assert.strictEqual(secours.length, 8); assert(r.body.user.deuxEtapes);
  r = await call("/api/connexion", { body: { email: "admin@test.fr", password: "motdepasse123" } }); assert(r.body.deuxEtapes && !r.body.token); const defi = r.body.defi;
  r = await call("/api/connexion/code", { body: { defi, code: totp.code(secret, now) } }); assert.strictEqual(r.status, 401, "code déjà utilisé refusé");
  r = await call("/api/connexion/code", { body: { defi, code: secours[0] } }); assert.strictEqual(r.status, 200); assert(r.body.token); const admin2 = r.body.token;
  r = await call("/api/connexion", { body: { email: "admin@test.fr", password: "motdepasse123" } });
  r = await call("/api/connexion/code", { body: { defi: r.body.defi, code: secours[0] } }); assert.strictEqual(r.status, 401, "code de secours à usage unique");
  r = await call("/api/connexion", { body: { email: "admin@test.fr", password: "motdepasse123" } });
  r = await call("/api/connexion/code", { body: { defi: r.body.defi, code: totp.code(secret, now + 1) } }); assert.strictEqual(r.status, 200, "code suivant accepté (décalage d'horloge)");
  r = await call("/api/moi", {}, admin2); assert.strictEqual(r.body.user.codesSecoursRestants, 7);
  // imposée à tous : Jean doit l'activer avant toute autre action ; l'admin peut la réinitialiser
  r = await call("/api/admin/config", { method: "PUT", body: { reglages: { deuxEtapes: "tous" } } }, admin2); assert.strictEqual(r.body.reglages.deuxEtapes, "tous");
  r = await call("/api/depenses", {}, tJean2); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, "2fa_requise");
  r = await call("/api/moi", {}, tJean2); assert.strictEqual(r.body.user.deuxEtapesAActiver, true);
  r = await call("/api/2fa/preparer", { method: "POST" }, tJean2); const sJ = r.body.secret.replace(/\s/g, "");
  r = await call("/api/2fa/activer", { body: { code: totp.code(sJ, totp.step()) } }, tJean2); assert.strictEqual(r.status, 200);
  r = await call("/api/depenses", {}, tJean2); assert.strictEqual(r.status, 200);
  r = await call("/api/2fa/desactiver", { body: { motDePasse: "nouveauJean2027", code: secours[1] } }, tJean2); assert.strictEqual(r.status, 400, "codes de l'admin refusés pour Jean");
  r = await call("/api/admin/utilisateurs/" + jean.id, { body: { action: "reinit2fa" } }, admin2); assert.strictEqual(r.body.user.deuxEtapes, false);
  r = await call("/api/moi", {}, tJean2); assert.strictEqual(r.status, 401, "sessions coupées après réinitialisation");
  r = await call("/api/admin/config", { method: "PUT", body: { reglages: { deuxEtapes: "aucun" } } }, admin2);

  // ---------- Persistance : la base relue depuis le disque ou Postgres redonne les mêmes données ----------
  await store.save();
  if (store.pg.enabled()) {
    const rows = await store.pg.query("SELECT cle FROM scanner_etat"); assert(rows.some(x => x.cle === "depenses") && rows.some(x => x.cle === "users"));
    const n = store.load().depenses.length; await store.init(); assert.strictEqual(store.load().depenses.length, n, "relu depuis Postgres");
    await store.pg.close();
  }
  console.log("Tous les tests sont passés" + (store.pg.enabled() ? " (Postgres)." : " (fichier JSON)."));
  server.close(); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
