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

/* ---------- En attente de vous ---------- */
function todoItems(){
  const items = [];
  const L = typeof bcLedger !== "undefined" && bcLedger ? Object.values(bcLedger.bc) : null;
  if (L) {
    const bc = L.filter(e => ["nouveau", "erreur", "en_cours"].includes(e.statut || "nouveau"));
    const ttc = bc.reduce((s, e) => s + (e.ttc || 0), 0);
    const lu = typeof its !== "undefined" && its.lu;
    items.push({ n: bc.length, t: lu || !bc.length ? "BC à facturer" : "BC reçus à comparer à ITS", d: !bc.length ? "Aucun bon de commande en attente" : lu ? eur(ttc) + " TTC · facture ITS puis dépôt Chorus" : "Peut-être déjà facturés : reliez ITS dans ⚙ Configuration pour vérifier", tab: "ventes", go: "Ventes", info: !lu });
    const dep = L.filter(e => e.statut === "facture_its");
    if (dep.length) items.push({ n: dep.length, t: "Factures ITS à déposer sur Chorus", d: dep.map(e => e.facture && e.facture.numero).filter(Boolean).slice(0, 4).join(", "), tab: "ventes", go: "Ventes" });
    const cert = L.filter(e => ["depose", "range"].includes(e.statut) && e.certificat === false);
    if (cert.length) items.push({ n: cert.length, t: "Certificats Chorus à récupérer", d: cert.map(e => e.facture && e.facture.numero).filter(Boolean).slice(0, 4).join(", ") + " · site Chorus uniquement", href: "https://portail.chorus-pro.gouv.fr/", go: "Chorus" });
  }
  if (typeof virRows !== "undefined" && virRows) {
    const v = virRows.filter(r => /valider|attente|pending/i.test(r.statut || ""));
    items.push({ n: v.length, t: "Virements à valider", d: v.length ? v.slice(0, 3).map(r => r.fournisseur).join(", ") + " · " + eur(v.reduce((s, r) => s + (+r.montant || 0), 0)) : "Rien à valider sur Qonto", tab: "banque", go: "Banque" });
  }
  if (typeof trackState !== "undefined" && trackState.at) {
    const ver = trackState.rows.filter(r => r.where === "verifier" || r.matched === "valider");
    items.push({ n: ver.length, t: "Factures à vérifier", d: ver.length ? ver.slice(0, 3).map(r => r.fournisseur || r.name).join(", ") : "Illisibles, sans paiement Qonto… : aucune", tab: "photos", go: "Achats" });
  }
  const od = ($("inboxCount") || {}).textContent || "";
  const m = /^(\d+) fichier/.exec(od);
  items.push({ n: m ? +m[1] : 0, t: "Fichiers dans « À traiter »", d: m ? "Traités au prochain lancement ou à 7 h 38" : "Rien en attente sur OneDrive", tab: "onedrive", go: "Achats" });
  return items;
}
let todoSig = "";
function renderTodo(){
  const box = $("todoList"); if (!box) return;
  const items = todoItems();
  const sig = JSON.stringify(items); if (sig === todoSig) return; todoSig = sig;
  box.textContent = "";
  const sorted = items.slice().sort((a, b) => (b.n > 0) - (a.n > 0));
  for (const it of sorted) {
    const a = document.createElement("a"); a.className = "trow";
    if (it.href) { a.href = it.href; a.target = "_blank"; a.rel = "noopener"; }
    else { a.href = "#"; a.onclick = ev => { ev.preventDefault(); setTab(it.tab, true); window.scrollTo(0, 0); }; }
    const n = document.createElement("span"); n.className = "n" + (it.n ? "" : " zero"); n.textContent = it.n;
    const t = document.createElement("span"); t.className = "t";
    const b = document.createElement("b"); b.textContent = it.t; const s = document.createElement("small"); s.textContent = it.d;
    t.append(b, s);
    const go = document.createElement("span"); go.className = "go"; go.textContent = it.go + " ›";
    a.append(n, t, go); box.append(a);
  }
  const total = items.filter(i => i.tab !== "onedrive" && !i.info).reduce((s, i) => s + i.n, 0);
  const badge = $("tabAfaireBadge"); if (badge) { badge.textContent = total || ""; badge.hidden = !total; }
  const c = $("srcOdCount"); if (c) { const m = /^(\d+) fichier/.exec(($("inboxCount") || {}).textContent || ""); c.textContent = m ? "(" + m[1] + ")" : ""; }
}
renderTodo();
setInterval(renderTodo, 2000);
// les virements ne sont lus qu'à l'ouverture de l'onglet Qonto d'origine : on les charge aussi pour « À faire »
setTimeout(() => { if (typeof loadTransfers === "function" && virRows === null) loadTransfers(); }, 4000);
