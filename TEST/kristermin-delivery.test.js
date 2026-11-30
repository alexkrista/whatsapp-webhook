'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createDeliveryAdapter, referenceFor} = require('../kristermin-delivery');

function fixture(t, extra = {}) {
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kristermin-delivery-'));
  t.after(() => fs.rmSync(receiptDir, {recursive: true, force: true}));
  const calls = [], audits = [];
  const options = {
    receiptDir, token: 'fake-token', phoneNumberId: '123456', apiVersion: 'v22.0',
    templateMap: {reminder: {name: 'approved_test_reminder', language: 'de', status: 'APPROVED', bodyFields: ['text']}},
    fetch: async (url, options) => {calls.push({url, options}); return {ok: true, status: 200, json: async () => ({messages: [{id: 'wamid.test', message_status: 'accepted'}]})};},
    sendMail: async input => {calls.push(input); return {accepted: [input.to], messageId: input.messageId};},
    deliveryAudit: {recordAccepted: async input => audits.push(input)},
    ...extra
  };
  return {adapter: createDeliveryAdapter(options), options, calls, audits, receiptDir};
}
const wa = {to: '+436601234567', kind: 'reminder', text: 'Ihr Termin\n morgen um 10 Uhr', idempotencyKey: 'appointment-a:1:reminder:customer:whatsapp'};
const mail = {to: 'customer@example.test', subject: 'Ihr Termin', text: 'Ihr Passwort: sample-private-secret', idempotencyKey: 'appointment-a:1:reminder:customer:email'};

test('WhatsApp only sends configured approved templates and returns pending delivery with audit correlation', async t => {
  const f = fixture(t), result = await f.adapter.sendWhatsApp(wa);
  assert.equal(f.calls.length, 1);
  const sent = f.calls[0], payload = JSON.parse(sent.options.body);
  assert.equal(sent.url, 'https://graph.facebook.com/v22.0/123456/messages');
  assert.equal(sent.options.headers.Authorization, 'Bearer fake-token');
  assert.equal(payload.type, 'template'); assert.equal(payload.text, undefined);
  assert.equal(payload.template.language.code, 'de');
  assert.equal(payload.template.components[0].parameters[0].text, 'Ihr Termin morgen um 10 Uhr');
  assert.equal(payload.biz_opaque_callback_data, referenceFor('whatsapp', wa.idempotencyKey));
  assert.equal(result.status, 'accepted'); assert.equal(result.deliveryStatus, 'pending');
  assert.equal(result.providerMessageId, 'wamid.test'); assert.equal(result.delivered, undefined);
  assert.equal(f.audits[0].payloadType, 'template'); assert.equal(f.audits[0].purpose, 'kristermin');
});

test('missing, unapproved or incomplete template configuration blocks sends without free-text fallback', async t => {
  for (const templateMap of [{}, {reminder: {name: 'test', language: 'de', status: 'PENDING', bodyFields: ['text']}}, {reminder: {name: 'test', language: 'de', status: 'APPROVED'}}]) {
    const f = fixture(t, {templateMap});
    await assert.rejects(f.adapter.sendWhatsApp(wa), {code: 'TEMPLATE_NOT_CONFIGURED'}); assert.equal(f.calls.length, 0);
  }
  const f = fixture(t, {token: ''}); await assert.rejects(f.adapter.sendWhatsApp(wa), {code: 'WHATSAPP_NOT_CONFIGURED'}); assert.equal(f.calls.length, 0);
});

test('named template parameters require supplied values and preserve configured positions', async t => {
  const f = fixture(t, {templateMap: {reminder: {name: 'appointment_test', language: 'de', status: 'APPROVED', bodyFields: [{field: 'number', parameterName: 'appointment_number'}, {field: 'time', parameterName: 'appointment_time'}]}}});
  await assert.rejects(f.adapter.sendWhatsApp(wa), {code: 'TEMPLATE_PARAMETER_MISSING'});
  await f.adapter.sendWhatsApp({...wa, parameters: {number: 'T-123', time: '10:00'}});
  assert.deepEqual(JSON.parse(f.calls[0].options.body).template.components[0].parameters, [{type: 'text', parameter_name: 'appointment_number', text: 'T-123'}, {type: 'text', parameter_name: 'appointment_time', text: '10:00'}]);
});

test('accepted receipt survives restart, suppresses duplicate send and rejects reuse with changed contents', async t => {
  const f = fixture(t); const first = await f.adapter.sendWhatsApp(wa);
  const restarted = createDeliveryAdapter(f.options); const second = await restarted.sendWhatsApp(wa);
  assert.equal(f.calls.length, 1); assert.equal(second.duplicateSuppressed, true); assert.equal(first.reference, second.reference);
  await assert.rejects(restarted.sendWhatsApp({...wa, text: 'Geänderter Termin'}), {code: 'REFERENCE_REUSED'});
  await assert.rejects(restarted.sendWhatsApp({...wa, to: '+436601234568'}), {code: 'REFERENCE_REUSED'});
  assert.equal(f.calls.length, 1);
});

test('SMTP passes a stable Message-ID and records acceptance rather than mailbox delivery', async t => {
  const f = fixture(t), result = await f.adapter.sendMail(mail);
  assert.equal(result.status, 'accepted'); assert.equal(result.deliveryStatus, 'pending');
  assert.equal(f.calls[0].messageId, `<${referenceFor('email', mail.idempotencyKey)}@kristermin.krista.at>`);
  await createDeliveryAdapter(f.options).sendMail(mail); assert.equal(f.calls.length, 1);
  const receipt = fs.readFileSync(path.join(f.receiptDir, result.reference + '.json'), 'utf8');
  for (const secret of ['sample-private-secret', 'customer@example.test', 'fake-token']) assert.equal(receipt.includes(secret), false);
});

test('SMTP rejects absent or incorrect accepted-recipient results instead of reporting success', async t => {
  const f = fixture(t, {sendMail: async () => ({accepted: ['someone-else@example.test'], rejected: [mail.to]})});
  await assert.rejects(f.adapter.sendMail(mail), {code: 'SMTP_REJECTED'});
  const g = fixture(t, {sendMail: async () => null});
  await assert.rejects(g.adapter.sendMail(mail), {code: 'DELIVERY_UNKNOWN'});
});

test('network ambiguity is persisted and never automatically resends, even after restart', async t => {
  let sends = 0;
  const f = fixture(t, {fetch: async () => {sends++; throw new Error('socket failed with private-secret');}});
  await assert.rejects(f.adapter.sendWhatsApp(wa), {code: 'DELIVERY_UNKNOWN', retryable: false});
  await assert.rejects(createDeliveryAdapter(f.options).sendWhatsApp(wa), {code: 'DELIVERY_UNKNOWN'});
  assert.equal(sends, 1);
  const receipt = fs.readFileSync(path.join(f.receiptDir, referenceFor('whatsapp', wa.idempotencyKey) + '.json'), 'utf8');
  assert.equal(receipt.includes('private-secret'), false); assert.equal(JSON.parse(receipt).status, 'unknown');
});

test('explicit Meta rejection can be retried with the same immutable payload, without exposing raw response errors', async t => {
  let sends = 0;
  const f = fixture(t, {fetch: async () => {sends++; return sends === 1 ? {ok: false, status: 429, json: async () => ({error: {code: 130429, message: 'private response'}})} : {ok: true, json: async () => ({messages: [{id: 'wamid.retry'}]})};}});
  await assert.rejects(f.adapter.sendWhatsApp(wa), error => error.code === 'META_REJECTED' && error.metaCode === 130429 && !error.message.includes('private response'));
  const result = await f.adapter.sendWhatsApp(wa); assert.equal(sends, 2); assert.equal(result.deliveryStatus, 'pending');
});

test('held quality assessment and paused messages remain pending rather than being resent', async t => {
  for (const status of ['held_for_quality_assessment', 'paused']) {
    const f = fixture(t, {fetch: async () => ({ok: true, json: async () => ({messages: [{id: 'wamid.held', message_status: status}]})})});
    const result = await f.adapter.sendWhatsApp(wa); assert.equal(result.providerStatus, status); assert.equal(result.deliveryStatus, 'pending');
    assert.equal((await f.adapter.sendWhatsApp(wa)).duplicateSuppressed, true);
  }
});

test('audit failure after provider acceptance cannot cause a duplicate delivery', async t => {
  const f = fixture(t, {deliveryAudit: {recordAccepted: async () => {throw Error('disk error');}}});
  const first = await f.adapter.sendWhatsApp(wa); assert.equal(first.auditPending, true);
  const second = await createDeliveryAdapter(f.options).sendWhatsApp(wa); assert.equal(second.auditPending, true); assert.equal(f.calls.length, 1);
});

test('concurrent attempts sharing a receipt do not send twice', async t => {
  let resolve, sends = 0;
  const f = fixture(t, {fetch: async () => {sends++; await new Promise(r => {resolve = r;}); return {ok: true, json: async () => ({messages: [{id: 'wamid.concurrent'}]})};}});
  const first = f.adapter.sendWhatsApp(wa);
  await assert.rejects(createDeliveryAdapter(f.options).sendWhatsApp(wa), {code: 'SEND_IN_PROGRESS'});
  resolve(); await first; assert.equal(sends, 1);
});

test('invalid recipients and missing job references cannot reach a transport', async t => {
  const f = fixture(t);
  await assert.rejects(f.adapter.sendMail({...mail, to: 'a@example.test,b@example.test'}), {code: 'INVALID_RECIPIENT'});
  await assert.rejects(f.adapter.sendWhatsApp({...wa, to: '06601234567'}), {code: 'INVALID_RECIPIENT'});
  await assert.rejects(f.adapter.sendWhatsApp({...wa, idempotencyKey: ''}), {code: 'INVALID_REFERENCE'});
  assert.equal(f.calls.length, 0);
});
