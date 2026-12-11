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
    box.append(regItem("a:" + [r.fournisseur, r.numero, r.date, r.ttc].join("|"), head, eur(r.ttc), body));
  }
  if (rows.length > 200) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "200 premières lignes affichées : précisez la recherche ou les filtres."; box.append(p); }
  if (!rows.length) { const p = document.createElement("div"); p.className = "hint"; p.textContent = "Aucune facture ne correspond."; box.append(p); }
}
for (const id of ["arQ", "arSt", "arCat", "arSrc", "arMois", "arSort"]) { if (id.endsWith("Q")) $(id).oninput = renderAchatsRegistre; else $(id).onchange = renderAchatsRegistre; }   // pas de « change » sur la recherche : il redessinerait la liste au moment du clic
$("arRefresh").onclick = () => loadAchatsRegistre(true);
$("tabRegistre").addEventListener("click", () => loadAchatsRegistre(false));
if (document.body.dataset.tab === "registre") setTimeout(() => loadAchatsRegistre(true), 3000);
