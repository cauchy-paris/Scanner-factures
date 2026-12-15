// Connexion du compte Microsoft 365 ou Google de la société (OAuth 2, côté serveur).
// L'administrateur saisit l'identifiant et le secret de SON application (Azure ou Google Cloud) dans l'écran
// Raccordements ; le serveur garde un jeton de renouvellement chiffré et s'en sert pour le drive et la boîte mail.
"use strict";
const store = require("./store");

const PROVIDERS = {
  microsoft: {
    auth: t => "https://login.microsoftonline.com/" + encodeURIComponent(t || "common") + "/oauth2/v2.0/authorize",
    token: t => "https://login.microsoftonline.com/" + encodeURIComponent(t || "common") + "/oauth2/v2.0/token",
    scope: "offline_access openid email User.Read Files.ReadWrite.All Mail.ReadWrite Mail.Send",
  },
  google: {
    auth: () => "https://accounts.google.com/o/oauth2/v2/auth",
    token: () => "https://oauth2.googleapis.com/token",
    scope: "openid email https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send",
  },
};

function publicUrl(req){
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  const proto = (req && req.headers["x-forwarded-proto"]) || "http";
  return proto + "://" + ((req && req.headers.host) || "localhost");
}
const redirectUri = (req, p) => publicUrl(req) + "/api/oauth/" + p + "/callback";

function startUrl(req, provider, user){
  const p = PROVIDERS[provider]; if (!p) throw Object.assign(new Error("Fournisseur inconnu."), { status: 400 });
  const db = store.load(), cfg = db.raccordements[provider];
  if (!cfg.clientId || !store.unseal(cfg.clientSecret)) throw Object.assign(new Error("Renseignez d'abord l'identifiant et le secret de l'application " + (provider === "microsoft" ? "Azure" : "Google") + "."), { status: 400 });
  const state = store.id("st_");
  db.oauthStates = (db.oauthStates || []).filter(s => s.expire > Date.now());
  db.oauthStates.push({ state, provider, user: user.id, expire: Date.now() + 10 * 60000 });
  const q = new URLSearchParams({ client_id: cfg.clientId, response_type: "code", redirect_uri: redirectUri(req, provider), scope: p.scope, state });
  if (provider === "google") { q.set("access_type", "offline"); q.set("prompt", "consent"); q.set("include_granted_scopes", "true"); }
  else q.set("prompt", "select_account");
  return p.auth(cfg.tenant) + "?" + q.toString();
}

async function tokenRequest(provider, params){
  const db = store.load(), cfg = db.raccordements[provider], p = PROVIDERS[provider];
  const body = new URLSearchParams(Object.assign({ client_id: cfg.clientId, client_secret: store.unseal(cfg.clientSecret) || "" }, params));
  const r = await fetch(p.token(cfg.tenant), { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error((provider === "microsoft" ? "Microsoft" : "Google") + " refuse la connexion : " + (j.error_description || j.error || r.status)), { status: 502 });
  return j;
}

function emailFromIdToken(t){
  try { const p = JSON.parse(Buffer.from(String(t).split(".")[1], "base64url").toString("utf8")); return p.email || p.preferred_username || p.upn || ""; } catch (e) { return ""; }
}

async function callback(req, provider, query){
  const db = store.load();
  const st = (db.oauthStates || []).find(s => s.state === query.get("state") && s.provider === provider && s.expire > Date.now());
  if (!st) throw Object.assign(new Error("Demande de connexion expirée : recommencez depuis l'écran Raccordements."), { status: 400 });
  db.oauthStates = db.oauthStates.filter(s => s !== st);
  if (query.get("error")) throw Object.assign(new Error("Connexion annulée : " + (query.get("error_description") || query.get("error"))), { status: 400 });
  const j = await tokenRequest(provider, { grant_type: "authorization_code", code: query.get("code") || "", redirect_uri: redirectUri(req, provider) });
  if (!j.refresh_token) throw Object.assign(new Error("Aucun jeton de renouvellement reçu (accès hors connexion refusé)."), { status: 502 });
  const cfg = db.raccordements[provider];
  cfg.refresh = store.seal(j.refresh_token); cfg.compte = emailFromIdToken(j.id_token); cfg.connecteLe = new Date().toISOString();
  cache.delete(provider);
  const u = db.users.find(x => x.id === st.user);
  store.log(u, "Compte " + provider + " connecté (" + cfg.compte + ")");
  await store.save();
  return cfg.compte;
}

// Jeton d'accès valide (renouvelé automatiquement)
const cache = new Map();
async function accessToken(provider){
  const c = cache.get(provider);
  if (c && c.expire > Date.now() + 60000) return c.token;
  const db = store.load(), cfg = db.raccordements[provider];
  const refresh = store.unseal(cfg.refresh);
  if (!refresh) throw Object.assign(new Error("Compte " + (provider === "microsoft" ? "Microsoft" : "Google") + " non connecté : Administration › Raccordements."), { status: 400 });
  const j = await tokenRequest(provider, { grant_type: "refresh_token", refresh_token: refresh, ...(provider === "microsoft" ? { scope: PROVIDERS.microsoft.scope } : {}) });
  if (j.refresh_token && j.refresh_token !== refresh) { cfg.refresh = store.seal(j.refresh_token); store.save(); }
  cache.set(provider, { token: j.access_token, expire: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}

function disconnect(provider){ const cfg = store.load().raccordements[provider]; cfg.refresh = null; cfg.compte = ""; cache.delete(provider); }

// Appel d'API avec jeton ; renvoie JSON, Buffer (raw) ou Response
async function api(provider, url, opts = {}){
  const token = await accessToken(provider);
  const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: "Bearer " + token }, opts.headers || {}) }));
  if (opts.response) return r;
  if (r.status === 204) return {};
  if (!r.ok) {
    const j = await r.json().catch(() => null);
    const msg = j && ((j.error && (j.error.message || j.error_description)) || j.message);
    throw Object.assign(new Error((provider === "microsoft" ? "Microsoft" : "Google") + " a répondu " + r.status + (msg ? " : " + msg : "")), { status: r.status });
  }
  if (opts.raw) return Buffer.from(await r.arrayBuffer());
  return r.json().catch(() => ({}));
}

module.exports = { startUrl, callback, accessToken, api, disconnect, redirectUri, publicUrl };
