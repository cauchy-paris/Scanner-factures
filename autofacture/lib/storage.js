// Stockage des justificatifs : OneDrive/SharePoint (Microsoft Graph), Google Drive, ou stockage interne du serveur.
// Même interface pour les trois : put, list, get, move, remove. Les dossiers sont désignés par leur chemin
// (tableau de noms) et créés au besoin.
"use strict";
const fs = require("fs");
const path = require("path");
const store = require("./store");
const oauth = require("./oauth");

const clean = s => String(s).replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "") || "_";
const encPath = parts => parts.map(p => encodeURIComponent(clean(p))).join("/");

/* ---------- Interne (disque du serveur) ---------- */
const interne = {
  label: "Stockage interne du serveur",
  abs(parts){ const p = path.join(store.FILES_DIR, ...parts.map(clean)); if (!p.startsWith(store.FILES_DIR)) throw new Error("Chemin refusé."); return p; },
  idOf(abs){ return Buffer.from(path.relative(store.FILES_DIR, abs)).toString("base64url"); },
  fromId(id){ const rel = Buffer.from(String(id), "base64url").toString("utf8"); const p = path.join(store.FILES_DIR, rel); if (!p.startsWith(store.FILES_DIR + path.sep)) throw new Error("Fichier refusé."); return p; },
  async put(folder, name, buf, type, opts = {}){
    const dir = this.abs(folder); fs.mkdirSync(dir, { recursive: true });
    let n = clean(name), i = 2; const ext = path.extname(n), base = n.slice(0, n.length - ext.length);
    while (!opts.replace && fs.existsSync(path.join(dir, n))) n = base + " (" + i++ + ")" + ext;
    fs.writeFileSync(path.join(dir, n), buf);
    return { id: this.idOf(path.join(dir, n)), name: n, url: "" };
  },
  async list(folder){
    const dir = this.abs(folder); if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()).map(e => {
      const p = path.join(dir, e.name), st = fs.statSync(p);
      return { id: this.idOf(p), name: e.name, size: st.size, modified: st.mtime.toISOString() };
    });
  },
  async get(id){ const p = this.fromId(id); return { buf: fs.readFileSync(p), name: path.basename(p) }; },
  async move(id, folder, name){
    const src = this.fromId(id), dir = this.abs(folder); fs.mkdirSync(dir, { recursive: true });
    let n = clean(name || path.basename(src)), i = 2; const ext = path.extname(n), base = n.slice(0, n.length - ext.length);
    while (fs.existsSync(path.join(dir, n)) && path.join(dir, n) !== src) n = base + " (" + i++ + ")" + ext;
    fs.renameSync(src, path.join(dir, n));
    return { id: this.idOf(path.join(dir, n)), name: n, url: "" };
  },
  async remove(id){ try { fs.unlinkSync(this.fromId(id)); } catch (e) {} },
  async test(){ fs.mkdirSync(store.FILES_DIR, { recursive: true }); return "Stockage interne prêt."; },
};

/* ---------- Interne, dans la base Postgres (quand DATABASE_URL est défini : pas besoin de disque) ---------- */
const interneBase = {
  label: "Stockage interne (base de données)",
  key: parts => parts.map(clean).join("/"),
  async free(dossier, name, keepId){
    let n = clean(name), i = 2; const ext = path.extname(n), base = n.slice(0, n.length - ext.length);
    for (;;) { const r = await store.pg.query("SELECT id FROM scanner_fichiers WHERE dossier = $1 AND nom = $2", [dossier, n]); if (!r.length || r[0].id === keepId) return n; n = base + " (" + i++ + ")" + ext; }
  },
  async put(folder, name, buf, type, opts = {}){
    const dossier = this.key(folder);
    if (opts.replace) {
      const n = clean(name), id = store.id("f_");
      const r = await store.pg.query(`INSERT INTO scanner_fichiers (id, dossier, nom, type, taille, contenu) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (dossier, nom) DO UPDATE SET contenu = EXCLUDED.contenu, type = EXCLUDED.type, taille = EXCLUDED.taille, modifie = now() RETURNING id`, [id, dossier, n, type || "", buf.length, buf]);
      return { id: r[0].id, name: n, url: "" };
    }
    const n = await this.free(dossier, name), id = store.id("f_");
    await store.pg.query("INSERT INTO scanner_fichiers (id, dossier, nom, type, taille, contenu) VALUES ($1, $2, $3, $4, $5, $6)", [id, dossier, n, type || "", buf.length, buf]);
    return { id, name: n, url: "" };
  },
  async list(folder){
    const r = await store.pg.query("SELECT id, nom, taille, modifie FROM scanner_fichiers WHERE dossier = $1 ORDER BY nom", [this.key(folder)]);
    return r.map(x => ({ id: x.id, name: x.nom, size: x.taille, modified: new Date(x.modifie).toISOString() }));
  },
  async get(id){ const r = await store.pg.query("SELECT nom, type, contenu FROM scanner_fichiers WHERE id = $1", [String(id)]); if (!r.length) throw Object.assign(new Error("Fichier introuvable."), { status: 404 }); return { buf: r[0].contenu, name: r[0].nom, type: r[0].type }; },
  async move(id, folder, name){
    const cur = await store.pg.query("SELECT nom FROM scanner_fichiers WHERE id = $1", [String(id)]); if (!cur.length) throw Object.assign(new Error("Fichier introuvable."), { status: 404 });
    const dossier = this.key(folder), n = await this.free(dossier, name || cur[0].nom, String(id));
    await store.pg.query("UPDATE scanner_fichiers SET dossier = $1, nom = $2, modifie = now() WHERE id = $3", [dossier, n, String(id)]);
    return { id: String(id), name: n, url: "" };
  },
  async remove(id){ await store.pg.query("DELETE FROM scanner_fichiers WHERE id = $1", [String(id)]); },
  async test(){ await store.pg.query("SELECT 1"); return "Stockage interne prêt (base de données)."; },
};

/* ---------- OneDrive / SharePoint ---------- */
const GRAPH = "https://graph.microsoft.com/v1.0";
const onedrive = {
  label: "OneDrive / SharePoint",
  base(){ const d = store.load().raccordements.stockage.driveId; return GRAPH + (d ? "/drives/" + encodeURIComponent(d) : "/me/drive"); },
  g(url, opts){ return oauth.api("microsoft", url, opts); },
  async folderId(folder){
    // crée chaque niveau manquant
    let parent = "root", cur = [];
    for (const part of folder.map(clean)) {
      cur.push(part);
      try { parent = (await this.g(this.base() + "/root:/" + encPath(cur))).id; }
      catch (e) {
        if (e.status !== 404) throw e;
        const it = await this.g(this.base() + "/items/" + parent + "/children", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: part, folder: {}, "@microsoft.graph.conflictBehavior": "fail" }) });
        parent = it.id;
      }
    }
    return parent;
  },
  async put(folder, name, buf, type, opts = {}){
    const parent = await this.folderId(folder), conflict = opts.replace ? "replace" : "rename";
    const target = this.base() + "/items/" + parent + ":/" + encodeURIComponent(clean(name));
    let it;
    if (buf.length <= 4 * 1024 * 1024) {
      it = await this.g(target + ":/content?@microsoft.graph.conflictBehavior=" + conflict, { method: "PUT", headers: { "Content-Type": type || "application/octet-stream" }, body: buf });
    } else {
      const s = await this.g(target + ":/createUploadSession", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ item: { "@microsoft.graph.conflictBehavior": conflict } }) });
      for (let i = 0; i < buf.length; i += 327680 * 16) {   // morceaux de 5 Mio (multiple de 320 Kio)
        const part = buf.subarray(i, Math.min(buf.length, i + 327680 * 16));
        const r = await fetch(s.uploadUrl, { method: "PUT", headers: { "Content-Range": "bytes " + i + "-" + (i + part.length - 1) + "/" + buf.length }, body: part });
        if (!r.ok && r.status !== 202) throw new Error("Envoi vers OneDrive interrompu (" + r.status + ").");
        if (r.status === 200 || r.status === 201) it = await r.json();
      }
    }
    return { id: it.id, name: it.name, url: it.webUrl || "" };
  },
  async list(folder){
    try {
      const j = await this.g(this.base() + "/root:/" + encPath(folder) + ":/children?$top=200&$select=id,name,size,file,lastModifiedDateTime");
      return (j.value || []).filter(x => x.file).map(x => ({ id: x.id, name: x.name, size: x.size, type: x.file.mimeType, modified: x.lastModifiedDateTime }));
    } catch (e) { if (e.status === 404) return []; throw e; }
  },
  async get(id){
    const meta = await this.g(this.base() + "/items/" + encodeURIComponent(id) + "?$select=name,file");
    return { buf: await this.g(this.base() + "/items/" + encodeURIComponent(id) + "/content", { raw: true }), name: meta.name, type: meta.file && meta.file.mimeType };
  },
  async move(id, folder, name){
    const parent = await this.folderId(folder);
    const body = { parentReference: { id: parent } }; if (name) body.name = clean(name);
    const it = await this.g(this.base() + "/items/" + encodeURIComponent(id) + "?@microsoft.graph.conflictBehavior=rename", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { id: it.id, name: it.name, url: it.webUrl || "" };
  },
  async remove(id){ await this.g(this.base() + "/items/" + encodeURIComponent(id), { method: "DELETE" }).catch(() => {}); },
  async test(){ const d = await this.g(this.base() + "?$select=name,driveType,owner"); return "Drive « " + (d.name || "OneDrive") + " » accessible."; },
};

/* ---------- Google Drive ---------- */
const GD = "https://www.googleapis.com/drive/v3";
const gdrive = {
  label: "Google Drive",
  g(url, opts){ return oauth.api("google", url, opts); },
  root(){ return store.load().raccordements.stockage.driveId || "root"; },
  q(s){ return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); },
  async folderId(folder, create = true){
    let parent = this.root();
    for (const part of folder.map(clean)) {
      const j = await this.g(GD + "/files?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=" + encodeURIComponent(
        "name='" + this.q(part) + "' and '" + parent + "' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false"));
      if (j.files && j.files[0]) { parent = j.files[0].id; continue; }
      if (!create) return null;
      parent = (await this.g(GD + "/files?supportsAllDrives=true&fields=id", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: part, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) })).id;
    }
    return parent;
  },
  async put(folder, name, buf, type, opts = {}){
    const parent = await this.folderId(folder), b = "scanner" + Date.now();
    if (opts.replace) {
      const j = await this.g(GD + "/files?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=" + encodeURIComponent("name='" + this.q(clean(name)) + "' and '" + parent + "' in parents and trashed=false"));
      if (j.files && j.files[0]) {
        const it = await this.g("https://www.googleapis.com/upload/drive/v3/files/" + j.files[0].id + "?uploadType=media&supportsAllDrives=true&fields=id,name,webViewLink", { method: "PATCH", headers: { "Content-Type": type || "application/octet-stream" }, body: buf });
        return { id: it.id, name: it.name, url: it.webViewLink || "" };
      }
    }
    const meta = JSON.stringify({ name: clean(name), parents: [parent] });
    const body = Buffer.concat([Buffer.from("--" + b + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta + "\r\n--" + b + "\r\nContent-Type: " + (type || "application/octet-stream") + "\r\n\r\n"), buf, Buffer.from("\r\n--" + b + "--")]);
    const it = await this.g("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,webViewLink", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + b }, body });
    return { id: it.id, name: it.name, url: it.webViewLink || "" };
  },
  async list(folder){
    const id = await this.folderId(folder, false); if (!id) return [];
    const j = await this.g(GD + "/files?supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=200&fields=files(id,name,size,mimeType,modifiedTime)&q=" + encodeURIComponent("'" + id + "' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'"));
    return (j.files || []).map(x => ({ id: x.id, name: x.name, size: +x.size || 0, type: x.mimeType, modified: x.modifiedTime }));
  },
  async get(id){
    const meta = await this.g(GD + "/files/" + encodeURIComponent(id) + "?supportsAllDrives=true&fields=name,mimeType");
    return { buf: await this.g(GD + "/files/" + encodeURIComponent(id) + "?alt=media&supportsAllDrives=true", { raw: true }), name: meta.name, type: meta.mimeType };
  },
  async move(id, folder, name){
    const parent = await this.folderId(folder);
    const cur = await this.g(GD + "/files/" + encodeURIComponent(id) + "?supportsAllDrives=true&fields=parents");
    const it = await this.g(GD + "/files/" + encodeURIComponent(id) + "?supportsAllDrives=true&fields=id,name,webViewLink&addParents=" + parent + "&removeParents=" + (cur.parents || []).join(","),
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(name ? { name: clean(name) } : {}) });
    return { id: it.id, name: it.name, url: it.webViewLink || "" };
  },
  async remove(id){ await this.g(GD + "/files/" + encodeURIComponent(id) + "?supportsAllDrives=true", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) }).catch(() => {}); },
  async test(){ const a = await this.g(GD + "/about?fields=user(emailAddress)"); return "Google Drive de " + (a.user && a.user.emailAddress) + " accessible."; },
};

const BACKENDS = { interne, onedrive, gdrive };
function current(){
  const t = store.load().raccordements.stockage.type;
  if (t === "onedrive" || t === "gdrive") return BACKENDS[t];
  return store.pg.enabled() ? interneBase : interne;
}

// Dossiers de l'appli, sous la racine choisie par l'administrateur
function folders(){
  const r = String(store.load().reglages.racine || "Comptabilité/Factures").split("/").map(s => s.trim()).filter(Boolean);
  return {
    aTraiter: [...r, "À traiter"], aVerifier: [...r, "À vérifier"], nonRetenus: [...r, "Non retenus"],
    fournisseur: (nom, annee) => [...r, "Fournisseurs", nom, String(annee)], racine: r,
  };
}

module.exports = { current, folders, BACKENDS, clean };
