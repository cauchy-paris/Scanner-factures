"use strict";
/* ---------- Achats › Toutes les factures : registre en LECTURE SEULE de _Automatisation/depenses.json ----------
   Recherche, filtres (statut, catégorie, source, mois), tri et total. Rien n'est jamais écrit dans depenses.json. */
let arRows = null, arBusy = false, arAt = 0;
const arStatut = r => /justifi|joint/i.test(r.qonto || "") && /^ok\b/i.test(String(r.controle || "OK")) ? "ok"
  : /valider/i.test(r.qonto || "") ? "valider" : "verifier";
const AR_ST = { ok: ["Justifiée", "ok"], valider: ["À valider", "warn"], verifier: ["À vérifier", "err"] };
async function loadAchatsRegistre(force){
  if (arBusy || !auth.signedIn || !CFG.automationFolderId) return;
  if (!force && arRows && Date.now() - arAt < 120000) return renderAchatsRegistre();
  arBusy = true; $("arCount").textContent = "Lecture du tableau…";
  try {
    const data = await autoFile(EXPENSES_JSON);   // GET seulement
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
    const el = document.createElement("div"); el.className = "reg";
    const a = document.createElement("div");
    a.append(Object.assign(document.createElement("b"), { textContent: r.fournisseur || "?" }));
    if (r.numero) a.append(" · " + r.numero);
    const s = AR_ST[arStatut(r)]; a.append(" ", chip(s[0], s[1]));
    const mt = document.createElement("div"); mt.className = "mt"; mt.textContent = eur(r.ttc);
    const sub = document.createElement("div"); sub.className = "sub";
    sub.textContent = [r.date ? String(r.date).split("-").reverse().join("/") : "", r.categorie, r.ht !== "" && r.ht != null ? eur(r.ht) + " HT" : "", r.source, r.qonto ? "Qonto : " + r.qonto : "", r.controle && !/^ok\b/i.test(String(r.controle)) ? "Contrôle : " + r.controle : ""].filter(Boolean).join(" · ");
    if (r.justificatif) { sub.append(" "); const l = document.createElement("a"); l.href = r.justificatif; l.target = "_blank"; l.rel = "noopener"; l.textContent = "Justificatif"; sub.append(l); }
    el.append(a, mt, sub);
    if (r.motif) { const m = document.createElement("div"); m.className = "sub"; m.textContent = "Motif : " + r.motif; el.append(m); }
    box.append(el);
  }
  if (rows.length > 200) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "200 premières lignes affichées : précisez la recherche ou les filtres."; box.append(p); }
  if (!rows.length) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "Aucune facture ne correspond."; box.append(p); }
}
for (const id of ["arQ", "arSt", "arCat", "arSrc", "arMois", "arSort"]) { $(id).oninput = renderAchatsRegistre; $(id).onchange = renderAchatsRegistre; }
$("arRefresh").onclick = () => loadAchatsRegistre(true);
$("tabRegistre").addEventListener("click", () => loadAchatsRegistre(false));
if (document.body.dataset.tab === "registre") setTimeout(() => loadAchatsRegistre(true), 3000);
