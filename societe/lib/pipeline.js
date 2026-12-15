// Traitement des justificatifs : lecture, contrôle, renommage AAAAMMJJ_FOURNISSEUR_MONTANT€TTC, classement,
// tableau des dépenses, rapprochement bancaire (justificatif joint au paiement), envoi au logiciel comptable,
// demande de virement pour les factures non payées. Un seul traitement à la fois.
"use strict";
const crypto = require("crypto");
const store = require("./store");
const storage = require("./storage");
const extract = require("./extract");
const bank = require("./bank");
const compta = require("./compta");
const mail = require("./mail");
const excel = require("./excel");

const fr = n => Math.abs(n).toFixed(2).replace(".", ",");
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(new Date(d + "T12:00:00Z").getTime() + n * 864e5).toISOString().slice(0, 10);
const plain = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
function supplierName(raw){
  return plain(raw).replace(/\b(S\.?A\.?S\.?U?|S\.?A\.?R\.?L\.?|S\.?A\.?|EURL|SASU|SNC|SCI|GMBH|LTD|INC)\b\.?/g, "")
    .replace(/[\\/:*?"<>|#%_]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 40) || "FOURNISSEUR";
}
function fileName(row, ext){ return row.date.replace(/-/g, "") + "_" + row.fournisseur + "_" + fr(row.ttc) + "€TTC" + (row.ttc < 0 ? "_AVOIR" : "") + ext; }
const extOf = (mime, name) => mime === "application/pdf" ? ".pdf" : mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : /\.(jpe?g)$/i.test(name || "") || /jpe?g/.test(mime) ? ".jpg" : ".pdf";
const ACCEPTED = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

/* ---------- Rapprochement bancaire ---------- */
function candidates(row, txs, used){
  const want = -row.ttc, from = addDays(row.date, -5), to = addDays(row.date, row.dejaPayee ? 15 : 90);
  const words = plain(row.fournisseur).split(/\s+/).filter(w => w.length >= 3);
  return txs.filter(t => Math.abs(t.montant - want) < 0.011 && t.date >= from && t.date <= to && !used.has(t.id))
    .map(t => ({ t, nom: words.some(w => plain(t.libelle + " " + t.reference).includes(w)) }));
}
async function reconcile(row, txs, used, file){
  if (bank.type() === "aucune" || !row.ttc) return;
  const c = candidates(row, txs, used);
  const named = c.filter(x => x.nom);
  const pick = named.length === 1 ? named[0].t : (c.length === 1 && !c[0].t.justificatif ? c[0].t : null);
  if (pick) {
    row.transaction = { id: pick.id, date: pick.date, libelle: pick.libelle, montant: pick.montant };
    used.add(pick.id);
    let r = { status: "joint" };
    if (file) r = await bank.attach(pick.id, file.buf, file.type, row.fichier.nom);
    else if (pick.justificatif) r = { status: "deja" };
    row.statut = "Rapprochée"; row.motif = r.status === "deja" ? "Le paiement avait déjà un justificatif." : "";
    return;
  }
  if (c.length > 1) {
    row.statut = "À valider"; row.motif = c.length + " paiements de " + fr(row.ttc) + " € possibles : choisissez le bon.";
    row.choix = c.slice(0, 6).map(x => ({ id: x.t.id, date: x.t.date, libelle: x.t.libelle, montant: x.t.montant }));
    return;
  }
  const delai = store.load().reglages.delaiPaiement || 7;
  const limite = row.echeance && row.echeance > addDays(row.date, delai) ? row.echeance : addDays(row.date, delai);
  if (today() <= limite) { row.statut = "En attente de paiement"; row.motif = "Aucun paiement trouvé pour l'instant ; nouvel essai à chaque traitement jusqu'au " + limite.split("-").reverse().join("/") + "."; }
  else { row.statut = "Non payée"; row.motif = "Aucun paiement de " + fr(row.ttc) + " € trouvé sur le compte."; }
}

async function prepareTransfer(row){
  const db = store.load();
  if (!db.reglages.preparerVirements || bank.type() !== "qonto" || row.statut !== "Non payée" || row.ttc <= 0 || row.virement) return;
  if (!row.iban) { row.motif += " Pas d'IBAN sur la facture : virement non préparé."; return; }
  try {
    const id = await bank.transferRequest({ iban: row.iban, nom: row.fournisseur, montant: row.ttc, reference: ("Facture " + (row.numero || "") + " " + row.date).trim(), note: "Facture " + row.fournisseur + " du " + row.date.split("-").reverse().join("/") + " préparée par Scanner" });
    row.virement = { id, le: new Date().toISOString() }; row.statut = "Virement à valider"; row.motif = "Demande de virement créée dans Qonto : à valider par un responsable.";
  } catch (e) { row.motif += " Virement non préparé : " + e.message; }
}

/* ---------- Un justificatif ---------- */
// file = { buf, type, name } ; ctx = { source, user, txs, used, report }
async function processFile(file, ctx){
  const db = store.load(), st = storage.current(), F = storage.folders();
  if (!ACCEPTED.includes(file.type)) return { statut: "Refusé", motif: "Format non pris en charge (PDF, JPEG, PNG ou WebP)." };
  const hash = crypto.createHash("sha256").update(file.buf).digest("hex");
  if (db.documents[hash]) {
    const prev = db.depenses.find(r => r.id === db.documents[hash]);
    if (ctx.fromFolder && ctx.itemId) await st.move(ctx.itemId, F.nonRetenus, "Doublon - " + file.name).catch(() => {});
    return { statut: "Doublon", motif: "Déjà traité" + (prev ? " : " + prev.fichier.nom : "") + ".", id: prev && prev.id };
  }
  const row = { id: store.id("d_"), hash, source: ctx.source, deposePar: ctx.user ? ctx.user.email : "", nomOrigine: file.name, traiteLe: new Date().toISOString(),
    date: "", fournisseur: "", numero: "", categorie: "", ht: 0, tauxTva: 0, tva: 0, ttc: 0, echeance: "", iban: "", statut: "", motif: "", fichier: {} };
  let x;
  try { x = ctx.known || await extract.read(file.buf, file.type); }
  catch (e) {
    // pas de lecture possible maintenant (clé absente, crédit, réseau) : le fichier reste où il est, nouvel essai au prochain traitement
    return { statut: "Erreur", motif: e.message };
  }
  Object.assign(row, { date: x.date || "", fournisseur: supplierName(x.fournisseur), numero: x.numero || "", categorie: x.categorie || "", ht: +(+x.ht || 0).toFixed(2),
    tauxTva: +x.taux_tva || 0, tva: +(+x.tva || 0).toFixed(2), ttc: +(+x.ttc || 0).toFixed(2), echeance: x.echeance || "", iban: String(x.iban || "").replace(/\s+/g, ""), dejaPayee: !!x.deja_payee,
    destinataire: x.destinataire || "", remarque: x.remarque || "" });
  if (!row.ht && row.ttc) row.ht = +(row.ttc - row.tva).toFixed(2);
  if (!row.categorie || !(db.reglages.categories || []).some(c => c.nom === row.categorie)) row.categorie = "Autres charges";

  // Pas une facture : rangé à part, avec le motif
  if (x.est_facture === false) {
    const put = await st.put(F.nonRetenus, file.name, file.buf, file.type);
    if (ctx.itemId) await st.remove(ctx.itemId);
    row.statut = "Non retenue"; row.motif = x.motif || ("Pas une facture (" + x.type_document + ").");
    row.fichier = { id: put.id, nom: put.name, url: put.url, type: file.type };
    db.depenses.push(row); db.documents[hash] = row.id;
    return row;
  }
  // Contrôles
  const pb = [];
  if (x.lisible === false) pb.push("document peu lisible");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) pb.push("date illisible");
  if (!row.ttc) pb.push("montant TTC illisible");
  if (Math.abs(row.ht + row.tva - row.ttc) > 0.02) pb.push("HT + TVA ≠ TTC (" + fr(row.ht) + " + " + fr(row.tva) + " ≠ " + fr(row.ttc) + ")");
  if (x.destinataire_est_la_societe === false) pb.push("facture adressée à « " + (row.destinataire || "un autre client") + " » et non à la société");
  if (x.devise && x.devise !== "EUR") pb.push("devise " + x.devise);
  if (!row.date) row.date = today();
  const ext = extOf(file.type, file.name);
  const dest = pb.length ? F.aVerifier : F.fournisseur(row.fournisseur, row.date.slice(0, 4));
  const name = fileName(row, ext);
  const put = ctx.itemId ? await st.move(ctx.itemId, dest, name) : await st.put(dest, name, file.buf, file.type);
  row.fichier = { id: put.id, nom: put.name, url: put.url, type: file.type };
  db.depenses.push(row); db.documents[hash] = row.id;
  if (pb.length) { row.statut = "À vérifier"; row.motif = pb.join(" ; ") + "."; return row; }

  row.statut = bank.type() === "aucune" ? "Enregistrée" : "";
  try { await reconcile(row, ctx.txs || [], ctx.used || new Set(), file); }
  catch (e) { row.statut = "À valider"; row.motif = "Rapprochement bancaire impossible : " + e.message; }
  await prepareTransfer(row);
  try { const r = await compta.push(row, { buf: file.buf, type: file.type, name: row.fichier.nom }); if (r) row.compta = { le: new Date().toISOString(), resultat: r }; }
  catch (e) { row.compta = { erreur: e.message }; row.motif = (row.motif ? row.motif + " " : "") + "Logiciel comptable : " + e.message; }
  return row;
}

/* ---------- Traitement complet ---------- */
let running = null;
function busy(){ return running; }

async function loadTxs(from){
  if (bank.type() === "aucune") return [];
  return bank.listTransactions(addDays(from, -10), today());
}
function usedTx(){ const s = new Set(); for (const r of store.load().depenses) if (r.transaction && r.transaction.id) s.add(r.transaction.id); return s; }

// Dépôt direct depuis l'appli (photo ou fichier)
async function submit(file, user, source){
  if (running) await running.promise.catch(() => {});
  const txs = await loadTxs(addDays(today(), -400)).catch(() => []);
  const row = await processFile(file, { source: source || "Appli", user, txs, used: usedTx() });
  if (row.statut === "Erreur") {
    // gardé dans « À traiter » pour le prochain traitement
    const F = storage.folders(); await storage.current().put(F.aTraiter, file.name, file.buf, file.type);
    row.motif += " Le fichier est gardé dans « À traiter » et sera relu au prochain traitement.";
  }
  store.log(user, "Dépôt " + file.name + " : " + row.statut + (row.motif ? " (" + row.motif + ")" : ""));
  await store.save();
  if (row.id && row.statut !== "Doublon") excel.schedule();
  return row;
}

// options : { from, to, sources: ["dossier","mail","efactures","rapprochement"], user }
function run(options = {}){
  if (running) { const e = new Error("Un traitement est déjà en cours (lancé à " + new Date(running.start).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Paris" }) + ")."); e.status = 429; throw e; }
  const t = { id: store.id("t_"), debut: new Date().toISOString(), par: options.user ? options.user.email : "planification", lignes: [], fin: "", resume: "" };
  const db = store.load(); db.traitements.unshift(t); db.traitements = db.traitements.slice(0, 100);
  running = { start: Date.now(), t, promise: null };
  running.promise = doRun(t, options).catch(e => { t.lignes.push("Erreur : " + e.message); }).finally(async () => {
    t.fin = new Date().toISOString(); running = null; await store.save(); excel.schedule();
  });
  return t;
}

async function doRun(t, o){
  const db = store.load(), st = storage.current(), F = storage.folders();
  const sources = o.sources || ["dossier", "mail", "efactures", "rapprochement"];
  const from = o.from || addDays(today(), -(db.reglages.joursMail || 30)), to = o.to || today();
  const say = s => { t.lignes.push(s); };
  const count = {};
  const tally = r => { count[r.statut] = (count[r.statut] || 0) + 1; };
  let txs = [];
  try { txs = await loadTxs(addDays(today(), -400)); } catch (e) { say("Banque injoignable : " + e.message); }
  const used = usedTx();

  // 1. Dossier « À traiter »
  if (sources.includes("dossier")) {
    let items = [];
    try { items = await st.list(F.aTraiter); } catch (e) { say("Dossier « À traiter » inaccessible : " + e.message); }
    say(items.length + " fichier(s) dans « À traiter ».");
    for (const it of items.slice(0, 200)) {
      try {
        const f = await st.get(it.id);
        const type = guessType(it.name, it.type || f.type);
        const r = await processFile({ buf: f.buf, type, name: it.name }, { source: "Dossier", txs, used, itemId: it.id, fromFolder: true });
        tally(r); say("• " + it.name + " → " + r.statut + (r.fichier && r.fichier.nom ? " (" + r.fichier.nom + ")" : "") + (r.motif ? " : " + r.motif : ""));
        await store.save();
      } catch (e) { say("• " + it.name + " → erreur : " + e.message); }
    }
  }
  // 2. Boîte mail
  if (sources.includes("mail") && mail.type() !== "aucun") {
    try {
      const skip = Object.keys(db.mailsVus);
      const after = new Date(from + "T00:00:00").getTime(), before = new Date(to + "T23:59:59").getTime();
      for (let round = 0; round < 10; round++) {
        const res = await mail.fetchInvoices({ after, skip, max: 15 });
        const msgs = res.messages.filter(m => !m.date || new Date(m.date).getTime() <= before + 864e5);
        if (!res.messages.length) break;
        const done = [];
        for (const m of res.messages) {
          skip.push(m.id);
          if (!msgs.includes(m)) continue;
          let kept = 0;
          for (const a of m.attachments) {
            const r = await processFile({ buf: a.data, type: a.type, name: a.name }, { source: "Mail", txs, used });
            tally(r); if (r.statut !== "Erreur" && r.statut !== "Doublon" && r.statut !== "Non retenue") kept++;
            say("• Mail « " + m.subject.slice(0, 60) + " » — " + a.name + " → " + r.statut + (r.motif ? " : " + r.motif : ""));
            if (r.statut === "Erreur") { await st.put(F.aTraiter, "Mail - " + a.name, a.data, a.type).catch(() => {}); }
          }
          for (const e of m.ecartes) say("• Mail « " + m.subject.slice(0, 60) + " » — " + e.nom + " écarté : " + e.motif);
          db.mailsVus[m.id] = { le: new Date().toISOString(), factures: kept };
          if (kept) done.push(m);
          await store.save();
        }
        if (done.length) await mail.markDone(done).catch(e => say("Libellé « " + mail.LABEL + " » non posé : " + e.message));
        if (!res.more) break;
      }
    } catch (e) { say("Boîte mail : " + e.message); }
  }
  // 3. Factures électroniques (Qonto)
  if (sources.includes("efactures") && bank.type() === "qonto") {
    try {
      const list = (await bank.einvoices(from)).filter(x => x.date <= to && !db.efactures[x.id] && x.attachmentId);
      say(list.length + " facture(s) électronique(s) Qonto à importer.");
      for (const x of list) {
        try {
          const f = await bank.attachmentFile(x.attachmentId);
          const known = { est_facture: true, type_document: x.ttc < 0 ? "avoir" : "facture", fournisseur: x.fournisseur, numero: x.numero, date: x.date, echeance: x.echeance,
            ht: x.ht, tva: x.tva, ttc: x.ttc, taux_tva: x.ht ? Math.round(x.tva / x.ht * 1000) / 10 : 0, devise: "EUR", iban: x.iban, destinataire_est_la_societe: true, lisible: true, deja_payee: false };
          // catégorie : seule information à lire sur le document
          try { const lu = await extract.read(f.buf, "application/pdf"); known.categorie = lu.categorie; } catch (e) { known.categorie = "Autres charges"; }
          const r = await processFile({ buf: f.buf, type: "application/pdf", name: f.name }, { source: "E-facture", txs, used, known });
          db.efactures[x.id] = r.id || true; tally(r);
          say("• E-facture " + x.fournisseur + " " + x.numero + " → " + r.statut + (r.motif ? " : " + r.motif : ""));
          await store.save();
        } catch (e) { say("• E-facture " + x.fournisseur + " " + x.numero + " → erreur : " + e.message); }
      }
    } catch (e) { say("Factures électroniques : " + e.message); }
  }
  // 4. Nouvel essai de rapprochement pour les factures pas encore payées
  if (sources.includes("rapprochement") && bank.type() !== "aucune") {
    const open = db.depenses.filter(r => ["En attente de paiement", "Non payée", "Enregistrée"].includes(r.statut));
    let n = 0;
    for (const r of open) {
      const before = r.statut;
      let file = null;
      try {
        const c = candidates(r, txs, used);
        if (c.length) { const g = await st.get(r.fichier.id); file = { buf: g.buf, type: r.fichier.type || guessType(r.fichier.nom), name: r.fichier.nom }; }
        await reconcile(r, txs, used, file); await prepareTransfer(r);
      } catch (e) { r.motif = "Rapprochement : " + e.message; }
      if (r.statut !== before) { n++; say("• " + r.fichier.nom + " : " + before + " → " + r.statut); }
    }
    say(open.length + " facture(s) sans paiement revérifiée(s), " + n + " changement(s).");
  }
  t.resume = Object.entries(count).map(([k, v]) => v + " " + k.toLowerCase()).join(", ") || "rien de nouveau";
  store.log(o.user, "Traitement terminé : " + t.resume);
}

function guessType(name, type){
  if (type && ACCEPTED.includes(type)) return type;
  const n = String(name || "").toLowerCase();
  if (n.endsWith(".pdf")) return "application/pdf";
  if (/\.jpe?g$/.test(n)) return "image/jpeg";
  if (n.endsWith(".png")) return "image/png";
  if (n.endsWith(".webp")) return "image/webp";
  return type || "application/octet-stream";
}

// Correction manuelle d'une ligne (comptable / admin) : renomme et déplace le fichier, refait le rapprochement
async function correct(id, changes, user){
  const db = store.load(), r = db.depenses.find(x => x.id === id);
  if (!r) throw Object.assign(new Error("Ligne introuvable."), { status: 404 });
  const st = storage.current(), F = storage.folders();
  for (const k of ["date", "fournisseur", "numero", "categorie", "echeance", "iban"]) if (changes[k] !== undefined) r[k] = String(changes[k]).trim();
  for (const k of ["ht", "tva", "ttc", "tauxTva"]) if (changes[k] !== undefined && changes[k] !== "") r[k] = +(+String(changes[k]).replace(",", ".")).toFixed(2);
  r.fournisseur = supplierName(r.fournisseur);
  if (Math.abs(r.ht + r.tva - r.ttc) > 0.02) throw Object.assign(new Error("HT + TVA doit être égal au TTC."), { status: 400 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) throw Object.assign(new Error("Date invalide."), { status: 400 });
  const moved = await st.move(r.fichier.id, F.fournisseur(r.fournisseur, r.date.slice(0, 4)), fileName(r, extOf(r.fichier.type, r.fichier.nom)));
  r.fichier = Object.assign(r.fichier, { id: moved.id, nom: moved.name, url: moved.url || r.fichier.url });
  r.corrigePar = user.email; r.corrigeLe = new Date().toISOString(); r.choix = undefined;
  if (changes.transaction) {
    const txs = await loadTxs(addDays(r.date, -30)); const t = txs.find(x => x.id === changes.transaction);
    if (!t) throw Object.assign(new Error("Paiement introuvable."), { status: 404 });
    const g = await st.get(r.fichier.id);
    const res = await bank.attach(t.id, g.buf, r.fichier.type || guessType(r.fichier.nom), r.fichier.nom);
    r.transaction = { id: t.id, date: t.date, libelle: t.libelle, montant: t.montant }; r.statut = "Rapprochée"; r.motif = res.status === "deja" ? "Le paiement avait déjà un justificatif." : "Rapproché à la main par " + user.email + ".";
  } else if (changes.sansPaiement) { r.statut = "Payée hors banque"; r.motif = "Marquée payée hors compte bancaire par " + user.email + "."; }
  else if (r.statut === "À vérifier" || r.statut === "À valider" || r.statut === "Non retenue") {
    r.statut = bank.type() === "aucune" ? "Enregistrée" : "";
    const txs = await loadTxs(addDays(r.date, -30)).catch(() => []);
    const g = await st.get(r.fichier.id).catch(() => null);
    await reconcile(r, txs, usedTx(), g ? { buf: g.buf, type: r.fichier.type || guessType(r.fichier.nom), name: r.fichier.nom } : null);
    if (!r.statut) r.statut = "Enregistrée";
    if (!r.compta && g) { try { const c = await compta.push(r, { buf: g.buf, type: r.fichier.type, name: r.fichier.nom }); if (c) r.compta = { le: new Date().toISOString(), resultat: c }; } catch (e) { r.compta = { erreur: e.message }; } }
  }
  store.log(user, "Correction de " + r.fichier.nom);
  await store.save(); excel.schedule();
  return r;
}

async function remove(id, user){
  const db = store.load(), i = db.depenses.findIndex(x => x.id === id);
  if (i < 0) throw Object.assign(new Error("Ligne introuvable."), { status: 404 });
  const r = db.depenses[i];
  await storage.current().move(r.fichier.id, storage.folders().nonRetenus, r.fichier.nom).catch(() => {});
  db.depenses.splice(i, 1);   // l'empreinte reste connue : le même document ne sera pas réimporté
  store.log(user, "Suppression de la ligne " + r.fichier.nom + " (fichier déplacé dans « Non retenus »)");
  await store.save(); excel.schedule();
}

module.exports = { submit, run, busy, correct, remove, processFile, supplierName, fileName, candidates, guessType };
