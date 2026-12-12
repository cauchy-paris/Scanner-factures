"use strict";
/* ---------- Achats › Toutes les factures : registre en LECTURE SEULE de _Automatisation/depenses.json ----------
   Recherche, filtres (statut, catégorie, source, mois), tri et total. Rien n'est jamais écrit dans depenses.json. */
let arRows = null, arBusy = false, arAt = 0;
const arStatutBrut = r => /justifi|joint/i.test(r.qonto || "") && /^ok\b/i.test(String(r.controle || "OK")) ? "ok"
  : /valider/i.test(r.qonto || "") ? "valider" : "verifier";
// Une décision de Farid prise dans l'appli et pas encore appliquée par la routine : la ligne n'est plus « à faire »
const arStatut = r => { const b = arStatutBrut(r); return b !== "ok" && arDecision(r) ? "decide" : b; };
const AR_ST = { ok: ["Justifiée", "ok"], valider: ["À valider", "warn"], verifier: ["À vérifier", "err"], decide: ["Décidée, appliquée au prochain passage", "busy"] };

/* ---------- Décisions sur les factures à valider / à vérifier ----------
   L'appli n'écrit JAMAIS depenses.json : elle note la décision dans _Automatisation/decisions_achats.json
   (relu et fusionné avant chaque écriture) et la routine l'applique à son prochain passage (PROCEDURE §5 quinquies).
   Joindre à un paiement Qonto passe par la file existante qonto_a_joindre.json (§5 bis), envoyée tout de suite. */
const DECISIONS = "decisions_achats.json";
let arDecisions = null;
const arKey = r => [r.nom_fichier, r.fournisseur, r.numero, r.date, r.ttc].join("|");
function arDecision(r){ const d = arDecisions && arDecisions[arKey(r)]; return d && !d.appliquee ? d : null; }
async function loadDecisions(){ const j = await autoFile(DECISIONS); arDecisions = (j && j.decisions) || {}; return arDecisions; }
async function saveDecision(r, patch){
  const cur = (await autoFile(DECISIONS)) || { version: 1, decisions: {} };
  cur.decisions = cur.decisions || {};
  const k = arKey(r);
  if (patch === null) delete cur.decisions[k];
  else cur.decisions[k] = Object.assign({ fournisseur: r.fournisseur || "", numero: r.numero || "", date: r.date || "", ttc: r.ttc, nom_fichier: r.nom_fichier || "", justificatif: r.justificatif || "", motif_avant: r.motif || "" }, patch, { decide_le: new Date().toISOString(), appliquee: false });
  await saveAutoFile(DECISIONS, cur);
  arDecisions = cur.decisions;
}
const DEC_LIB = { valider: "Validée sans paiement Qonto", ecarter: "Écartée (pas une facture)", corriger: "Corrigée", joint: "Jointe au paiement Qonto" };
// Fichier OneDrive de la facture (lien du tableau, sinon recherche par nom)
async function arItem(r){
  if (r.justificatif) {
    try { const enc = btoa(unescape(encodeURIComponent(r.justificatif))).replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-"); return await graph("/shares/u!" + enc + "/driveItem?$select=id,name,parentReference"); } catch(e) {}
  }
  if (r.nom_fichier) {
    const q = String(r.nom_fichier).replace(/'/g, "''");
    const j = await graph("/me/drive/root/search(q='" + encodeURIComponent(q) + "')?$select=id,name,file,parentReference&$top=25");
    const f = (j.value || []).find(x => x.file && x.name === r.nom_fichier) || (j.value || []).find(x => x.file && x.name.toLowerCase() === String(r.nom_fichier).toLowerCase());
    if (f) return f;
  }
  throw new Error("fichier de la facture introuvable dans OneDrive");
}
const isoJ = (d, n) => { const x = new Date(String(d || "").slice(0, 10) + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function candidatsQonto(r, large){
  const ttc = +r.ttc || 0, side = ttc < 0 ? "credit" : "debit";
  const d0 = /^\d{4}-\d{2}-\d{2}/.test(r.date || "") ? r.date : new Date().toISOString().slice(0, 10);
  const j = await (await relay("/qonto/operations?side=" + side + "&from=" + isoJ(d0, large ? -45 : -10) + "&to=" + isoJ(d0, large ? 60 : 30), await getToken())).json();
  const four = String(r.fournisseur || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6);
  return (j.operations || []).map(o => Object.assign(o, { ecart: Math.abs(Math.abs(o.montant) - Math.abs(ttc)), jours: Math.abs((Date.parse(o.date) - Date.parse(d0 + "T12:00:00Z")) / 864e5),
    nomOk: !!four && String(o.libelle + " " + o.contrepartie).toLowerCase().replace(/[^a-z0-9]/g, "").includes(four) }))
    .sort((a, b) => (a.ecart > 0.009) - (b.ecart > 0.009) || b.nomOk - a.nomOk || a.ecart - b.ecart || a.jours - b.jours).slice(0, large ? 25 : 8);
}
function arActions(r, box){
  const wrap = document.createElement("div"); wrap.className = "dec";
  const d = arDecision(r);
  if (d) {
    const p = document.createElement("div"); p.className = "motif";
    p.textContent = "Votre décision (" + new Date(d.decide_le).toLocaleDateString("fr-FR") + ") : " + (DEC_LIB[d.action] || d.action) + (d.raison ? " · " + d.raison : "") + (d.libelle ? " · " + d.libelle : "") + ". La routine l'appliquera au prochain passage (7 h 38 ou « Tout traiter »)." + (d.resultat ? " Dernier passage : " + d.resultat : "");
    const row = document.createElement("div"); row.className = "row";
    if (d.action !== "joint") row.append(mkBtn("Annuler ma décision", async ev => { ev.target.disabled = true; try { await saveDecision(r, null); renderAchatsRegistre(); } catch(x) { alert("Annulation impossible : " + (x.message || x)); ev.target.disabled = false; } }));
    wrap.append(p, row); return wrap;
  }
  const lab = document.createElement("div"); lab.className = "label"; lab.textContent = "Que faire de cette facture ?";
  const row = document.createElement("div"); row.className = "row";
  const panel = document.createElement("div"); panel.className = "decp";
  const show = el => { panel.textContent = ""; if (el) panel.append(el); };
  const done = async (patch, btn) => { if (btn) btn.disabled = true; try { await saveDecision(r, patch); renderAchatsRegistre(); if (typeof accueilLoad === "function") accueilLoad(true); } catch(x) { alert("Enregistrement impossible : " + (x.message || x)); if (btn) btn.disabled = false; } };

  row.append(mkBtn("Joindre à un paiement Qonto", async () => {
    const f = document.createElement("div"); f.className = "hint"; f.textContent = "Recherche des opérations Qonto proches (montant et date)…"; show(f);
    const liste = async large => {
      const cands = await candidatsQonto(r, large);
      const out = document.createElement("div"); out.className = "cands";
      if (!cands.length) { const h = document.createElement("div"); h.className = "hint"; h.textContent = "Aucune opération Qonto trouvée sur la période."; out.append(h); }
      for (const o of cands) {
        const it = document.createElement("div"); it.className = "cand";
        const t = document.createElement("span"); t.textContent = (o.contrepartie || o.libelle) + " · " + new Date(o.date).toLocaleDateString("fr-FR") + " · " + eur(o.montant);
        it.append(t, " ");
        if (o.ecart < 0.01) it.append(chip("même montant", "ok"), " ");
        if (o.justificatifs) it.append(chip("déjà " + o.justificatifs + " justificatif" + (o.justificatifs > 1 ? "s" : ""), "warn"), " ");
        it.append(mkBtn("Joindre", async ev => {
          if (!confirm("Joindre « " + (r.nom_fichier || r.fournisseur) + " » à " + (o.contrepartie || o.libelle) + " " + eur(o.montant) + " du " + new Date(o.date).toLocaleDateString("fr-FR") + " ?" + (o.justificatifs ? "\n\nAttention : cette opération a déjà un justificatif ; Qonto n'en ajoutera pas un second." : ""))) return;
          ev.target.disabled = true; ev.target.textContent = "Envoi…";
          try {
            const item = await arItem(r);
            const q = (await autoFile(QUEUE)) || { a_joindre: [] }; q.a_joindre = q.a_joindre || [];
            if (!q.a_joindre.some(x => x.transaction_id === o.id && x.item_id === item.id))
              q.a_joindre.push({ transaction_id: o.id, item_id: item.id, fichier: item.name, libelle: (o.contrepartie || o.libelle) + " " + eur(o.montant) + " du " + String(o.date).slice(0, 10), statut: "en attente", source: "appli (choix de Farid)", ajoute_le: new Date().toISOString() });
            await saveAutoFile(QUEUE, q);
            const res = await processQontoQueue(await getToken());
            await saveDecision(r, { action: "joint", transaction_id: o.id, libelle: (o.contrepartie || o.libelle) + " " + eur(o.montant) + " du " + new Date(o.date).toLocaleDateString("fr-FR"), item_id: item.id });
            if (res && res.errors && res.errors.length) alert("Décision notée, mais l'envoi à Qonto a échoué (nouvel essai à la prochaine ouverture) :\n" + res.errors.join("\n"));
            renderAchatsRegistre(); if (typeof accueilLoad === "function") accueilLoad(true);
          } catch(x) { alert("Rattachement impossible : " + (x.message || x)); ev.target.disabled = false; ev.target.textContent = "Joindre"; }
        }));
        out.append(it);
      }
      if (!large) { const more = mkBtn("Élargir la recherche (±2 mois, montants différents)", async ev => { ev.target.disabled = true; try { show(await liste(true)); } catch(x) { alert(x.message || x); ev.target.disabled = false; } }); out.append(more); }
      return out;
    };
    try { show(await liste(false)); } catch(x) { f.textContent = "Lecture de Qonto impossible : " + (x.message || x); }
  }));

  row.append(mkBtn("Valider sans paiement Qonto", () => {
    const f = document.createElement("div"); f.className = "decf";
    const sel = document.createElement("select"); sel.setAttribute("aria-label", "Raison");
    for (const t of ["Payée en espèces", "Payée avec une autre carte ou un autre compte", "Avoir déduit d'une autre facture", "Remboursement non attendu sur Qonto", "Facture correcte, je la valide"]) sel.append(new Option(t, t));
    const note = document.createElement("input"); note.type = "text"; note.placeholder = "Précision (facultatif)";
    const ok = mkBtn("Confirmer", ev => done({ action: "valider", raison: sel.value + (note.value.trim() ? " : " + note.value.trim() : "") }, ev.target)); ok.classList.add("primary");
    f.append(sel, note, ok); show(f);
  }));

  row.append(mkBtn("Corriger la lecture", () => {
    const f = document.createElement("div"); f.className = "decf";
    const fld = (ph, v, type) => { const i = document.createElement("input"); i.type = type || "text"; i.placeholder = ph; i.title = ph; i.setAttribute("aria-label", ph); if (v != null && v !== "") i.value = v; f.append(i); return i; };
    const fo = fld("Fournisseur", r.fournisseur), da = fld("Date", String(r.date || "").slice(0, 10), "date"), tt = fld("TTC", r.ttc), ht = fld("HT", r.ht), nu = fld("N° de facture", r.numero);
    const ok = mkBtn("Enregistrer", ev => {
      const num = x => x.value.trim() === "" ? undefined : +x.value.replace(",", ".");
      const c = { fournisseur: fo.value.trim().toUpperCase(), date: da.value, ttc: num(tt), ht: num(ht), numero: nu.value.trim() };
      const diff = {}; for (const [k, v] of Object.entries(c)) if (v !== undefined && v !== "" && String(v) !== String(r[k] == null ? "" : r[k])) diff[k] = v;
      if (!Object.keys(diff).length) { alert("Aucune modification."); return; }
      if ([diff.ttc, diff.ht].some(v => v !== undefined && !isFinite(v))) { alert("Montant invalide."); return; }
      done({ action: "corriger", corrections: diff, raison: Object.entries(diff).map(([k, v]) => ({ fournisseur: "fournisseur", date: "date", ttc: "TTC", ht: "HT", numero: "n°" }[k] || k) + " → " + (k === "ttc" || k === "ht" ? eur(v) : k === "date" ? String(v).split("-").reverse().join("/") : v)).join(", ") }, ev.target);
    }); ok.classList.add("primary");
    const h = document.createElement("div"); h.className = "hint"; h.textContent = "La routine corrigera la ligne et le nom du fichier, puis refera le rapprochement Qonto.";
    f.append(ok, h); show(f);
  }));

  row.append(mkBtn("Ce n'est pas une facture", ev => { if (confirm("Écarter « " + (r.nom_fichier || r.fournisseur) + " » ?\n\nLa routine retirera la ligne du tableau et rangera le fichier dans _Automatisation/Mails non retenus (rien n'est supprimé).")) done({ action: "ecarter", raison: "pas une facture" }, ev.target); }));
  wrap.append(lab, row, panel);
  return wrap;
}

async function loadAchatsRegistre(force){
  if (arBusy || !auth.signedIn || !CFG.automationFolderId) return;
  if (!force && arRows && Date.now() - arAt < 120000) return renderAchatsRegistre();
  arBusy = true; $("arCount").textContent = "Lecture du tableau…";
  try {
    const [data] = await Promise.all([autoFile(EXPENSES_JSON), loadDecisions().catch(() => { arDecisions = arDecisions || {}; })]);   // GET seulement
    arRows = (Array.isArray(data) ? data : (data && (data.lignes || data.rows)) || []).filter(r => r && (r.fournisseur || r.ttc));
    arAt = Date.now();
    const fill = (id, vals) => { const sel = $(id), cur = sel.value, first = sel.options[0]; sel.textContent = ""; sel.append(first); for (const v of vals) sel.append(new Option(v, v)); sel.value = vals.includes(cur) ? cur : ""; };
    fill("arCat", [...new Set(arRows.map(r => r.categorie).filter(Boolean))].sort((a, b) => a.localeCompare(b, "fr")));
    fill("arSrc", [...new Set(arRows.map(r => r.source).filter(Boolean))].sort());
    const mois = [...new Set(arRows.map(r => String(r.date || "").slice(0, 7)).filter(m => /^\d{4}-\d{2}$/.test(m)))].sort().reverse();
    const sel = $("arMois"), cur = sel.value; sel.textContent = ""; sel.append(new Option("Toute l'année", ""));
    for (const m of mois) sel.append(new Option(new Date(m + "-15").toLocaleDateString("fr-FR", { month: "long", year: "numeric" }), m));
    sel.value = mois.includes(cur) ? cur : "";
    renderAchatsRegistre();
  } catch(e) { $("arCount").textContent = "Tableau illisible : " + (e.status ? errText(e) : (e.message || e)); }
  finally { arBusy = false; }
}
// Ouvre le justificatif : lien du tableau, sinon recherche du fichier dans OneDrive, sinon PDF joint sur Qonto (lecture seule)
async function openJustif(r, btn){
  if (r.justificatif) { window.open(r.justificatif, "_blank", "noopener"); return; }
  const w = window.open("", "_blank");
  if (w) w.document.body.textContent = "Recherche de la facture…";
  const old = btn.textContent; btn.disabled = true; btn.textContent = "…";
  try {
    if (r.nom_fichier) {
      const q = String(r.nom_fichier).replace(/'/g, "''");
      const j = await graph("/me/drive/root/search(q='" + encodeURIComponent(q) + "')?$select=name,webUrl,file&$top=25");
      const f = (j.value || []).find(x => x.file && x.name === r.nom_fichier) || (j.value || []).find(x => x.file && x.name.toLowerCase() === String(r.nom_fichier).toLowerCase());
      if (f && f.webUrl) { if (w) w.location.href = f.webUrl; else window.open(f.webUrl, "_blank"); return; }
    }
    if (r.qonto_attachment_id && API_URL) {
      const blob = await (await relay("/qonto/pdf?attachment=" + encodeURIComponent(r.qonto_attachment_id), await getToken())).blob();
      const u = URL.createObjectURL(blob); if (w) w.location.href = u; else window.open(u, "_blank"); return;
    }
    throw new Error("fichier « " + (r.nom_fichier || "?") + " » introuvable dans OneDrive" + (r.qonto_attachment_id ? "" : " et pas de pièce Qonto liée"));
  } catch(e) { if (w) w.document.body.textContent = "Facture introuvable : " + (e.status ? errText(e) : (e.message || e)); else alert("Facture introuvable : " + (e.message || e)); }
  finally { btn.disabled = false; btn.textContent = old; }
}
function renderAchatsRegistre(){
  const box = $("arList"); if (!box || !arRows) return;
  const norm = t => String(t == null ? "" : t).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const q = norm($("arQ").value).trim(), qn = q.replace(/\s/g, "").replace(",", ".");
  const st = $("arSt").value, cat = $("arCat").value, src = $("arSrc").value, mois = $("arMois").value, sort = $("arSort").value;
  const rows = arRows.filter(r => (!st || arStatut(r) === st) && (!cat || r.categorie === cat) && (!src || r.source === src) && (!mois || String(r.date || "").startsWith(mois))
    && (!q || norm([r.fournisseur, r.numero, r.categorie, r.motif, r.nom_fichier, r.qonto, String(r.date || "").split("-").reverse().join("/")].join(" ")).includes(q)
      || (/^\d+([.]\d{1,2})?$/.test(qn) && [r.ttc, r.ht].some(v => v !== "" && v != null && isFinite(+v) && (+v).toFixed(2).startsWith(qn)))));
  const n = v => isFinite(+v) && v !== "" && v != null ? +v : 0;
  rows.sort({ "date-": (a, b) => String(b.date || "").localeCompare(String(a.date || "")), "date+": (a, b) => String(a.date || "").localeCompare(String(b.date || "")),
    "mt-": (a, b) => n(b.ttc) - n(a.ttc), "mt+": (a, b) => n(a.ttc) - n(b.ttc), four: (a, b) => String(a.fournisseur || "").localeCompare(String(b.fournisseur || ""), "fr") }[sort]);
  const ht = rows.reduce((s, r) => s + n(r.ht), 0), ttc = rows.reduce((s, r) => s + n(r.ttc), 0);
  $("arCount").textContent = rows.length + " facture" + (rows.length > 1 ? "s" : "") + " · " + eur(ht) + " HT · " + eur(ttc) + " TTC" + (arAt ? " · lu à " + new Date(arAt).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "");
  box.textContent = "";
  for (const r of rows.slice(0, 200)) {
    const head = [Object.assign(document.createElement("b"), { textContent: r.fournisseur || "?" })];
    if (r.numero) head.push(" · " + r.numero);
    const st = AR_ST[arStatut(r)]; head.push(" ", chip(st[0], st[1]));
    const sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = [r.date ? String(r.date).split("-").reverse().join("/") : "", r.categorie, r.ht !== "" && r.ht != null ? eur(r.ht) + " HT" : "", r.source, r.qonto ? "Qonto : " + r.qonto : "", r.controle && !/^ok\b/i.test(String(r.controle)) ? "Contrôle : " + r.controle : ""].filter(Boolean).join(" · ");
    const body = [sub];
    if (r.motif) { const m = document.createElement("div"); m.className = "sub"; m.textContent = "Motif : " + r.motif; body.push(m); }
    const bar = document.createElement("div"); bar.className = "row pieces";
    const fb = document.createElement("button"); fb.type = "button"; fb.className = "btn ghost small piece p-fac"; fb.textContent = "Voir la facture"; fb.title = r.nom_fichier || "Ouvrir le justificatif";
    fb.onclick = () => openJustif(r, fb);
    bar.append(fb); body.push(bar);
    if (arStatutBrut(r) !== "ok") body.push(arActions(r));
    box.append(regItem("a:" + [r.fournisseur, r.numero, r.date, r.ttc].join("|"), head, eur(r.ttc), body));
  }
  if (rows.length > 200) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "200 premières lignes affichées : précisez la recherche ou les filtres."; box.append(p); }
  if (!rows.length) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "Aucune facture ne correspond."; box.append(p); }
}
for (const id of ["arQ", "arSt", "arCat", "arSrc", "arMois", "arSort"]) { if (id.endsWith("Q")) $(id).oninput = renderAchatsRegistre; else $(id).onchange = renderAchatsRegistre; }   // pas de « change » sur la recherche : il redessinerait la liste au moment du clic
$("arRefresh").onclick = () => loadAchatsRegistre(true);
$("tabRegistre").addEventListener("click", () => loadAchatsRegistre(false));
if (document.body.dataset.tab === "registre") setTimeout(() => loadAchatsRegistre(true), 3000);
