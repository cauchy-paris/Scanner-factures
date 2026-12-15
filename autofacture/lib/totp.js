// Double authentification par code à 6 chiffres (TOTP, RFC 6238) : Google Authenticator, Microsoft Authenticator,
// 1Password… Le secret est chiffré dans la base ; un même code ne sert qu'une fois.
"use strict";
const crypto = require("crypto");

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf){ let bits = 0, val = 0, out = ""; for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } } if (bits) out += B32[(val << (5 - bits)) & 31]; return out; }
function unbase32(s){ s = String(s).toUpperCase().replace(/[^A-Z2-7]/g, ""); let bits = 0, val = 0; const out = []; for (const ch of s) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); }

const newSecret = () => base32(crypto.randomBytes(20));
const step = (t = Date.now()) => Math.floor(t / 30000);
function code(secret, s){
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(s));
  const h = crypto.createHmac("sha1", unbase32(secret)).update(msg).digest(), o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}
// Renvoie le pas de temps accepté (±30 s de décalage d'horloge) ou -1 ; `dernier` empêche de rejouer un code déjà utilisé
function verify(secret, input, dernier = -1, t = Date.now()){
  const c = String(input || "").replace(/\s/g, ""); if (!/^\d{6}$/.test(c)) return -1;
  for (const d of [0, -1, 1]) { const s = step(t) + d; if (s > dernier && crypto.timingSafeEqual(Buffer.from(code(secret, s)), Buffer.from(c))) return s; }
  return -1;
}
function uri(secret, compte, emetteur){
  const label = encodeURIComponent(emetteur) + ":" + encodeURIComponent(compte);
  return "otpauth://totp/" + label + "?secret=" + secret + "&issuer=" + encodeURIComponent(emetteur) + "&algorithm=SHA1&digits=6&period=30";
}
// Codes de secours : 8 codes à usage unique, montrés une seule fois, gardés hachés
function recoveryCodes(){ return Array.from({ length: 8 }, () => crypto.randomBytes(5).toString("hex").replace(/(.{5})/, "$1-")); }
const hashCode = c => crypto.createHash("sha256").update(String(c).trim().toLowerCase()).digest("hex");

module.exports = { newSecret, code, step, verify, uri, recoveryCodes, hashCode, base32, unbase32 };
