"use strict";
/* ---------- Onglet « À faire » : un seul lancement pour toutes les sources, et ce qui attend l'utilisateur ----------
   Réutilise tel quel le code des onglets (import Gmail, e-factures Qonto, files OneDrive/Qonto, recherche des BC) ;
   un seul appel au relais /run (mode « tout »), car le relais refuse deux traitements à moins de 12 minutes. */
PERIODS.tout = PERIODS.mail.slice();
PERIOD_DEFAULT.tout = "3d";
setupPeriod("tout", "toutPeriod");

const SRC_KEY = "scanner.tout.sources";
for (const id of ["srcGmail", "srcQonto", "srcBc"]) {
  const el = $(id); if (!el) continue;
  const saved = store.get(SRC_KEY, {}) || {};
  if (id in saved) el.checked = !!saved[id];
  el.onchange = () => store.set(SRC_KEY, Object.assign(store.get(SRC_KEY, {}) || {}, { [id]: el.checked }));
}

let toutBusy = false;
async function toutTraiter(){
  if (toutBusy) return;
  const btn = $("toutGo"), msg = $("toutMsg");
  if (!API_URL) { msg.textContent = "Le service de lancement n'est pas encore configuré."; return; }
  const want = { gmail: $("srcGmail").checked, qonto: $("srcQonto").checked, bc: $("srcBc").checked };
  toutBusy = true; btn.disabled = true; msg.className = "hint"; msg.textContent = "Lancement… (jusqu'à 1 minute si le service était en veille)";
  const period = periodOf("tout");
  let done = "", errors = [], gmail = "";
  const err = (what, e) => errors.push(what + " : " + (e && e.status ? errText(e) : (e && e.message) || String(e)));
  try {
    const token = await getToken();
    for (let i = 0; i < 6; i++) { try { const h = await fetch(API_URL + "/health", { cache: "no-store" }); if (h.ok) break; } catch(e) {} await new Promise(r => setTimeout(r, 8000)); }
    // 1. mêmes préparatifs que « Lancer le traitement OneDrive »
    try { const cv = await convertScannedInInbox(msg); if (cv.done.length) done += cv.done.length + " PDF scanné(s) converti(s) en JPEG. "; errors = errors.concat(cv.errors); } catch(e) { err("PDF scannés de « À traiter »", e); }
    try { await trackInbox(); } catch(e) { err("Lecture de « À traiter »", e); }
    try { const dr = await processDepositQueue(token, msg); if (dr) { done += dr.text; errors = errors.concat(dr.errors); } } catch(e) { err("Factures à déposer sur OneDrive", e); }
    try { const qr = await processQontoQueue(token, msg); if (qr) { done += qr.text; errors = errors.concat(qr.errors); } } catch(e) { err("Justificatifs à joindre sur Qonto", e); }
    // 2. sources choisies
    if (want.gmail) {
      try { const g = await importGmail(msg, period); if (g) { gmail = "imap"; done += g.text; errors = errors.concat(g.errors.map(m => "Gmail : " + m)); } else gmail = "connecteur"; }
      catch(e) { gmail = "connecteur"; err("Lecture de Gmail par l'appli (le traitement passe par le connecteur Gmail de Claude)", e); }
    }
    if (want.qonto) {
      try { const res = await importQontoPdfs(token, msg, period); done += res.text; errors = errors.concat(res.errors); }
      catch(e) { err("E-factures Qonto", e); }
    }
    if (want.bc && typeof detectBc === "function") { msg.textContent = "Recherche des nouveaux bons de commande…"; try { await detectBc(true); } catch(e) { err("Bons de commande", e); } }
    // 3. un seul lancement du traitement
    const report = (done + (errors.length ? "Erreurs : " + errors.join(" | ") : "Aucune erreur.")).slice(0, 1500);
    const r = await fetch(API_URL + "/run", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "tout", gmail, qonto: !!want.qonto, report, from: period.from, to: period.to }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
    msg.textContent = done + "Traitement lancé (" + period.label + "). Les factures apparaîtront dans Achats d'ici quelques minutes." + (errors.length ? " Erreurs : " + errors.join(" | ") : "");
    if (errors.length) msg.className = "msg";
    store.set("scanner.lastRun", Date.now()); refreshInbox(); refreshTracking();
    for (const t of [180000, 360000, 600000]) setTimeout(async () => { try { await processDepositQueue(await getToken(), null); } catch(e) {} await autoExcel(false); refreshInbox(); refreshTracking(); }, t);
  } catch(e) {
    msg.className = "msg";
    msg.textContent = (done ? done : "") + "Lancement impossible : " + (e.code === "signed_out" ? "reconnectez-vous." : e instanceof TypeError ? "le service de lancement ne répond pas. Réessayez dans une minute." : e.message);
  } finally { toutBusy = false; setTimeout(() => { btn.disabled = false; }, 30000); }
}
$("toutGo").onclick = toutTraiter;

/* ---------- Accueil : récapitulatif de ce qui attend l'utilisateur ----------
   Page indépendante : elle lit elle-même, en LECTURE SEULE, les registres de _Automatisation (depenses.json,
   bons_commande.json, virements_prepares.json, files Qonto/OneDrive) et le dossier « À traiter »,
   sans dépendre de l'ouverture des autres onglets. Rien n'est jamais écrit ici. */
const ac = { data: null, at: 0, busy: false, err: [] };
const acFr = d => /^\d{4}-\d{2}-\d{2}/.test(d || "") ? String(d).slice(0, 10).split("-").reverse().join("/") : String(d || "");
async function acRead(name){ try { return await autoFile(name); } catch(e) { ac.err.push(name + " : " + (e.message || e)); return undefined; } }
async function accueilLoad(force){
  if (ac.busy || !auth.signedIn || !CFG.automationFolderId) return;
  if (!force && ac.data && Date.now() - ac.at < 120000) return renderAccueil();
  ac.busy = true; ac.err = []; $("acRefresh").disabled = true; $("acInfo").textContent = "Mise à jour…";
  try {
    const path = (CFG.defaultPath || []).map(encodeURIComponent).join("/");
    const inbox = path ? graph("/me/drive/root:/" + path + ":/children?$select=id,name,file&$top=200").then(l => (l.value || []).filter(f => f.file)).catch(e => { ac.err.push("« À traiter » : " + (e.status ? errText(e) : (e.message || e))); return null; }) : Promise.resolve(null);
    const [dep, bc, vir, qq, dq, files] = await Promise.all([acRead(EXPENSES_JSON), acRead(BC_LEDGER), acRead(TRANSFERS), acRead(QUEUE), acRead(DEPOSIT), inbox]);
    ac.data = { dep, bc, vir, qq, dq, files }; ac.at = Date.now();
  } finally { ac.busy = false; $("acRefresh").disabled = false; }
  renderAccueil();
}
function accueilItems(){
  const D = ac.data || {}, groups = [];
  const add = (g, it) => { let x = groups.find(y => y.g === g); if (!x) groups.push(x = { g, items: [] }); x.items.push(it); };
  // Achats
  if (Array.isArray(D.files)) add("Achats", { n: D.files.length, t: "Fichiers dans « À traiter »", d: D.files.length ? D.files.slice(0, 3).map(f => f.name).join(", ") + (D.files.length > 3 ? "…" : "") + " · traités au prochain lancement ou à 7 h 38" : "Rien en attente sur OneDrive", tab: "afaire", go: "Traiter", cls: "warn" });
  if (D.dep !== undefined) {
    const rows = (Array.isArray(D.dep) ? D.dep : (D.dep && (D.dep.lignes || D.dep.rows)) || []).filter(r => r && (r.fournisseur || r.ttc));
    const det = r => ({ a: (r.fournisseur || "?") + (r.date ? " · " + acFr(r.date) : ""), v: eur(r.ttc), m: r.motif || "" });
    const byDate = (a, b) => String(b.date || "").localeCompare(String(a.date || ""));
    const val = rows.filter(r => arStatut(r) === "valider").sort(byDate), ver = rows.filter(r => arStatut(r) === "verifier").sort(byDate);
    add("Achats", { n: val.length, t: "Factures à valider", d: val.length ? "Sans paiement Qonto correspondant, ou doute sur le rapprochement" : "Aucune", det: val.map(det), tab: "registre", st: "valider", go: "Factures", cls: "warn" });
    add("Achats", { n: ver.length, t: "Factures à vérifier ou en erreur", d: ver.length ? "Illisibles, montants incohérents…" : "Aucune", det: ver.map(det), tab: "registre", st: "verifier", go: "Factures", cls: "err" });
  }
  // Banque
  if (D.vir !== undefined) {
    const v = ((D.vir && D.vir.virements) || []).filter(r => r && r.fournisseur && /valider|attente|pending/i.test(r.statut || ""));
    add("Banque", { n: v.length, t: "Virements à valider sur Qonto", d: v.length ? eur(v.reduce((s, r) => s + (+r.montant || 0), 0)) + " au total" : "Rien à valider", det: v.map(r => ({ a: r.fournisseur + (r.numero ? " · facture " + r.numero : ""), v: eur(r.montant), m: r.echeance ? "Échéance " + acFr(r.echeance) : "" })), href: CFG.qontoTransfersUrl || "", tab: "banque", go: "Qonto", cls: "warn" });
  }
  const qe = D.qq !== undefined ? ((D.qq && D.qq.a_joindre) || []).filter(x => x && x.statut === "erreur") : [];
  const qa = D.qq !== undefined ? ((D.qq && D.qq.a_joindre) || []).filter(x => x && (!x.statut || x.statut === "en attente")) : [];
  const de = D.dq !== undefined ? ((D.dq && D.dq.a_deposer) || []).filter(x => x && (x.statut === "erreur" || !x.statut || x.statut === "en attente")) : [];
  if (qe.length || qa.length) add("Banque", { n: qe.length + qa.length, t: "Justificatifs à joindre sur Qonto", d: (qa.length ? qa.length + " en attente (joints au prochain lancement)" : "") + (qa.length && qe.length ? " · " : "") + (qe.length ? qe.length + " en erreur" : ""), det: qe.map(x => ({ a: x.fichier || x.libelle || "?", v: "", m: x.motif || "" })), tab: "afaire", go: "Traiter", cls: qe.length ? "err" : "warn" });
  if (de.length) add("Achats", { n: de.length, t: "Factures à ranger sur OneDrive", d: "Déjà sur Qonto, rangées par l'appli au prochain lancement", det: de.filter(x => x.statut === "erreur").map(x => ({ a: x.fichier || "?", v: "", m: x.motif || "" })), tab: "afaire", go: "Traiter", cls: "warn" });
  // Ventes
  if (D.bc !== undefined) {
    const L = Object.values((D.bc && D.bc.bc) || {});
    const lu = typeof its !== "undefined" && its.lu;
    const bc = L.filter(e => ["nouveau", "erreur", "en_cours"].includes(e.statut || "nouveau"));
    add("Ventes", { n: bc.length, t: lu || !bc.length ? "BC à facturer" : "BC reçus à comparer à ITS", d: !bc.length ? "Aucun bon de commande en attente" : eur(bc.reduce((s, e) => s + (e.ttc || 0), 0)) + " TTC" + (lu ? " · facture ITS puis dépôt Chorus" : " · peut-être déjà facturés (ITS non relié)"), det: bc.map(e => ({ a: "BC " + e.bc + (e.designation ? " · " + e.designation : ""), v: eur(e.ttc), m: e.statut === "erreur" ? (e.motif || "Erreur") : "" })), tab: "ventes", go: "Ventes", cls: lu ? "warn" : "", info: !lu });
    const dep = L.filter(e => e.statut === "facture_its");
    if (dep.length) add("Ventes", { n: dep.length, t: "Factures ITS à déposer sur Chorus", d: eur(dep.reduce((s, e) => s + (e.ttc || 0), 0)) + " TTC", det: dep.map(e => ({ a: ((e.facture && e.facture.numero) || "?") + " · BC " + e.bc, v: eur(e.ttc), m: "" })), tab: "ventes", go: "Ventes", cls: "warn" });
    const cert = L.filter(e => ["depose", "range"].includes(e.statut) && e.certificat === false);
    if (cert.length) add("Ventes", { n: cert.length, t: "Certificats Chorus à récupérer", d: "Sur le site Chorus uniquement", det: cert.map(e => ({ a: ((e.facture && e.facture.numero) || "?") + " · BC " + e.bc, v: "", m: "" })), href: "https://portail.chorus-pro.gouv.fr/", go: "Chorus", cls: "warn" });
  }
  return groups;
}
function renderAccueil(){
  const box = $("acList"); if (!box) return;
  const d = new Date(), h = d.getHours(), who = auth.user && auth.user.name ? " " + String(auth.user.name).split(" ")[0] : "";
  $("acDate").textContent = (h < 18 ? "Bonjour" : "Bonsoir") + who + " · " + d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
  if (!auth.signedIn) { box.textContent = ""; $("acSum").textContent = "Connectez-vous pour voir ce qui vous attend."; return; }
  if (!ac.data) return;
  const groups = accueilItems();
  const total = groups.reduce((s, g) => s + g.items.filter(i => !i.info).reduce((t, i) => t + i.n, 0), 0);
  box.textContent = "";
  $("acSum").innerHTML = "";
  if (!total) { const ok = document.createElement("div"); ok.className = "acok"; ok.textContent = "✓ Rien ne vous attend pour l'instant."; $("acSum").append(ok); }
  else { const b = document.createElement("b"); b.textContent = total + " point" + (total > 1 ? "s" : ""); $("acSum").append(b, document.createTextNode(" à traiter")); }
  for (const g of groups) {
    const sec = document.createElement("section"); sec.className = "acgroup";
    const h3 = document.createElement("h3"); h3.textContent = g.g; sec.append(h3);
    const list = document.createElement("div"); list.className = "todo";
    const items = g.items.slice().sort((a, b) => (b.n > 0) - (a.n > 0));
    for (const it of items) {
      const a = document.createElement("a"); a.className = "trow";
      if (it.href) { a.href = it.href; a.target = "_blank"; a.rel = "noopener"; }
      else { a.href = "#"; a.onclick = ev => { ev.preventDefault(); if (it.st && $("arSt")) $("arSt").value = it.st; setTab(it.tab, true); window.scrollTo(0, 0);
        if (it.tab === "registre" && typeof loadAchatsRegistre === "function") loadAchatsRegistre(false); }; }
      const n = document.createElement("span"); n.className = "n" + (it.n ? (it.cls ? " " + it.cls : "") : " zero"); n.textContent = it.n;
      const t = document.createElement("span"); t.className = "t";
      const b = document.createElement("b"); b.textContent = it.t; const s = document.createElement("small"); s.textContent = it.d;
      t.append(b, s);
      const go = document.createElement("span"); go.className = "go"; go.textContent = it.go + " ›";
      a.append(n, t, go); list.append(a);
      const det = (it.det || []).filter(x => x.a);
      if (it.n && det.length) {
        const dd = document.createElement("div"); dd.className = "acdet";
        for (const x of det.slice(0, 4)) {
          const r = document.createElement("div");
          const l = document.createElement("span"); l.textContent = x.a;
          const v = document.createElement("span"); v.className = "v"; v.textContent = x.v;
          r.append(l, v);
          if (x.m) { const m = document.createElement("span"); m.className = "m"; m.textContent = x.m; r.append(m); }
          dd.append(r);
        }
        if (det.length > 4) { const more = document.createElement("small"); more.className = "hint"; more.textContent = "… et " + (det.length - 4) + " autre" + (det.length - 4 > 1 ? "s" : "") + " (voir « " + it.go + " »)"; dd.append(more); }
        list.append(dd);
      }
    }
    sec.append(list); box.append(sec);
  }
  const badge = $("tabAccueilBadge"); if (badge) { badge.textContent = total || ""; badge.hidden = !total; }
  $("acInfo").textContent = "Mis à jour à " + new Date(ac.at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) + (ac.err.length ? " · lecture impossible : " + ac.err.join(" | ") : "");
}
$("acRefresh").onclick = () => accueilLoad(true);
$("tabAccueil").addEventListener("click", () => accueilLoad(false));
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") accueilLoad(false); });
setInterval(() => { if (document.body.dataset.tab === "accueil" && document.visibilityState === "visible") accueilLoad(true); }, 300000);
function accueilBoot(){ renderAccueil(); accueilLoad(false); }
renderAccueil();
if (auth.signedIn) accueilLoad(true);   // sans attendre le reste du démarrage
// nombre de fichiers de « À traiter » à côté de la case OneDrive de l'onglet Traiter
setInterval(() => { const c = $("srcOdCount"); if (c) { const m = /^(\d+) fichier/.exec(($("inboxCount") || {}).textContent || ""); c.textContent = m ? "(" + m[1] + ")" : ""; } }, 2000);
