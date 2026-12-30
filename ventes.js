"use strict";
/* ---------- Ventes : bons de commande Ville de Paris → facture ITS → dépôt Chorus → rangement ----------
   1. Détection : le relais lit les mails Gmail (BC de Lydia Sentier…) et l'appli lit Outlook (si autorisé) ; chaque PDF est lu,
      seuls les bons de commande sont gardés (n° 450…, montants, devis D-AAAA-NNN). Le BC est copié dans _Automatisation/Bons de commande.
   2. Comparaison : le relais lit les devis et factures d'ITS avec l'identifiant ITS enregistré dans ⚙ Configuration (chiffré,
      comme Gmail : aucun PC allumé nécessaire). Secours : l'Assistant ITS (favori, dans un onglet ITS ouvert par l'appli).
   3. Sur clic « Facturer et déposer » (validation des montants par l'utilisateur) : l'assistant crée la facture dans ITS,
      l'appli range facture + devis + BC dans Facture/A envoyer/<n° - objet>, dépose sur Chorus par le relais (/chorus/deposer, inchangé),
      puis déplace le dossier dans « En attente de paiement ».
   Registre : _Automatisation/bons_commande.json (relu et fusionné avant chaque écriture, rien n'est jamais effacé). */
const BC_LEDGER = "bons_commande.json", BC_FOLDER = "Bons de commande";
const ITS_ORIGIN = "https://www.idea-to-software.com";
const ITS_URL = CFG.itsUrl || ITS_ORIGIN + "/votre-espace/devis_liste.php";
// Dossier des factures de vente dans OneDrive en ligne. Il a été déplacé dans DASCO_DFPE le 09/12/2026 :
// on essaie chaque emplacement connu, et s'il n'y en a aucun on crée l'arborescence en ligne (la synchro la redescend sur le PC).
const FACT_ROOTS = [...new Set([CFG.facturesRoot, "Cauchy/01_Production/2026/DASCO_DFPE/Facture", "Cauchy/01_Production/2026/Facture"].filter(Boolean))];
const FACT_ROOT = FACT_ROOTS[0];
const CHORUS_URL = "https://portail.chorus-pro.gouv.fr/";
const ASSIST_SRC = location.origin + location.pathname.replace(/[^/]*$/, "") + "its-assistant.js";
const BOOKMARKLET = "javascript:(function(){var s=document.createElement('script');s.src='" + ASSIST_SRC + "?v='+Date.now();document.body.appendChild(s);})();";

let bcLedger = null, bcBusy = false, its = { win: null, ready: false, devis: {}, factures: {}, lu: 0 }, outlookState = "";
const bcProgress = [];
const pending = {};   // réponses attendues de l'assistant ITS, par id
const ITS_CFG = "its_config.json";
let itsCfg = undefined;   // { email, blob, configure_le } quand le relais pilote ITS lui-même
const itsServeur = () => !!(itsCfg && itsCfg.blob);
const itsOk = () => itsServeur() || its.ready;
async function loadItsCfg(force){
  if (itsCfg !== undefined && !force) return itsCfg;
  if (!CFG.automationFolderId) return null;
  const c = await autoFile(ITS_CFG);
  itsCfg = c && c.blob && c.email ? c : null; renderItsCfg(); return itsCfg;
}
const b64Buf = b64 => { const t = atob(b64), u = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u.buffer; };

/* ---------- Registre ---------- */
function emptyLedger(){ return { version: 1, bc: {}, mails: {}, chorusFac: {} }; }
async function loadBcLedger(){ const j = await autoFile(BC_LEDGER); bcLedger = Object.assign(emptyLedger(), j || {}); return bcLedger; }
// Fusion : relit le fichier, garde chaque BC (entrée la plus récente gagne), ne supprime jamais rien
async function saveBcLedger(){
  const cur = Object.assign(emptyLedger(), (await autoFile(BC_LEDGER)) || {});
  for (const [k, v] of Object.entries(bcLedger.bc)) { const o = cur.bc[k]; if (!o || String(v.maj || "") >= String(o.maj || "")) cur.bc[k] = v; }
  for (const [k, v] of Object.entries(cur.bc)) if (!bcLedger.bc[k]) bcLedger.bc[k] = v;
  Object.assign(cur.mails, bcLedger.mails); bcLedger.mails = cur.mails;
  // statuts Chorus relus : la lecture la plus récente gagne
  cur.chorusFac = cur.chorusFac || {};
  for (const [k, v] of Object.entries(bcLedger.chorusFac || {})) { const o = cur.chorusFac[k]; if (!o || String(v.verifieLe || "") >= String(o.verifieLe || "")) cur.chorusFac[k] = v; }
  bcLedger.chorusFac = cur.chorusFac;
  await saveAutoFile(BC_LEDGER, cur); bcLedger = cur;
}
function setBc(num, patch){
  const e = bcLedger.bc[num] = Object.assign(bcLedger.bc[num] || { bc: num, cree: new Date().toISOString() }, patch, { maj: new Date().toISOString() });
  return e;
}

/* ---------- Lecture d'un PDF de bon de commande ---------- */
const frNum = s => { const n = parseFloat(String(s || "").replace(/[\s .]/g, "").replace(",", ".")); return isFinite(n) ? n : null; };
function parseBcText(t){
  t = String(t || "").replace(/\s+/g, " ");
  if (!/bon de commande/i.test(t) || !/ordre de service|lignes de commande/i.test(t) || /\bF-20\d{2}-\d+/.test(t)) return null;   // pas une facture ni une attestation
  const bc = ((/Bon de commande\s*(?:\/[^0-9]{0,40})?\s*(450\d{7})/i.exec(t) || /\b(450\d{7})\b/.exec(t)) || [])[1];
  if (!bc) return null;
  const m = (re) => (re.exec(t) || [])[1];
  let ht = frNum(m(/Montant HT\s*:\s*([\d.\s]*\d,\d{2})/i)), tva = frNum(m(/Montant TVA\s*:\s*([\d.\s]*\d,\d{2})/i)), ttc = frNum(m(/Montant TTC\s*:\s*([\d.\s]*\d,\d{2})/i));
  const tot = /Total\s+([\d.]+,\d{2})\s+([\d.]+,\d{2})\s+([\d.]+,\d{2})/.exec(t);
  if (tot && !(ht && tva !== null && ttc && Math.abs(ht + tva - ttc) < 0.011)) { ht = frNum(tot[1]); tva = frNum(tot[2]); ttc = frNum(tot[3]); }
  const d = /Date d'.mission\s*:\s*(\d{2})\.(\d{2})\.(\d{4})/i.exec(t);
  const dv = /\b0001\d\s+D-?(20\d{2})-?(\d{3,4})/.exec(t) || /\bD-?(20\d{2})-?(\d{3,4})\b/.exec(t);
  const lignes = [...new Set((t.match(/\b000\d0\s+D-?20\d{2}-?\d{3,4}/g) || []).map(x => x.replace(/^000\d0\s+/, "").replace(/^D-?(20\d{2})-?/, "D-$1-")))];
  let designation = "";
  if (dv) { const after = t.slice(t.indexOf(dv[0]) + dv[0].length); designation = (after.split(/\s+\d+(?:\s+UO)?\s+\d+\.\d{2}\s/)[0] || "").trim().slice(0, 80); }
  return { bc, ht, tva, ttc, date: d ? d[3] + "-" + d[2] + "-" + d[1] : "", devisRef: dv ? "D-" + dv[1] + "-" + dv[2] : "", designation,
    marche: m(/March. n°\s*(\w+)/i) || "", devisMultiples: lignes.length > 1 ? lignes : undefined, emetteur: (m(/^\s*(?:Ville\s+)?(\S+)\s+N°SIRET/i) || "").trim() };
}
async function pdfText(blob){
  const lib = await loadPdfJs();
  const pdf = await lib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  try { let s = ""; for (let i = 1; i <= Math.min(pdf.numPages, 3); i++) s += " " + (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join(" "); return s; }
  finally { pdf.destroy(); }
}

/* ---------- OneDrive ---------- */
const enc = p => p.split("/").map(encodeURIComponent).join("/");
async function childFolder(parentId, name){
  try { return await graph("/me/drive/items/" + parentId + ":/" + encodeURIComponent(name) + "?$select=id,name,webUrl"); }
  catch(e) { if (e.status !== 404) throw e; }
  return graph("/me/drive/items/" + parentId + "/children", { method: "POST", json: { name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" } });
}
// Dépose un fichier sans jamais écraser : s'il existe déjà, on garde celui qui est en place
async function putNew(parentId, name, blob){
  try { return { item: await graph("/me/drive/items/" + parentId + ":/" + encodeURIComponent(name) + ":/content?@microsoft.graph.conflictBehavior=fail", { method: "PUT", body: blob, headers: { "Content-Type": "application/pdf" } }), nouveau: true }; }
  catch(e) { if (e.status !== 409) throw e; return { item: await graph("/me/drive/items/" + parentId + ":/" + encodeURIComponent(name) + "?$select=id,name,webUrl"), nouveau: false }; }
}
const safeName = s => String(s || "").replace(/[\\/:*?"<>|#%]+/g, " ").replace(/[\s.]+$/, "").replace(/^\s+/, "").slice(0, 150);

/* ---------- Détection des nouveaux BC ---------- */
async function addBcPdf(blob, source){
  const text = await pdfText(blob);
  let info = parseBcText(text);
  // BC scanné (image sans texte) : numéro pris dans le nom du fichier, montants à vérifier sur le PDF
  const fromName = /\b(450\d{7})\b/.exec(source.fichier || "");
  if (!info && fromName && text.replace(/\s/g, "").length < 30) info = { bc: fromName[1], ht: null, tva: null, ttc: null, date: "", devisRef: "", designation: "", illisible: true };
  if (!info) return null;
  const known = bcLedger.bc[info.bc];
  if (known && known.pdf) { if (!(known.sources || []).some(s => s.id === source.id)) setBc(info.bc, { sources: (known.sources || []).concat(source) }); return null; }
  const folder = await childFolder(CFG.automationFolderId, BC_FOLDER);
  const up = await putNew(folder.id, "BC " + info.bc + ".pdf", blob);
  setBc(info.bc, Object.assign({}, info, { statut: (known && known.statut) || "nouveau", pdf: { id: up.item.id, url: up.item.webUrl || "" }, sources: ((known && known.sources) || []).concat(source) }));
  return info.bc;
}
async function scanGmailBc(days, msg){
  const cfg = await loadGmailCfg(); if (!cfg) return { note: "Gmail non configuré (⚙ Configuration)" };
  const skip = Object.keys(bcLedger.mails).filter(k => k.startsWith("g:")).map(k => k.slice(2)).slice(-500);
  const r = await gmailCall("/gmail/bc", { blob: cfg.blob, days, skip, max: 12 });
  const added = [];
  for (const m of r.messages || []) {
    for (const a of m.attachments || []) {
      msg("Lecture de " + a.name + "…");
      try { const n = await addBcPdf(b64Blob(a.data, "application/pdf"), { type: "gmail", id: "g:" + m.msgid, de: m.from, objet: m.subject, date: m.date, fichier: a.name }); if (n) added.push(n); }
      catch(e) { bcProgress.unshift("Gmail, " + a.name + " : lecture impossible (" + (e.message || e) + ")"); }
    }
    bcLedger.mails["g:" + m.msgid] = new Date().toISOString().slice(0, 10);
  }
  return { added, more: r.more };
}
// Outlook : jeton Mail.Read obtenu à part (le jeton principal de l'appli ne change pas)
async function mailToken(){
  if (!auth.tok || !auth.tok.refresh) return null;
  const r = await fetch(AUTHORITY + "/oauth2/v2.0/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CLIENT_ID, scope: "https://graph.microsoft.com/Mail.Read", grant_type: "refresh_token", refresh_token: auth.tok.refresh }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { outlookState = /consent|AADSTS65001|invalid_grant/i.test((j.error || "") + " " + (j.error_description || "")) ? "consent" : "erreur"; return null; }
  outlookState = "ok"; return j.access_token;
}
async function allowOutlook(){
  const verifier = randStr(48), state = randStr(16);
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  sessionStorage.setItem("scanner.pkce", JSON.stringify({ verifier, state, silent: false }));
  store.set("scanner.tab.v3", "ventes");
  const p = new URLSearchParams({ client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT_URI, response_mode: "query",
    scope: SCOPES + " Mail.Read", state, code_challenge: challenge, code_challenge_method: "S256" });
  if (auth.user && auth.user.mail) p.set("login_hint", auth.user.mail);
  location.assign(AUTHORITY + "/oauth2/v2.0/authorize?" + p);
}
async function scanOutlookBc(days, msg){
  const tok = await mailToken(); if (!tok) return { note: outlookState === "consent" ? "Outlook non autorisé" : "Outlook indisponible" };
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const q = encodeURIComponent('"hasAttachments:true AND received>=' + since + ' AND (subject:BC OR subject:commande OR attachment:450)"');
  const h = { Authorization: "Bearer " + tok };
  const r = await fetch(GRAPH + "/me/messages?$search=" + q + "&$top=40&$select=id,subject,from,receivedDateTime", { headers: h });
  if (!r.ok) return { note: "Outlook : recherche impossible (HTTP " + r.status + ")" };
  const added = [];
  for (const m of (await r.json()).value || []) {
    if (bcLedger.mails["o:" + m.id]) continue;
    const al = await (await fetch(GRAPH + "/me/messages/" + m.id + "/attachments?$select=id,name,contentType,size", { headers: h })).json().catch(() => ({}));
    for (const a of (al.value || []).filter(a => /pdf/i.test(a.contentType || "") || /\.pdf$/i.test(a.name || ""))) {
      msg("Lecture de " + a.name + " (Outlook)…");
      try {
        const b = await fetch(GRAPH + "/me/messages/" + m.id + "/attachments/" + a.id + "/$value", { headers: h });
        if (!b.ok) throw new Error("HTTP " + b.status);
        const n = await addBcPdf(await b.blob(), { type: "outlook", id: "o:" + m.id, de: (m.from && m.from.emailAddress && m.from.emailAddress.address) || "", objet: m.subject || "", date: m.receivedDateTime, fichier: a.name });
        if (n) added.push(n);
      } catch(e) { bcProgress.unshift("Outlook, " + a.name + " : lecture impossible (" + (e.message || e) + ")"); }
    }
    bcLedger.mails["o:" + m.id] = new Date().toISOString().slice(0, 10);
  }
  return { added };
}
async function detectBc(manual){
  if (bcBusy || !auth.signedIn || !CFG.automationFolderId) return;
  bcBusy = true; renderVentes();
  const msg = t => { const el = $("bcMsg"); if (el) el.textContent = t; };
  try {
    msg("Lecture du registre…"); await loadBcLedger();
    const days = manual ? 45 : 21;
    const g = await scanGmailBc(days, msg).catch(e => ({ note: "Gmail : " + (e.message || e) }));
    const o = await scanOutlookBc(days, msg).catch(e => ({ note: "Outlook : " + (e.message || e) }));
    const added = [...(g.added || []), ...(o.added || [])];
    await saveBcLedger();
    store.set("scanner.bc.last", Date.now());
    msg((added.length ? added.length + " nouveau" + (added.length > 1 ? "x" : "") + " BC trouvé" + (added.length > 1 ? "s" : "") + " (" + added.join(", ") + "). " : "Aucun nouveau BC. ") + [g.note, o.note].filter(Boolean).join(" · "));
    if (itsOk()) itsAnalyse();
  } catch(e) { msg("Recherche des BC impossible : " + (e.status ? errText(e) : (e.message || e))); }
  finally { bcBusy = false; renderVentes(); }
}

/* ---------- Assistant ITS ---------- */
function itsSend(m){ if (its.win && !its.win.closed) its.win.postMessage(Object.assign({ to: "its-assistant" }, m), ITS_ORIGIN); }
function itsAsk(m, kind, timeout){
  const id = Math.random().toString(36).slice(2);
  return new Promise((ok, ko) => {
    const t = setTimeout(() => { delete pending[id]; ko(new Error("ITS ne répond pas (onglet fermé ou déconnecté ?)")); }, timeout || 60000);
    pending[id] = { kind, ok: v => { clearTimeout(t); ok(v); } };
    itsSend(Object.assign({ id }, m));
  });
}
window.addEventListener("message", ev => {
  if (ev.origin !== ITS_ORIGIN || !ev.data || ev.data.from !== "its-assistant") return;
  const m = ev.data;
  its.win = ev.source;
  if (m.kind === "its-ready") { if (!its.ready) { its.ready = true; itsSend({ kind: "hello" }); if (!itsServeur()) itsAnalyse(); } renderVentes(); return; }
  if (m.kind === "its-progress") { bcProgress.unshift(m.bc + " : " + m.step); renderVentes(); return; }
  const p = pending[m.id]; if (!p) return;
  if (m.kind === "its-error") { delete pending[m.id]; p.ok({ error: m.error }); return; }
  if (m.kind === p.kind) { delete pending[m.id]; p.ok(m); }
});
async function itsAnalyse(){
  if (!itsOk() || !bcLedger) return;
  try {
    const r = itsServeur() ? await gmailCall("/its/analyse", { blob: itsCfg.blob }) : await itsAsk({ kind: "analyse", devis: [] }, "its-analyse-result", 90000);
    if (r.error) throw new Error(r.error);
    its.devis = r.devis || {}; its.factures = r.facturesParBC || {}; its.lu = Date.now();
    // BC déjà facturés dans ITS (avant l'appli, ou à la main) : on le note, sans rien déposer
    let changed = false;
    for (const e of Object.values(bcLedger.bc)) {
      const f = its.factures[e.bc];
      if (f && f.length && ["nouveau", "erreur"].includes(e.statut || "nouveau") && !(e.facture && e.facture.numero)) {
        setBc(e.bc, { statut: "facture_its", facture: { numero: f[0].numero, date: f[0].date, ttc: f[0].ttc }, motif: "déjà facturé dans ITS (" + f.map(x => x.numero).join(", ") + ") : dépôt Chorus à vérifier" });
        changed = true;
      }
    }
    if (changed) await saveBcLedger();
    renderVentes();
    await verifierChorus();
  } catch(e) { bcProgress.unshift("ITS : " + (e.message || e)); }
  renderVentes();
}
// Factures ITS faites hors de l'appli : le relais (lecture seule, /chorus/statut) dit si elles sont déjà sur Chorus
async function verifierChorus(){
  const list = Object.values(bcLedger.bc).filter(e => e.statut === "facture_its" && e.facture && e.facture.numero && !e.chorusVerifie);
  if (!list.length) return;
  let changed = false;
  for (const e of list) {
    try {
      const j = await (await relay("/chorus/statut?numero=" + encodeURIComponent(e.facture.numero), await getToken())).json();
      if ((j.factures || []).length) setBc(e.bc, { statut: "depose", chorus: { avant: true, statut: j.factures[0].statut || "" }, certificat: null, motif: "", chorusVerifie: true });
      else setBc(e.bc, { chorusVerifie: true, motif: "facturé dans ITS (" + e.facture.numero + ") mais pas trouvé sur Chorus : à déposer" });
      changed = true;
    } catch(x) { bcProgress.unshift(e.bc + " : vérification Chorus impossible (" + (x.message || x) + ")"); break; }
  }
  if (changed) await saveBcLedger();
}
function openIts(){
  its.win = window.open(ITS_URL, "scannerIts");
  its.ready = false; renderVentes();
}

/* ---------- Facturer et déposer ---------- */
const ab64 = buf => { const u = new Uint8Array(buf); let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
async function relayPost(path, body){
  const r = await fetch(API_URL + path, { method: "POST", headers: { Authorization: "Bearer " + await getToken(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}
async function listChildren(id){
  const out = []; let url = "/me/drive/items/" + id + "/children?$select=id,name,webUrl,folder&$top=200";
  while (url) { const j = await graph(url); out.push(...(j.value || [])); url = j["@odata.nextLink"] || ""; }
  return out;
}
async function findInvoiceFolder(numero){
  for (const lieu of ["A envoyer", "En attente de paiement", "Payé"]) {
    let root; try { root = await factRoot(lieu); } catch(e) { if (e.status === 404) continue; throw e; }
    const f = (await listChildren(root.id)).find(x => x.folder && (x.name === numero || x.name.startsWith(numero + " ")));
    if (f) return Object.assign(f, { lieu });
  }
  return null;
}
async function factRoot(name, creer){
  for (const r of FACT_ROOTS) {
    try { return Object.assign(await graph("/me/drive/root:/" + enc(r + "/" + name) + "?$select=id,name,webUrl"), { racine: r }); }
    catch(e) { if (e.status !== 404) throw e; }
  }
  if (!creer) throw Object.assign(new Error("dossier « " + name + " » introuvable dans OneDrive"), { status: 404 });
  let parent = await graph("/me/drive/root?$select=id");
  for (const part of (FACT_ROOT + "/" + name).split("/")) parent = await childFolder(parent.id, part);
  return Object.assign(parent, { racine: FACT_ROOT, cree: true });
}
async function facturerUn(e){
  const step = t => { bcProgress.unshift(e.bc + " : " + t); renderVentes(); };
  const devis = its.devis[e.devisRef] || {};
  if (!(e.facture && e.facture.numero) && (e.illisible || e.devisMultiples || !e.devisRef)) throw new Error("ce BC ne peut pas être facturé automatiquement (" + bcCompare(e).text + ")");
  // 0. le dossier « Facture/A envoyer » doit être visible dans OneDrive avant de créer quoi que ce soit dans ITS
  try { const a = await factRoot("A envoyer", true); if (a.cree) step("dossier « " + FACT_ROOT + "/A envoyer » créé dans OneDrive en ligne"); }
  catch(x) { throw new Error("OneDrive en ligne inaccessible (" + errText(x) + ") : rien n'a été créé"); }
  // 1. facture ITS
  setBc(e.bc, { statut: "en_cours", motif: "" });
  const r = itsServeur() ? await facturerServeur(e, step) : await itsAsk({ kind: "facturer", bc: e.bc, devisRef: e.devisRef, devisId: devis.id }, "its-facture", 180000);
  if (!r.ok) throw new Error("ITS : " + r.error);
  const fac = { numero: r.numero, date: r.date, ht: r.ht, tva: r.tva, ttc: r.ttc, objet: r.objet || devis.objet || e.designation || "" };
  setBc(e.bc, { statut: "facture_its", facture: fac, devisRef: r.devisRef || e.devisRef });
  await saveBcLedger();
  step(fac.numero + " créée dans ITS (" + eur(fac.ttc) + ")");
  // 2. contrôles avant tout envoi
  if (!(fac.ht > 0 && fac.ttc > 0) || Math.abs(fac.ht + fac.tva - fac.ttc) > 0.011) throw new Error(fac.numero + " : HT + TVA ≠ TTC dans ITS, rien n'a été déposé");
  if (e.ttc && Math.abs(fac.ttc - e.ttc) > 0.02) throw new Error(fac.numero + " : TTC " + eur(fac.ttc) + " ≠ BC " + eur(e.ttc) + ", rien n'a été déposé (à vérifier)");
  // 3. dossier « A envoyer/<n° - objet> » : facture + devis + BC, sans rien écraser
  const bcBlob = await downloadItem(e.pdf.id);
  const facBlob = new Blob([r.facturePdf], { type: "application/pdf" });
  const aEnvoyer = await factRoot("A envoyer", true);
  const exist = await findInvoiceFolder(fac.numero);   // dossier déjà là (A envoyer, En attente, Payé) : on le complète sans doublon
  const dir = exist || await childFolder(aEnvoyer.id, safeName(fac.numero + " - " + String(fac.objet).replace(/\//g, "")));
  if (exist) step("dossier existant réutilisé : " + exist.lieu + "/" + exist.name);
  await putNew(dir.id, fac.numero + ".pdf", facBlob);
  if (r.devisPdf) await putNew(dir.id, (r.devisRef || e.devisRef) + ".pdf", new Blob([r.devisPdf], { type: "application/pdf" }));
  await putNew(dir.id, "BC " + e.bc + ".pdf", bcBlob);
  setBc(e.bc, { dossier: { id: dir.id, nom: dir.name, url: dir.webUrl || "", lieu: exist ? exist.lieu : "A envoyer" } });
  if (!exist) step("dossier « " + dir.name + " » créé dans A envoyer");
  // 4. dépôt Chorus (relais existant, contrôles et anti-doublon côté relais)
  step("dépôt sur Chorus…");
  const c = await relayPost("/chorus/deposer", { numeroFacture: fac.numero, dateFacture: fac.date, montantHT: fac.ht, montantTVA: fac.tva, montantTTC: fac.ttc,
    numeroBC: e.bc, objet: fac.objet, facture: { nom: fac.numero + ".pdf", base64: ab64(r.facturePdf) }, bc: { nom: "BC " + e.bc + ".pdf", base64: ab64(await bcBlob.arrayBuffer()) } });
  if (c.deja) step(fac.numero + " était déjà sur Chorus : rien n'a été renvoyé");
  else step(fac.numero + " déposée sur Chorus (n° " + (c.numeroChorus || c.idFactureTravaux || "?") + ")");
  setBc(e.bc, { statut: "depose", chorus: { deja: !!c.deja, id: c.idFactureTravaux || "", numero: c.numeroChorus || "", statut: c.statut || "", date: c.dateDepot || new Date().toISOString() }, certificat: false });
  await saveBcLedger();
  // 5. dossier déplacé dans « En attente de paiement » (jamais par-dessus un dossier existant)
  if (exist && exist.lieu !== "A envoyer") { setBc(e.bc, { statut: "range" }); await saveBcLedger(); return; }
  try {
    const attente = await factRoot("En attente de paiement", true);
    await graph("/me/drive/items/" + dir.id + "?@microsoft.graph.conflictBehavior=fail", { method: "PATCH", json: { parentReference: { id: attente.id } } });
    setBc(e.bc, { statut: "range", dossier: { id: dir.id, nom: dir.name, url: dir.webUrl || "", lieu: "En attente de paiement" } });
    step("dossier rangé dans En attente de paiement");
  } catch(x) { setBc(e.bc, { motif: "déposée, mais dossier laissé dans A envoyer (" + (x.status === 409 ? "un dossier du même nom existe déjà" : errText(x)) + ")" }); step("dossier laissé dans A envoyer"); }
  await saveBcLedger();
}
// Voie serveur : contrôle à blanc (formulaires ITS lus, rien d'enregistré), puis création ; PDF reçus en base64
async function facturerServeur(e, step){
  const deja = e.facture && e.facture.numero;
  if (!deja) {
    const v = await gmailCall("/its/facturer", { blob: itsCfg.blob, bc: e.bc, devisRef: e.devisRef, verifier: true });
    if (v.verifier) {
      if (String(v.bonCommande || "") !== String(e.bc)) throw new Error("contrôle à blanc : le n° de BC n'a pas pu être rempli dans ITS, rien n'a été créé");
      const tt = parseFloat(String(v.totalTtc || "").replace(/\s/g, "").replace(",", "."));
      if (isFinite(tt) && e.ttc && Math.abs(tt - e.ttc) > 0.02) throw new Error("contrôle à blanc : la facture ITS ferait " + eur(tt) + " TTC pour un BC de " + eur(e.ttc) + ", rien n'a été créé");
      step("contrôle à blanc ITS bon (" + v.lignes + " ligne" + (v.lignes > 1 ? "s" : "") + (isFinite(tt) ? ", " + eur(tt) + " TTC" : "") + ")");
    }
  }
  const r = await gmailCall("/its/facturer", { blob: itsCfg.blob, bc: e.bc, devisRef: e.devisRef });
  for (const t of r.etapes || []) step(t);
  return Object.assign(r, { facturePdf: b64Buf(r.facturePdf), devisPdf: r.devisPdf ? b64Buf(r.devisPdf) : null });
}
async function facturerSelection(){
  const sel = [...document.querySelectorAll("#regList input[data-bc]:checked")].map(i => bcLedger.bc[i.dataset.bc]).filter(Boolean);
  if (!sel.length || bcBusy) return;
  if (!itsOk()) { alert("ITS n'est pas relié : enregistrez votre identifiant ITS dans ⚙ Configuration (ou, en secours, « Ouvrir ITS » puis le favori « Assistant ITS »)."); return; }
  const total = sel.reduce((s, e) => s + (e.ttc || 0), 0);
  if (!confirm("Créer " + sel.length + " facture" + (sel.length > 1 ? "s" : "") + " dans ITS et les déposer sur Chorus Pro ?\n\n" +
    sel.map(e => "BC " + e.bc + " · " + e.devisRef + " · " + eur(e.ttc)).join("\n") + "\n\nTotal TTC : " + eur(total))) return;
  bcBusy = true; renderVentes();
  try {
    await loadBcLedger();
    for (const s of sel) {
      const e = bcLedger.bc[s.bc];
      if (!e || ["depose", "range"].includes(e.statut)) continue;
      try { await facturerUn(e); }
      catch(x) { bcProgress.unshift(e.bc + " : " + (x.message || x)); const cur = bcLedger.bc[e.bc] || {};
        // déjà déposée sur Chorus : la facture reste « traitée », l'erreur ne concerne qu'une étape suivante (rangement…)
        if (["depose", "range"].includes(cur.statut)) setBc(e.bc, { motif: "déposée sur Chorus ; étape suivante non faite : " + (x.message || String(x)) });
        else setBc(e.bc, { statut: (cur.facture && cur.facture.numero) ? "facture_its" : "erreur", motif: x.message || String(x) }); await saveBcLedger().catch(() => {}); }
      renderVentes();
    }
  } finally { bcBusy = false; renderVentes(); itsAnalyse(); }
}
// Facture déjà faite dans ITS mais pas encore déposée : dépôt seul (même contrôle, même relais)
async function deposerSeul(e){
  if (!itsOk()) { alert("ITS n'est pas relié : enregistrez votre identifiant ITS dans ⚙ Configuration (ou, en secours, « Ouvrir ITS » puis le favori « Assistant ITS »)."); return; }
  if (!confirm("Déposer sur Chorus la facture " + (e.facture && e.facture.numero) + " du BC " + e.bc + " (" + eur(e.ttc) + ") ?\n\nLe relais vérifie d'abord qu'elle n'y est pas déjà.")) return;
  bcBusy = true; renderVentes();
  try { await facturerUn(e); } catch(x) { bcProgress.unshift(e.bc + " : " + (x.message || x)); setBc(e.bc, { motif: x.message || String(x) }); await saveBcLedger().catch(() => {}); }
  finally { bcBusy = false; renderVentes(); }
}

/* ---------- Affichage ---------- */
function bcCompare(e){
  const d = its.devis[e.devisRef];
  if (e.illisible) return { cls: "err", text: "BC scanné : montants et devis à lire sur le PDF, facture à faire dans ITS", ok: false };
  if (e.devisMultiples) return { cls: "err", text: "BC à plusieurs devis (" + e.devisMultiples.join(", ") + ") : facture à faire dans ITS", ok: false };
  if (!e.devisRef) return { cls: "err", text: "Aucun devis cité sur le BC", ok: false };
  if (!itsOk()) return { cls: "", text: "Reliez ITS (⚙ Configuration) pour comparer au devis", ok: false };
  if (!its.lu) return { cls: "", text: "Lecture d'ITS en cours…", ok: false };
  if (!d) return { cls: "err", text: "Devis " + e.devisRef + " introuvable dans ITS", ok: false };
  if (/factur/i.test(d.etat) && !(its.factures[e.bc] || []).length) return { cls: "err", text: "Devis déjà « Facturé » sans ce BC : à vérifier dans ITS", ok: false };
  const diff = Math.round(((d.ttc || 0) - (e.ttc || 0)) * 100) / 100;
  if (Math.abs(diff) < 0.005) return { cls: "ok", text: "Montants identiques", ok: true };
  if (Math.abs(diff) <= 0.02) return { cls: "warn", text: "Écart de " + eur(Math.abs(diff)) + " (arrondi ITS)", ok: true };
  return { cls: "err", text: "Écart de " + eur(diff) + " entre devis et BC", ok: false };
}
const ST = { nouveau: ["À facturer", "busy"], erreur: ["Erreur", "err"], en_cours: ["En cours…", "busy"], facture_its: ["Facturé dans ITS", "warn"], depose: ["Traitée · déposée sur Chorus", "ok"], range: ["Traitée · déposée et rangée", "ok"], ignore: ["Ignoré", ""] };
function renderVentes(){
  if (!$("regList")) return;
  const L = bcLedger ? Object.values(bcLedger.bc) : [];
  const todo = L.filter(e => ["nouveau", "erreur", "en_cours"].includes(e.statut || "nouveau")).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const aDeposer = L.filter(e => e.statut === "facture_its");
  // tant qu'ITS n'a pas été lu, un BC reçu n'est pas forcément à facturer (il peut l'être déjà) : on dit « à vérifier »
  $("bcCount").textContent = bcLedger === null ? "…" : !todo.length ? "Aucun BC à facturer" : its.lu ? todo.length + " BC à facturer · " + eur(todo.reduce((s, e) => s + (e.ttc || 0), 0)) + " TTC" : todo.length + " BC reçu" + (todo.length > 1 ? "s" : "") + ", à comparer à ITS (relier ITS dans ⚙ Configuration)";
  const tv = $("tabVentesBadge"); if (tv) { tv.textContent = its.lu && todo.length || ""; tv.hidden = !(its.lu && todo.length); }
  const lu = its.lu ? " · devis lus à " + new Date(its.lu).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "";
  $("itsState").textContent = itsServeur() ? "ITS relié par le serveur" + lu : its.ready ? "ITS connecté (assistant)" + lu : its.win && !its.win.closed ? "ITS ouvert : cliquez sur le favori « Assistant ITS » dans l'onglet ITS" : itsCfg === undefined ? "ITS…" : "ITS non relié : ⚙ Configuration";
  $("itsState").className = "pill " + (itsOk() ? "ok" : its.win ? "warn" : "");
  $("itsBackup").hidden = itsServeur();
  $("bcOutlook").hidden = outlookState !== "consent";
  $("bcScan").disabled = bcBusy;
  const ign = L.filter(e => e.statut === "ignore");
  $("bcShowIgnored").hidden = !ign.length; $("bcShowIgnored").textContent = "Réafficher les BC ignorés (" + ign.length + ")";
  $("bcLog").textContent = bcProgress.slice(0, 12).join("\n");
  $("bcLog").hidden = !bcProgress.length;
  updateGo();
  renderRegistre();
}
/* ---------- Aperçu des pièces pour le contrôle : intervention, devis, BC, facture ---------- */
const PIECES = [["intervention", "Intervention", "p-inter"], ["devis", "Devis", "p-devis"], ["bc", "Bon de commande", "p-bc"], ["facture", "Facture", "p-fac"]];
const pieceCache = {};
async function voirPiece(kind, q, btn){
  const key = kind + ":" + (q.facture || q.devis || q.intervention);
  const w = window.open("", "_blank");   // ouverte tout de suite (sinon bloquée par le navigateur)
  if (w) { w.document.title = "Chargement…"; w.document.body.textContent = "Chargement de la pièce depuis ITS… (jusqu'à 1 minute si le service était en veille)"; }
  const old = btn.textContent; btn.disabled = true; btn.textContent = "…";
  try {
    if (!pieceCache[key]) {
      const r = await gmailCall("/its/piece", Object.assign({ blob: itsCfg.blob, kind }, q));
      pieceCache[key] = URL.createObjectURL(new Blob([b64Buf(r.base64)], { type: "application/pdf" }));
    }
    if (w) w.location.href = pieceCache[key]; else window.open(pieceCache[key], "_blank");
  } catch(x) { if (w) w.document.body.textContent = "Pièce indisponible : " + (x.message || x); else alert("Pièce indisponible : " + (x.message || x)); }
  finally { btn.disabled = false; btn.textContent = old; }
}
function pieceBar(p){
  const bar = document.createElement("div"); bar.className = "row pieces";
  const inter = (String(p.objet || "").match(/I-\d{4}-\d+/) || [])[0] || "";
  for (const [kind, label, cls] of PIECES) {
    if (kind === "bc") {
      if (!p.bc) continue;
      const a = document.createElement("a"); a.href = p.bc; a.target = "_blank"; a.rel = "noopener"; a.className = "btn ghost small piece " + cls; a.textContent = label; a.title = "Ouvrir le bon de commande (PDF)"; bar.append(a); continue;
    }
    const q = kind === "facture" ? { facture: p.fac } : kind === "devis" ? { devis: p.devis } : { devis: p.devis, intervention: inter };
    if (kind === "facture" ? !p.fac : !p.devis) continue;
    const b = document.createElement("button"); b.type = "button"; b.className = "btn ghost small piece " + cls;
    b.textContent = kind === "intervention" && inter ? label + " " + inter.slice(7) : kind === "facture" ? label + " " + p.fac.slice(7) : kind === "devis" ? label + " " + p.devis.slice(7) : label;
    if (!itsServeur()) { b.classList.add("off"); b.title = "Identifiant ITS à saisir dans ⚙ Configuration"; b.onclick = () => { if (confirm("Pour ouvrir le " + label.toLowerCase() + ", Scanner doit lire ITS.\n\nSaisissez votre identifiant ITS dans ⚙ Configuration (section ITS). Ouvrir la configuration maintenant ?")) $("cfgBtn").click(); }; }
    else { b.title = "Aperçu du PDF depuis ITS"; b.onclick = () => voirPiece(kind, q, b); }
    bar.append(b);
  }
  return bar;
}

// Ligne compacte d'un registre : un clic déplie le détail et les boutons des pièces (état gardé entre deux affichages)
const regOpen = new Set();
function regItem(key, head, amount, body){
  const d = document.createElement("details"); d.className = "reg"; d.open = regOpen.has(key);
  const sm = document.createElement("summary");
  const a = document.createElement("span"); a.className = "rh"; a.append(...head);
  const mt = document.createElement("span"); mt.className = "mt"; mt.textContent = amount;
  sm.append(a, mt); d.append(sm);
  const inner = document.createElement("div"); inner.className = "rb"; inner.append(...body); d.append(inner);
  d.ontoggle = () => { if (d.open) regOpen.add(key); else regOpen.delete(key); };
  return d;
}

function fillRegMois(all){
  const sel = $("regMois"), ms = [...new Set(all.map(r => r.date.slice(0, 7)).filter(m => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
  if (sel.dataset.k === ms.join()) return;
  const cur = sel.value; sel.dataset.k = ms.join(); sel.length = 1;
  for (const m of ms) sel.append(new Option(new Date(m + "-15").toLocaleDateString("fr-FR", { month: "long", year: "numeric" }), m));
  sel.value = ms.includes(cur) ? cur : "";
}

/* ---------- Ligne du registre : pastille, case à cocher, détail ---------- */
const bcChoice = {};   // cases cochées ou décochées à la main (gardées quand la liste se redessine)
function ecartFac(r){ return r.fac && r.facTtc != null && r.ttc != null ? Math.round(Math.abs(r.facTtc - r.ttc) * 100) / 100 : 0; }
function regDot(r){
  const e = r.e, ec = ecartFac(r);
  const pi = paieInfo(r);
  if (pi && pi.complet) return ["v", "Payée sur Qonto le " + new Date(pi.date).toLocaleDateString("fr-FR") + " : " + eur(pi.montant) + (pi.rev ? " (revalorisée)" : "") + (pi.attente ? ", virement en cours" : "")];
  if (pi) return ["o", "Payée en partie sur Qonto : " + eur(pi.montant) + " reçus, reste " + eur(pi.reste)];
  const ci = r.fac ? chorusInfo(r) : null;
  if (ci && ci.statut && CHORUS_ROUGE.test(ci.statut)) return ["r", "Chorus : facture " + chorusLib(ci.statut).toLowerCase() + (motifChorus(ci) ? " · " + motifChorus(ci) : "")];
  const cl = ci && ci.statut ? " (Chorus : " + chorusLib(ci.statut).toLowerCase() + ")" : "";
  if (!e) return ec > 0.02 ? ["r", "Écart de " + eur(ec) + " entre BC et facture"] : ci && ci.trouve === false ? ["o", "Facture ITS pas trouvée sur Chorus"] : ["v", "Facture ITS déposée avant l'appli" + cl];
  const st = e.statut || "nouveau";
  if (st === "ignore") return ["g", "BC ignoré"];
  if (st === "erreur") return ["r", "Erreur : " + (e.motif || "voir le détail")];
  if (st === "nouveau" || st === "en_cours") { const c = bcCompare(e); return c.cls === "err" ? ["r", c.text] : ["o", st === "en_cours" ? "Traitement en cours" : "À facturer : " + c.text]; }
  if (ec > 0.02) return ["r", "Écart de " + eur(ec) + " entre BC et facture"];
  if (st === "facture_its") return ["o", e.motif || "Facturé dans ITS : dépôt Chorus à vérifier ou à faire"];
  if (ci && ci.trouve === false) return ["o", "Déposée d'après le registre, mais pas trouvée sur Chorus à la dernière lecture"];
  // déposé et accepté par Chorus (y compris avant l'appli) : vert, certificat inutile ; un écart d'1 ou 2 centimes vient de l'arrondi ITS et Chorus l'a accepté
  return ["v", "Traitée : déposée sur Chorus" + (e.chorus && e.chorus.avant ? " avant l'appli" : "") + cl + ", tout va bien" + (ec >= 0.005 ? " · écart de " + eur(ec) + " avec le BC, arrondi ITS accepté par Chorus" : "")];
}
function regBody(r, dot){
  const e = r.e, out = [];
  const why = document.createElement("div"); why.className = "motif"; why.append(Object.assign(document.createElement("span"), { className: "dot " + dot[0] }), " " + dot[1]); out.push(why);
  const chips = document.createElement("div"); chips.className = "row";
  const st = e ? (ST[e.statut || "nouveau"] || [e.statut, ""]) : ["Facture ITS", "ok"];
  chips.append(chip(st[0], st[1]));
  if (r.dfac) chips.append(chip("Facture du " + new Date(r.dfac + "T12:00").toLocaleDateString("fr-FR")));
  if (r.date && r.e) chips.append(chip("BC du " + new Date(r.date + "T12:00").toLocaleDateString("fr-FR")));
  if (r.ttc != null) chips.append(chip("BC " + eur(r.ttc) + " TTC"));
  if (r.fac && r.facTtc != null) chips.append(chip(r.fac + " · " + eur(r.facTtc), ecartFac(r) >= 0.005 ? "warn" : "ok"));
  const d = its.devis[r.devis];
  if (r.devis) chips.append(chip(r.devis + (d ? " · " + eur(d.ttc) : "")));
  if (e && ["nouveau", "erreur", "en_cours"].includes(e.statut || "nouveau")) { const c = bcCompare(e); chips.append(chip(c.text, c.cls)); }
  const pi = paieInfo(r);
  if (pi) chips.append(chip((pi.complet ? "Payée" : "Payée en partie") + " · " + eur(pi.montant) + " le " + new Date(pi.date).toLocaleDateString("fr-FR") + (pi.rev ? " · revalorisée" + (pi.du ? " +" + (Math.round((pi.montant / pi.du - 1) * 1000) / 10).toString().replace(".", ",") + " %" : "") : ""), pi.complet ? "ok" : "warn"));
  const ci = r.fac ? chorusInfo(r) : null;
  if (ci && ci.statut) chips.append(chip("Chorus : " + chorusLib(ci.statut) + (ci.verifieLe ? " (lu le " + new Date(ci.verifieLe).toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) + ")" : ""), CHORUS_ROUGE.test(ci.statut) ? "err" : "ok"));
  const mc = motifChorus(ci);
  if (e && ["depose", "range"].includes(e.statut) && e.certificat === false) chips.append(chip("Certificat de dépôt : à récupérer plus tard sur le site Chorus", "", "Non bloquant : la facture est traitée"));
  if (e && e.chorus && e.chorus.avant) chips.append(chip("Déposée avant l'appli"));
  if (e && e.chorus && e.chorus.numero) chips.append(chip("Chorus " + e.chorus.numero));
  if (e && e.dossier && e.dossier.url) { const a = document.createElement("a"); a.href = e.dossier.url; a.target = "_blank"; a.rel = "noopener"; a.className = "pill"; a.textContent = "Dossier : " + (e.dossier.lieu || "ouvrir"); chips.append(a); }
  out.push(chips);
  if (mc && !dot[1].endsWith(mc)) { const m = document.createElement("div"); m.className = "motif"; m.textContent = "Chorus : facture " + chorusLib(ci.statut).toLowerCase() + " · " + mc; out.push(m); }
  if (r.objet) { const o = document.createElement("div"); o.className = "sub"; o.textContent = r.objet; out.push(o); }
  if (e && e.motif && e.motif !== dot[1] && !dot[1].endsWith(e.motif)) out.push(motifLine(e.motif));
  out.push(pieceBar({ bc: r.pdf, devis: r.devis, fac: r.fac, objet: r.objet }));
  if (e) {
    const acts = document.createElement("div"); acts.className = "row";
    if (e.statut === "facture_its") acts.append(mkBtn("Déposer sur Chorus", () => deposerSeul(e), bcBusy));
    if (["nouveau", "erreur", "facture_its"].includes(e.statut || "nouveau")) acts.append(mkBtn("Ignorer", async () => { if (!confirm("Ignorer le BC " + e.bc + " ? Il reste dans le registre et peut être réaffiché.")) return; setBc(e.bc, { statut: "ignore", avant: e.statut || "nouveau" }); renderVentes(); await saveBcLedger(); }, bcBusy));
    if (acts.childNodes.length) out.push(acts);
  }
  return out;
}
/* ---------- Registre : tous les BC et leurs factures, avec recherche, filtre et tri ---------- */
function regRows(){
  const rows = [], seen = new Set();
  for (const e of bcLedger ? Object.values(bcLedger.bc) : []) {
    seen.add(e.bc);
    const d = its.devis[e.devisRef], f = e.facture || {};
    const st = e.statut || "nouveau";
    rows.push({ bc: e.bc, date: e.date || "", ttc: e.ttc, devis: e.devisRef || "", objet: (d && d.objet) || e.designation || "", fac: f.numero || ((its.factures[e.bc] || [])[0] || {}).numero || "",
      facTtc: f.ttc, grp: ["nouveau", "erreur", "en_cours"].includes(st) ? "afacturer" : st === "facture_its" ? "facture" : ["depose", "range"].includes(st) ? "depose" : st === "ignore" ? "ignore" : "", st, pdf: e.pdf && e.pdf.url, dossier: e.dossier && e.dossier.url,
      src: [...new Set((e.sources || []).map(x => x.type).filter(Boolean))], extra: [(e.sources || []).map(x => [x.de, x.objet, x.fichier].join(" ")).join(" "), e.marche, e.designation, e.motif, e.chorus && e.chorus.numero, e.dossier && e.dossier.nom, f.date].join(" "),
      illisible: !!e.illisible, multi: !!(e.devisMultiples && e.devisMultiples.length), e, dfac: /^\d{4}-\d{2}-\d{2}/.test(f.date || "") ? String(f.date).slice(0, 10) : "" });
  }
  // factures ITS portant un n° de BC que le registre ne connaît pas (facturées avant l'appli)
  for (const [bc, list] of Object.entries(its.factures || {})) if (!seen.has(bc)) for (const f of list)
    rows.push({ bc, date: String(f.date || "").split("/").reverse().join("-"), ttc: f.ttc, devis: "", objet: "", fac: f.numero, facTtc: f.ttc, grp: "depose", st: "its", pdf: "", dossier: "", src: ["its"], extra: "", e: null, dfac: String(f.date || "").split("/").reverse().join("-") });
  return rows;
}
const REG_ST = { afacturer: ["À facturer", "busy"], facture: ["Facturé, dépôt à faire", "warn"], depose: ["Traitée", "ok"], ignore: ["Ignoré", ""] };
function renderRegistre(){
  const box = $("regList"); if (!box) return;
  const norm = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const q = norm($("regQ").value).trim(), stf = $("regSt").value, sort = $("regSort").value;
  const mois = $("regMois").value, du = $("regDu").value, au = $("regAu").value, src = $("regSrc").value, pc = $("regPc").value, dotf = $("regDot").value;
  const mtMin = parseFloat(String($("regMin").value).replace(",", ".")), mtMax = parseFloat(String($("regMax").value).replace(",", "."));
  const ecart = r => r.fac && r.facTtc != null && r.ttc != null && Math.abs(r.facTtc - r.ttc) >= 0.005;
  // plusieurs mots = tous doivent se trouver (dans n'importe quel champ) ; un nombre cherche aussi dans les montants
  const mots = q.split(/\s+/).filter(Boolean);
  const motOk = (r, txt, m) => { const mn = m.replace(",", "."); return txt.includes(m) || (/^\d+([.]\d{1,2})?$/.test(mn) && [r.ttc, r.facTtc].some(v => v != null && String((+v).toFixed(2)).startsWith(mn))); };
  const PC = { avecfac: r => !!r.fac, sansfac: r => !r.fac, ecart, sansdevis: r => !r.devis, sansbc: r => !r.pdf, dossier: r => !!r.dossier, illisible: r => r.illisible || r.multi };
  const all = regRows(); for (const r of all) r.dot = regDot(r);
  fillRegMois(all);
  let rows = all.filter(r => {
    if (stf === "payee" ? !(paieInfo(r) || {}).complet : stf === "impayee" ? r.grp !== "depose" || (paieInfo(r) || {}).complet : stf && r.grp !== stf) return false;
    if (mois && !r.date.startsWith(mois)) return false;
    if (du && (!r.date || r.date < du)) return false;
    if (au && (!r.date || r.date > au)) return false;
    if (src && !(r.src || []).includes(src)) return false;
    if (pc && !PC[pc](r)) return false;
    if (dotf && r.dot[0] !== dotf) return false;
    const mt = r.ttc != null ? +r.ttc : r.facTtc != null ? +r.facTtc : null;
    if (!isNaN(mtMin) && (mt == null || mt < mtMin - 0.004)) return false;
    if (!isNaN(mtMax) && (mt == null || mt > mtMax + 0.004)) return false;
    if (!mots.length) return true;
    const txt = norm([r.bc, r.fac, r.devis, r.objet, r.date, r.date.split("-").reverse().join("/"), (REG_ST[r.grp] || [r.st])[0], r.extra, paieInfo(r) ? "payee paye" : "", (chorusInfo(r) || {}).motif].join(" "));
    return mots.every(m => motOk(r, txt, m));
  });
  const nf = [dotf, mois, du, au, src, pc, $("regMin").value, $("regMax").value, stf, q].filter(Boolean).length;
  $("regReset").hidden = !nf;
  const num = s => +String(s || "").replace(/\D/g, "") || 0;
  const RANG = { r: 0, o: 1, v: 2, g: 3 };
  // tri par date : celle de la facture (la plus récente d'abord), sinon celle du BC ; à date égale, n° de facture décroissant
  const dk = r => r.dfac || r.date, byD = (a, b) => dk(b).localeCompare(dk(a)) || num(b.fac) - num(a.fac);
  const cmp = { prio: (a, b) => RANG[a.dot[0]] - RANG[b.dot[0]] || byD(a, b), "date-": byD, "date+": (a, b) => byD(b, a), "mt-": (a, b) => (b.ttc || 0) - (a.ttc || 0), "mt+": (a, b) => (a.ttc || 0) - (b.ttc || 0), bc: (a, b) => num(a.bc) - num(b.bc), fac: (a, b) => num(b.fac) - num(a.fac) }[sort];
  rows.sort(cmp);
  $("regCount").textContent = rows.length + " ligne" + (rows.length > 1 ? "s" : "") + " · " + eur(rows.reduce((s, r) => s + (+r.ttc || 0), 0)) + " TTC";
  box.textContent = "";
  for (const r of rows.slice(0, 150)) {
    const head = [];
    if (r.e && ["nouveau", "erreur"].includes(r.e.statut || "nouveau")) {
      const c = bcCompare(r.e), cb = document.createElement("input"); cb.type = "checkbox"; cb.dataset.bc = r.bc;
      cb.checked = r.bc in bcChoice ? bcChoice[r.bc] : c.ok && (r.e.statut || "nouveau") === "nouveau"; cb.disabled = bcBusy;
      cb.setAttribute("aria-label", "Facturer le BC " + r.bc); cb.title = "Cocher pour facturer et déposer";
      cb.onclick = ev => ev.stopPropagation(); cb.onchange = () => { bcChoice[r.bc] = cb.checked; updateGo(); };
      head.push(cb, " ");
    }
    const dt = document.createElement("span"); dt.className = "dot " + r.dot[0]; dt.title = r.dot[1]; dt.setAttribute("role", "img"); dt.setAttribute("aria-label", r.dot[1]);
    head.push(dt, " ", r.fac ? Object.assign(document.createElement("b"), { textContent: r.fac }) : Object.assign(document.createElement("span"), { className: "nf", textContent: "Non facturé" }), " · BC " + r.bc);
    const pi = paieInfo(r); if (pi) head.push(" ", chip(pi.complet ? "Payée" : "Payée en partie", pi.complet ? "ok" : "warn"));
    const ci = r.fac && r.dot[0] === "r" ? chorusInfo(r) : null, mc = motifChorus(ci);
    if (mc && r.dot[1].endsWith(mc)) head.push(Object.assign(document.createElement("span"), { className: "rj", textContent: chorusLib(ci.statut) + " · " + mc }));
    box.append(regItem("v:" + r.bc + ":" + r.fac, head, r.ttc != null ? eur(r.ttc) : r.facTtc != null ? eur(r.facTtc) : "", regBody(r, r.dot)));
  }
  if (rows.length > 150) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "150 premières lignes affichées : précisez la recherche."; box.append(p); }
  if (!rows.length) { const p = document.createElement("div"); p.className = "hint"; p.textContent = bcLedger === null ? "Chargement…" : "Aucun résultat."; box.append(p); }
  updateGo();
}
function updateGo(){
  const n = document.querySelectorAll("#regList input[data-bc]:checked").length;
  const b = $("bcGo"); if (!b) return;
  b.disabled = !n || bcBusy || !itsOk();
  b.textContent = bcBusy ? "Traitement en cours…" : "Facturer et déposer sur Chorus" + (n ? " (" + n + ")" : "");
}
function initVentes(){
  if (!$("regList")) return;
  $("itsOpen").onclick = openIts;
  $("itsBookmark").href = BOOKMARKLET;
  $("itsBookmark").onclick = ev => { ev.preventDefault(); alert("Glissez ce bouton dans la barre des favoris de Chrome (une seule fois). Ensuite, dans l'onglet ITS ouvert par Scanner, cliquez sur ce favori."); };
  $("bcScan").onclick = () => detectBc(true);
  $("bcGo").onclick = facturerSelection;
  for (const id of ["regQ", "regMin", "regMax"]) $(id).oninput = renderRegistre;
  for (const id of ["regDot", "regSt", "regSort", "regMois", "regDu", "regAu", "regSrc", "regPc"]) $(id).onchange = renderRegistre;
  $("regReset").onclick = () => { for (const id of ["regQ", "regMin", "regMax", "regDot", "regSt", "regMois", "regDu", "regAu", "regSrc", "regPc"]) $(id).value = ""; renderRegistre(); };   // pas de « change » sur la recherche : il redessinerait la liste au moment du clic
  $("bcOutlook").onclick = allowOutlook;
  $("bcChorus").href = CHORUS_URL;
  $("chorusSweep").onclick = async () => { const b = $("chorusSweep"); b.disabled = true; b.textContent = "Lecture des statuts Chorus…"; try { await actualiserChorus(true); } finally { b.disabled = false; b.textContent = "Relire les statuts Chorus"; } };
  $("bcShowIgnored").onclick = async () => { for (const e of Object.values(bcLedger.bc)) if (e.statut === "ignore") setBc(e.bc, { statut: e.avant || "nouveau" }); renderVentes(); await saveBcLedger(); };
}
/* ---------- Suivi des statuts Chorus (lecture seule, relais /chorus/statut) ---------- */
const CHORUS_ROUGE = /SUSPEN|REJET|REFUS|RECYCL|ANNUL/i;
const CHORUS_FINAL = /MISE_EN_PAIEMENT|COMPTABILIS/i;   // payée : relue une fois par semaine seulement
const chorusLib = st => ({ DEPOSEE: "Déposée", EN_COURS_ACHEMINEMENT: "En cours d'acheminement", MISE_A_DISPOSITION: "Mise à disposition", A_RECYCLER: "À recycler", REJETEE: "Rejetée", SUSPENDUE: "Suspendue", COMPLETEE: "Complétée", SERVICE_FAIT: "Service fait", MANDATEE: "Mandatée", MISE_EN_PAIEMENT: "Mise en paiement", COMPTABILISEE: "Comptabilisée", MISE_A_DISPOSITION_COMPTABLE: "Mise à disposition comptable", REFUSEE: "Refusée", ANNULEE: "Annulée" }[st] || String(st || "").replace(/_/g, " ").toLowerCase());
function chorusInfo(r){
  const c = bcLedger && bcLedger.chorusFac && bcLedger.chorusFac[r.fac];
  if (c) return c;
  const e = r.e; return e && e.chorus && e.chorus.statut ? { statut: e.chorus.statut, trouve: true } : null;
}
// Motif donné par la Ville sur Chorus (rejet, suspension…) ; "" tant qu'il n'a pas été lu
function motifChorus(c){
  if (!c || !c.statut || !CHORUS_ROUGE.test(c.statut) || c.motif === undefined) return "";
  return c.motif ? "motif : " + c.motif : c.motifErreur ? "motif illisible pour le moment, nouvel essai à la prochaine lecture" : "aucun motif indiqué sur Chorus";
}
/* ---------- Paiements reçus sur Qonto (lecture seule, relais /qonto/encaissements) ---------- */
let qontoPaie = null;   // { "F-2026-147": { montant, date, rev, n } }
const facKey = n => String(n || "").toUpperCase().replace(/\s/g, "").replace(/^F-?(20\d{2})-0*(\d+).*$/, (m, a, b) => "F-" + a + "-" + b.padStart(3, "0"));
function setPaie(list){
  const m = {};
  for (const t of list || []) for (const f of t.factures || []) {
    const x = m[f] = m[f] || { montant: 0, date: "", rev: false, n: 0, attente: false };
    x.montant = Math.round((x.montant + (+t.montant || 0)) * 100) / 100; x.n++; x.rev = x.rev || !!t.rev; x.attente = x.attente || t.statut === "pending";
    if (String(t.date) > x.date) x.date = String(t.date);
  }
  qontoPaie = m;
}
async function chargerPaiements(force){
  const cache = store.get("scanner.ventes.paie", null);
  if (!force && cache && Date.now() - cache.t < 3 * 3600e3) { setPaie(cache.list); return; }
  const from = new Date().getFullYear() - 1 + "-01-01";
  const j = await (await relay("/qonto/encaissements?from=" + from, await getToken())).json();
  store.set("scanner.ventes.paie", { t: Date.now(), list: j.encaissements || [] });
  setPaie(j.encaissements || []);
}
function paieInfo(r){
  if (!qontoPaie || !r.fac) return null;
  const p = qontoPaie[facKey(r.fac)]; if (!p) return null;
  const du = r.facTtc != null ? +r.facTtc : r.ttc != null ? +r.ttc : null;
  return Object.assign({ complet: du == null || p.montant >= du - 0.05, reste: du == null ? 0 : Math.round((du - p.montant) * 100) / 100, du }, p);
}

let chorusSweeping = false;
async function actualiserChorus(force){
  if (chorusSweeping || !bcLedger) return;
  chorusSweeping = true;
  try {
    // une lecture par jour, à partir de 8 h (choix de Farid du 12/12) : une facture déjà lue depuis 8 h ce matin n'est pas relue
    const now = new Date(), cf = bcLedger.chorusFac = bcLedger.chorusFac || {};
    const h8 = new Date(now); h8.setHours(8, 0, 0, 0); if (now < h8) h8.setDate(h8.getDate() - 1);
    const due = regRows().filter(r => r.fac && r.grp === "depose").map(r => ({ n: r.fac, c: cf[r.fac] }))
      .filter(x => force || !x.c || (CHORUS_ROUGE.test(x.c.statut || "") && x.c.motif === undefined) || Date.parse(x.c.verifieLe || 0) < (x.c.statut && CHORUS_FINAL.test(x.c.statut) ? h8 - 6 * 86400e3 : +h8))
      .sort((a, b) => String((a.c || {}).verifieLe || "").localeCompare(String((b.c || {}).verifieLe || "")))
      .slice(0, 200);
    if (!due.length) return;
    let n = 0, rates = 0;
    const lire = async num => (await relay("/chorus/statut?numero=" + encodeURIComponent(num), await getToken())).json();
    for (const x of due) {
      try {
        // Chorus répond parfois « 500 Erreur interne » au hasard : un nouvel essai suffit en général
        const j = await lire(x.n).catch(async () => { await new Promise(ok => setTimeout(ok, 2000)); return lire(x.n); });
        rates = 0;
        const f = (j.factures || [])[0];
        const old = cf[x.n] || {}, prev = old.statut;
        cf[x.n] = { statut: f ? f.statut || "" : "", trouve: !!f, verifieLe: new Date().toISOString(), depuis: f && prev === f.statut ? (old.depuis || "") : new Date().toISOString() };
        if (f && CHORUS_ROUGE.test(f.statut || "") && f.motif !== undefined) {
          // lecture du motif en échec : on garde celui déjà connu pour ce statut
          if (!f.motif && f.motifErreur && old.motif && prev === f.statut) Object.assign(cf[x.n], { motif: old.motif, motifDate: old.motifDate || "" });
          else Object.assign(cf[x.n], { motif: f.motif, motifDate: f.motifDate || "" }, f.motifErreur ? { motifErreur: f.motifErreur } : {});
        }
        n++;
        if (n % 10 === 0) renderRegistre();
      } catch(x2) { if (++rates < 3) continue; bcProgress.unshift("Statuts Chorus : lecture interrompue (" + (x2.message || x2) + ")"); break; }
    }
    if (n) { await saveBcLedger(); renderVentes(); }
  } finally { chorusSweeping = false; }
}

// Au démarrage : registre, puis recherche automatique au plus toutes les 2 heures
async function ventesBoot(){
  if (!CFG.automationFolderId) return;
  try { await loadBcLedger(); renderVentes(); } catch(e) { $("bcMsg").textContent = "Registre des BC illisible : " + (e.message || e); return; }
  verifierChorus().then(renderVentes).catch(() => {});   // lecture seule : factures ITS déjà déposées sur Chorus
  try { await loadItsCfg(true); renderVentes(); if (itsServeur()) itsAnalyse(); } catch(e) { bcProgress.unshift("Configuration ITS illisible : " + (e.message || e)); renderVentes(); }
  if (Date.now() - store.get("scanner.bc.last", 0) > 2 * 3600e3) detectBc(false);
  // statuts Chorus : une fois par jour à partir de 8 h (20 s après l'ouverture, le temps de lire ITS ; si l'appli reste ouverte, contrôle toutes les 30 min, sans relecture avant le 8 h suivant)
  setTimeout(() => actualiserChorus().catch(() => {}), 20e3);
  chargerPaiements().then(renderVentes).catch(x => { bcProgress.unshift("Paiements Qonto illisibles : " + (x.message || x)); });
  setInterval(() => chargerPaiements().then(renderVentes).catch(() => {}), 3600e3);
  setInterval(() => actualiserChorus().catch(() => {}), 1800e3);
}

/* ---------- ⚙ Configuration : identifiant ITS (chiffré par le relais, jamais en clair) ---------- */
function renderItsCfg(){
  const c = itsCfg, el = $("itsCfgState"); if (!el) return;
  el.textContent = c ? c.email + (c.configure_le ? " (réglé le " + new Date(c.configure_le).toLocaleDateString("fr-FR") + ")" : "") : itsCfg === undefined ? "…" : "Non configuré";
}
function itsCfgBusy(on, text, err){ for (const id of ["itsCfgSave", "itsCfgTest", "itsCfgDel"]) $(id).disabled = on; const m = $("itsCfgMsg"); m.className = err ? "msg" : "hint"; if (text !== undefined) m.textContent = text; }
function initItsCfg(){
  if (!$("itsCfgSave")) return;
  $("cfgBtn").addEventListener("click", () => { $("itsCfgMsg").textContent = ""; $("itsCfgPass").value = ""; loadItsCfg(true).then(c => { if (c && !$("itsCfgEmail").value) $("itsCfgEmail").value = c.email; }).catch(e => { $("itsCfgState").textContent = "Lecture impossible : " + (e.message || e); }); });
  $("cfgClose").addEventListener("click", () => { $("itsCfgPass").value = ""; });
  $("itsCfgSave").onclick = async () => {
    const email = $("itsCfgEmail").value.trim(), password = $("itsCfgPass").value;
    if (!email || !password) return itsCfgBusy(false, "Indiquez l'identifiant ITS (e-mail) et le mot de passe.", true);
    itsCfgBusy(true, "Connexion à ITS… (jusqu'à 1 minute si le service était en veille)");
    try {
      const r = await gmailCall("/its/config", { email, password });
      await saveAutoFile(ITS_CFG, { email: r.email, blob: r.blob, configure_le: new Date().toISOString(), par: auth.user ? (auth.user.mail || auth.user.name || "") : "" });
      $("itsCfgPass").value = ""; await loadItsCfg(true);
      itsCfgBusy(false, "Connexion réussie : " + r.nbDevis + " devis et " + r.nbFactures + " factures lus. L'onglet Ventes passe maintenant par le serveur, sans onglet ITS ni PC allumé.");
      renderVentes(); itsAnalyse();
    } catch(e) { itsCfgBusy(false, e.code === "signed_out" ? "Reconnectez-vous à Microsoft." : (e.message || String(e)), true); }
  };
  $("itsCfgTest").onclick = async () => {
    itsCfgBusy(true, "Lecture d'ITS…");
    try { const c = await loadItsCfg(true); if (!c) throw new Error("Aucun identifiant ITS enregistré."); const r = await gmailCall("/its/analyse", { blob: c.blob }); itsCfgBusy(false, "ITS lu : " + r.nbDevis + " devis, " + r.nbFactures + " factures."); }
    catch(e) { itsCfgBusy(false, e.message || String(e), true); }
  };
  $("itsCfgDel").onclick = async () => {
    if (!confirm("Supprimer l'identifiant ITS enregistré ?\n\nL'onglet Ventes repassera par l'Assistant ITS (onglet ITS ouvert dans le navigateur).")) return;
    itsCfgBusy(true, "Suppression…");
    try { await saveAutoFile(ITS_CFG, { email: "", blob: "", supprime_le: new Date().toISOString() }); itsCfg = null; renderItsCfg(); renderVentes(); itsCfgBusy(false, "Identifiant supprimé."); }
    catch(e) { itsCfgBusy(false, e.message || String(e), true); }
  };
}
initVentes();
initItsCfg();
