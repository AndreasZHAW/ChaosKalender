/**
 * ChaosKalender – Push-Weiterleiter (Google Apps Script)
 * Version 2.1 · 01.01.2027 – Web-Push direkt aufs Handy, ohne ntfy
 *
 * Was es macht:
 *  - Der ChaosKalender verschlüsselt jede Mitteilung selbst (nur das Ziel-Gerät
 *    kann sie lesen) und schickt sie hierher.
 *  - Dieses Script unterschreibt sie mit dem geheimen Familien-Schlüssel
 *    (VAPID) und gibt sie an den Push-Dienst des Handys weiter
 *    (Google/Android, Apple/iPhone, Mozilla/Firefox, Microsoft).
 *  - Erinnerungen ("in X Stunden übernimmst du die Kinder") werden hier
 *    gespeichert und alle 10 Minuten zur richtigen Zeit verschickt.
 *
 * Sicherheit:
 *  - Angenommen wird nur, wer im ChaosKalender angemeldet UND freigeschaltet ist.
 *  - Gesendet wird nur an Geräte, die im ChaosKalender angemeldet sind
 *    (Sammlung push_abos).
 *  - Der geheime Schlüssel bleibt hier im Script (Script-Eigenschaften) und
 *    verlässt es nie. Der Inhalt der Mitteilungen ist verschlüsselt – das
 *    Script kann ihn nicht lesen.
 *  - Höchstens 200 Mitteilungen pro Person und Stunde.
 *  - Keine eigenen Datenbank-Rechte: gelesen wird nur mit der Anmeldung der
 *    sendenden Person.
 *
 * EINMALIG: Oben in der Funktionsauswahl "einrichten" wählen und auf
 * "Ausführen" klicken (erstellt den Schlüssel und den 10-Minuten-Zeitplan).
 */

const FIREBASE_API_KEY = 'AIzaSyCEh6YXaspT0sXaOA2PKFgfBPzr7XDFSoc'; // öffentlicher Web-Schlüssel (steht auch im Kalender)
const FIREBASE_PROJEKT = 'chaoskalender-e5f88';
const KALENDER_ADRESSE = 'https://andreaszhaw.github.io/ChaosKalender';
const MAX_PRO_STUNDE = 200;
const PUSH_HOST_RE = /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9.-]+\.notify\.windows\.com|[a-z0-9.-]+\.push\.apple\.com)\/[A-Za-z0-9_:\/.%=+-]{10,800}$/;

/* Grosse Zahlen: Apps Script versteht die Kurzschreibweise (Zahl mit n am Ende) nicht, darum als BigInt(...). */
const B0 = BigInt(0), B1 = BigInt(1), B2 = BigInt(2), B3 = BigInt(3), B4 = BigInt(4), B8 = BigInt(8), B255 = BigInt(255);

/* ================= Einrichten (einmal im Editor ausführen) ================= */
function einrichten() {
  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('vapid_d')) {
    let d = B0;
    while (d <= B0 || d >= EC.n) {
      const seed = [Utilities.getUuid(), Utilities.getUuid(), Utilities.getUuid(), String(Date.now()), String(Math.random())].join('|');
      d = bytesZuZahl(sha256(seed));
    }
    const Q = ecMal(d, [EC.gx, EC.gy]);
    const pub = [4].concat(zahlZuBytes(Q[0]), zahlZuBytes(Q[1]));
    p.setProperty('vapid_d', d.toString(16));
    p.setProperty('vapid_pub', b64url(pub));
  }
  const da = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'zeitplanAusfuehren'; });
  if (!da) ScriptApp.newTrigger('zeitplanAusfuehren').timeBased().everyMinutes(10).create();
  Logger.log('Fertig. Öffentlicher Schlüssel: ' + p.getProperty('vapid_pub'));
}

/* ================= Web-Anfragen ================= */
function doGet(e) {
  const pub = PropertiesService.getScriptProperties().getProperty('vapid_pub') || '';
  if (e && e.parameter && e.parameter.aktion === 'schluessel') return antwort({ ok: !!pub, publicKey: pub, fehler: pub ? '' : 'einrichten noch nicht ausgeführt' });
  return antwort({ ok: !!pub, info: pub ? 'ChaosKalender Push-Weiterleiter bereit (v2)' : 'Bitte im Script einmal "einrichten" ausführen', version: 2 });
}

function doPost(e) {
  try {
    const d = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const uid = angemeldetePerson(d.idToken);
    if (!uid) return antwort({ ok: false, fehler: 'nicht angemeldet' });
    if (!istAktiv(uid, d.idToken)) return antwort({ ok: false, fehler: 'Konto nicht freigeschaltet' });
    if (!PropertiesService.getScriptProperties().getProperty('vapid_d')) return antwort({ ok: false, fehler: 'Weiterleiter: einrichten noch nicht ausgeführt' });
    const aktion = String(d.aktion || '');

    // Erinnerungen gehören der Person, die sie bekommt ("fuer"). Jedes Familien-Gerät
    // darf sie planen/ändern – so stimmen sie auch, wenn die Person selbst länger
    // nicht in den Kalender schaut. Gleiche Nummer = wird ersetzt, nie doppelt.
    const fuer = String(d.fuer || '');
    if (aktion === 'loeschen') {
      const seq = String(d.seq || '');
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(seq) || !/^[A-Za-z0-9_-]{1,128}$/.test(fuer)) return antwort({ ok: false, fehler: 'ungültige Nummer' });
      PropertiesService.getScriptProperties().deleteProperty('plan_' + fuer + '_' + seq);
      return antwort({ ok: true });
    }

    const ziele = Array.isArray(d.ziele) ? d.ziele.slice(0, 40) : [];
    if (!ziele.length) return antwort({ ok: false, fehler: 'keine Ziele' });
    for (let i = 0; i < ziele.length; i++) {
      const z = ziele[i];
      if (!z || !PUSH_HOST_RE.test(String(z.endpoint || '')) || !/^[A-Za-z0-9_-]{100,6000}$/.test(String(z.body || ''))) return antwort({ ok: false, fehler: 'ungültiges Ziel' });
    }
    const abos = familienAbos(d.idToken);
    if (!abos) return antwort({ ok: false, fehler: 'Geräteliste nicht lesbar' });

    if (aktion === 'planen') {
      const seq = String(d.seq || '');
      const um = Number(d.um);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(seq) || !(um > Date.now() - 60000) || um > Date.now() + 8 * 86400000) return antwort({ ok: false, fehler: 'ungültige Planung' });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(fuer)) return antwort({ ok: false, fehler: 'ungültige Person' });
      for (let i = 0; i < ziele.length; i++) if (abos[ziele[i].endpoint] !== fuer) return antwort({ ok: false, fehler: 'Gerät gehört nicht zu dieser Person' });
      if (!imLimit(uid, 1)) return antwort({ ok: false, fehler: 'zu viele Anfragen – bitte später nochmals' });
      const props = PropertiesService.getScriptProperties();
      const meine = Object.keys(props.getProperties()).filter(function (k) { return k.indexOf('plan_' + fuer + '_') === 0; });
      if (meine.length >= 40 && !props.getProperty('plan_' + fuer + '_' + seq)) return antwort({ ok: false, fehler: 'zu viele geplante Erinnerungen' });
      const wert = JSON.stringify({ um: um, ziele: ziele.map(function (z) { return { endpoint: z.endpoint, body: z.body }; }) });
      if (wert.length > 8500) return antwort({ ok: false, fehler: 'Erinnerung zu gross' });
      props.setProperty('plan_' + fuer + '_' + seq, wert);
      return antwort({ ok: true });
    }

    if (aktion === 'push') {
      for (let i = 0; i < ziele.length; i++) if (!abos[ziele[i].endpoint]) return antwort({ ok: false, fehler: 'unbekanntes Gerät' });
      if (!imLimit(uid, ziele.length)) return antwort({ ok: false, fehler: 'zu viele Mitteilungen – bitte später nochmals' });
      const ergebnisse = ziele.map(function (z) { return { endpoint: z.endpoint, status: sendeWebPush(z.endpoint, z.body, d.dringend === false ? 'normal' : 'high') }; });
      return antwort({ ok: true, ergebnisse: ergebnisse });
    }
    return antwort({ ok: false, fehler: 'unbekannte Aktion' });
  } catch (err) {
    return antwort({ ok: false, fehler: String(err && err.message || err).slice(0, 200) });
  }
}

/* Läuft alle 10 Minuten: fällige Erinnerungen verschicken. */
function zeitplanAusfuehren() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const alle = props.getProperties();
    const jetzt = Date.now();
    Object.keys(alle).forEach(function (k) {
      if (k.indexOf('plan_') !== 0) return;
      let p = null; try { p = JSON.parse(alle[k]); } catch (e) { }
      if (!p || !p.um) { props.deleteProperty(k); return; }
      if (p.um > jetzt + 5 * 60000) return;            // noch nicht fällig (5 Min. Spielraum)
      props.deleteProperty(k);
      if (p.um < jetzt - 6 * 3600000) return;          // viel zu alt -> verwerfen
      (p.ziele || []).forEach(function (z) { try { sendeWebPush(z.endpoint, z.body, 'high'); } catch (e) { } });
    });
  } finally { lock.releaseLock(); }
}

/* ================= Web-Push ================= */
function sendeWebPush(endpoint, bodyB64, dringlichkeit) {
  const m = endpoint.match(/^https:\/\/[^\/]+/);
  const r = UrlFetchApp.fetch(endpoint, {
    method: 'post',
    contentType: 'application/octet-stream',
    payload: b64urlZuBytes(bodyB64),
    headers: { Authorization: vapidKopf(m[0]), 'Content-Encoding': 'aes128gcm', TTL: '86400', Urgency: dringlichkeit || 'high' },
    muteHttpExceptions: true
  });
  return r.getResponseCode();   // 201 = angenommen, 404/410 = Gerät abgemeldet
}

function vapidKopf(aud) {
  const cache = CacheService.getScriptCache();
  const key = 'jwt_' + aud;
  let jwt = cache.get(key);
  if (!jwt) {
    const props = PropertiesService.getScriptProperties();
    const kopf = b64url(textBytes(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
    const daten = b64url(textBytes(JSON.stringify({ aud: aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: KALENDER_ADRESSE })));
    const sig = ecdsaSign(BigInt('0x' + props.getProperty('vapid_d')), textBytes(kopf + '.' + daten));
    jwt = kopf + '.' + daten + '.' + b64url(sig);
    cache.put(key, jwt, 6 * 3600);
  }
  return 'vapid t=' + jwt + ', k=' + PropertiesService.getScriptProperties().getProperty('vapid_pub');
}

/* ================= Prüfungen ================= */
function antwort(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function angemeldetePerson(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 4000) return null;
  const cache = CacheService.getScriptCache();
  const key = 'tok_' + b64url(sha256(idToken));
  const gemerkt = cache.get(key);
  if (gemerkt) return gemerkt;
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify({ idToken: idToken }), muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) return null;
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  if (!u || !u.localId) return null;
  cache.put(key, u.localId, 1800);
  return u.localId;
}

function firestore(pfad, idToken) {
  return UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + FIREBASE_PROJEKT + '/databases/(default)/documents' + pfad,
    { muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + idToken } });
}

function istAktiv(uid, idToken) {
  const cache = CacheService.getScriptCache();
  if (cache.get('aktiv_' + uid)) return true;
  const r = firestore('/users/' + encodeURIComponent(uid), idToken);
  if (r.getResponseCode() !== 200) return false;
  const f = (JSON.parse(r.getContentText()).fields || {});
  const ok = !!(f.status && f.status.stringValue === 'active');
  if (ok) cache.put('aktiv_' + uid, '1', 600);
  return ok;
}

/* Alle angemeldeten Geräte der Familie: { endpoint: uid } */
function familienAbos(idToken) {
  const r = firestore('/push_abos?pageSize=100', idToken);
  if (r.getResponseCode() !== 200) return null;
  const out = {};
  (JSON.parse(r.getContentText()).documents || []).forEach(function (doc) {
    const uid = String(doc.name || '').split('/').pop();
    const liste = (((doc.fields || {}).abos || {}).arrayValue || {}).values || [];
    liste.forEach(function (v) {
      const f = (v.mapValue || {}).fields || {};
      const ep = f.endpoint && f.endpoint.stringValue;
      if (ep) out[ep] = uid;
    });
  });
  return out;
}

function imLimit(uid, anzahl) {
  const cache = CacheService.getScriptCache();
  const key = 'n_' + uid + '_' + Math.floor(Date.now() / 3600000);
  const n = Number(cache.get(key) || 0) + (anzahl || 1);
  cache.put(key, String(n), 3700);
  return n <= MAX_PRO_STUNDE;
}

/* ================= Hilfsfunktionen: Bytes, Base64, SHA-256, HMAC ================= */
function ub(a) { return a.map(function (x) { return x & 255; }); }          // Google liefert Bytes mit Vorzeichen
function sb(a) { return a.map(function (x) { return x > 127 ? x - 256 : x; }); }
function textBytes(s) { return ub(Utilities.newBlob(s).getBytes()); }
function sha256(x) { return ub(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, typeof x === 'string' ? x : sb(x))); }
function hmac(key, data) { return ub(Utilities.computeHmacSha256Signature(sb(data), sb(key))); }
function b64url(bytes) { return Utilities.base64EncodeWebSafe(sb(bytes)).replace(/=+$/, ''); }
function b64urlZuBytes(s) { while (s.length % 4) s += '='; return Utilities.base64DecodeWebSafe(s); }
function bytesZuZahl(b) { let n = B0; for (let i = 0; i < b.length; i++) n = (n << B8) | BigInt(b[i]); return n; }
function zahlZuBytes(n) { const out = []; for (let i = 0; i < 32; i++) { out.unshift(Number(n & B255)); n >>= B8; } return out; }

/* ================= ECDSA P-256 (ES256) ================= */
const EC = {
  p: BigInt('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
  n: BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
  gx: BigInt('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
  gy: BigInt('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')
};
function md(a, m) { const r = a % m; return r < B0 ? r + m : r; }
function modPow(b, e, m) { let r = B1; b = md(b, m); while (e > B0) { if (e & B1) r = r * b % m; b = b * b % m; e >>= B1; } return r; }
function inv(a, m) { return modPow(a, m - B2, m); }
function jDbl(P) {
  if (!P) return null;
  const p = EC.p, X = P[0], Y = P[1], Z = P[2];
  if (Y === B0) return null;
  const delta = Z * Z % p, gamma = Y * Y % p, beta = X * gamma % p;
  const alpha = B3 * md(X - delta, p) % p * ((X + delta) % p) % p;
  const X3 = md(alpha * alpha - B8 * beta, p);
  const Z3 = md((Y + Z) * (Y + Z) - gamma - delta, p);
  const Y3 = md(alpha * md(B4 * beta - X3, p) - B8 * gamma * gamma, p);
  return [X3, Y3, Z3];
}
function jAdd(P, Q) {
  if (!P) return Q; if (!Q) return P;
  const p = EC.p;
  const Z1Z1 = P[2] * P[2] % p, Z2Z2 = Q[2] * Q[2] % p;
  const U1 = P[0] * Z2Z2 % p, U2 = Q[0] * Z1Z1 % p;
  const S1 = P[1] * Q[2] % p * Z2Z2 % p, S2 = Q[1] * P[2] % p * Z1Z1 % p;
  if (U1 === U2) return S1 === S2 ? jDbl(P) : null;
  const H = md(U2 - U1, p), I = B4 * H * H % p, J = H * I % p, r = B2 * md(S2 - S1, p) % p, V = U1 * I % p;
  const X3 = md(r * r - J - B2 * V, p);
  const Y3 = md(r * md(V - X3, p) - B2 * S1 * J, p);
  const Z3 = md(((P[2] + Q[2]) * (P[2] + Q[2]) - Z1Z1 - Z2Z2) * H, p);
  return [X3, Y3, Z3];
}
function ecMal(k, A) {
  let R = null, Q = [A[0], A[1], B1];
  while (k > B0) { if (k & B1) R = jAdd(R, Q); Q = jDbl(Q); k >>= B1; }
  if (!R) return null;
  const zi = inv(R[2], EC.p), zi2 = zi * zi % EC.p;
  return [R[0] * zi2 % EC.p, R[1] * zi2 % EC.p * zi % EC.p];
}
function ecdsaSign(d, msgBytes) {
  const n = EC.n;
  const h = sha256(msgBytes);
  const e = md(bytesZuZahl(h), n);
  // RFC 6979: deterministisches k (kein Zufall nötig, sicher)
  const x = zahlZuBytes(d), h1 = zahlZuBytes(e);
  let V = new Array(32).fill(1), K = new Array(32).fill(0);
  K = hmac(K, V.concat([0], x, h1)); V = hmac(K, V);
  K = hmac(K, V.concat([1], x, h1)); V = hmac(K, V);
  for (; ;) {
    V = hmac(K, V);
    const k = bytesZuZahl(V);
    if (k > B0 && k < n) {
      const R = ecMal(k, [EC.gx, EC.gy]);
      const r = md(R[0], n);
      const s = md(inv(k, n) * (e + r * d), n);
      if (r !== B0 && s !== B0) return zahlZuBytes(r).concat(zahlZuBytes(s));
    }
    K = hmac(K, V.concat([0])); V = hmac(K, V);
  }
}
