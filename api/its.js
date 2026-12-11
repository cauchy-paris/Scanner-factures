// ITS (Idea to Software) côté relais : même travail que l'Assistant ITS, mais sans navigateur ni PC allumé.
// Le relais se connecte à ITS avec l'identifiant de l'utilisateur (gardé chiffré dans OneDrive, comme Gmail), lit devis et
// factures, et sur demande passe un devis en « Accepté » puis crée la facture avec le n° de BC, en envoyant exactement ce que
// la fenêtre « Créer facture » d'ITS envoie (formulaire + ordre des lignes). Aucune dépendance : Node 18+.
"use strict";
const BASE = "https://www.idea-to-software.com/votre-espace/";
const APP = "https://www.idea-to-software.com/app/";

/* ---------- Lecture HTML minimale (formulaires, tableaux) ---------- */
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", eacute: "é", egrave: "è", ecirc: "ê", agrave: "à", acirc: "â", ccedil: "ç", ocirc: "ô", ucirc: "û", ugrave: "ù", icirc: "î", iuml: "ï", euml: "ë", Eacute: "É", Egrave: "È", Agrave: "À", Ccedil: "Ç", euro: "€", deg: "°", laquo: "«", raquo: "»", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", ndash: "–", mdash: "—", oelig: "œ", OElig: "Œ", sup2: "²", times: "×" };
function decode(s){
  return String(s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e] !== undefined ? ENT[e] : m));
}
const RAW = new Set(["script", "style", "textarea", "title"]);
const VOID = new Set(["input", "br", "img", "hr", "meta", "link", "area", "base", "col", "embed", "param", "source", "track", "wbr"]);
function tokenize(html){
  const out = []; const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>/g;
  let m, last = 0;
  while ((m = re.exec(html))) {
    if (m.index > last) out.push({ t: "text", v: html.slice(last, m.index) });
    last = re.lastIndex;
    if (!m[2]) continue;
    const tag = m[2].toLowerCase();
    if (m[1]) { out.push({ t: "close", tag }); continue; }
    const attrs = {}; const ar = /([^\s=>\/]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g; let a;
    while ((a = ar.exec(m[3]))) { const k = a[1].toLowerCase(); if (!(k in attrs)) attrs[k] = decode(a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : a[5] !== undefined ? a[5] : ""); }
    out.push({ t: "open", tag, attrs });
    if (RAW.has(tag)) { const end = html.toLowerCase().indexOf("</" + tag, last); const raw = html.slice(last, end < 0 ? html.length : end); out.push({ t: "raw", v: raw }); last = end < 0 ? html.length : end; re.lastIndex = last; }
  }
  if (last < html.length) out.push({ t: "text", v: html.slice(last) });
  return out;
}
const hasClass = (t, c) => (" " + (t.attrs.class || "") + " ").replace(/\s+/g, " ").includes(" " + c + " ");
// Champs du 1er formulaire, dans l'ordre, comme jQuery(form).serializeArray()
function formFields(html){
  const tk = tokenize(html); const fields = []; let inForm = 0, sel = null;
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i];
    if (t.t === "open" && t.tag === "form") { if (inForm === 0 && fields.started) break; inForm++; fields.started = true; continue; }
    if (t.t === "close" && t.tag === "form") { inForm--; if (inForm <= 0) break; continue; }
    if (!inForm) continue;
    if (t.t === "open" && t.tag === "input") fields.push({ kind: "input", name: t.attrs.name, type: (t.attrs.type || "text").toLowerCase(), value: "value" in t.attrs ? t.attrs.value : (/^(checkbox|radio)$/i.test(t.attrs.type || "") ? "on" : ""), checked: "checked" in t.attrs, disabled: "disabled" in t.attrs, cls: t.attrs.class || "" });
    else if (t.t === "open" && t.tag === "textarea") { const raw = tk[i + 1] && tk[i + 1].t === "raw" ? tk[i + 1].v : ""; fields.push({ kind: "textarea", name: t.attrs.name, value: decode(raw.replace(/^\r?\n/, "")), disabled: "disabled" in t.attrs, cls: t.attrs.class || "" }); }
    else if (t.t === "open" && t.tag === "select") { sel = { kind: "select", name: t.attrs.name, multiple: "multiple" in t.attrs, disabled: "disabled" in t.attrs, options: [] }; fields.push(sel); }
    else if (t.t === "close" && t.tag === "select") sel = null;
    else if (t.t === "open" && t.tag === "option" && sel) { let txt = ""; for (let j = i + 1; j < tk.length && !(tk[j].t === "open" || tk[j].t === "close"); j++) txt += tk[j].v || ""; sel.options.push({ value: "value" in t.attrs ? t.attrs.value : decode(txt).replace(/\s+/g, " ").trim(), selected: "selected" in t.attrs, disabled: "disabled" in t.attrs }); }
  }
  return fields;
}
// Le navigateur normalise un datetime-local « AAAA-MM-JJ HH:MM[:SS] » en « AAAA-MM-JJTHH:MM » (secondes à 0 retirées)
function normDateTime(v){
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/.exec(String(v || "").trim());
  if (!m) return "";
  return m[1] + "T" + m[2] + (m[3] && m[3] !== "00" ? ":" + m[3] : "");
}
function serializeArray(fields){
  const out = [];
  for (const f of fields) {
    if (!f.name || f.disabled) continue;
    if (f.kind === "input") { if (/^(submit|button|image|reset|file)$/.test(f.type)) continue; if (/^(checkbox|radio)$/.test(f.type) && !f.checked) continue; out.push([f.name, f.type === "datetime-local" ? normDateTime(f.value) : f.value]); }
    else if (f.kind === "textarea") out.push([f.name, f.value]);
    else if (f.kind === "select") {
      const opts = f.options.filter(o => o.selected);
      if (f.multiple) { for (const o of opts) out.push([f.name, o.value]); }
      else { const o = opts.length ? opts[opts.length - 1] : f.options[0]; if (o) out.push([f.name, o.value]); }
    }
  }
  return out.map(([k, v]) => [k, String(v).replace(/\r?\n/g, "\r\n")]);
}
const enc = s => encodeURIComponent(s);   // comme jQuery 3 (espaces en %20)
const param = pairs => pairs.map(([k, v]) => enc(k) + "=" + enc(v)).join("&");
function setField(pairs, name, value){ let done = false; for (const p of pairs) if (p[0] === name) { p[1] = String(value); done = true; } if (!done) pairs.push([name, String(value)]); return pairs; }
// jQuery .data() : data-xxx → clé (tirets en camelCase), valeurs converties comme jQuery
function jqData(attrs){
  const o = {};
  for (const [k, v] of Object.entries(attrs).reverse()) {   // jQuery parcourt les attributs à rebours
    if (!k.startsWith("data-")) continue;
    const key = k.slice(5).replace(/-([a-z])/g, (m, c) => c.toUpperCase());
    let val = v;
    if (v === "true") val = true; else if (v === "false") val = false; else if (v === "null") val = null;
    else if (v === +v + "") val = +v;
    else if (/^(?:\{[\w\W]*\}|\[[\w\W]*\])$/.test(v)) { try { val = JSON.parse(v); } catch(e) {} }
    o[key] = val;
  }
  return o;
}
// Lignes de la facture (collectTableDataFacture d'ITS) : tbody des tableaux .facture_rows
function orderRows(html){
  const tk = tokenize(html); const rows = []; let tableDepth = 0, inRowsTable = 0, inTbody = false, row = null, stack = [];
  for (let i = 0; i < tk.length; i++) {
    const t = tk[i];
    if (t.t === "open" && t.tag === "table") { stack.push(hasClass(t, "facture_rows")); if (hasClass(t, "facture_rows")) inRowsTable++; tableDepth++; continue; }
    if (t.t === "close" && t.tag === "table") { if (stack.pop()) inRowsTable--; tableDepth--; continue; }
    if (!inRowsTable || !stack[stack.length - 1]) continue;
    if (t.t === "open" && t.tag === "tbody") { inTbody = true; continue; }
    if (t.t === "close" && t.tag === "tbody") { inTbody = false; continue; }
    if (!inTbody) continue;
    if (t.t === "open" && t.tag === "tr") { row = { _: {} }; rows.push(row); continue; }
    if (!row) continue;
    if (t.t === "open" && t.tag === "input") for (const c of ["title_row", "qte", "pvht", "remise", "tva", "calc_ht", "calc_tva", "calc_ttc"]) if (hasClass(t, c) && !(c in row._)) row._[c] = "value" in t.attrs ? t.attrs.value : "";
    if (t.t === "open" && t.tag === "textarea" && hasClass(t, "designation") && !("designation" in row._)) row._.designation = decode(((tk[i + 1] && tk[i + 1].t === "raw") ? tk[i + 1].v : "").replace(/^\r?\n/, "")).replace(/\r?\n/g, "\n");
    if (t.t === "open" && hasClass(t, "btn-group") && !row.article) row.article = jqData(t.attrs);
  }
  return rows.map(r => { const o = {}; for (const k of ["title_row", "designation", "qte", "pvht", "remise", "tva", "calc_ht", "calc_tva", "calc_ttc"]) if (k in r._) o[k] = r._[k]; if (r.article) o.article = r.article; return o; });
}
// Recalcul fait par la fenêtre ITS à l'ouverture (calc_sous_totaux sur chaque ligne, puis calc_totaux)
const r2 = x => Math.round((x + Number.EPSILON) * 100) / 100;
const pf = v => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
function recalc(pairs, rows){
  const calc = rows.filter(r => "calc_ht" in r);
  for (const r of calc) {
    const qte = pf(r.qte), pvht = pf(r.pvht), remise = pf(r.remise), tva = pf(r.tva);
    const ht = r2((qte * pvht) - ((qte * pvht) * remise / 100)), tv = r2(ht * tva / 100), ttc = r2(ht + tv);
    r.calc_ht = String(ht); r.calc_tva = String(tv); r.calc_ttc = String(ttc);
  }
  for (const k of ["calc_ht", "calc_tva", "calc_ttc"]) { let i = 0; for (const p of pairs) if (p[0] === "facture_detail[" + k + "][]") { if (i < calc.length) p[1] = calc[i][k]; i++; } if (i !== calc.length) throw new Error("ITS : lignes de facture inattendues (" + i + " / " + calc.length + ")"); }
  const sum = k => r2(calc.reduce((s, r) => s + (r[k] !== "" ? parseFloat(r[k]) : 0), 0));
  const tht = sum("calc_ht"), ttva = sum("calc_tva"), tttc = sum("calc_ttc");
  const get = n => (pairs.find(p => p[0] === n) || [])[1];
  const ret = pf(get("retenue_garantie") || 0);
  const retM = r2(tttc * (ret / 100));
  let reste = r2(tttc - retM);
  reste -= pairs.filter(p => p[0] === "deduction_montant[]" && p[1] !== "").reduce((s, p) => s + parseFloat(p[1]), 0);
  reste = r2(reste);
  for (const [n, v] of [["total_ht", tht], ["total_tva", ttva], ["total_ttc", tttc], ["retenue_garantie_montant", retM], ["montant_a_regle", reste]]) for (const p of pairs) if (p[0] === n) p[1] = String(v);
  return { ht: tht, tva: ttva, ttc: tttc };
}
const txt = h => decode(String(h == null ? "" : h).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const num = v => { const n = parseFloat(String(v || "").replace(/[\s\u00a0€]/g, "").replace(",", ".")); return isFinite(n) ? n : null; };
const frDate = s => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s || ""); return m ? m[3] + "-" + m[2] + "-" + m[1] : ""; };
const attrOf = (h, cls, attr) => { const m = new RegExp("<[^>]*class=\"[^\"]*\\b" + cls + "\\b[^\"]*\"[^>]*\\b" + attr + "=\"([^\"]*)\"", "i").exec(h || "") || new RegExp("<[^>]*\\b" + attr + "=\"([^\"]*)\"[^>]*class=\"[^\"]*\\b" + cls + "\\b", "i").exec(h || ""); return m ? decode(m[1]) : ""; };
const hrefWith = (h, part) => { const m = new RegExp("href=\"([^\"]*" + part + "[^\"]*)\"", "i").exec(h || ""); return m ? decode(m[1]) : ""; };

/* ---------- Session ITS (cookies en mémoire, reconnexion automatique) ---------- */
class Its {
  constructor(email, mdp, opts = {}){ this.email = email; this.mdp = mdp; this.jar = {}; this.fetch = opts.fetch || fetch; this.logged = false; }
  cookieHeader(){ return Object.entries(this.jar).map(([k, v]) => k + "=" + v).join("; "); }
  keep(r){ const list = typeof r.headers.getSetCookie === "function" ? r.headers.getSetCookie() : [r.headers.get("set-cookie")].filter(Boolean); for (const c of list) { const m = /^([^=;\s]+)=([^;]*)/.exec(c); if (m) { if (/;\s*expires=Thu, 01 Jan 1970/i.test(c) || m[2] === "deleted") delete this.jar[m[1]]; else this.jar[m[1]] = m[2]; } } }
  async req(url, { method = "GET", body, xhr = true, follow = true } = {}){
    for (let hop = 0; hop < 6; hop++) {
      const r = await this.fetch(url, { method, redirect: "manual", body, headers: Object.assign({ Cookie: this.cookieHeader(), "User-Agent": "Mozilla/5.0 (Scanner factures)", Accept: "*/*", Referer: BASE }, body ? { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" } : {}, xhr ? { "X-Requested-With": "XMLHttpRequest" } : {}) });
      this.keep(r);
      if (follow && r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location"), url).href; method = "GET"; body = undefined; continue; }
      return { status: r.status, url, text: await r.text() };
    }
    throw new Error("ITS : trop de redirections.");
  }
  async login(){
    this.jar = {};
    await this.req(APP, { xhr: false });
    const r = await this.req(BASE + "_func/session/task/login_3.php", { method: "POST", body: param([["email", this.email], ["mdp", this.mdp]]) });
    let j; try { j = JSON.parse(r.text); } catch(e) { throw new Error("ITS : réponse de connexion illisible (HTTP " + r.status + ")."); }
    if (!(j.error === 0 || j.error === false)) throw new Error("ITS refuse la connexion : " + (txt(j.message) || "identifiant ou mot de passe incorrect"));
    if (j.connect != 1) {
      const ch = Array.isArray(j.choices) ? j.choices : [];
      const c = ch.find(x => /cauchy/i.test(String(x.account_denomination || x.name || ""))) || ch[0];
      if (!c) throw new Error("ITS : aucun compte proposé après connexion.");
      const s = await this.req(BASE + "_func/session/task/login_to_selection.php", { method: "POST", body: param([["user_id", c.user_id], ["account_type", c.account_type], ["account_id", c.account_id], ["email", this.email], ["mdp", this.mdp]]) });
      let k; try { k = JSON.parse(s.text); } catch(e) { k = {}; }
      if (k.connect != 1) throw new Error("ITS : choix du compte refusé (" + (txt(k.message) || "?") + ").");
    }
    this.logged = true;
  }
  // GET d'une liste JSON ; reconnexion si la session a expiré
  async json(path){
    for (let i = 0; i < 2; i++) {
      if (!this.logged) await this.login();
      const r = await this.req(BASE + path);
      try { return JSON.parse(r.text); } catch(e) { this.logged = false; }
    }
    throw new Error("ITS ne renvoie pas la liste attendue (connexion refusée ?).");
  }
  async post(path, pairs){ if (!this.logged) await this.login(); return (await this.req(BASE + path, { method: "POST", body: typeof pairs === "string" ? pairs : param(pairs) })).text; }
  async factures(){
    const y = new Date().getFullYear(), out = [];
    for (const yy of [y, y - 1]) {
      for (const r of (await this.json("_func/facture/task/liste.php?year=" + yy)).data || []) {
        const numero = (txt(r[2]).match(/F-\d{4}-\d+/) || [])[0]; if (!numero) continue;
        const a = r[r.length - 1];
        out.push({ numero, date: frDate(txt(r[3])), bc: txt(r[5]).replace(/\s+/g, ""), objet: txt(r[6]), ht: num(txt(r[11])), tva: num(txt(r[12])), ttc: num(txt(r[13])), pdf: hrefWith(a, "facture_pdf"), id: attrOf(a, "btn_view", "data") });
      }
      if (out.length) break;
    }
    return out;
  }
  async devis(){
    const y = new Date().getFullYear(), out = [];
    for (const yy of [y, y - 1]) for (const r of (await this.json("_func/devis/task/liste.php?year=" + yy)).data || []) {
      const ref = (txt(r[0]).match(/D-\d{4}-\d+/) || [])[0]; if (!ref) continue;
      out.push({ ref, id: attrOf(r[12], "btn_view", "data"), date: frDate(txt(r[1])), etat: txt(r[3]), objet: txt(r[4]), ht: num(txt(r[8])), tva: num(txt(r[9])), ttc: num(txt(r[10])), pdf: hrefWith(r[12], "devis_pdf") });
    }
    return out;
  }
  async interventions(){
    if (this._inter && Date.now() - this._inter.at < 300000) return this._inter.list;
    const y = new Date().getFullYear(), out = [];
    for (const yy of [y, y - 1]) for (const r of (await this.json("_func/inter/task/liste.php?year=" + yy)).data || []) {
      const ref = (txt(r[0]).match(/I-\d{4}-\d+/) || [])[0]; if (!ref) continue;
      out.push({ ref, id: attrOf(r[r.length - 1], "btn_view_inter", "data") });
    }
    this._inter = { at: Date.now(), list: out };
    return out;
  }
  // Rapport d'intervention : la fiche détail donne le lien signé _pdf/rapport_v2.php?doc_token=…
  async interPdfUrl(id){
    const html = await this.post("_func/inter/view/detail.php", [["id", id]]);
    const m = /https?:\/\/[^"'\s<>]*_pdf\/rapport_v2\.php\?[^"'\s<>]*/.exec(html);
    if (!m) throw new Error("rapport d'intervention introuvable dans la fiche ITS");
    return decode(m[0]);
  }
  async pdf(url){
    if (!url) throw new Error("lien PDF absent dans ITS");
    if (!this.logged) await this.login();
    const r = await this.fetch(new URL(url, BASE).href, { headers: { Cookie: this.cookieHeader(), "User-Agent": "Mozilla/5.0 (Scanner factures)" } });
    const b = Buffer.from(await r.arrayBuffer());
    if (!r.ok || b.slice(0, 4).toString() !== "%PDF") throw new Error("PDF illisible depuis ITS (HTTP " + r.status + ")");
    return b;
  }
  // Formulaire « Changer l'état » → état 6 (Accepté)
  async accepterPairs(devisId){
    const html = await this.post("_func/devis/view/etat_change.php", [["devis_id", devisId]]);
    const pairs = serializeArray(formFields(html));
    const id = (pairs.find(p => p[0] === "devis_id") || [])[1];
    if (String(id) !== String(devisId) || !pairs.some(p => p[0] === "etat")) throw new Error("formulaire « Changer l'état » d'ITS inattendu pour le devis " + devisId);
    return setField(pairs, "etat", "6");
  }
  async accepter(devisId){
    const r = JSON.parse(await this.post("_func/devis/task/etat_change.php", await this.accepterPairs(devisId)));
    if (!(r.error === 0 || r.error === false)) throw new Error("ITS refuse de passer le devis en Accepté : " + txt(r.message || ""));
  }
  // Corps exact du bouton « Enregistrer » de la fenêtre « Créer facture » (formulaire + ordre des lignes)
  async factureBody(devisId, bc){
    const html = await this.post("_func/facture/view/create.php", [["devis_id", devisId], ["is_acompte", "0"], ["is_solde", "0"], ["nb", "0"]]);
    const pairs = serializeArray(formFields(html));
    if (String((pairs.find(p => p[0] === "devis_id") || [])[1]) !== String(devisId)) throw new Error("fenêtre « Créer facture » d'ITS inattendue pour le devis " + devisId);
    if (!pairs.some(p => p[0] === "bon_commande")) throw new Error("champ « Bon de commande » absent de la fenêtre ITS");
    setField(pairs, "bon_commande", bc);
    const rows = orderRows(html), totaux = recalc(pairs, rows);
    return { body: param(pairs) + "&" + param([["order", JSON.stringify(rows)]]), pairs, html, totaux };
  }
  async creerFacture(devisId, bc){
    const { body } = await this.factureBody(devisId, bc);
    const t = await this.post("_func/facture/task/create.php", body);
    let j; try { j = JSON.parse(t); } catch(e) { throw new Error("ITS : réponse illisible à la création de la facture."); }
    if (!(j.error === 0 || j.error === false)) throw new Error("ITS n'a pas créé la facture : " + txt(j.message || "").slice(0, 200));
    return j;
  }
}

/* ---------- Opérations exposées au relais ---------- */
async function analyse(s){
  const [f, d] = await Promise.all([s.factures(), s.devis()]);
  const facturesParBC = {}; for (const x of f) if (x.bc) (facturesParBC[x.bc] = facturesParBC[x.bc] || []).push({ numero: x.numero, date: x.date, ttc: x.ttc });
  const devis = {}; for (const x of d) devis[x.ref] = { ref: x.ref, id: x.id, etat: x.etat, objet: x.objet, ht: x.ht, tva: x.tva, ttc: x.ttc, date: x.date };
  return { facturesParBC, devis, nbFactures: f.length, nbDevis: d.length };
}
// Crée (ou retrouve) la facture du BC et renvoie ses montants et PDF (facture + devis) en base64
async function facturer(s, bc, devisRef, { verifier } = {}){
  bc = String(bc || "").replace(/\s+/g, ""); devisRef = String(devisRef || "");
  if (!/^\d{6,12}$/.test(bc) || !/^D-\d{4}-\d+$/.test(devisRef)) throw Object.assign(new Error("BC ou devis invalide."), { status: 400 });
  const etapes = [];
  let fac = (await s.factures()).find(x => x.bc === bc); const deja = !!fac;
  const devis = (await s.devis()).find(x => x.ref === devisRef);
  if (!devis || !devis.id) throw new Error("devis " + devisRef + " introuvable dans ITS");
  if (!fac) {
    if (/factur/i.test(devis.etat)) throw new Error("le devis " + devisRef + " est déjà « Facturé » mais aucune facture ne porte le BC " + bc + " : à vérifier dans ITS (rien n'a été créé)");
    if (verifier) {   // contrôle à blanc : lit les formulaires sans rien enregistrer
      const a = /accept/i.test(devis.etat) ? null : await s.accepterPairs(devis.id);
      const fb = await s.factureBody(devis.id, bc);
      return { ok: true, verifier: true, bc, devisRef, devisId: devis.id, etat: devis.etat, accepter: a && param(a), champs: fb.pairs.length, lignes: orderRows(fb.html).length, bonCommande: (fb.pairs.find(p => p[0] === "bon_commande") || [])[1], totalTtc: (fb.pairs.find(p => p[0] === "total_ttc") || [])[1] };
    }
    if (!/accept/i.test(devis.etat)) { await s.accepter(devis.id); etapes.push("devis " + devisRef + " passé en Accepté"); }
    await s.creerFacture(devis.id, bc); etapes.push("facture créée dans ITS");
    for (let i = 0; i < 6 && !fac; i++) { await new Promise(r => setTimeout(r, 1500)); fac = (await s.factures()).find(x => x.bc === bc); }
    if (!fac) throw new Error("facture créée mais introuvable dans la liste ITS : vérifier dans ITS avant de relancer");
  } else etapes.push("déjà facturé dans ITS : " + fac.numero);
  const facturePdf = (await s.pdf(fac.pdf)).toString("base64");
  let devisPdf = null; try { devisPdf = (await s.pdf(devis.pdf)).toString("base64"); } catch(e) { etapes.push("PDF du devis non récupéré"); }
  return { ok: true, bc, deja, numero: fac.numero, date: fac.date, ht: fac.ht, tva: fac.tva, ttc: fac.ttc, objet: devis.objet, devisRef, facturePdf, devisPdf, etapes };
}

// Pièce à contrôler (aperçu) : facture F-…, devis D-… ou rapport d'intervention I-… (déduit du devis si besoin)
async function piece(s, kind, { facture, devis, intervention } = {}){
  let url = "", nom = "";
  if (kind === "facture") {
    const f = (await s.factures()).find(x => x.numero === facture); if (!f) throw new Error("facture " + facture + " introuvable dans ITS");
    url = f.pdf; nom = f.numero;
  } else if (kind === "devis") {
    const d = (await s.devis()).find(x => x.ref === devis); if (!d) throw new Error("devis " + devis + " introuvable dans ITS");
    url = d.pdf; nom = d.ref;
  } else if (kind === "intervention") {
    let ref = /^I-\d{4}-\d+$/.test(intervention || "") ? intervention : "";
    if (!ref && devis) { const d = (await s.devis()).find(x => x.ref === devis); ref = d && (String(d.objet).match(/I-\d{4}-\d+/) || [])[0] || ""; }
    if (!ref) throw new Error("aucune intervention (I-…) citée dans le devis " + (devis || ""));
    const i = (await s.interventions()).find(x => x.ref === ref); if (!i || !i.id) throw new Error("intervention " + ref + " introuvable dans ITS");
    url = await s.interPdfUrl(i.id); nom = ref;
  } else throw Object.assign(new Error("pièce inconnue"), { status: 400 });
  return { nom, base64: (await s.pdf(url)).toString("base64") };
}

const sessions = new Map();
function session(email, mdp){ const k = email + "\n" + mdp; if (!sessions.has(k)) sessions.set(k, new Its(email, mdp)); return sessions.get(k); }

module.exports = { Its, session, analyse, facturer, piece, formFields, serializeArray, orderRows, recalc, param, tokenize, jqData };
