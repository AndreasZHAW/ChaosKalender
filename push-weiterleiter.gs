/**
 * ChaosKalender – Push-Weiterleiter (Google Apps Script)
 * Version 1 · 01.01.2027
 *
 * Warum: ntfy.sh nimmt seit Mitte Dezember 2026 keine Nachrichten mehr direkt
 * von Webseiten an. Von einem Server aus ist das Senden weiterhin erlaubt.
 * Dieses Script ist dieser "Server": Der ChaosKalender schickt ihm die
 * Push-Nachricht, das Script prüft sie und gibt sie an ntfy.sh weiter.
 *
 * Sicherheit:
 *  - Angenommen wird nur, wer im ChaosKalender angemeldet UND freigeschaltet
 *    ist (Prüfung des Firebase-Anmeldeschlüssels bei Google).
 *  - Gesendet wird nur an Push-Kanäle, die wirklich einer Person im
 *    ChaosKalender gehören – niemand kann das Script für fremde Kanäle oder
 *    Spam benutzen.
 *  - Höchstens 120 Nachrichten pro Person und Stunde.
 *  - Das Script hat KEINE eigenen Rechte an der Datenbank: Es liest nur mit
 *    dem Anmeldeschlüssel der sendenden Person, also genau das, was diese
 *    Person im Kalender auch sehen darf.
 *  - Es speichert keine Nachrichten.
 *
 * Einrichten: siehe Anleitung "Push-Weiterleiter einrichten".
 */

const FIREBASE_API_KEY = 'AIzaSyCEh6YXaspT0sXaOA2PKFgfBPzr7XDFSoc'; // öffentlicher Web-Schlüssel (steht auch im Kalender)
const FIREBASE_PROJEKT = 'chaoskalender-e5f88';
const KALENDER_ADRESSE = 'https://andreaszhaw.github.io/ChaosKalender';
const NTFY = 'https://ntfy.sh';
const MAX_PRO_STUNDE = 120;

function doPost(e) {
  try {
    const d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const uid = angemeldetePerson(d.idToken);
    if (!uid) return antwort({ ok: false, fehler: 'nicht angemeldet' });
    if (!istAktiv(uid, d.idToken)) return antwort({ ok: false, fehler: 'Konto nicht freigeschaltet' });

    const topic = String(d.topic || '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(topic)) return antwort({ ok: false, fehler: 'ungültiger Kanal' });
    if (!kanalGehoertZurFamilie(topic, d.idToken)) return antwort({ ok: false, fehler: 'unbekannter Kanal' });
    if (!imLimit(uid)) return antwort({ ok: false, fehler: 'zu viele Nachrichten – bitte später nochmals' });

    const aktion = String(d.aktion || 'senden');
    if (aktion === 'loeschen') {
      const seq = String(d.sequence_id || '');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(seq)) return antwort({ ok: false, fehler: 'ungültige Nummer' });
      const r = UrlFetchApp.fetch(NTFY + '/' + topic + '/' + seq, { method: 'delete', muteHttpExceptions: true });
      const c = r.getResponseCode();
      return antwort({ ok: c < 300 || c === 404, status: c });
    }

    const msg = {
      topic: topic,
      title: String(d.title || 'ChaosKalender').slice(0, 120),
      message: String(d.message || ' ').slice(0, 1000),
      priority: 4,
      tags: [aktion === 'planen' ? 'alarm_clock' : 'date']
    };
    const click = String(d.click || '');
    if ((click === KALENDER_ADRESSE || click.indexOf(KALENDER_ADRESSE + '/') === 0 || click.indexOf(KALENDER_ADRESSE + '#') === 0) && click.length < 400) msg.click = click;
    if (aktion === 'planen') {
      const seq = String(d.sequence_id || '');
      const delay = String(d.delay || '');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(seq) || !/^\d{9,11}$/.test(delay)) return antwort({ ok: false, fehler: 'ungültige Planung' });
      msg.sequence_id = seq;
      msg.delay = delay;
    }
    const r = UrlFetchApp.fetch(NTFY + '/', {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(msg), muteHttpExceptions: true
    });
    const c = r.getResponseCode();
    return antwort({ ok: c < 300, status: c, info: c < 300 ? '' : r.getContentText().slice(0, 200) });
  } catch (err) {
    return antwort({ ok: false, fehler: String(err && err.message || err).slice(0, 200) });
  }
}

/* Kurzer Test im Browser: Die Adresse des Scripts öffnen -> "bereit". */
function doGet() {
  return antwort({ ok: true, info: 'ChaosKalender Push-Weiterleiter bereit' });
}

function antwort(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

/* Prüft den Anmeldeschlüssel bei Google und gibt die Personen-ID zurück. */
function angemeldetePerson(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 4000) return null;
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken));
  const gemerkt = cache.get(key);
  if (gemerkt) return gemerkt;
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) return null;
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  if (!u || !u.localId) return null;
  cache.put(key, u.localId, 1800); // 30 Minuten merken
  return u.localId;
}

function firestore(pfad, idToken, optionen) {
  const o = Object.assign({ muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + idToken } }, optionen || {});
  return UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + FIREBASE_PROJEKT + '/databases/(default)/documents' + pfad, o);
}

function istAktiv(uid, idToken) {
  const cache = CacheService.getScriptCache();
  if (cache.get('aktiv_' + uid)) return true;
  const r = firestore('/users/' + encodeURIComponent(uid), idToken);
  if (r.getResponseCode() !== 200) return false;
  const f = (JSON.parse(r.getContentText()).fields || {});
  const ok = f.status && f.status.stringValue === 'active';
  if (ok) cache.put('aktiv_' + uid, '1', 600);
  return ok;
}

function kanalGehoertZurFamilie(topic, idToken) {
  const cache = CacheService.getScriptCache();
  if (cache.get('kanal_' + topic)) return true;
  const r = firestore(':runQuery', idToken, {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'users' }],
      where: { fieldFilter: { field: { fieldPath: 'ntfyKanal' }, op: 'EQUAL', value: { stringValue: topic } } },
      limit: 1
    } })
  });
  if (r.getResponseCode() !== 200) return false;
  const treffer = JSON.parse(r.getContentText()).some(function (x) { return x && x.document; });
  if (treffer) cache.put('kanal_' + topic, '1', 600);
  return treffer;
}

function imLimit(uid) {
  const cache = CacheService.getScriptCache();
  const key = 'n_' + uid + '_' + Math.floor(Date.now() / 3600000);
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 3700);
  return n <= MAX_PRO_STUNDE;
}
