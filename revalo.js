"use strict";
/* ---------- Ventes › Revalorisation : paiements reçus de la Ville de Paris ----------
   La Ville paie la facture révisée. Pour chaque virement SGC reçu sur Qonto, dans l'ordre :
   1. ITS (relais /its/revaloriser) : ligne « Revalorisation du marché » = payé − TTC, puis règlement ; le relais relit ITS après chaque écriture.
   2. Qonto : PDF à jour joint au virement, sans retirer l'existant.
   3. OneDrive : AAAAMMJJ_VILLE DE PARIS_MONTANT€TTC.pdf dans Exercice AAAA/Ventes/VILLE DE PARIS/AAAA.
   4. Tableau : ligne « Vente » dans Achats-Ventes AAAA.xlsx (feuille et tableau « Mouvements »).
   Registre : _Automatisation/revalorisations.json. Une étape faite n'est jamais refaite : relancer reprend où ça s'est arrêté. */
const RV_LEDGER = "revalorisations.json";
const RV_ETAPES = [["its", "ITS"], ["qonto", "Justificatif Qonto"], ["onedrive", "OneDrive"], ["tableau", "Tableau"]];
// Règle de Farid (07/12/2026) : l'historique des factures 2025 et avant n'est pas régularisé
const RV_ANNEE_MIN = 2026;
// Règle de Farid (30/12/2026) : virements reçus en 2026 et après seulement, jamais ceux de 2025
const RV_DEPUIS = "2026-01-01";
let rv = { list: null, reg: null, busy: false, at: 0 }, rvChoice = {};
const rvLog = [];

async function rvLoadReg(){ rv.reg = Object.assign({ version: 1, paiements: {} }, (await autoFile(RV_LEDGER)) || {}); return rv.reg; }
// Relit puis fusionne avant d'écrire : un autre appareil a pu avancer entre-temps
async function rvSave(id, patch){
  const cur = Object.assign({ version: 1, paiements: {} }, (await autoFile(RV_LEDGER)) || {});
  cur.paiements[id] = Object.assign({}, cur.paiements[id], rv.reg.paiements[id], patch, { maj: new Date().toISOString() });
  await saveAutoFile(RV_LEDGER, cur); rv.reg = cur; return cur.paiements[id];
}
const rvEntry = p => (rv.reg && rv.reg.paiements[p.id]) || {};
const rvChoix = () => Object.fromEntries(Object.entries((rv.reg && rv.reg.paiements) || {}).filter(([, e]) => e.choix).map(([id, e]) => [id, e.choix]));
const rvHorsPeriode = p => { const m = /^F-(\d{4})-/.exec(p.facture || ""); return !!m && +m[1] < RV_ANNEE_MIN; };
// Facture de 2025 payée en 2026 sans justificatif : on joint son PDF sur Qonto, rien d'autre
const rvJoindre = p => rvHorsPeriode(p) && !p.justificatifs && !rvEntry(p).qonto;
const rvFini = p => RV_ETAPES.every(([k]) => rvEntry(p)[k]);
function rvGroupe(p){
  if (rvFini(p) || (rvHorsPeriode(p) && !rvJoindre(p))) return "fait";
  if (p.etat === "verifier") return "verifier";
  // traité avant cet onglet (ITS à jour et justificatif présent) : terminé, sauf si une étape a été commencée ici
  if (p.etat === "ok" && p.justificatifs && !rvEntry(p).its) return "fait";
  return "afaire";
}

async function rvCharger(){
  if (rv.busy) return;
  const msg = $("rvMsg");
  rv.busy = true; rvRender();
  try {
    if (!auth.signedIn) throw new Error("connectez-vous à Microsoft");
    msg.textContent = "Lecture de Qonto et d'ITS… (jusqu'à 1 minute si le service était en veille)";
    await rvLoadReg();
    await loadItsCfg();
    if (!itsServeur()) throw new Error("identifiant ITS à enregistrer dans ⚙ Configuration");
    rv.list = (await gmailCall("/its/revalo-paiements", { blob: itsCfg.blob, from: $("rvFrom").value < RV_DEPUIS ? RV_DEPUIS : $("rvFrom").value, choix: rvChoix() })).paiements || [];
    rv.at = Date.now(); msg.textContent = "";
  } catch(e) { msg.textContent = "Lecture impossible : " + (e.status ? errText(e) : (e.message || e)); }
  finally { rv.busy = false; rvRender(); }
}
function revaloOpen(){ if (!rv.busy && Date.now() - rv.at > 600e3) rvCharger(); }

/* ---------- Rangement OneDrive ---------- */
const rvAn = (tpl, p) => String(tpl || "").replace(/\{AAAA\}/g, p.date.slice(0, 4));
async function rvDossier(p){
  const path = rvAn(CFG.salesFolder, p);
  try { return await graph("/me/drive/root:/" + enc(path) + "?$select=id,webUrl"); } catch(e) { if (e.status !== 404) throw e; }
  let parent = await graph("/me/drive/root?$select=id");
  for (const part of path.split("/")) parent = await childFolder(parent.id, part);
  return parent;
}
// Même jour et même montant : le rang parmi les virements identiques donne toujours le même nom (…, …_2, …_3)
function rvNom(p){
  const jumeaux = rv.list.filter(x => x.date === p.date && Math.abs(x.montant - p.montant) < 0.005).map(x => x.id).sort();
  const n = jumeaux.indexOf(p.id);
  return p.date.replace(/-/g, "") + "_VILLE DE PARIS_" + p.montant.toFixed(2).replace(".", ",") + "€TTC" + (n > 0 ? "_" + (n + 1) : "") + ".pdf";
}
async function rvRanger(p, blob, modifie){
  const dir = await rvDossier(p), nom = rvNom(p);
  let r = await putNew(dir.id, nom, blob);
  // une version d'avant la revalorisation portait déjà ce nom : on la garde et on range la version à jour à côté
  if (!r.nouveau && modifie) r = await putNew(dir.id, nom.replace(/\.pdf$/, "_Revalo.pdf"), blob);
  return { nom: r.item.name || nom, url: r.item.webUrl || "", nouveau: r.nouveau };
}

/* ---------- Tableau Achats-Ventes : une ligne par virement, écrite directement dans le classeur en ligne ---------- */
const rvSerie = iso => Math.round(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5) + 25569;
const rvTxt = s => String(s || "").replace(/\s+/g, " ").trim();
function rvLigne(p, r, fichier){
  const c = x => Math.round(x * 100) / 100;
  // facture payée en plusieurs virements : HT au prorata, pour que la somme des lignes redonne la facture
  const ht = Math.abs(p.montant - r.ttc) <= 0.02 ? r.ht : c(p.montant * r.ht / r.ttc), taux = Math.round(r.tva / r.ht * 1000) / 1000;
  const q = s => String(s).replace(/"/g, '""');
  return [rvSerie(p.date), "'" + p.date.slice(0, 7), "Vente", "Chiffre d'affaires", "VILLE DE PARIS", "Chiffre d'affaires", "'" + rvTxt(p.reference), ht, taux, c(p.montant - ht), p.montant, p.montant,
    "OK", fichier.url && fichier.url.length <= 255 ? '=HYPERLINK("' + q(fichier.url) + '","' + q(fichier.nom) + '")' : fichier.nom, "Justificatif joint", "Virement reçu", "Appli Scanner (revalorisation)", rvSerie(ymd(new Date()))];
}
async function rvTableau(p, r, fichier){
  const path = rvAn(CFG.salesTable, p);
  let it; try { it = await graph("/me/drive/root:/" + enc(path) + "?$select=id"); }
  catch(e) { if (e.status === 404) throw new Error("tableau « " + path.split("/").pop() + " » introuvable dans OneDrive"); throw e; }
  const base = "/me/drive/items/" + it.id + "/workbook/tables/Mouvements";
  const corps = await graph(base + "/dataBodyRange?$select=values,rowCount,columnCount");
  if (corps.columnCount !== 18) throw new Error("le tableau « Mouvements » n'a plus ses 18 colonnes : ligne non ajoutée");
  const ref = rvTxt(p.reference), i = corps.values.findIndex(v => v[2] === "Vente" && rvTxt(v[6]) === ref && Math.abs(+v[10] - p.montant) < 0.005);
  const values = [rvLigne(p, r, fichier)];
  if (i >= 0) { await graph(base + "/rows/itemAt(index=" + i + ")", { method: "PATCH", json: { values } }); return "mise à jour"; }
  const row = await graph(base + "/rows/add", { method: "POST", json: { index: null, values } });
  // mêmes formats que le reste du tableau, sinon les dates s'affichent en nombres
  const F = ["dd/mm/yyyy", "General", "General", "General", "General", "General", "General", '#,##0.00 "€"', "0.0%", '#,##0.00 "€"', '#,##0.00 "€"', '#,##0.00 "€"', "General", "General", "General", "General", "General", "dd/mm/yyyy"];
  await graph(base + "/rows/itemAt(index=" + row.index + ")/range", { method: "PATCH", json: { numberFormat: [F] } });
  return "ajoutée";
}

/* ---------- Traitement d'un paiement ---------- */
async function rvUn(p){
  const step = t => { rvLog.unshift((p.facture || "?") + " : " + t); rvRender(); };
  const fait = () => new Date().toISOString();
  const joindre = rvJoindre(p), aRevaloriser = !joindre && p.etat === "revaloriser";
  step(p.etat === "ok" || joindre ? "lecture de la facture dans ITS…" : "lecture et mise à jour d'ITS…");
  // noté avant d'écrire : si la suite est coupée après l'ajout de la ligne, la relance sait que le règlement reste à saisir
  if (aRevaloriser && !rvEntry(p).debut) await rvSave(p.id, { facture: p.facture, debut: fait() });
  const r = await gmailCall("/its/revaloriser", { blob: itsCfg.blob, transaction: p.id, facture: p.facture, choix: rvChoix(), joindre, reprise: !!rvEntry(p).debut });
  for (const t of r.etapes || []) step(t);
  let e = rvEntry(p);
  const modifie = !!(r.modifie || (e.its && e.its.modifie));
  e = await rvSave(p.id, { facture: r.numero, date: p.date, montant: p.montant, reference: p.reference, erreur: "", its: { le: fait(), modifie, avant: (e.its && e.its.avant) || r.avant, ligneHt: r.ligneHt || (e.its && e.its.ligneHt) || 0, ttc: r.ttc } });
  const blob = b64Blob(r.pdf, "application/pdf");
  if (!e.qonto) {
    if (p.justificatifs && !modifie) step("virement déjà justifié sur Qonto");
    else {
      const nom = r.numero + (modifie ? " Revalo" : "") + ".pdf";
      const a = await fetch(API_URL + "/qonto/attach?force=1&unique=1&transaction=" + encodeURIComponent(p.id), { method: "POST", body: blob,
        headers: { Authorization: "Bearer " + await getToken(), "Content-Type": "application/pdf", "X-File-Name": encodeURIComponent(nom) } });
      const j = await a.json().catch(() => ({}));
      if (!a.ok) throw new Error("Qonto : " + (j.error || "HTTP " + a.status));
      step(nom + (j.status === "deja" ? " était déjà joint sur Qonto" : " joint au virement sur Qonto"));
    }
    e = await rvSave(p.id, { qonto: { le: fait() } });
  }
  if (joindre) { Object.assign(p, { justificatifs: 1 }); return; }
  if (!e.onedrive) {
    const f = await rvRanger(p, blob, modifie);
    step(f.nom + (f.nouveau ? " rangé dans Ventes › VILLE DE PARIS" : " était déjà dans Ventes › VILLE DE PARIS"));
    e = await rvSave(p.id, { onedrive: { le: fait(), nom: f.nom, url: f.url } });
  }
  if (!e.tableau) {
    step("ligne " + await rvTableau(p, r, e.onedrive) + " dans le tableau Achats-Ventes");
    e = await rvSave(p.id, { tableau: { le: fait() } });
  }
  Object.assign(p, { etat: "ok", ttc: r.ttc, regle: r.regle, justificatifs: p.justificatifs || 1 });
}
async function rvTraiter(sel){
  if (!sel.length || rv.busy) return;
  const total = sel.reduce((s, p) => s + p.montant, 0);
  if (!confirm("Traiter " + sel.length + " paiement" + (sel.length > 1 ? "s" : "") + " de la Ville de Paris (" + eur(total) + ") ?\n\n" +
    sel.slice(0, 15).map(p => p.facture + " : " + (p.etat === "revaloriser" && !rvJoindre(p) ? eur(p.ttc) + " → " + eur(p.paye) + " (+" + eur(p.ecart) + ")" : eur(p.montant) + (p.etat === "ok" || rvJoindre(p) ? ", ITS inchangé, facture à joindre" : ", sans revalorisation"))).join("\n") + (sel.length > 15 ? "\n… et " + (sel.length - 15) + " autres" : "") +
    (sel.some(p => p.etat !== "ok" && !rvJoindre(p)) ? "\n\nLes factures à revaloriser ou à régler sont modifiées dans ITS." : "\n\nRien n'est modifié dans ITS.") )) return;
  rv.busy = true; rvRender();
  let ok = 0, ko = 0;
  try {
    for (const p of sel) {
      $("rvMsg").textContent = "Paiement " + (ok + ko + 1) + " / " + sel.length + "…";
      try { await rvUn(p); ok++; }
      catch(x) {
        const m = x.status ? errText(x) : (x.message || String(x)); ko++;
        rvLog.unshift((p.facture || "?") + " : ARRÊTÉ. " + m);
        // 409 = refusé avant toute écriture dans ITS : il n'y a rien à reprendre
        await rvSave(p.id, x.status === 409 ? { erreur: m, debut: "" } : { erreur: m }).catch(() => {});
        if (x.code === "signed_out") break;
      }
      rvRender();
    }
    $("rvMsg").textContent = ok + " paiement" + (ok > 1 ? "s" : "") + " traité" + (ok > 1 ? "s" : "") + (ko ? ", " + ko + " arrêté" + (ko > 1 ? "s" : "") + " : motif dans la ligne. Relancer reprend à l'étape manquante." : ".");
  } finally { rv.busy = false; rvRender(); }
}
async function rvChoisir(p, numero){
  const m = /^\s*F?-?(20\d{2})-0*(\d+)\s*$/i.exec(numero || "");
  if (!m) { alert("Indiquez un numéro de facture, par exemple F-2026-208."); return; }
  try { if (!rv.reg) await rvLoadReg(); await rvSave(p.id, { choix: "F-" + m[1] + "-" + m[2], erreur: "" }); } catch(e) { alert("Choix non enregistré : " + (e.message || e)); return; }
  await rvCharger();
}

/* ---------- Affichage ---------- */
function rvEtat(p){
  const e = rvEntry(p);
  if (rvFini(p)) return ["v", "Terminé : ITS, Qonto, OneDrive et tableau à jour", "Terminé", "ok"];
  if (rvHorsPeriode(p) && !rvJoindre(p)) return ["g", "Facture " + p.facture.slice(2, 6) + " : historique non régularisé (votre règle du 07/12)", "Historique", ""];
  if (e.erreur) return ["r", "Arrêté : " + e.erreur, "Arrêté", "err"];
  if (p.etat === "verifier") return ["r", p.motif.charAt(0).toUpperCase() + p.motif.slice(1), "À vérifier", "err"];
  if (rvJoindre(p)) return ["o", "Facture " + p.facture.slice(2, 6) + " à joindre sur Qonto, ITS ne sera pas modifié", "À joindre", "warn"];
  if (e.its) return ["o", "Commencé : il reste " + RV_ETAPES.filter(([k]) => !e[k]).map(x => x[1]).join(", "), "À terminer", "warn"];
  if (p.etat === "revaloriser") return ["o", "Revalorisation de " + eur(p.ecart) + " TTC à ajouter (+" + (Math.round(p.ecart / p.ttc * 1000) / 10).toString().replace(".", ",") + " %)", "+ " + eur(p.ecart), "warn"];
  if (p.etat === "regler") return ["o", "Montant identique à la facture : règlement à enregistrer dans ITS, sauf si elle est déjà revalorisée", "Règlement à saisir", "warn"];
  if (!p.justificatifs) return ["o", "Déjà à jour dans ITS, qui ne sera pas modifié : facture à joindre sur Qonto et à classer", "À joindre", "warn"];
  return ["v", "ITS à jour et virement justifié", "Déjà traité", "ok"];
}
function rvBody(p, et){
  const out = [], e = rvEntry(p);
  const why = document.createElement("div"); why.className = "motif"; why.append(Object.assign(document.createElement("span"), { className: "dot " + et[0] }), " " + et[1]); out.push(why);
  const chips = document.createElement("div"); chips.className = "row";
  chips.append(chip("Reçu le " + frDay(p.date) + " · " + eur(p.montant)));
  if (p.ttc != null) chips.append(chip("Facture ITS " + eur(p.ttc) + " TTC"), chip("Réglé dans ITS " + eur(p.regle || 0)));
  if (p.paye != null && Math.abs(p.paye - p.montant) > 0.005) chips.append(chip("Total reçu pour cette facture " + eur(p.paye), "warn"));
  if (p.bc) chips.append(chip("BC " + p.bc));
  if (e.its) for (const [k, lib] of RV_ETAPES) chips.append(chip((e[k] ? "✓ " : "○ ") + lib, e[k] ? "ok" : ""));
  if (e.onedrive && /^https:/.test(e.onedrive.url || "")) { const a = document.createElement("a"); a.href = e.onedrive.url; a.target = "_blank"; a.rel = "noopener"; a.className = "pill"; a.textContent = "Ouvrir la facture classée"; chips.append(a); }
  out.push(chips);
  for (const t of [p.objet, p.reference]) if (t) out.push(Object.assign(document.createElement("div"), { className: "sub", textContent: t }));
  const acts = document.createElement("div"); acts.className = "row";
  if (rvGroupe(p) === "verifier") {
    for (const s of p.suggestions || []) acts.append(mkBtn("C'est " + s.numero + " (" + eur(s.ttc) + ")", () => rvChoisir(p, s.numero), rv.busy));
    acts.append(mkBtn("Indiquer la facture…", () => { const n = prompt("Quelle facture ce paiement de " + eur(p.montant) + " règle-t-il ?", p.facture || "F-" + p.date.slice(0, 4) + "-"); if (n) rvChoisir(p, n); }, rv.busy));
  } else if (rvJoindre(p) || (!rvHorsPeriode(p) && !rvFini(p))) acts.append(mkBtn(rvGroupe(p) === "fait" ? "Compléter le classement et le tableau" : p.etat === "ok" || rvJoindre(p) ? "Joindre la facture sur Qonto" : "Traiter ce paiement", () => rvTraiter([p]), rv.busy));
  if (acts.childNodes.length) out.push(acts);
  return out;
}
function rvCochable(p){ return rvGroupe(p) === "afaire"; }
function rvSelection(){ return (rv.list || []).filter(p => rvCochable(p) && rvVisible(p) && (p.id in rvChoice ? rvChoice[p.id] : !rvEntry(p).erreur)); }
function rvVisible(p){
  const st = $("rvSt").value; if (st && rvGroupe(p) !== st) return false;
  const norm = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const txt = norm([p.facture, p.bc, p.objet, p.reference, p.montant.toFixed(2), p.montant.toFixed(2).replace(".", ","), frDay(p.date)].join(" "));
  return norm($("rvQ").value).split(/\s+/).every(m => txt.includes(m));
}
function rvGoMaj(){
  const n = rvSelection().length, b = $("rvGo");
  b.disabled = !n || rv.busy; b.textContent = rv.busy ? "En cours…" : "Revaloriser et classer" + (n ? " (" + n + ")" : "");
}
function rvRender(){
  const box = $("rvList"); if (!box) return;
  const L = rv.list || [], af = L.filter(p => rvGroupe(p) === "afaire"), av = L.filter(p => rvGroupe(p) === "verifier");
  $("rvCount").textContent = rv.list === null ? "…" : (af.length ? af.length + " paiement" + (af.length > 1 ? "s" : "") + " à traiter · " + eur(af.reduce((s, p) => s + p.montant, 0)) : "Aucun paiement à traiter") + (av.length ? " · " + av.length + " à vérifier" : "");
  $("rvRefresh").disabled = $("rvFrom").disabled = rv.busy;
  $("rvLog").textContent = rvLog.slice(0, 40).join("\n"); $("rvLog").hidden = !rvLog.length;
  box.textContent = "";
  const vis = L.filter(rvVisible);
  for (const p of vis.slice(0, 200)) {
    const et = rvEtat(p), head = [];
    if (rvCochable(p)) {
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.checked = p.id in rvChoice ? rvChoice[p.id] : !rvEntry(p).erreur; cb.disabled = rv.busy;
      cb.setAttribute("aria-label", "Traiter le paiement de " + (p.facture || eur(p.montant)));
      cb.onclick = ev => ev.stopPropagation(); cb.onchange = () => { rvChoice[p.id] = cb.checked; rvGoMaj(); };
      head.push(cb, " ");
    }
    const dt = document.createElement("span"); dt.className = "dot " + et[0]; dt.title = et[1]; dt.setAttribute("role", "img"); dt.setAttribute("aria-label", et[1]);
    head.push(dt, " ", Object.assign(document.createElement("b"), { textContent: p.facture || "Facture ?" }), " · " + frDay(p.date) + " ", chip(et[2], et[3]));
    box.append(regItem("r:" + p.id, head, eur(p.montant), rvBody(p, et)));
  }
  if (!vis.length && rv.list) box.append(Object.assign(document.createElement("div"), { className: "hint", textContent: L.length ? "Aucun paiement dans cette vue." : "Aucun virement de la Ville de Paris depuis cette date." }));
  if (vis.length > 200) box.append(Object.assign(document.createElement("div"), { className: "hint", textContent: "200 premières lignes affichées : précisez la recherche." }));
  rvGoMaj();
}
if ($("rvList")) {
  $("rvFrom").min = $("rvFrom").value = RV_DEPUIS;
  $("rvFrom").onchange = () => { if ($("rvFrom").value) rvCharger(); };
  $("rvRefresh").onclick = rvCharger;
  $("rvQ").oninput = $("rvSt").onchange = rvRender;
  $("rvGo").onclick = () => rvTraiter(rvSelection());
}
