// Accès Postgres (variable DATABASE_URL, ex. base Render Postgres). Sans DATABASE_URL, l'appli garde son fichier JSON.
"use strict";
let pool = null;
const enabled = () => !!process.env.DATABASE_URL;
function getPool(){
  if (pool) return pool;
  const { Pool } = require("pg");
  const url = process.env.DATABASE_URL;
  // Render et la plupart des hébergeurs exigent TLS hors de leur réseau interne ; PGSSL=0 le désactive (base locale).
  const local = /@(localhost|127\.0\.0\.1|\/)/.test(url) || /host=\/|localhost/.test(url);
  pool = new Pool({ connectionString: url, max: 5, ssl: process.env.PGSSL === "0" || local ? false : { rejectUnauthorized: false } });
  pool.on("error", e => console.error("Postgres :", e.message));
  return pool;
}
async function query(sql, params){ return (await getPool().query(sql, params)).rows; }
async function tx(fn){
  const c = await getPool().connect();
  try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
  catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; }
  finally { c.release(); }
}
async function migrate(){
  await query(`CREATE TABLE IF NOT EXISTS scanner_etat (cle text PRIMARY KEY, valeur jsonb NOT NULL, maj timestamptz NOT NULL DEFAULT now())`);
  await query(`CREATE TABLE IF NOT EXISTS scanner_fichiers (id text PRIMARY KEY, dossier text NOT NULL, nom text NOT NULL, type text, taille integer NOT NULL,
    contenu bytea NOT NULL, modifie timestamptz NOT NULL DEFAULT now(), UNIQUE (dossier, nom))`);
}
async function close(){ if (pool) { const p = pool; pool = null; await p.end(); } }
module.exports = { enabled, query, tx, migrate, close };
