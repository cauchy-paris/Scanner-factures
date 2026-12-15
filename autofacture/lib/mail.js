// Boîte mail de la société : lecture des factures reçues et envoi de mails (logiciel comptable par e-mail, notifications).
// Trois raccordements possibles : IMAP/SMTP (toute messagerie, mot de passe d'application), Microsoft 365 (Graph), Gmail (API Google).
"use strict";
const store = require("./store");
const oauth = require("./oauth");
const imap = require("./imap");

const LABEL = imap.LABEL;
const cfgMail = () => store.load().raccordements.mail;
function imapCfg(){
  const c = cfgMail(), s = store.unseal(c.secret) || {};
  if (!c.user || !s.pass) throw Object.assign(new Error("Boîte mail IMAP non configurée : Administration › Raccordements."), { status: 400 });
  return { host: c.imapHost || "imap.gmail.com", port: c.imapPort || 993, user: c.user, pass: s.pass };
}
const kind = (name, type) => imap.kindOf({ name: name || "", type: String(type || "").toLowerCase() });

/* ---------- Microsoft 365 ---------- */
const GRAPH = "https://graph.microsoft.com/v1.0/me";
const ms = (u, o) => oauth.api("microsoft", u, o);
async function msFetch(after, skip, max){
  const f = encodeURIComponent("receivedDateTime ge " + new Date(after).toISOString() + " and hasAttachments eq true");
  const j = await ms(GRAPH + "/messages?$filter=" + f + "&$select=id,subject,from,receivedDateTime,categories&$orderby=receivedDateTime desc&$top=100");
  const messages = [];
  for (const m of j.value || []) {
    if (messages.length >= max) break;
    if (skip.includes(m.id) || (m.categories || []).includes(LABEL)) continue;
    const a = await ms(GRAPH + "/messages/" + m.id + "/attachments");
    const files = [], ecartes = [];
    for (const x of a.value || []) {
      if (x["@odata.type"] !== "#microsoft.graph.fileAttachment") continue;
      const type = kind(x.name, x.contentType); if (!type || (type !== "application/pdf" && (x.isInline || x.size < 15000))) continue;
      const cl = imap.classify(x.name, m.subject);
      if (cl.ok) files.push({ name: x.name, type, data: Buffer.from(x.contentBytes, "base64") }); else ecartes.push({ nom: x.name, motif: cl.motif });
    }
    messages.push({ id: m.id, subject: m.subject || "", from: (m.from && m.from.emailAddress && (m.from.emailAddress.name + " <" + m.from.emailAddress.address + ">")) || "", date: m.receivedDateTime, attachments: files, ecartes });
  }
  return { messages, more: (j.value || []).length >= 100 };
}
async function msMark(ids){
  for (const id of ids) {
    const m = await ms(GRAPH + "/messages/" + id + "?$select=categories").catch(() => null); if (!m) continue;
    await ms(GRAPH + "/messages/" + id, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ categories: [...new Set([...(m.categories || []), LABEL])] }) }).catch(() => {});
  }
}
async function msSend({ to, subject, text, attachments = [] }){
  await ms(GRAPH + "/sendMail", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ saveToSentItems: true, message: {
    subject, body: { contentType: "Text", content: text }, toRecipients: [].concat(to).map(a => ({ emailAddress: { address: a } })),
    attachments: attachments.map(a => ({ "@odata.type": "#microsoft.graph.fileAttachment", name: a.name, contentType: a.type, contentBytes: a.data.toString("base64") })) } }) });
}

/* ---------- Gmail (API Google) ---------- */
const GM = "https://gmail.googleapis.com/gmail/v1/users/me";
const gg = (u, o) => oauth.api("google", u, o);
let labelId = null;
async function gLabel(){
  if (labelId) return labelId;
  const j = await gg(GM + "/labels"); const l = (j.labels || []).find(x => x.name === LABEL);
  labelId = l ? l.id : (await gg(GM + "/labels", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: LABEL, labelListVisibility: "labelShow", messageListVisibility: "show" }) })).id;
  return labelId;
}
function gParts(p, out = []){ if (!p) return out; if (p.filename && p.body && (p.body.attachmentId || p.body.data)) out.push(p); for (const c of p.parts || []) gParts(c, out); return out; }
async function gFetch(after, skip, max){
  const q = encodeURIComponent('has:attachment -from:me -label:"' + LABEL + '" after:' + Math.floor(after / 1000));
  const list = await gg(GM + "/messages?maxResults=100&q=" + q);
  const messages = [];
  for (const x of list.messages || []) {
    if (messages.length >= max) break;
    if (skip.includes(x.id)) continue;
    const m = await gg(GM + "/messages/" + x.id + "?format=full");
    const h = n => ((m.payload.headers || []).find(y => y.name.toLowerCase() === n) || {}).value || "";
    const subject = h("subject"), files = [], ecartes = [];
    for (const p of gParts(m.payload)) {
      const type = kind(p.filename, p.mimeType); if (!type) continue;
      const inline = (p.headers || []).some(y => /content-id/i.test(y.name));
      if (type !== "application/pdf" && (inline || (p.body.size || 0) < 15000)) continue;
      const cl = imap.classify(p.filename, subject);
      if (!cl.ok) { ecartes.push({ nom: p.filename, motif: cl.motif }); continue; }
      const data = p.body.data || (await gg(GM + "/messages/" + x.id + "/attachments/" + p.body.attachmentId)).data;
      files.push({ name: p.filename, type, data: Buffer.from(String(data).replace(/-/g, "+").replace(/_/g, "/"), "base64") });
    }
    messages.push({ id: x.id, subject, from: h("from"), date: h("date"), attachments: files, ecartes });
  }
  return { messages, more: !!list.nextPageToken };
}
async function gMark(ids){
  const l = await gLabel();
  if (ids.length) await gg(GM + "/messages/batchModify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids, addLabelIds: [l] }) });
}
function mime({ from, to, subject, text, attachments = [] }){
  const b = "sc" + Date.now().toString(36), enc = s => "=?UTF-8?B?" + Buffer.from(s).toString("base64") + "?=";
  let m = (from ? "From: " + from + "\r\n" : "") + "To: " + [].concat(to).join(", ") + "\r\nSubject: " + enc(subject) + "\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=" + b + "\r\n\r\n";
  m += "--" + b + "\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n" + Buffer.from(text).toString("base64").replace(/.{76}/g, "$&\r\n") + "\r\n";
  for (const a of attachments) m += "--" + b + "\r\nContent-Type: " + a.type + "; name=\"" + enc(a.name) + "\"\r\nContent-Disposition: attachment; filename=\"" + enc(a.name) + "\"\r\nContent-Transfer-Encoding: base64\r\n\r\n" + a.data.toString("base64").replace(/.{76}/g, "$&\r\n") + "\r\n";
  return m + "--" + b + "--";
}
async function gSend(msg){ await gg(GM + "/messages/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ raw: Buffer.from(mime(msg)).toString("base64url") }) }); }

/* ---------- SMTP ---------- */
async function smtpSend({ to, subject, text, attachments = [] }){
  const c = cfgMail(), s = store.unseal(c.secret) || {};
  if (!c.smtpHost || !c.user || !s.pass) throw Object.assign(new Error("Envoi de mails non configuré (serveur SMTP) : Administration › Raccordements › Boîte mail."), { status: 400 });
  const nodemailer = require("nodemailer");
  const t = nodemailer.createTransport({ host: c.smtpHost, port: +c.smtpPort || 465, secure: (+c.smtpPort || 465) === 465, auth: { user: c.user, pass: s.pass } });
  await t.sendMail({ from: c.user, to, subject, text, attachments: attachments.map(a => ({ filename: a.name, content: a.data, contentType: a.type })) });
}

/* ---------- Interface commune ---------- */
function type(){ return cfgMail().type || "aucun"; }
async function fetchInvoices({ after, skip = [], max = 15 } = {}){
  const t = type();
  if (t === "imap") return imap.fetchInvoices(imapCfg(), { after, skip, max });
  if (t === "microsoft") return msFetch(after, skip, max);
  if (t === "google") return gFetch(after, skip, max);
  return { messages: [], more: false, absent: true };
}
async function markDone(messages){
  const t = type();
  if (t === "imap") return imap.markDone(imapCfg(), messages.map(m => m.uid));
  if (t === "microsoft") return msMark(messages.map(m => m.id));
  if (t === "google") return gMark(messages.map(m => m.id));
}
async function send(msg){
  const t = type();
  if (t === "microsoft") return msSend(msg);
  if (t === "google") return gSend(msg);
  return smtpSend(msg);
}
function canSend(){ const c = cfgMail(); return c.type === "microsoft" || c.type === "google" || (c.type === "imap" && !!c.smtpHost); }
async function test(){
  const t = type();
  if (t === "imap") { const r = await imap.test(imapCfg()); return "Boîte " + cfgMail().user + " accessible (" + r.box + ")."; }
  if (t === "microsoft") { const j = await ms(GRAPH + "/mailFolders/inbox?$select=totalItemCount"); return "Boîte Microsoft 365 accessible (" + j.totalItemCount + " mails dans la boîte de réception)."; }
  if (t === "google") { const j = await gg(GM + "/profile"); return "Boîte Gmail " + j.emailAddress + " accessible."; }
  return "Aucune boîte mail raccordée.";
}

module.exports = { fetchInvoices, markDone, send, canSend, test, type, LABEL };
