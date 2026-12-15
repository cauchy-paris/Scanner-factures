// AutoFacture — appli web (sans dépendance). Toute la logique métier est sur le serveur (/api).
"use strict";
(() => {
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => [...(el || document).querySelectorAll(s)];
const esc = s => String(s === undefined || s === null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const eur = n => (+n || 0).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
const frDate = d => d ? String(d).slice(0, 10).split("-").reverse().join("/") : "";
const iso = d => { const x = new Date(d); x.setMinutes(x.getMinutes() - x.getTimezoneOffset()); return x.toISOString().slice(0, 10); };
const today = () => iso(new Date());
const app = $("#app");

let TOKEN = ""; try { TOKEN = localStorage.getItem("scanner.token") || ""; } catch (e) {}
let ME = null;
function setToken(t){ TOKEN = t || ""; try { t ? localStorage.setItem("scanner.token", t) : localStorage.removeItem("scanner.token"); } catch (e) {} }

function toast(msg, ms){ const t = $("#toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("on"), ms || 3500); }
async function api(path, opts = {}){
  const headers = Object.assign({}, opts.headers || {}); if (TOKEN) headers.Authorization = "Bearer " + TOKEN;
  let body = opts.body;
  if (body && !(body instanceof Blob) && typeof body === "object") { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }
  const r = await fetch(path, { method: opts.method || (body ? "POST" : "GET"), headers, body });
  if (opts.blob && r.ok) return r.blob();
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && TOKEN && !path.startsWith("/api/connexion")) { setToken(""); ME = null; route(); throw new Error(j.error || "Session expirée."); }
  if (!r.ok) { const e = new Error(j.error || ("Erreur " + r.status)); e.code = j.code; e.status = r.status; throw e; }
  return j;
}
const can = right => ME && ME.user.droits.includes(right);

/* ---------- Statuts ---------- */
function pill(st){
  const cls = /Rapprochée|Payée|Enregistrée/.test(st) ? "ok" : /vérifier|valider|Non payée|Virement|Erreur|Refusé/.test(st) ? "warn" : /Non retenue|Doublon/.test(st) ? "bad" : "";
  return '<span class="pill ' + cls + '">' + esc(st || "—") + "</span>";
}

/* ---------- Période ---------- */
const PERIODS = [["jour", "Aujourd'hui"], ["3j", "3 derniers jours"], ["semaine", "Semaine en cours"], ["mois", "Mois en cours"], ["moisprec", "Mois précédent"], ["annee", "Depuis janvier"], ["tout", "Tout"], ["perso", "Du… au…"]];
function periodRange(k, f, t){
  const d = new Date(), y = d.getFullYear();
  if (k === "jour") return [today(), today()];
  if (k === "3j") return [iso(new Date(Date.now() - 2 * 864e5)), today()];
  if (k === "semaine") { const x = new Date(d); x.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return [iso(x), today()]; }
  if (k === "mois") return [iso(new Date(y, d.getMonth(), 1)), today()];
  if (k === "moisprec") return [iso(new Date(y, d.getMonth() - 1, 1)), iso(new Date(y, d.getMonth(), 0))];
  if (k === "annee") return [y + "-01-01", today()];
  if (k === "perso") return [f || today(), t || today()];
  return ["", ""];
}
function periodPicker(id, def){
  let saved = def; try { saved = localStorage.getItem("scanner.p." + id) || def; } catch (e) {}
  return '<div class="row period" data-id="' + id + '"><div><label>Période</label><select class="pk">' + PERIODS.map(([k, l]) => '<option value="' + k + '"' + (k === saved ? " selected" : "") + ">" + l + "</option>").join("") + '</select></div>' +
    '<div class="pf" ' + (saved === "perso" ? "" : "hidden") + '><label>Du</label><input type="date" class="pfrom" value="' + today().slice(0, 8) + '01"></div><div class="pf" ' + (saved === "perso" ? "" : "hidden") + '><label>Au</label><input type="date" class="pto" value="' + today() + '"></div></div>';
}
function readPeriod(root){
  const el = $(".period", root), k = $(".pk", el).value;
  try { localStorage.setItem("scanner.p." + el.dataset.id, k); } catch (e) {}
  $$(".pf", el).forEach(x => x.hidden = k !== "perso");
  return periodRange(k, $(".pfrom", el).value, $(".pto", el).value);
}

/* ---------- Navigation ---------- */
const TABS = [["scanner", "📷 Scanner", "scanner"], ["depenses", "Dépenses", null], ["banque", "Banque", "banque"], ["traitements", "Traitements", "lancer"], ["admin", "Administration", "admin"], ["compte", "Mon compte", null]];
function nav(){
  const cur = (location.hash.slice(1) || "scanner").split(/[/?]/)[0];
  $("#tabs").innerHTML = TABS.filter(t => !t[2] || can(t[2])).map(([k, l]) => '<button data-tab="' + k + '" class="' + (k === cur ? "on" : "") + '">' + l + (k === "admin" && ME.enAttente ? '<span class="badge">' + ME.enAttente + "</span>" : "") + "</button>").join("");
}
document.addEventListener("click", e => { const b = e.target.closest("[data-tab]"); if (b) location.hash = b.dataset.tab; });
window.addEventListener("hashchange", () => route());

async function route(){
  if (!TOKEN) return publicPage();
  if (!ME) { try { ME = await api("/api/moi"); } catch (e) { if (!TOKEN) return; app.innerHTML = '<div class="card note bad">' + esc(e.message) + "</div>"; return; } }
  $("#top").hidden = false; $("#societe").textContent = ME.societe || "AutoFacture"; $("#qui").textContent = ME.user.nom + " · " + roleName(ME.user.role);
  document.title = "AutoFacture · " + (ME.societe || "factures");
  nav(); app.onchange = null; app.onclick = null;
  if (ME.user.deuxEtapesAActiver && !location.hash.startsWith("#compte")) { location.hash = "compte"; return; }
  const h = location.hash.slice(1) || "scanner", tab = h.split(/[/?]/)[0];
  const views = { scanner: viewScanner, depenses: viewDepenses, banque: viewBanque, traitements: viewTraitements, admin: viewAdmin, compte: viewCompte };
  const t = TABS.find(x => x[0] === tab);
  if (!views[tab] || (t && t[2] && !can(t[2]))) { location.hash = "scanner"; return; }
  try { await views[tab](h); } catch (e) { app.innerHTML = '<div class="card note bad">' + esc(e.message) + "</div>"; }
}
const roleName = r => ({ admin: "Administrateur", comptable: "Comptable", utilisateur: "Utilisateur" }[r] || r);

/* ---------- Pages publiques : installation, connexion, inscription ---------- */
async function publicPage(){
  $("#top").hidden = true;
  let etat = { installe: true, societe: "" };
  try { etat = await api("/api/etat"); } catch (e) {}
  const h = location.hash.slice(1);
  if (!etat.installe) return pageInstall();
  if (h === "inscription") return pageSignup(etat);
  if (h === "oubli") return pageForgot();
  if (h.startsWith("reinit=")) return pageReset(h.slice(7));
  return pageLogin(etat);
}
function pageInstall(){
  app.innerHTML = '<div class="card narrow"><h1>Installation d\'AutoFacture</h1><p class="muted">Première ouverture : créez le compte administrateur de la société. Le code d\'installation est la variable <code>INSTALL_CODE</code> du serveur.</p>' +
    '<form id="f"><label>Code d\'installation</label><input name="code" required autocomplete="off"><label>Nom de la société</label><input name="societe" required>' +
    '<label>Votre nom</label><input name="nom" required autocomplete="name"><label>Votre adresse e-mail</label><input name="email" type="email" required autocomplete="email">' +
    '<label>Mot de passe (10 caractères minimum, lettres et chiffres)</label><input name="password" type="password" required minlength="10" autocomplete="new-password">' +
    '<div class="actions"><button class="primary">Créer le compte administrateur</button></div><p id="msg"></p></form></div>';
  $("#f").onsubmit = async e => {
    e.preventDefault(); const b = Object.fromEntries(new FormData(e.target));
    try { const r = await api("/api/installation", { body: b }); setToken(r.token); ME = null; location.hash = "admin/raccordements"; route(); }
    catch (x) { $("#msg").innerHTML = '<span class="note bad">' + esc(x.message) + "</span>"; }
  };
}
function pageLogin(etat){
  app.innerHTML = '<div class="card narrow"><h1>' + esc(etat.societe || "AutoFacture") + '</h1><p class="muted">Connectez-vous pour déposer vos factures et tickets.</p>' +
    '<form id="f"><label>Adresse e-mail</label><input name="email" type="email" required autocomplete="username"><label>Mot de passe</label><input name="password" type="password" required autocomplete="current-password">' +
    '<div class="actions"><button class="primary">Se connecter</button><a class="btn" href="#inscription">Demander un compte</a></div><div id="msg"></div></form>' +
    '<p class="small"><a href="#oubli">Mot de passe oublié ?</a></p></div>';
  const done = r => { setToken(r.token); ME = null; if (location.hash.length > 1) location.hash = ""; route(); };
  $("#f").onsubmit = async e => {
    e.preventDefault(); const b = Object.fromEntries(new FormData(e.target));
    try { const r = await api("/api/connexion", { body: b }); if (r.deuxEtapes) return pageCode(etat, r.defi, done); done(r); }
    catch (x) { $("#msg").innerHTML = '<p class="note ' + (x.code === "en_attente" ? "warn" : "bad") + '">' + esc(x.message) + "</p>"; }
  };
}
// Deuxième étape : code à 6 chiffres de l'application d'authentification, ou un code de secours
function pageCode(etat, defi, done){
  app.innerHTML = '<div class="card narrow"><h1>Code de vérification</h1><p class="muted">Ouvrez votre application d\'authentification et saisissez le code à 6 chiffres affiché pour ' + esc(etat.societe || "AutoFacture") + '.</p>' +
    '<form id="f"><label>Code</label><input name="code" required autocomplete="one-time-code" inputmode="numeric" maxlength="11" autofocus>' +
    '<div class="actions"><button class="primary">Valider</button><a class="btn" href="#" id="back">Retour</a></div><div id="msg"></div></form>' +
    '<p class="muted small">Téléphone perdu : saisissez un de vos codes de secours (format xxxxx-xxxxx), ou demandez à l\'administrateur de réinitialiser votre double authentification.</p></div>';
  $("#back").onclick = e => { e.preventDefault(); route(); };
  $("#f").onsubmit = async e => {
    e.preventDefault();
    try { done(await api("/api/connexion/code", { body: { defi, code: e.target.code.value } })); }
    catch (x) { if (x.code === "defi_expire") { toast(x.message, 5000); return route(); } $("#msg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; e.target.code.select(); }
  };
}
function pageForgot(){
  app.innerHTML = '<div class="card narrow"><h1>Mot de passe oublié</h1><p class="muted">Saisissez votre adresse : si elle a un compte, vous recevrez un lien pour choisir un nouveau mot de passe (valable 1 heure).</p>' +
    '<form id="f"><label>Adresse e-mail</label><input name="email" type="email" required autocomplete="username"><div class="actions"><button class="primary">Recevoir le lien</button><a class="btn" href="#">Retour</a></div><div id="msg"></div></form></div>';
  $("#f").onsubmit = async e => {
    e.preventDefault();
    try { const r = await api("/api/mot-de-passe-oublie", { body: { email: e.target.email.value } });
      $("#msg").innerHTML = r.envoiPossible ? '<p class="note ok">Si cette adresse a un compte, un e-mail vient de partir. Pensez à regarder dans les indésirables.</p>'
        : '<p class="note warn">L\'envoi d\'e-mails n\'est pas encore configuré : demandez à l\'administrateur de vous donner un nouveau mot de passe.</p>'; }
    catch (x) { $("#msg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
  };
}
function pageReset(jeton){
  app.innerHTML = '<div class="card narrow"><h1>Nouveau mot de passe</h1>' +
    '<form id="f"><label>Nouveau mot de passe (10 caractères minimum, lettres et chiffres)</label><input name="p1" type="password" required minlength="10" autocomplete="new-password"><label>Confirmation</label><input name="p2" type="password" required minlength="10" autocomplete="new-password">' +
    '<div class="actions"><button class="primary">Enregistrer</button></div><div id="msg"></div></form></div>';
  $("#f").onsubmit = async e => {
    e.preventDefault(); const v = Object.fromEntries(new FormData(e.target));
    if (v.p1 !== v.p2) { $("#msg").innerHTML = '<p class="note bad">Les deux mots de passe sont différents.</p>'; return; }
    try { await api("/api/reinitialiser", { body: { jeton: decodeURIComponent(jeton), motDePasse: v.p1 } });
      app.innerHTML = '<div class="card narrow"><h1>Mot de passe changé</h1><p>Vous pouvez maintenant vous connecter avec votre nouveau mot de passe.</p><a class="btn primary" href="#">Se connecter</a></div>'; history.replaceState(null, "", location.pathname); }
    catch (x) { $("#msg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
  };
}
function pageSignup(etat){
  app.innerHTML = '<div class="card narrow"><h1>Demander un compte</h1><p class="muted">Votre demande sera validée par l\'administrateur de ' + esc(etat.societe || "la société") + ".</p>" +
    '<form id="f"><label>Votre nom</label><input name="nom" required autocomplete="name"><label>Adresse e-mail professionnelle</label><input name="email" type="email" required autocomplete="email">' +
    '<label>Mot de passe (10 caractères minimum, lettres et chiffres)</label><input name="password" type="password" required minlength="10" autocomplete="new-password">' +
    '<label>Message pour l\'administrateur (facultatif)</label><input name="message" maxlength="300" placeholder="ex. service, chantier…">' +
    '<div class="actions"><button class="primary">Envoyer la demande</button><a class="btn" href="#">Retour</a></div><div id="msg"></div></form></div>';
  $("#f").onsubmit = async e => {
    e.preventDefault(); const b = Object.fromEntries(new FormData(e.target));
    try { await api("/api/inscription", { body: b }); app.innerHTML = '<div class="card narrow"><h1>Demande envoyée</h1><p>L\'administrateur doit maintenant valider votre compte. Vous pourrez ensuite vous connecter avec votre adresse et votre mot de passe.</p><a class="btn primary" href="#">Retour à la connexion</a></div>'; }
    catch (x) { $("#msg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
  };
}

/* ---------- Scanner ---------- */
async function viewScanner(){
  const c = ME.config;
  app.innerHTML = (ME.user.doitChanger ? '<div class="note warn">Vous utilisez un mot de passe provisoire : changez-le dans <a href="#compte">Mon compte</a>.</div>' : "") +
    (!c.ia ? '<div class="note warn">La lecture automatique n\'est pas encore configurée' + (can("admin") ? ' : <a href="#admin/raccordements">Raccordements</a>.' : " (administrateur).") + "</div>" : "") +
    '<h1>Déposer un justificatif</h1><div class="big">' +
    '<label class="drop"><span class="ico">📷</span><b>Prendre en photo</b><span class="muted small">facture ou ticket</span><input type="file" id="cam" accept="image/*" capture="environment"></label>' +
    '<label class="drop" id="dz"><span class="ico">📄</span><b>Choisir des fichiers</b><span class="muted small">PDF ou images, plusieurs à la fois</span><input type="file" id="files" accept="application/pdf,image/*" multiple></label></div>' +
    '<p class="muted small">Chaque justificatif est lu, renommé (AAAAMMJJ_FOURNISSEUR_MONTANT€TTC), rangé par fournisseur' + (c.banque !== "aucune" ? ", rapproché du paiement bancaire" : "") + (c.compta !== "aucun" && c.compta !== "export" ? " et envoyé au logiciel comptable" : "") + ".</p>" +
    '<div class="card" id="queueCard" hidden><h3>Envois</h3><div id="queue"></div></div>' +
    '<h2>Mes derniers dépôts</h2><div class="card" id="mine"><p class="muted">Chargement…</p></div>';
  $("#cam").onchange = e => upload([...e.target.files], "Photo");
  $("#files").onchange = e => upload([...e.target.files], "Fichier");
  const dz = $("#dz");
  dz.ondragover = e => { e.preventDefault(); dz.classList.add("over"); }; dz.ondragleave = () => dz.classList.remove("over");
  dz.ondrop = e => { e.preventDefault(); dz.classList.remove("over"); upload([...e.dataTransfer.files], "Fichier"); };
  loadMine();
}
async function loadMine(){
  const el = $("#mine"); if (!el) return;
  try {
    const r = await api("/api/depenses?from=" + iso(new Date(Date.now() - 60 * 864e5)));
    const mine = r.depenses.filter(x => x.deposePar === ME.user.email).sort((a, b) => b.traiteLe.localeCompare(a.traiteLe)).slice(0, 15);
    el.innerHTML = mine.length ? mine.map(rowItem).join("") : '<p class="muted">Aucun dépôt ces 60 derniers jours.</p>';
  } catch (e) { el.innerHTML = '<p class="note bad">' + esc(e.message) + "</p>"; }
}
function rowItem(x){
  return '<div class="item"><div class="grow"><div class="name">' + esc(x.fichier && x.fichier.nom || x.nomOrigine || "") + '</div><div class="muted small">' + esc(x.fournisseur) + (x.date ? " · " + frDate(x.date) : "") + (x.motif ? " · " + esc(x.motif) : "") + '</div></div><div class="center">' + pill(x.statut) + '<div class="amount">' + (x.ttc ? eur(x.ttc) : "") + "</div></div></div>";
}
// Photo : réduite à 2400 px et convertie en JPEG (les photos de téléphone sont lourdes, HEIC compris)
function toJpeg(file){
  return new Promise(ok => {
    if (!/^image\//.test(file.type) || file.type === "image/gif") return ok(file);
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 2400 / Math.max(img.width, img.height)), cv = document.createElement("canvas");
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url);
      cv.toBlob(b => ok(b ? new File([b], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" }) : file), "image/jpeg", 0.88);
    };
    img.onerror = () => { URL.revokeObjectURL(url); ok(file); };
    img.src = url;
  });
}
async function upload(files, source){
  if (!files.length) return;
  $("#queueCard").hidden = false; const q = $("#queue");
  for (const f of files) {
    const line = document.createElement("div"); line.className = "item";
    line.innerHTML = '<div class="grow"><div class="name">' + esc(f.name) + '</div><div class="muted small">Lecture en cours… (environ 20 secondes)</div></div>';
    q.prepend(line);
    try {
      const file = await toJpeg(f);
      if (file.size > 25 * 1024 * 1024) throw new Error("Fichier trop lourd (25 Mo maximum).");
      const name = source === "Photo" ? "Photo " + new Date().toLocaleString("fr-FR").replace(/[/:]/g, "-") + ".jpg" : file.name;
      const r = await api("/api/documents?source=" + source, { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(name) } });
      line.outerHTML = rowItem(r);
    } catch (e) { line.innerHTML = '<div class="grow"><div class="name">' + esc(f.name) + '</div><div class="note bad small">' + esc(e.message) + "</div></div>"; }
  }
  $("#cam").value = ""; $("#files").value = "";
  loadMine();
}

/* ---------- Dépenses ---------- */
let ROWS = [];
async function viewDepenses(){
  const exp = can("export");
  app.innerHTML = '<h1>Dépenses</h1><div class="card">' + periodPicker("dep", "annee") +
    '<div class="row"><div><label>Statut</label><select id="fs"><option value="">Tous</option><option value="todo">À traiter par vous</option><option>Rapprochée</option><option>En attente de paiement</option><option>Non payée</option><option>Virement à valider</option><option>À valider</option><option>À vérifier</option><option>Enregistrée</option><option>Payée hors banque</option><option>Non retenue</option></select></div>' +
    '<div><label>Catégorie</label><select id="fc"><option value="">Toutes</option>' + ME.config.categories.map(c => "<option>" + esc(c) + "</option>").join("") + '</select></div><div><label>Recherche</label><input id="fq" placeholder="fournisseur, n°, montant…"></div></div>' +
    (exp ? '<div class="actions"><button id="xl">⬇ Excel</button><button id="fec" title="Écritures au format FEC pour Sage, Cegid, EBP, Quadra…">⬇ Écritures comptables</button><button id="sepa" title="Factures non payées avec IBAN, à importer dans votre banque">⬇ Virements SEPA</button>' + (ME.validationUrl ? '<a class="btn" target="_blank" rel="noopener" href="' + esc(ME.validationUrl) + '">Valider les virements ↗</a>' : "") + "</div>" : "") +
    '</div><div class="card"><div class="totals" id="tot"></div><div class="scroll"><table><thead><tr><th>Date</th><th>Fournisseur</th><th class="hide-sm">Catégorie</th><th class="num">TTC</th><th>Statut</th><th class="hide-sm">Motif / erreur</th></tr></thead><tbody id="tb"><tr><td colspan="6" class="muted">Chargement…</td></tr></tbody></table></div></div>';
  const load = async () => {
    const [f, t] = readPeriod(app);
    const r = await api("/api/depenses?" + new URLSearchParams({ from: f, to: t })); ROWS = r.depenses; draw();
  };
  const draw = () => {
    const s = $("#fs").value, c = $("#fc").value, q = $("#fq").value.trim().toLowerCase();
    const list = ROWS.filter(x => (!s || (s === "todo" ? /vérifier|valider|Non payée|Virement/.test(x.statut) : x.statut === s)) && (!c || x.categorie === c) &&
      (!q || [x.fournisseur, x.numero, x.fichier && x.fichier.nom, String(x.ttc).replace(".", ",")].join(" ").toLowerCase().includes(q))).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    const kept = list.filter(x => x.statut !== "Non retenue"), sum = k => kept.reduce((a, x) => a + (+x[k] || 0), 0);
    $("#tot").innerHTML = "<span>" + kept.length + " justificatif(s)</span><span>HT <b>" + eur(sum("ht")) + "</b></span><span>TVA <b>" + eur(sum("tva")) + "</b></span><span>TTC <b>" + eur(sum("ttc")) + "</b></span>";
    $("#tb").innerHTML = list.length ? list.map(x => '<tr class="click" data-id="' + x.id + '"><td>' + frDate(x.date) + "</td><td><b>" + esc(x.fournisseur) + '</b><div class="muted small">' + esc(x.numero) + '</div></td><td class="hide-sm">' + esc(x.categorie) + '</td><td class="num">' + eur(x.ttc) + "</td><td>" + pill(x.statut) + '</td><td class="hide-sm small">' + esc(x.motif) + "</td></tr>").join("") : '<tr><td colspan="6" class="muted">Rien sur cette période.</td></tr>';
  };
  app.onchange = e => { if (e.target.closest(".period")) load().catch(x => toast(x.message)); else if (e.target.id === "fs" || e.target.id === "fc") draw(); };
  $("#fq").oninput = draw;
  $("#tb").onclick = e => { const tr = e.target.closest("tr[data-id]"); if (tr) detail(ROWS.find(x => x.id === tr.dataset.id), load); };
  if (exp) {
    const dl = async (path, name) => { try { const b = await api(path, { blob: true }); const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); } catch (e) { toast(e.message, 6000); } };
    $("#xl").onclick = () => { const y = (readPeriod(app)[0] || today()).slice(0, 4); dl("/api/export/excel?annee=" + y, "Dépenses " + y + ".xlsx"); };
    $("#fec").onclick = () => { const [f, t] = readPeriod(app); dl("/api/export/fec?" + new URLSearchParams({ from: f, to: t }), "Ecritures achats.txt"); };
    $("#sepa").onclick = () => { const [f, t] = readPeriod(app); dl("/api/export/sepa?" + new URLSearchParams({ from: f, to: t }), "Virements fournisseurs.xml"); };
  }
  await load();
}
async function openFile(x){
  const w = window.open("", "_blank");
  try { const b = await api("/api/depenses/" + x.id + "/fichier", { blob: true }); const u = URL.createObjectURL(b); if (w) w.location = u; else location.href = u; }
  catch (e) { if (w) w.close(); toast(e.message); }
}
function detail(x, reload){
  const edit = can("corriger"), d = $("#dlg"), f = $("#dlgForm");
  const field = (k, l, type, extra) => '<div><label>' + l + '</label><input name="' + k + '" type="' + (type || "text") + '" value="' + esc(x[k]) + '"' + (edit ? "" : " disabled") + (extra || "") + "></div>";
  f.innerHTML = '<h2 style="margin-top:0">' + esc(x.fichier && x.fichier.nom || x.nomOrigine) + "</h2><p>" + pill(x.statut) + " " + esc(x.motif) + "</p>" +
    (x.remarque ? '<p class="note">' + esc(x.remarque) + "</p>" : "") +
    '<div class="grid2">' + field("date", "Date", "date") + field("fournisseur", "Fournisseur") + field("numero", "N° de facture") +
    '<div><label>Catégorie</label><select name="categorie"' + (edit ? "" : " disabled") + ">" + ME.config.categories.map(c => "<option" + (c === x.categorie ? " selected" : "") + ">" + esc(c) + "</option>").join("") + "</select></div>" +
    field("ht", "HT", "number", ' step="0.01"') + field("tva", "TVA", "number", ' step="0.01"') + field("ttc", "TTC", "number", ' step="0.01"') + field("tauxTva", "Taux de TVA %", "number", ' step="0.1"') +
    field("echeance", "Échéance", "date") + field("iban", "IBAN du fournisseur") + "</div>" +
    (x.transaction ? '<p class="small">Paiement : ' + frDate(x.transaction.date) + " · " + esc(x.transaction.libelle) + " · " + eur(x.transaction.montant) + "</p>" : "") +
    (edit && x.choix && x.choix.length ? '<label>Choisir le paiement correspondant</label><select name="transaction"><option value="">—</option>' + x.choix.map(c => '<option value="' + esc(c.id) + '">' + frDate(c.date) + " · " + esc(c.libelle) + " · " + eur(c.montant) + "</option>").join("") + "</select>" : "") +
    '<p class="muted small">Source : ' + esc(x.source) + (x.deposePar ? " · déposé par " + esc(x.deposePar) : "") + " · traité le " + frDate(x.traiteLe) + (x.compta ? " · logiciel comptable : " + esc(x.compta.resultat || x.compta.erreur) : "") + "</p>" +
    '<div class="actions"><button type="button" id="see">Voir le justificatif</button>' + (edit ? '<button type="button" class="primary" id="save">Enregistrer</button>' + (/Non payée|attente|Enregistrée|valider/.test(x.statut) ? '<button type="button" id="hors">Payée hors banque</button>' : "") + '<button type="button" class="danger" id="del">Supprimer</button>' : "") + '<button value="close">Fermer</button></div><div id="dmsg"></div>';
  d.showModal();
  $("#see").onclick = () => openFile(x);
  if (edit) {
    const go = async extra => {
      const b = Object.fromEntries(new FormData(f)); Object.assign(b, extra || {}); if (!b.transaction) delete b.transaction;
      try { await api("/api/depenses/" + x.id, { method: "PATCH", body: b }); d.close(); toast("Enregistré."); reload(); }
      catch (e) { $("#dmsg").innerHTML = '<p class="note bad">' + esc(e.message) + "</p>"; }
    };
    $("#save").onclick = () => go();
    if ($("#hors")) $("#hors").onclick = () => go({ sansPaiement: true });
    $("#del").onclick = async () => {
      if (!confirmInline($("#del"))) return;
      try { await api("/api/depenses/" + x.id, { method: "DELETE" }); d.close(); toast("Ligne supprimée (fichier déplacé dans « Non retenus »)."); reload(); } catch (e) { $("#dmsg").innerHTML = '<p class="note bad">' + esc(e.message) + "</p>"; }
    };
  }
}
// Confirmation sans boîte de dialogue du navigateur : premier clic = « Confirmer ? », second clic = action
function confirmInline(btn){ if (btn.dataset.sure) return true; btn.dataset.sure = "1"; const t = btn.textContent; btn.textContent = "Confirmer ?"; setTimeout(() => { btn.textContent = t; delete btn.dataset.sure; }, 4000); return false; }

/* ---------- Banque ---------- */
async function viewBanque(){
  const c = ME.config;
  if (c.banque === "aucune") { app.innerHTML = '<h1>Banque</h1><div class="card note">Aucun compte bancaire raccordé' + (can("admin") ? ' : <a href="#admin/raccordements">Raccordements</a>.' : ".") + "</div>"; return; }
  app.innerHTML = '<h1>Banque</h1><div class="card">' + periodPicker("bq", "mois") +
    '<div class="row"><div><label>Afficher</label><select id="bf"><option value="sans">Débits sans justificatif</option><option value="debits">Tous les débits</option><option value="tout">Toutes les opérations</option></select></div></div>' +
    (c.banque === "releve" ? '<div class="actions"><label class="btn" style="margin:0">⬆ Importer un relevé (CSV, OFX)<input type="file" id="rel" accept=".csv,.ofx,.txt,text/csv" hidden></label></div><p class="muted small">Exportez le relevé depuis l\'espace en ligne de votre banque (format CSV ou OFX), puis importez-le ici. Les opérations déjà importées ne sont pas dupliquées.</p>' : "") +
    '</div><div class="card"><div class="totals" id="btot"></div><div class="scroll"><table><thead><tr><th>Date</th><th>Libellé</th><th class="num">Montant</th><th>Justificatif</th></tr></thead><tbody id="bt"><tr><td colspan="4" class="muted">Chargement…</td></tr></tbody></table></div></div>';
  let OPS = [];
  const draw = () => {
    const v = $("#bf").value;
    const list = OPS.filter(o => v === "tout" || (o.montant < 0 && (v === "debits" || (!o.justificatif && !o.facture))));
    $("#btot").innerHTML = "<span>" + list.length + " opération(s)</span><span>Débits <b>" + eur(list.filter(o => o.montant < 0).reduce((a, o) => a + o.montant, 0)) + "</b></span><span>Crédits <b>" + eur(list.filter(o => o.montant > 0).reduce((a, o) => a + o.montant, 0)) + "</b></span>";
    $("#bt").innerHTML = list.length ? list.map(o => "<tr><td>" + frDate(o.date) + (o.statut === "pending" ? ' <span class="pill">en attente</span>' : "") + "</td><td>" + esc(o.libelle) + '<div class="muted small">' + esc(o.reference || "") + '</div></td><td class="num">' + eur(o.montant) + "</td><td>" +
      (o.facture ? '<span class="pill ok">' + esc(o.facture.nom) + "</span>" : o.justificatif ? '<span class="pill ok">oui</span>' : o.montant < 0 ? '<span class="pill warn">manquant</span>' : "") + "</td></tr>").join("") : '<tr><td colspan="4" class="muted">Rien à afficher.</td></tr>';
  };
  const load = async () => { const [f, t] = readPeriod(app); const r = await api("/api/banque?" + new URLSearchParams({ from: f || "2000-01-01", to: t || today() })); OPS = r.operations; draw(); };
  app.onchange = e => { if (e.target.closest(".period")) load().catch(x => toast(x.message)); else if (e.target.id === "bf") draw(); };
  if ($("#rel")) $("#rel").onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try { const r = await api("/api/banque/releve", { method: "POST", body: f, headers: { "Content-Type": "text/plain", "X-File-Name": encodeURIComponent(f.name) } }); toast(r.lues + " lignes lues, " + r.ajoutees + " nouvelles opérations.", 5000); load(); }
    catch (x) { toast(x.message, 6000); } e.target.value = "";
  };
  await load().catch(e => { $("#bt").innerHTML = '<tr><td colspan="4" class="note bad">' + esc(e.message) + "</td></tr>"; });
}

/* ---------- Traitements ---------- */
async function viewTraitements(){
  const c = ME.config;
  const src = [["dossier", "Dossier « À traiter » du stockage", true], ["mail", "Boîte mail", c.mail !== "aucun"], ["efactures", "Factures électroniques Qonto", c.banque === "qonto"], ["rapprochement", "Nouvel essai de rapprochement des factures non payées", c.banque !== "aucune"]];
  app.innerHTML = '<h1>Traitements</h1><div class="card"><p class="muted">' + (c.auto ? "Traitement automatique chaque jour à " + esc(c.heure) + " (heure de Paris)." : "Traitement automatique désactivé.") + " Vous pouvez aussi lancer un traitement maintenant.</p>" +
    periodPicker("tr", "mois") + '<label>À traiter</label>' + src.map(([k, l, on]) => '<label class="check"><input type="checkbox" name="src" value="' + k + '"' + (on ? " checked" : " disabled") + ">" + l + (on ? "" : ' <span class="muted small">&nbsp;(non raccordé)</span>') + "</label>").join("") +
    '<div class="actions"><button class="primary" id="go">Lancer le traitement</button></div></div><h2>Derniers traitements</h2><div id="hist"><p class="muted">Chargement…</p></div>';
  app.onchange = e => { if (e.target.closest(".period")) readPeriod(app); };
  let timer = null;
  const load = async () => {
    const r = await api("/api/traitements");
    $("#go").disabled = r.enCours; $("#go").textContent = r.enCours ? "Traitement en cours…" : "Lancer le traitement";
    $("#hist").innerHTML = r.traitements.length ? r.traitements.map((t, i) => '<div class="card"><details' + (i === 0 ? " open" : "") + "><summary>" + new Date(t.debut).toLocaleString("fr-FR") + " · " + esc(t.par) + " · " + (t.fin ? esc(t.resume || "terminé") : "en cours…") + '</summary><pre class="log">' + esc(t.lignes.join("\n") || "…") + "</pre></details></div>").join("") : '<p class="muted">Aucun traitement pour l\'instant.</p>';
    clearTimeout(timer); if (r.enCours && location.hash.startsWith("#traitements")) timer = setTimeout(load, 4000);
  };
  $("#go").onclick = async () => {
    const [f, t] = readPeriod(app);
    try { await api("/api/traitements", { body: { from: f, to: t, sources: $$("input[name=src]:checked").map(x => x.value) } }); toast("Traitement lancé."); load(); }
    catch (e) { toast(e.message, 6000); }
  };
  await load();
}

/* ---------- Mon compte ---------- */
function viewCompte(){
  app.innerHTML = '<h1>Mon compte</h1><div class="card"><p><b>' + esc(ME.user.nom) + "</b> · " + esc(ME.user.email) + " · " + roleName(ME.user.role) + "</p></div>" +
    '<div class="card"><h3>Changer de mot de passe</h3><form id="pw"><label>Mot de passe actuel</label><input name="ancien" type="password" required autocomplete="current-password"><label>Nouveau mot de passe (10 caractères minimum, lettres et chiffres)</label><input name="nouveau" type="password" required minlength="10" autocomplete="new-password"><div class="actions"><button class="primary">Changer</button></div><div id="pmsg"></div></form></div>' +
    '<div class="card" id="tfa"></div>' +
    '<div class="card"><button id="out">Se déconnecter</button></div>';
  twoFactorCard($("#tfa"));
  $("#pw").onsubmit = async e => { e.preventDefault(); try { await api("/api/mot-de-passe", { body: Object.fromEntries(new FormData(e.target)) }); ME.user.doitChanger = false; e.target.reset(); $("#pmsg").innerHTML = '<p class="note ok">Mot de passe changé. Vos autres appareils sont déconnectés.</p>'; } catch (x) { $("#pmsg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; } };
  $("#out").onclick = async () => { try { await api("/api/deconnexion", { method: "POST" }); } catch (e) {} setToken(""); ME = null; location.hash = ""; route(); };
}

function showCodes(codes){
  const d = $("#dlg"); $("#dlgForm").innerHTML = '<h2 style="margin-top:0">Codes de secours</h2><p>Gardez-les en lieu sûr (gestionnaire de mots de passe, papier). Chacun permet une connexion si vous n\'avez plus votre téléphone. Ils ne seront plus affichés.</p>' +
    '<pre class="codes">' + codes.map(esc).join("\n") + '</pre><div class="actions"><button type="button" id="cpc">Copier</button><button value="close" class="primary">J\'ai noté mes codes</button></div>';
  d.showModal(); $("#cpc").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(codes.join("\n")); toast("Copié."); };
}
function twoFactorCard(el){
  const u = ME.user;
  if (u.deuxEtapes) {
    el.innerHTML = '<h3>Double authentification</h3><p class="note ok">Activée : un code de votre application est demandé à chaque connexion. Codes de secours restants : ' + u.codesSecoursRestants + '.</p>' +
      '<form id="t2"><div class="grid2"><div><label>Mot de passe</label><input name="motDePasse" type="password" required autocomplete="current-password"></div><div><label>Code actuel de l\'application</label><input name="code" required inputmode="numeric" autocomplete="one-time-code"></div></div>' +
      '<div class="actions"><button name="a" value="codes">Nouveaux codes de secours</button><button name="a" value="off" class="danger">Désactiver</button></div><div id="tmsg"></div></form>';
    let act = ""; $$("#t2 button").forEach(b => b.onclick = () => { act = b.value; });
    $("#t2").onsubmit = async e => {
      e.preventDefault(); const v = Object.fromEntries(new FormData(e.target));
      try {
        if (act === "codes") { const r = await api("/api/2fa/codes-secours", { body: v }); showCodes(r.codesSecours); ME.user.codesSecoursRestants = r.codesSecours.length; }
        else { const r = await api("/api/2fa/desactiver", { body: v }); ME.user = r.user; toast("Double authentification désactivée."); }
        twoFactorCard(el);
      } catch (x) { $("#tmsg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
    };
    return;
  }
  el.innerHTML = '<h3>Double authentification</h3>' + (u.deuxEtapesAActiver ? '<p class="note warn">L\'administrateur demande la double authentification pour votre compte : activez-la pour continuer.</p>' : "") +
    '<p class="muted small">En plus du mot de passe, un code à 6 chiffres affiché par une application de votre téléphone (Google Authenticator, Microsoft Authenticator, 1Password…).</p><div class="actions"><button class="primary" id="t2go">Activer</button></div><div id="t2box"></div>';
  $("#t2go").onclick = async () => {
    try {
      const r = await api("/api/2fa/preparer", { method: "POST" });
      $("#t2box").innerHTML = '<ol class="small"><li>Dans l\'application, ajoutez un compte en scannant ce code :</li></ol><img class="qr" alt="Code QR à scanner" src="' + esc(r.qr) + '">' +
        '<p class="muted small">Ou saisissez la clé : <code>' + esc(r.secret) + '</code></p><form id="t2on"><label>Code à 6 chiffres affiché par l\'application</label><input name="code" required inputmode="numeric" autocomplete="one-time-code" maxlength="7"><div class="actions"><button class="primary">Confirmer</button></div><div id="tmsg"></div></form>';
      $("#t2go").style.display = "none";
      $("#t2on").onsubmit = async e => {
        e.preventDefault();
        try { const a = await api("/api/2fa/activer", { body: { code: e.target.code.value } }); const forced = ME.user.deuxEtapesAActiver; ME.user = a.user; showCodes(a.codesSecours); twoFactorCard(el); if (forced) { nav(); toast("Double authentification activée.", 4000); } }
        catch (x) { $("#tmsg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
      };
    } catch (x) { toast(x.message, 5000); }
  };
}

/* ---------- Administration ---------- */
const ADMIN_TABS = [["utilisateurs", "Utilisateurs"], ["raccordements", "Raccordements"], ["societe", "Société"], ["reglages", "Réglages"], ["journal", "Journal"]];
async function viewAdmin(h){
  const sub = (h.split("/")[1] || "utilisateurs").split("?")[0];
  const params = new URLSearchParams(h.split("?")[1] || "");
  app.innerHTML = '<h1>Administration</h1><div class="sub">' + ADMIN_TABS.map(([k, l]) => '<button data-sub="' + k + '" class="' + (k === sub ? "on" : "") + '">' + l + (k === "utilisateurs" && ME.enAttente ? " (" + ME.enAttente + ")" : "") + "</button>").join("") + '</div><div id="adm"></div>';
  $$("[data-sub]").forEach(b => b.onclick = () => { location.hash = "admin/" + b.dataset.sub; });
  const el = $("#adm");
  if (params.get("connecte")) toast("Compte " + params.get("connecte") + " connecté : " + params.get("compte"), 5000);
  if (params.get("erreur")) toast(params.get("erreur"), 8000);
  if (sub === "utilisateurs") return adminUsers(el);
  const cfg = await api("/api/admin/config");
  if (sub === "raccordements") return adminLinks(el, cfg);
  if (sub === "societe") return adminSociete(el, cfg);
  if (sub === "reglages") return adminReglages(el, cfg);
  if (sub === "journal") { const j = await api("/api/admin/journal"); el.innerHTML = '<div class="card scroll"><table><thead><tr><th>Date</th><th>Qui</th><th>Action</th></tr></thead><tbody>' + j.journal.map(x => "<tr><td>" + new Date(x.date).toLocaleString("fr-FR") + "</td><td>" + esc(x.qui) + "</td><td>" + esc(x.action) + "</td></tr>").join("") + "</tbody></table></div>"; }
}
async function adminUsers(el){
  const r = await api("/api/admin/utilisateurs");
  const pend = r.utilisateurs.filter(u => u.statut === "en_attente"), others = r.utilisateurs.filter(u => u.statut !== "en_attente");
  ME.enAttente = pend.length; nav();
  const sb = $('[data-sub="utilisateurs"]'); if (sb) sb.textContent = "Utilisateurs" + (pend.length ? " (" + pend.length + ")" : "");
  const roleSel = (u, cls) => '<select class="' + cls + '" data-id="' + u.id + '">' + ["utilisateur", "comptable", "admin"].map(x => '<option value="' + x + '"' + (x === u.role ? " selected" : "") + ">" + roleName(x) + "</option>").join("") + "</select>";
  const ST = { actif: "Actif", refuse: "Refusé", desactive: "Désactivé" };
  el.innerHTML = '<div class="card"><h3>Demandes en attente de validation</h3>' + (pend.length ? pend.map(u => '<div class="item"><div class="grow"><div class="name">' + esc(u.nom) + '</div><div class="muted small">' + esc(u.email) + " · demandé le " + frDate(u.creeLe) + (u.message ? " · « " + esc(u.message) + " »" : "") + '</div></div><div class="row" style="flex:0 0 auto">' + roleSel(u, "vrole") + '<button class="primary" data-act="valider" data-id="' + u.id + '">Valider</button><button class="danger" data-act="refuser" data-id="' + u.id + '">Refuser</button></div></div>').join("") : '<p class="muted">Aucune demande.</p>') + "</div>" +
    '<div class="card"><h3>Comptes</h3><p class="muted small">Utilisateur : dépose ses justificatifs et ne voit que les siens. Comptable : voit, corrige, lance les traitements et exporte. Administrateur : tout, plus les comptes et les raccordements.</p><div class="scroll"><table><thead><tr><th>Nom</th><th>Rôle</th><th>État</th><th class="hide-sm">Dernière connexion</th><th></th></tr></thead><tbody>' +
    others.map(u => "<tr><td><b>" + esc(u.nom) + '</b><div class="muted small">' + esc(u.email) + "</div></td><td>" + (u.id === ME.user.id ? roleName(u.role) : roleSel(u, "crole")) + "</td><td>" + (ST[u.statut] || u.statut) + (u.deuxEtapes ? ' <span class="pill ok" title="Double authentification activée">2FA</span>' : "") + '</td><td class="hide-sm small">' + (u.derniereConnexion ? new Date(u.derniereConnexion).toLocaleString("fr-FR") : "—") + "</td><td>" +
      (u.id === ME.user.id ? '<span class="muted small">vous</span>' : (u.statut === "actif" ? '<button class="link" data-act="desactiver" data-id="' + u.id + '">Désactiver</button>' : '<button class="link" data-act="reactiver" data-id="' + u.id + '">Réactiver</button>') + '<button class="link" data-act="motdepasse" data-id="' + u.id + '">Nouveau mot de passe</button>' + (u.deuxEtapes ? '<button class="link" data-act="reinit2fa" data-id="' + u.id + '">Réinitialiser la 2FA</button>' : "") + '<button class="link" data-act="supprimer" data-id="' + u.id + '">Supprimer</button>') + "</td></tr>").join("") + "</tbody></table></div></div>" +
    '<div class="card"><h3>Créer un compte directement</h3><form id="nu" class="row"><div><label>Nom</label><input name="nom" required></div><div><label>E-mail</label><input name="email" type="email" required></div><div><label>Rôle</label><select name="role"><option value="utilisateur">Utilisateur</option><option value="comptable">Comptable</option><option value="admin">Administrateur</option></select></div><div style="flex:0 0 auto"><button class="primary">Créer</button></div></form><div id="numsg"></div></div>';
  const showPw = (u, pw) => { const d = $("#dlg"); $("#dlgForm").innerHTML = "<h2 style=\"margin-top:0\">Mot de passe provisoire</h2><p>Transmettez-le à " + esc(u.nom) + " (" + esc(u.email) + ") : il devra le changer à la première connexion.</p><div class=\"copy\"><input readonly value=\"" + esc(pw) + "\" id=\"pwv\"><button type=\"button\" id=\"cp\">Copier</button></div><div class=\"actions\"><button value=\"close\" class=\"primary\">Fermer</button></div>"; d.showModal(); $("#cp").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(pw); toast("Copié."); }; };
  el.onclick = async e => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const id = b.dataset.id, act = b.dataset.act;
    if ((act === "supprimer" || act === "refuser" || act === "desactiver" || act === "reinit2fa") && !confirmInline(b)) return;
    try {
      if (act === "supprimer") await api("/api/admin/utilisateurs/" + id, { method: "DELETE" });
      else {
        const role = act === "valider" ? $('.vrole[data-id="' + id + '"]').value : undefined;
        const res = await api("/api/admin/utilisateurs/" + id, { body: { action: act, role } });
        if (res.motDePasse) showPw(res.user, res.motDePasse);
      }
      toast("C'est fait."); adminUsers(el);
    } catch (x) { toast(x.message, 6000); }
  };
  el.onchange = async e => { if (!e.target.classList.contains("crole")) return; try { await api("/api/admin/utilisateurs/" + e.target.dataset.id, { body: { action: "role", role: e.target.value } }); toast("Rôle modifié."); } catch (x) { toast(x.message, 6000); adminUsers(el); } };
  $("#nu").onsubmit = async e => { e.preventDefault(); try { const res = await api("/api/admin/utilisateurs", { body: Object.fromEntries(new FormData(e.target)) }); showPw(res.user, res.motDePasse); adminUsers(el); } catch (x) { $("#numsg").innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; } };
}

async function saveCfg(body, msgEl){
  try { const c = await api("/api/admin/config", { method: "PUT", body }); ME = await api("/api/moi"); nav(); if (msgEl) msgEl.innerHTML = '<p class="note ok">Enregistré.</p>'; return c; }
  catch (e) { if (msgEl) msgEl.innerHTML = '<p class="note bad">' + esc(e.message) + "</p>"; throw e; }
}
async function testLink(what, el){ el.innerHTML = '<p class="muted small">Test en cours…</p>'; const r = await api("/api/admin/test/" + what, { method: "POST" }).catch(e => ({ ok: false, message: e.message })); el.innerHTML = '<p class="note ' + (r.ok ? "ok" : "bad") + '">' + esc(r.message) + "</p>"; }

const IMAP_PRESETS = { gmail: ["imap.gmail.com", 993, "smtp.gmail.com", 465], outlook: ["outlook.office365.com", 993, "smtp.office365.com", 587], ovh: ["ssl0.ovh.net", 993, "ssl0.ovh.net", 465], ionos: ["imap.ionos.fr", 993, "smtp.ionos.fr", 465], orange: ["imap.orange.fr", 993, "smtp.orange.fr", 465], free: ["imap.free.fr", 993, "smtp.free.fr", 465], infomaniak: ["mail.infomaniak.com", 993, "mail.infomaniak.com", 465], gandi: ["mail.gandi.net", 993, "mail.gandi.net", 465] };
function adminLinks(el, cfg){
  const r = cfg.raccordements;
  const radio = (name, val, cur, label, hint) => '<label class="check"><input type="radio" name="' + name + '" value="' + val + '"' + (val === cur ? " checked" : "") + ">" + label + (hint ? ' <span class="muted small">&nbsp;' + hint + "</span>" : "") + "</label>";
  const inp = (name, label, val, type, ph) => '<div><label>' + label + '</label><input name="' + name + '" type="' + (type || "text") + '" value="' + esc(val) + '" placeholder="' + esc(ph || "") + '" autocomplete="off"></div>';
  const card = (id, title, intro, inner, test) => '<form class="card" data-card="' + id + '"><h3>' + title + "</h3>" + (intro ? '<p class="muted small">' + intro + "</p>" : "") + inner + '<div class="actions"><button class="primary">Enregistrer</button>' + (test ? '<button type="button" data-test="' + test + '">Tester</button>' : "") + '</div><div class="msg"></div></form>';
  const acct = (p, label, intro, extra) => card(p, label, intro,
    '<div class="grid2">' + inp("clientId", "Identifiant de l'application (client ID)", r[p].clientId) + inp("clientSecret", "Secret de l'application", r[p].clientSecret, "password") + (extra || "") + "</div>" +
    '<label>Adresse de retour à déclarer dans l\'application</label><div class="copy"><input readonly value="' + esc(r[p].redirect) + '"><button type="button" data-copy="' + esc(r[p].redirect) + '">Copier</button></div>' +
    '<p class="status"><span class="dot ' + (r[p].compte ? "ok" : "") + '"></span>' + (r[p].compte ? "Connecté : " + esc(r[p].compte) : "Non connecté") + "</p>" +
    '<div class="actions"><button type="button" data-oauth="' + p + '">' + (r[p].compte ? "Reconnecter" : "Connecter le compte") + "</button>" + (r[p].compte ? '<button type="button" class="danger" data-unoauth="' + p + '">Déconnecter</button>' : "") + "</div>");

  el.innerHTML = '<p class="muted">Raccordez ici les services de la société. Chaque secret est chiffré sur le serveur et n\'est jamais réaffiché. Le guide d\'installation détaille chaque étape.</p>' +
    card("ia", "1. Lecture des factures", "Les justificatifs sont lus par Claude (Anthropic). Créez une clé API sur console.anthropic.com (compte de la société, facturé à l'usage : quelques centimes par facture).",
      '<div class="grid2">' + inp("apiKey", "Clé API Anthropic", r.ia.apiKey, "password", "sk-ant-…") + inp("modele", "Modèle", r.ia.modele) + "</div>", "ia") +
    acct("microsoft", "2. Compte Microsoft 365 (pour OneDrive/SharePoint ou Outlook)", "Nécessaire seulement si la société utilise OneDrive, SharePoint ou une boîte Outlook/Microsoft 365. Créez une inscription d'application dans Azure (Entra ID), type « Web », avec l'adresse de retour ci-dessous.", inp("tenant", "Annuaire (tenant) : domaine ou « common »", r.microsoft.tenant)) +
    acct("google", "3. Compte Google (pour Google Drive ou Gmail)", "Nécessaire seulement si la société utilise Google Drive ou Gmail via Google Workspace. Créez un identifiant OAuth « Application Web » dans Google Cloud, avec l'adresse de retour ci-dessous.") +
    card("stockage", "4. Stockage des justificatifs", "Les factures sont rangées dans « " + esc(cfg.reglages.racine) + " » : À traiter, À vérifier, Fournisseurs/&lt;nom&gt;/&lt;année&gt;, Non retenus, et le tableau Dépenses AAAA.xlsx.",
      radio("type", "interne", r.stockage.type, "Stockage interne du serveur", "(sans drive)") + radio("type", "onedrive", r.stockage.type, "OneDrive / SharePoint", "(compte Microsoft ci-dessus)") + radio("type", "gdrive", r.stockage.type, "Google Drive", "(compte Google ci-dessus)") +
      inp("driveId", "Drive partagé (facultatif) : identifiant du drive SharePoint ou du Drive partagé Google", r.stockage.driveId, "text", "vide = drive personnel du compte connecté"), "stockage") +
    card("mail", "5. Boîte mail des factures", "Les pièces jointes des mails de factures sont importées à chaque traitement, puis le mail est marqué « Facture traitée ». Seules les vraies factures sont gardées.",
      radio("type", "aucun", r.mail.type, "Aucune") + radio("type", "imap", r.mail.type, "Toute messagerie (IMAP)", "Gmail, OVH, Ionos, Orange, Free, Infomaniak… avec un mot de passe d'application") + radio("type", "microsoft", r.mail.type, "Microsoft 365 / Outlook", "(compte Microsoft ci-dessus)") + radio("type", "google", r.mail.type, "Gmail via Google Workspace", "(compte Google ci-dessus)") +
      '<div class="imapf"><label>Messagerie</label><select class="preset"><option value="">Choisir pour préremplir…</option>' + Object.keys(IMAP_PRESETS).map(k => '<option value="' + k + '">' + k[0].toUpperCase() + k.slice(1) + "</option>").join("") + "</select>" +
      '<div class="grid2">' + inp("user", "Adresse de la boîte", r.mail.user, "email") + inp("pass", "Mot de passe (d'application de préférence)", r.mail.pass, "password") + inp("imapHost", "Serveur IMAP", r.mail.imapHost) + inp("imapPort", "Port IMAP", r.mail.imapPort, "number") + inp("smtpHost", "Serveur SMTP (envoi, facultatif)", r.mail.smtpHost) + inp("smtpPort", "Port SMTP", r.mail.smtpPort, "number") + "</div></div>", "mail") +
    card("banque", "6. Compte bancaire", "Sert à rapprocher chaque facture de son paiement. Avec Qonto, le justificatif est aussi joint à l'opération, les factures électroniques reçues sont importées et les virements des factures impayées peuvent être préparés (validation dans Qonto, rien ne part sans vous).",
      radio("type", "aucune", r.banque.type, "Aucun") + radio("type", "qonto", r.banque.type, "Qonto", "(clé API : Paramètres › Intégrations › API)") + radio("type", "releve", r.banque.type, "Autre banque : relevés importés", "(CSV ou OFX, depuis l'onglet Banque)") +
      '<div class="grid2">' + inp("login", "Qonto : identifiant (login)", r.banque.login, "text", "ma-societe-1234") + inp("secret", "Qonto : clé secrète", r.banque.secret, "password") + inp("validationUrl", "Page de validation des virements (facultatif)", r.banque.validationUrl, "url", "https://app.qonto.com/…/requests/pending") + "</div>", "banque") +
    card("compta", "7. Logiciel comptable", "Chaque facture traitée (hors « À vérifier ») est transmise au logiciel comptable.",
      radio("type", "aucun", r.compta.type, "Aucun") + radio("type", "email", r.compta.type, "Envoi à l'adresse de collecte du logiciel", "Pennylane, Tiime, Dext, Indy, Axonaut, Sage, Cegid, QuickBooks…") + radio("type", "pennylane", r.compta.type, "Pennylane par API", "(jeton : Paramètres › Connectivité › Développeurs)") + radio("type", "export", r.compta.type, "Export de fichier", "écritures au format FEC pour Sage, Cegid, EBP, Quadra, ACD… (onglet Dépenses)") +
      '<div class="grid2">' + inp("email", "Adresse de collecte des factures d'achat", r.compta.email, "email", "achats-xxxx@…") + inp("secret", "Jeton API Pennylane", r.compta.secret, "password") + "</div>", "compta");

  const showFields = form => {
    const t = (form.querySelector("input[name=type]:checked") || {}).value;
    if (form.dataset.card === "mail") form.querySelector(".imapf").hidden = t !== "imap";
    if (form.dataset.card === "banque") $$("input[name=login],input[name=secret],input[name=validationUrl]", form).forEach(i => i.closest("div").hidden = t !== "qonto");
    if (form.dataset.card === "compta") { form.querySelector("input[name=email]").closest("div").hidden = t !== "email"; form.querySelector("input[name=secret]").closest("div").hidden = t !== "pennylane"; }
  };
  $$("form[data-card]", el).forEach(f => {
    showFields(f);
    f.onchange = e => { showFields(f); if (e.target.classList.contains("preset") && IMAP_PRESETS[e.target.value]) { const [ih, ip, sh, sp] = IMAP_PRESETS[e.target.value]; f.imapHost.value = ih; f.imapPort.value = ip; f.smtpHost.value = sh; f.smtpPort.value = sp; } };
    f.onsubmit = async e => {
      e.preventDefault(); const v = Object.fromEntries(new FormData(f)); delete v[""];
      try { await saveCfg({ raccordements: { [f.dataset.card]: v } }, $(".msg", f)); } catch (x) {}
    };
  });
  el.onclick = async e => {
    const t = e.target;
    if (t.dataset.test) { const f = t.closest("form"); const v = Object.fromEntries(new FormData(f)); try { await saveCfg({ raccordements: { [f.dataset.card]: v } }); testLink(t.dataset.test, $(".msg", f)); } catch (x) { $(".msg", f).innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; } }
    if (t.dataset.copy) { navigator.clipboard && navigator.clipboard.writeText(t.dataset.copy); toast("Copié."); }
    if (t.dataset.oauth) {
      const f = t.closest("form"), v = Object.fromEntries(new FormData(f));
      try { await saveCfg({ raccordements: { [t.dataset.oauth]: v } }); const r = await api("/api/admin/oauth/" + t.dataset.oauth + "/demarrer", { method: "POST" }); location.href = r.url; }
      catch (x) { $(".msg", f).innerHTML = '<p class="note bad">' + esc(x.message) + "</p>"; }
    }
    if (t.dataset.unoauth) { if (!confirmInline(t)) return; await api("/api/admin/oauth/" + t.dataset.unoauth + "/deconnecter", { method: "POST" }).catch(x => toast(x.message)); viewAdmin("admin/raccordements"); }
  };
}
function adminSociete(el, cfg){
  const s = cfg.societe;
  el.innerHTML = '<form class="card" id="soc"><p class="muted small">Ces informations servent à vérifier que les factures sont bien adressées à la société (une facture adressée à une autre entreprise part dans « À vérifier »).</p><div class="grid2">' +
    '<div><label>Nom de la société</label><input name="nom" value="' + esc(s.nom) + '" required></div><div><label>SIREN</label><input name="siren" value="' + esc(s.siren) + '"></div>' +
    '<div><label>N° de TVA intracommunautaire</label><input name="tva" value="' + esc(s.tva) + '"></div><div><label>Autres noms utilisés sur les factures (séparés par des virgules)</label><input name="alias" value="' + esc((s.alias || []).join(", ")) + '" placeholder="nom commercial, ancienne raison sociale…"></div>' +
    '<div><label>IBAN de la société (fichier de virements SEPA)</label><input name="iban" value="' + esc(s.iban || "") + '"></div><div><label>Adresse</label><input name="adresse" value="' + esc(s.adresse) + '"></div></div>' +
    '<div class="actions"><button class="primary">Enregistrer</button></div><div id="smsg"></div></form>';
  $("#soc").onsubmit = async e => { e.preventDefault(); try { await saveCfg({ societe: Object.fromEntries(new FormData(e.target)) }, $("#smsg")); $("#societe").textContent = ME.societe; } catch (x) {} };
}
function adminReglages(el, cfg){
  const g = cfg.reglages;
  el.innerHTML = '<form class="card" id="rg"><div class="grid2">' +
    '<div><label>Dossier racine dans le stockage</label><input name="racine" value="' + esc(g.racine) + '" placeholder="Comptabilité/Factures"></div>' +
    '<div><label>Heure du traitement automatique (Paris)</label><input name="heure" type="time" value="' + esc(g.heure) + '"></div>' +
    '<div><label>Mails : jours à regarder par défaut</label><input name="joursMail" type="number" min="1" max="365" value="' + esc(g.joursMail) + '"></div>' +
    '<div><label>Délai avant « Non payée » (jours après la facture ou l\'échéance)</label><input name="delaiPaiement" type="number" min="0" max="120" value="' + esc(g.delaiPaiement) + '"></div></div>' +
    '<label class="check"><input type="checkbox" name="auto"' + (g.auto ? " checked" : "") + '>Traitement automatique chaque jour</label>' +
    '<label class="check"><input type="checkbox" name="preparerVirements"' + (g.preparerVirements ? " checked" : "") + '>Préparer une demande de virement Qonto pour chaque facture fournisseur non payée (à valider dans Qonto)</label>' +
    '<div><label>Double authentification</label><select name="deuxEtapes">' + [["aucun", "Au choix de chacun"], ["admins", "Obligatoire pour les administrateurs"], ["tous", "Obligatoire pour tous"]].map(([k, l]) => '<option value="' + k + '"' + (g.deuxEtapes === k ? " selected" : "") + ">" + l + "</option>").join("") + "</select></div>" +
    '<h3 style="margin-top:16px">Comptes comptables (export des écritures)</h3><div class="grid2"><div><label>Journal</label><input name="journal" value="' + esc(g.comptes.journal) + '"></div><div><label>Fournisseurs</label><input name="fournisseur" value="' + esc(g.comptes.fournisseur) + '"></div><div><label>TVA déductible</label><input name="tvaC" value="' + esc(g.comptes.tva) + '"></div></div>' +
    '<h3 style="margin-top:16px">Catégories de dépenses</h3><p class="muted small">Une par ligne : nom ; compte de charge. La lecture automatique choisit la plus proche.</p><textarea name="cats" rows="12">' + esc(g.categories.map(c => c.nom + " ; " + c.compte).join("\n")) + "</textarea>" +
    '<div class="actions"><button class="primary">Enregistrer</button></div><div id="rmsg"></div></form>';
  $("#rg").onsubmit = async e => {
    e.preventDefault(); const v = Object.fromEntries(new FormData(e.target));
    const categories = v.cats.split("\n").map(l => l.split(";")).map(([n, c]) => ({ nom: (n || "").trim(), compte: (c || "").trim() })).filter(c => c.nom);
    try { await saveCfg({ reglages: { racine: v.racine, heure: v.heure, joursMail: v.joursMail, delaiPaiement: v.delaiPaiement, auto: !!v.auto, preparerVirements: !!v.preparerVirements, deuxEtapes: v.deuxEtapes, categories, comptes: { journal: v.journal, fournisseur: v.fournisseur, tva: v.tvaC } } }, $("#rmsg")); } catch (x) {}
  };
}

/* ---------- Démarrage ---------- */
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
route();
})();
