/* Assistant ITS de Scanner (onglet Ventes).
   Chargé par le favori « Assistant ITS » dans un onglet ITS ouvert depuis Scanner. Il travaille avec la session ITS
   de l'utilisateur, dans son navigateur, exactement comme lui : il lit les listes de devis et de factures, passe un devis
   en « Accepté » et crée la facture avec le numéro de bon de commande en utilisant la fenêtre « Créer facture » d'ITS.
   Il ne parle qu'à la page Scanner qui a ouvert l'onglet (window.opener, origine vérifiée), et ne fait rien sans demande. */
(function(){
  "use strict";
  const VERSION = "1";
  const ORIGINS = ["https://scanner-factures.onrender.com", "http://localhost:8765", "http://127.0.0.1:8765"];
  const BASE = location.origin + "/votre-espace/";
  if (!/(^|\.)idea-to-software\.com$/.test(location.hostname)) { alert("L'Assistant ITS s'utilise dans un onglet ITS (idea-to-software.com)."); return; }
  if (window.__scannerItsAssistant) { window.__scannerItsAssistant.hello(); return; }

  /* ---------- Petit panneau d'état ---------- */
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;width:340px;max-height:60vh;overflow:auto;background:#fff;color:#14202e;border:2px solid #0f766e;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.25);font:13px/1.4 system-ui,Segoe UI,sans-serif;padding:12px";
  box.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><b style="color:#0f766e">Assistant Scanner</b><button type="button" style="border:0;background:none;font-size:18px;cursor:pointer" aria-label="Masquer">×</button></div><div data-s style="margin-top:6px"></div><ol data-l style="margin:6px 0 0;padding-left:18px"></ol>';
  box.querySelector("button").onclick = () => { box.style.display = "none"; };
  document.body.appendChild(box);
  const status = t => { box.querySelector("[data-s]").textContent = t; };
  const log = t => { const li = document.createElement("li"); li.textContent = t; box.querySelector("[data-l]").appendChild(li); li.scrollIntoView({ block: "nearest" }); };

  let peer = null, peerOrigin = "";
  function send(msg){ if (peer && !peer.closed) peer.postMessage(Object.assign({ from: "its-assistant", version: VERSION }, msg), peerOrigin); }
  function hello(){
    box.style.display = "";
    peer = window.opener || null;
    if (!peer) { status("Ouvrez ITS avec le bouton « Ouvrir ITS » de Scanner (onglet Ventes), puis cliquez à nouveau sur le favori dans ce nouvel onglet."); return; }
    status("Connexion à Scanner…");
    for (const o of ORIGINS) { try { peer.postMessage({ from: "its-assistant", version: VERSION, kind: "its-ready" }, o); } catch(e) {} }
  }

  /* ---------- Lecture des listes ITS ---------- */
  const txt = h => { const d = document.createElement("div"); d.innerHTML = String(h == null ? "" : h); return d.textContent.replace(/\s+/g, " ").trim(); };
  const num = v => { const n = parseFloat(String(v || "").replace(/[\s €]/g, "").replace(",", ".")); return isFinite(n) ? n : null; };
  const frDate = s => { const m = /(\d{2})\/(\d{2})\/(\d{4})/.exec(s || ""); return m ? m[3] + "-" + m[2] + "-" + m[1] : ""; };
  function links(h){ const d = document.createElement("div"); d.innerHTML = String(h || ""); return d; }
  async function getJson(path){
    const r = await fetch(BASE + path, { credentials: "include", cache: "no-store" });
    if (!r.ok) throw new Error("ITS a répondu " + r.status + " (" + path.split("?")[0] + ")");
    const t = await r.text();
    try { return JSON.parse(t); } catch(e) { throw new Error("ITS ne renvoie pas la liste attendue : êtes-vous bien connecté à ITS ?"); }
  }
  const year = () => new Date().getFullYear();
  async function factures(){
    const out = [];
    for (const y of [year(), year() - 1]) {
      const j = await getJson("_func/facture/task/liste.php?year=" + y);
      for (const r of j.data || []) {
        const numero = (txt(r[2]).match(/F-\d{4}-\d+/) || [])[0]; if (!numero) continue;
        const acts = links(r[r.length - 1]); const dl = [...acts.querySelectorAll("a[href*='facture_pdf']")][0];
        const v = acts.querySelector(".btn_view[data]");
        out.push({ numero, date: frDate(txt(r[3])), bc: txt(r[5]).replace(/\s+/g, ""), objet: txt(r[6]), ht: num(txt(r[11])), tva: num(txt(r[12])), ttc: num(txt(r[13])),
          pdf: dl ? dl.href : "", id: v ? v.getAttribute("data") : "" });
      }
      if (y === year() && out.length) break;
    }
    return out;
  }
  async function devisList(){
    const out = [];
    for (const y of [year(), year() - 1]) {
      const j = await getJson("_func/devis/task/liste.php?year=" + y);
      for (const r of j.data || []) {
        const ref = (txt(r[0]).match(/D-\d{4}-\d+/) || [])[0]; if (!ref) continue;
        const acts = links(r[12]); const v = acts.querySelector(".btn_view[data]"); const dl = [...acts.querySelectorAll("a[href*='devis_pdf']")][0];
        out.push({ ref, id: v ? v.getAttribute("data") : "", date: frDate(txt(r[1])), etat: txt(r[3]), objet: txt(r[4]), ht: num(txt(r[8])), tva: num(txt(r[9])), ttc: num(txt(r[10])), pdf: dl ? dl.href : "" });
      }
    }
    return out;
  }

  /* ---------- Actions (uniquement sur demande de Scanner après le clic de l'utilisateur) ---------- */
  function post(url, data){
    return new Promise((ok, ko) => jQuery.ajax({ type: "POST", url: BASE + url, data, dataType: "text", success: ok, error: (x) => ko(new Error("ITS a refusé la demande (" + (x && x.status) + ")")) }));
  }
  // Passe le devis en « Accepté » (état 6) avec le formulaire « Changer l'état » d'ITS
  async function accepter(devis){
    const html = await post("_func/devis/view/etat_change.php", "devis_id=" + encodeURIComponent(devis.id));
    const d = document.createElement("div"); d.innerHTML = html;
    const form = d.querySelector("form"); if (!form || !form.querySelector("[name=etat]")) throw new Error("formulaire « Changer l'état » introuvable pour " + devis.ref);
    if (String(form.querySelector("[name=devis_id]").value) !== String(devis.id)) throw new Error("ITS a ouvert un autre devis que " + devis.ref);
    form.querySelector("[name=etat]").value = "6";
    const r = JSON.parse(await post("_func/devis/task/etat_change.php", jQuery(form).serialize()));
    if (!(r.error === 0 || r.error === false)) throw new Error("ITS refuse de passer " + devis.ref + " en Accepté : " + txt(r.message || ""));
  }
  // Crée la facture depuis le devis avec la fenêtre d'ITS (mêmes contrôles que le bouton « Enregistrer »)
  async function creerFacture(devis, bc){
    document.querySelectorAll(".its_modal").forEach(m => m.remove());
    const html = await post("_func/facture/view/create.php", "devis_id=" + encodeURIComponent(devis.id) + "&is_acompte=0&is_solde=0&nb=0");
    let host = document.getElementById("modal_load"); if (!host) { host = document.createElement("div"); host.id = "modal_load"; document.body.appendChild(host); }
    jQuery(host).append(html);
    await new Promise(r => setTimeout(r, 2500));
    const modal = jQuery(".its_modal").last();
    if (!modal.length || String(modal.find("[name=devis_id]").val()) !== String(devis.id)) throw new Error("fenêtre « Créer facture » d'ITS introuvable pour " + devis.ref);
    const field = modal.find("[name=bon_commande]"); if (!field.length) throw new Error("champ « Bon de commande » absent dans ITS");
    field.val(bc).trigger("input").trigger("change");
    const res = await new Promise((ok, ko) => {
      const t = setTimeout(() => { jQuery(document).off("ajaxComplete", h); ko(new Error("ITS ne répond pas à l'enregistrement de la facture")); }, 60000);
      function h(ev, xhr, s){ if (s && /facture\/task\/create\.php/.test(s.url || "")) { clearTimeout(t); jQuery(document).off("ajaxComplete", h); ok(xhr.responseText); } }
      jQuery(document).on("ajaxComplete", h);
      modal.find(".create_facture_confirm").first().trigger("click");
    });
    let j = null; try { j = JSON.parse(res); } catch(e) {}
    document.querySelectorAll(".its_modal").forEach(m => m.remove());
    if (!j || !(j.error === 0 || j.error === false)) throw new Error("ITS n'a pas créé la facture : " + txt((j && j.message) || res).slice(0, 200));
  }
  async function pdf(url, what){
    if (!url) throw new Error("lien du PDF " + what + " introuvable dans ITS");
    const r = await fetch(url, { credentials: "include", cache: "no-store" });
    const buf = await r.arrayBuffer();
    if (!r.ok || String.fromCharCode(...new Uint8Array(buf.slice(0, 4))) !== "%PDF") throw new Error("PDF " + what + " illisible depuis ITS");
    return buf;
  }

  async function analyse(m){
    status("Lecture des devis et factures ITS…");
    const [f, d] = await Promise.all([factures(), devisList()]);
    const byBc = {}; for (const x of f) if (x.bc) (byBc[x.bc] = byBc[x.bc] || []).push({ numero: x.numero, date: x.date, ttc: x.ttc });
    const want = new Set((m.devis || []).map(String)); const devis = {};
    for (const x of d) if (!want.size || want.has(x.ref)) devis[x.ref] = { ref: x.ref, id: x.id, etat: x.etat, objet: x.objet, ht: x.ht, tva: x.tva, ttc: x.ttc, date: x.date };
    status("Connecté à Scanner. " + f.length + " factures et " + d.length + " devis lus.");
    send({ kind: "its-analyse-result", id: m.id, facturesParBC: byBc, devis });
  }
  async function facturer(m){
    const bc = String(m.bc || "").replace(/\s+/g, ""), ref = String(m.devisRef || "");
    const step = t => { log(bc + " : " + t); send({ kind: "its-progress", id: m.id, bc, step: t }); };
    try {
      if (!/^\d{6,12}$/.test(bc) || !/^D-\d{4}-\d+$/.test(ref)) throw new Error("BC ou devis invalide");
      status("Facturation du BC " + bc + "…");
      let fac = (await factures()).find(x => x.bc === bc), deja = !!fac;
      const devis = (await devisList()).find(x => x.ref === ref);
      if (!devis || !devis.id) throw new Error("devis " + ref + " introuvable dans ITS");
      if (!fac) {
        if (/factur/i.test(devis.etat)) throw new Error("le devis " + ref + " est déjà « Facturé » mais aucune facture ne porte le BC " + bc + " : à vérifier dans ITS (rien n'a été créé)");
        if (!/accept/i.test(devis.etat)) { step("devis " + ref + " passé en Accepté"); await accepter(devis); }
        step("création de la facture dans ITS");
        await creerFacture(devis, bc);
        for (let i = 0; i < 6 && !fac; i++) { await new Promise(r => setTimeout(r, 1500)); fac = (await factures()).find(x => x.bc === bc); }
        if (!fac) throw new Error("facture créée mais introuvable dans la liste ITS : vérifier dans ITS avant de relancer");
      } else step("déjà facturé dans ITS : " + fac.numero);
      step(fac.numero + " : téléchargement des PDF");
      const facturePdf = await pdf(fac.pdf, "de la facture");
      let devisPdf = null; try { devisPdf = await pdf(devis.pdf, "du devis"); } catch(e) { step("PDF du devis non récupéré (" + e.message + ")"); }
      send({ kind: "its-facture", id: m.id, ok: true, bc, deja, numero: fac.numero, date: fac.date, ht: fac.ht, tva: fac.tva, ttc: fac.ttc,
        objet: devis.objet, devisRef: devis.ref, facturePdf, devisPdf });
      status("BC " + bc + " → " + fac.numero + " prêt.");
    } catch(e) {
      log(bc + " : " + e.message);
      send({ kind: "its-facture", id: m.id, ok: false, bc, error: e.message });
    }
  }

  let queue = Promise.resolve();
  window.addEventListener("message", ev => {
    if (!ORIGINS.includes(ev.origin) || !ev.data || ev.data.to !== "its-assistant") return;
    if (ev.source !== window.opener) return;
    peer = ev.source; peerOrigin = ev.origin;
    const m = ev.data;
    if (m.kind === "hello") { status("Connecté à Scanner."); send({ kind: "its-ready" }); return; }
    if (m.kind === "analyse") queue = queue.then(() => analyse(m)).catch(e => send({ kind: "its-error", id: m.id, error: e.message }));
    if (m.kind === "facturer") queue = queue.then(() => facturer(m));
  });
  window.__scannerItsAssistant = { hello, lire: { factures, devisList } };
  hello();
})();
