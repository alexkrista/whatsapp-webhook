'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Meta documentation checked 2026-11-30:
// https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/overview
// https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api
// https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages/status
// An accepted send is NOT evidence of delivery. biz_opaque_callback_data is a
// correlation reference, NOT a Meta-supported idempotency guarantee.
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const failure = (code, message, extra = {}) => Object.assign(new Error(message), {code, ...extra});

function referenceFor(channel, key) {
  if (typeof key !== 'string' || !key.trim() || key.length > 2048) throw failure('INVALID_REFERENCE', 'Unveränderliche Versandreferenz fehlt.');
  return 'kt_' + hash(channel + '\0' + key);
}
function emailAddress(value) {
  const address = String(value || '').trim();
  if (!/^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/.test(address) || address.length > 254) throw failure('INVALID_RECIPIENT', 'Einzelne E-Mail-Adresse erforderlich.');
  return address;
}
function phone(value) {
  const input = String(value || '').trim();
  if (!/^\+?[1-9][0-9]{6,14}$/.test(input)) throw failure('INVALID_RECIPIENT', 'WhatsApp-Nummer mit Landesvorwahl erforderlich.');
  return input.replace(/^\+/, '');
}
function textParameter(value) {
  if (typeof value !== 'string') throw failure('TEMPLATE_PARAMETER_MISSING', 'Parameter für WhatsApp-Vorlage fehlt.');
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text || text.length > 1024) throw failure('TEMPLATE_PARAMETER_INVALID', 'WhatsApp-Vorlagenparameter ist leer oder zu lang.');
  return text;
}

function createDeliveryAdapter(options = {}) {
  const {receiptDir, sendMail: transportMail, fetch: transportFetch = globalThis.fetch, token, phoneNumberId, apiVersion, templateMap = {}, deliveryAudit} = options;
  const clock = options.clock || (() => new Date());
  if (typeof receiptDir !== 'string' || !path.isAbsolute(receiptDir)) throw failure('CONFIGURATION', 'Absoluter Speicherpfad für Versandbelege erforderlich.');
  const timestamp = () => new Date(clock()).toISOString();

  function persist(file, row) {
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(row), {mode: 0o600, flag: 'wx'});
      fs.renameSync(tmp, file);
    } finally { fs.rmSync(tmp, {force: true}); }
  }

  async function dispatch(channel, key, content, recipient, submit) {
    const reference = referenceFor(channel, key);
    const fingerprint = hash(JSON.stringify(content));
    fs.mkdirSync(receiptDir, {recursive: true, mode: 0o700});
    const file = path.join(receiptDir, reference + '.json');
    const lockFile = path.join(receiptDir, reference + '.lock');
    let lock;
    try { lock = fs.openSync(lockFile, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') throw failure('SEND_IN_PROGRESS', 'Versand läuft oder muss nach einem Abbruch geprüft werden.', {reference, retryable: false});
      throw error;
    }
    try {
      let previous;
      try { previous = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw failure('RECEIPT_UNREADABLE', 'Versandbeleg kann nicht geprüft werden.', {reference, retryable: false}); }
      if (previous && previous.fingerprint !== fingerprint) throw failure('REFERENCE_REUSED', 'Versandreferenz gehört bereits zu einem anderen Nachrichteninhalt.', {reference, retryable: false});
      const resultFor = row => ({reference, status: 'accepted', deliveryStatus: 'pending', accepted: [recipient], messageId: row.providerMessageId, providerMessageId: row.providerMessageId, providerStatus: row.providerStatus, acceptedAt: row.acceptedAt, ...(row.auditPending ? {auditPending: true} : {})});
      if (previous?.status === 'accepted') return {...resultFor(previous), duplicateSuppressed: true};
      if (previous && !['rejected'].includes(previous.status)) throw failure('DELIVERY_UNKNOWN', 'Versandergebnis ist unklar. Vor erneutem Versand bitte prüfen.', {reference, retryable: false});
      const row = {version: 1, reference, channel, fingerprint, status: 'submitting', startedAt: timestamp()};
      persist(file, row);
      let sent;
      try { sent = await submit(reference); }
      catch (error) {
        row.status = error.definitelyRejected ? 'rejected' : 'unknown';
        row.updatedAt = timestamp();
        row.errorCode = /^[A-Z_]{1,50}$/.test(String(error.code || '')) ? error.code : 'TRANSPORT_ERROR';
        persist(file, row);
        if (error.definitelyRejected) throw error;
        throw failure('DELIVERY_UNKNOWN', 'Versandergebnis ist unklar. Vor erneutem Versand bitte prüfen.', {reference, retryable: false});
      }
      Object.assign(row, {status: 'accepted', providerMessageId: sent.providerMessageId, providerStatus: sent.providerStatus, acceptedAt: timestamp()});
      // Persist acknowledgement before optional audit work. An audit failure
      // must never trigger a duplicate outbound message.
      persist(file, row);
      if (channel === 'whatsapp' && deliveryAudit?.recordAccepted) {
        try { await deliveryAudit.recordAccepted({id: row.providerMessageId, to: recipient, payloadType: 'template', purpose: 'kristermin'}); }
        catch { row.auditPending = true; persist(file, row); }
      }
      return resultFor(row);
    } finally { fs.closeSync(lock); fs.rmSync(lockFile, {force: true}); }
  }

  async function sendMail(input = {}) {
    if (typeof transportMail !== 'function') throw failure('EMAIL_NOT_CONFIGURED', 'E-Mail-Versand ist nicht eingerichtet.');
    const to = emailAddress(input.to);
    const key = input.idempotencyKey || input.messageId;
    const reference = referenceFor('email', key);
    const subject = String(input.subject || '');
    const text = String(input.text || '');
    if (!subject || /[\r\n]/.test(subject) || !text) throw failure('INVALID_EMAIL', 'Betreff oder Nachricht ist ungültig.');
    const messageId = `<${reference}@kristermin.krista.at>`;
    return dispatch('email', key, {to, subject, text, messageId}, to, async () => {
      let result;
      try { result = await transportMail({to, subject, text, messageId}); }
      catch (error) {
        // Authentication/envelope rejection occurs before content acceptance.
        throw failure('SMTP_ERROR', 'E-Mail wurde vom Versanddienst nicht bestätigt.', {definitelyRejected: ['EAUTH', 'EENVELOPE'].includes(error.code)});
      }
      const accepted = Array.isArray(result?.accepted) ? result.accepted.map(value => String(typeof value === 'object' ? value.address : value).toLowerCase()) : [];
      if (!accepted.includes(to.toLowerCase())) throw failure('SMTP_REJECTED', 'E-Mail-Empfänger wurde nicht angenommen.', {definitelyRejected: Array.isArray(result?.accepted)});
      return {providerMessageId: String(result.messageId || messageId), providerStatus: 'accepted'};
    });
  }

  async function sendWhatsApp(input = {}) {
    if (typeof transportFetch !== 'function' || typeof token !== 'string' || !token.trim() || !/^[0-9]+$/.test(String(phoneNumberId || '')) || !/^v[0-9]{1,3}\.0$/.test(String(apiVersion || ''))) throw failure('WHATSAPP_NOT_CONFIGURED', 'WhatsApp-Absender, API-Version oder Zugang fehlen.');
    const to = phone(input.to), reference = referenceFor('whatsapp', input.idempotencyKey);
    const selected = Object.hasOwn(templateMap, input.kind) ? templateMap[input.kind] : null;
    if (!selected || selected.status !== 'APPROVED' || !/^[a-z0-9_]{1,512}$/.test(selected.name || '') || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(selected.language || '') || !Array.isArray(selected.bodyFields)) throw failure('TEMPLATE_NOT_CONFIGURED', 'Eine geprüfte, genehmigte WhatsApp-Vorlage für diesen Nachrichtentyp fehlt.');
    const fields = {...input.parameters, text: input.text};
    const parameters = selected.bodyFields.map(field => {
      const descriptor = typeof field === 'string' ? {field} : field;
      if (!descriptor || !Object.hasOwn(fields, descriptor.field)) throw failure('TEMPLATE_PARAMETER_MISSING', 'Parameter für WhatsApp-Vorlage fehlt.');
      if (descriptor.parameterName !== undefined && !/^[a-z_]+$/.test(descriptor.parameterName)) throw failure('TEMPLATE_PARAMETER_INVALID', 'Benannter WhatsApp-Parameter ist ungültig.');
      return {type: 'text', ...(descriptor.parameterName ? {parameter_name: descriptor.parameterName} : {}), text: textParameter(fields[descriptor.field])};
    });
    const template = {name: selected.name, language: {code: selected.language}, ...(parameters.length ? {components: [{type: 'body', parameters}]} : {})};
    const payload = {messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template, biz_opaque_callback_data: reference};
    const endpoint = `https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`;
    return dispatch('whatsapp', input.idempotencyKey, {endpoint, payload}, to, async () => {
      const response = await transportFetch(endpoint, {method: 'POST', headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, body: JSON.stringify(payload), signal: AbortSignal.timeout(options.timeoutMs || 15000)});
      let result;
      try { result = await response.json(); } catch { throw failure('META_RESPONSE_INVALID', 'WhatsApp-Antwort konnte nicht bestätigt werden.'); }
      if (!response.ok) throw failure('META_REJECTED', 'WhatsApp hat den Versand nicht angenommen.', {definitelyRejected: response.status >= 400 && response.status < 500, metaCode: Number.isSafeInteger(result?.error?.code) ? result.error.code : null});
      const message = result?.messages?.[0];
      if (typeof message?.id !== 'string' || !message.id.startsWith('wamid.') || message.id.length > 512) throw failure('META_RESPONSE_INVALID', 'WhatsApp hat keine gültige Nachrichtenbestätigung geliefert.');
      const providerStatus = message.message_status || 'accepted';
      if (!['accepted', 'held_for_quality_assessment', 'paused'].includes(providerStatus)) throw failure('META_RESPONSE_INVALID', 'WhatsApp-Status muss geprüft werden.');
      return {providerMessageId: message.id, providerStatus};
    });
  }

  return {sendMail, sendWhatsApp};
}

module.exports = {createDeliveryAdapter, referenceFor};
