/**
 * Mesmer Gmail labeller.
 *
 * Every 15 minutes, checks new inbox mail with the Mesmer AI-text detector and labels each message
 * Mesmer/AI, Mesmer/Mixed or Mesmer/Human. It only adds labels: nothing is moved, archived or deleted.
 *
 * Setup: paste this whole file into a new Apps Script project, then run `setup` once and approve.
 * To stop: run `uninstall`.
 */

const MESMER_URL = 'https://vrbm.net/mesmer-3f52212c/k/4f-GvFgwWO4Ds2PGmNPqnz8TXcpBp41K/api/detect';

const THRESHOLD = 0.80;          // AI only when the model is at least this confident
const MIN_WORDS = 60;            // shorter messages can't be judged reliably
const MAX_PER_RUN = 20;          // threads scored per run
const SEARCH = 'in:inbox newer_than:2d -from:me -category:promotions -category:social -label:Mesmer/AI -label:Mesmer/Mixed -label:Mesmer/Human';

const LABEL_AI = 'Mesmer/AI';
const LABEL_MIXED = 'Mesmer/Mixed';
const LABEL_HUMAN = 'Mesmer/Human';

const AUTOMATED = /(no-?reply|do-?not-?reply|notifications?@|mailer-daemon|bounce|alerts?@|receipts?@|billing@|support@.*zendesk)/i;

function setup() {
  [LABEL_AI, LABEL_MIXED, LABEL_HUMAN].forEach(getLabel_);
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'scan')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('scan').timeBased().everyMinutes(15).create();
  scan();
  Logger.log('Mesmer is set up. New mail will be checked every 15 minutes.');
}

function uninstall() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'scan')
    .forEach(t => ScriptApp.deleteTrigger(t));
  Logger.log('Mesmer stopped. Labels already applied were left in place.');
}

function scan() {
  const me = Session.getActiveUser().getEmail().toLowerCase();
  const skippedIds = loadSkipped_();
  const threads = GmailApp.search(SEARCH, 0, 100).filter(t => !skippedIds[t.getId()]).slice(0, MAX_PER_RUN);
  if (!threads.length) return;

  const toScore = [];   // {thread, text}
  const skipped = [];
  threads.forEach(thread => {
    const msgs = thread.getMessages();
    let msg = null;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].getFrom().toLowerCase().indexOf(me) === -1) { msg = msgs[i]; break; }
    }
    if (!msg || AUTOMATED.test(msg.getFrom())) { skipped.push(thread); return; }
    const text = stripQuoted_(msg.getPlainBody() || '');
    if (wordCount_(text) < MIN_WORDS) { skipped.push(thread); return; }
    toScore.push({ thread: thread, text: text.slice(0, 20000) });
  });

  skipped.forEach(t => { skippedIds[t.getId()] = Date.now(); });   // short or automated: remember, don't label
  saveSkipped_(skippedIds);
  if (!toScore.length) return;

  // The service accepts up to 20 texts / 60,000 characters per request.
  const batches = [];
  let cur = [], size = 0;
  toScore.forEach(item => {
    if (cur.length && (cur.length >= 20 || size + item.text.length > 60000)) { batches.push(cur); cur = []; size = 0; }
    cur.push(item); size += item.text.length;
  });
  if (cur.length) batches.push(cur);

  for (const batch of batches) {
    const resp = UrlFetchApp.fetch(MESMER_URL, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ texts: batch.map(b => b.text) }),
      muteHttpExceptions: true,
    });
    const code = resp.getResponseCode();
    if (code === 503 || code === 429 || code >= 500) {
      Logger.log('Mesmer is busy or warming up (' + code + '); will retry next run.');
      return;   // leave these unchecked so the next run picks them up
    }
    if (code !== 200) { Logger.log('Mesmer error ' + code + ': ' + resp.getContentText().slice(0, 200)); return; }
    const results = JSON.parse(resp.getContentText()).results || [];
    batch.forEach((item, i) => {
      const p = (results[i] && results[i].probs) || {};
      const label = (p.ai || 0) >= THRESHOLD ? LABEL_AI : (p.human || 0) >= 0.5 ? LABEL_HUMAN : LABEL_MIXED;
      item.thread.addLabel(getLabel_(label));
    });
  }
}

function stripQuoted_(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^On .+wrote:\s*$/.test(line) || /^-{2,}\s*Original Message/i.test(line) || /^From: .+/.test(line) && out.length > 3) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').trim();
}

// Threads skipped as short or automated, kept for 3 days so they aren't re-read every run.
function loadSkipped_() {
  const raw = PropertiesService.getUserProperties().getProperty('mesmerSkipped');
  const ids = raw ? JSON.parse(raw) : {}, cutoff = Date.now() - 3 * 864e5;
  Object.keys(ids).forEach(k => { if (ids[k] < cutoff) delete ids[k]; });
  return ids;
}
function saveSkipped_(ids) { PropertiesService.getUserProperties().setProperty('mesmerSkipped', JSON.stringify(ids)); }

function wordCount_(s) { return (s.match(/\S+/g) || []).length; }

const labelCache_ = {};
function getLabel_(name) {
  if (!labelCache_[name]) labelCache_[name] = GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
  return labelCache_[name];
}
