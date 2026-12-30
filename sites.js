"use strict";
/* ---------- Achats › Sites fournisseurs ----------
   Paiements Qonto (débits) sans justificatif et marqués « requis », regroupés par fournisseur, avec le lien vers la page
   des factures de chaque site. L'appli ne peut pas lire le site d'un autre (sécurité du navigateur, connexion du fournisseur) :
   on télécharge la facture sur le site, puis « Ajouter la facture » la dépose dans « À traiter » et la joint au bon paiement
   par la file existante qonto_a_joindre.json (PROCEDURE §5 bis). La routine la renomme et la range ensuite. */
const SITES = [
  { nom: "Amazon", re: /amazon/i, url: "https://www.amazon.fr/gp/css/order-history", aide: "Commande › Facture" },
  { nom: "Groupe we.io (ITS)", re: /groupe-we/i, url: "https://www.idea-to-software.com/votre-espace/abonnement_gestion.php#factures", aide: "Onglet Factures › PDF" },
  { nom: "Claude / Anthropic", re: /anthropic|claude/i, url: "https://claude.ai/settings/billing", aide: "Facturation › Factures" },
  { nom: "ChatGPT / OpenAI", re: /openai|chatgpt/i, url: "https://chatgpt.com/#settings/Billing", aide: "Historique des transactions › Télécharger la facture" },
  { nom: "Microsoft 365", re: /microsoft/i, url: "https://admin.microsoft.com/#/billoverview/invoice-list", aide: "Factures et paiements › Télécharger" },
  { nom: "Leroy Merlin", re: /leroy\s*merlin/i, url: "https://www.leroymerlin.fr/espace-client/mes-achats/historique.html", aide: "Ticket › Générer ma facture" },
  { nom: "Castorama", re: /castorama/i, url: "https://www.castorama.fr/", aide: "Se connecter › mon compte" },
  { nom: "Au Forum du Bâtiment", re: /afdb|forum du b/i, url: "https://www.afdb.fr/", aide: "Se connecter › mon compte" },
  { nom: "Kruizinga", re: /kruizinga/i, url: "https://www.kruizinga.fr/user/orders", aide: "Mes commandes" }
];
const siteOf = o => SITES.find(s => s.re.test(o.libelle + " " + o.contrepartie)) || null;
// Page des factures sur l'année en cours ; en janvier et février, l'année précédente reste affichée
const sitesFrom = (d = new Date()) => new Date(d.getTime() - 60 * 864e5).getUTCFullYear() + "-01-01";
const sitesSans = ops => ops.filter(o => o.requis && !o.perdu && !o.justificatifs && Math.abs(+o.montant || 0) > 0);
let siOps = null, siAt = 0, siBusy = false;
const siMsg = new Map();   // message affiché sous un paiement (id de l'opération)

async function loadSites(force){
  if (siBusy || !auth.signedIn || !API_URL) return;
  if (!force && siOps && Date.now() - siAt < 120000) return renderSites();
  siBusy = true; $("siRefresh").disabled = true; $("siCount").textContent = "Lecture de Qonto… (jusqu'à 1 minute si le service était en veille)";
  try {
    const j = await (await relay("/qonto/operations?side=debit&from=" + sitesFrom(), await getToken())).json();
    const ops = j.operations || [];
    if (ops.length && ops[0].requis === undefined) throw new Error("le service est en cours de mise à jour, réessayez dans quelques minutes");
    siOps = sitesSans(ops); siAt = Date.now(); renderSites();
  } catch(e) { $("siCount").textContent = "Lecture de Qonto impossible : " + (e.message || e); }
  finally { siBusy = false; $("siRefresh").disabled = false; }
}

async function siteAjouter(o, nom, file){
  const type = file.type || (/\.pdf$/i.test(file.name) ? "application/pdf" : "");
  if (!/^(application\/pdf|image\/jpeg|image\/png)$/.test(type)) throw new Error("choisissez un PDF, un JPEG ou un PNG");
  if (file.size > 15 * 1024 * 1024) throw new Error("fichier trop lourd (15 Mo au maximum)");
  const path = (CFG.defaultPath || []).map(encodeURIComponent).join("/");
  const inbox = await graph("/me/drive/root:/" + path + "?$select=id");
  const propre = s => String(s).replace(/["*:<>?\/\\|#%]/g, " ").replace(/\s+/g, " ").trim();
  const it = await uploadBlob(inbox.id, propre("Site - " + nom + " - " + file.name), file.type ? file : new Blob([file], { type }));
  const q = (await autoFile(QUEUE)) || { a_joindre: [] }; q.a_joindre = q.a_joindre || [];
  q.a_joindre.push({ transaction_id: o.id, item_id: it.id, fichier: it.name, libelle: opTxt(o), statut: "en attente", source: "appli (site fournisseur)", ajoute_le: new Date().toISOString() });
  await saveAutoFile(QUEUE, q);
  const res = await processQontoQueue(await getToken());
  const apres = ((await autoFile(QUEUE)) || {}).a_joindre || [], x = apres.find(y => y.transaction_id === o.id && y.item_id === it.id) || {};
  if (x.statut === "joint" || x.statut === "deja") return { ok: true, texte: x.statut === "joint" ? "Facture jointe sur Qonto et déposée dans « À traiter »." : "Qonto avait déjà un justificatif ; la facture est dans « À traiter »." };
  return { ok: false, texte: "Facture déposée dans « À traiter ». Envoi à Qonto pas encore fait" + (x.motif ? " (" + x.motif + ")" : res && res.errors.length ? " (" + res.errors[0] + ")" : "") + " : nouvel essai à la prochaine ouverture." };
}

function sitePaiement(o, nom){
  const el = document.createElement("div"); el.className = "cand";
  const t = document.createElement("span"); t.textContent = new Date(o.date).toLocaleDateString("fr-FR") + " · " + eur(o.montant) + (o.reference ? " · " + o.reference : "") + (nom ? "" : " · " + (o.contrepartie || o.libelle));
  const m = siMsg.get(o.id), info = document.createElement("div"); info.className = "sub"; info.setAttribute("role", "status"); info.textContent = m ? m.texte : "";
  el.append(t);
  if (!m || m.erreur) {
    const inp = document.createElement("input"); inp.type = "file"; inp.accept = "application/pdf,image/jpeg,image/png"; inp.hidden = true;
    const b = mkBtn("Ajouter la facture", () => inp.click(), false, "Ajouter la facture de " + (nom || o.contrepartie || o.libelle) + ", " + eur(o.montant));
    inp.onchange = async () => {
      const f = inp.files[0]; if (!f) return;
      b.disabled = true; b.textContent = "Envoi…"; info.textContent = "";
      try { const r = await siteAjouter(o, nom || o.contrepartie || o.libelle, f); siMsg.set(o.id, r); if (typeof refreshInbox === "function") refreshInbox(); }
      catch(e) { siMsg.set(o.id, { erreur: true, texte: "Ajout impossible : " + (e.status ? errText(e) : (e.message || e)) }); }
      renderSites();
    };
    el.append(inp, b);
  } else el.append(chip(m.ok ? "✓ Ajoutée" : "En attente", m.ok ? "ok" : "warn"));
  el.append(info); return el;
}

function renderSites(){
  const box = $("siList"); if (!box || !siOps) return;
  box.textContent = "";
  const groupes = SITES.map(s => ({ s, ops: siOps.filter(o => siteOf(o) === s) })).filter(g => g.ops.length);
  const total = L => L.reduce((n, o) => n + Math.abs(+o.montant || 0), 0);
  groupes.sort((a, b) => total(b.ops) - total(a.ops));
  const bloc = (titre, ops, site) => {
    const sec = document.createElement("section"); sec.className = "inbox";
    const top = document.createElement("div"); top.className = "ibtop";
    const inf = document.createElement("div"); inf.className = "info";
    const h = document.createElement("div"); h.className = "ibcount"; h.textContent = titre;
    const s = document.createElement("div"); s.className = "hint"; s.textContent = ops.length + " paiement" + (ops.length > 1 ? "s" : "") + " · " + eur(total(ops)) + (site ? " · " + site.aide : "");
    inf.append(h, s); top.append(inf);
    if (site) { const a = document.createElement("a"); a.className = "btn small primary"; a.href = site.url; a.target = "_blank"; a.rel = "noopener"; a.textContent = "Ouvrir le site"; top.append(a); }
    const L = document.createElement("div"); L.className = "cands";
    for (const o of ops.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))) L.append(sitePaiement(o, site ? site.nom : ""));
    sec.append(top, L); box.append(sec);
  };
  for (const g of groupes) bloc(g.s.nom, g.ops, g.s);
  const autres = siOps.filter(o => !siteOf(o));
  if (autres.length) bloc("Autres paiements sans facture", autres, null);
  $("siCount").textContent = siOps.length ? siOps.length + " paiement" + (siOps.length > 1 ? "s" : "") + " sans facture sur Qonto depuis le " + sitesFrom().split("-").reverse().join("/") + " · " + eur(total(siOps)) : "Tous les paiements Qonto ont leur facture.";
}
$("siRefresh").onclick = () => { siMsg.clear(); loadSites(true); };
$("tabSites").addEventListener("click", () => loadSites(false));
if (document.body.dataset.tab === "sites") setTimeout(() => loadSites(true), 3000);
