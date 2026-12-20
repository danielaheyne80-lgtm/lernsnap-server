// LernSnap-Server: leitet Anfragen an Gemini weiter.
// Der Gemini-Key steht NUR als geheime Umgebungsvariable (GEMINI_API_KEY)
// auf dem Server (z. B. bei Render) – niemals in dieser Datei oder in der App.
'use strict';

const http = require('http');

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const APP_CODE = process.env.APP_CODE || '';

const MAX_PAYLOAD = 20 * 1024 * 1024; // 20 MB
const RATE_LIMIT_MAX = 30;            // Anfragen pro IP ...
const RATE_LIMIT_WINDOW = 60 * 1000;  // ... pro Minute

// Nur diese Gemini-Modelle sind erlaubt (Flash / Flash-Lite / Hydrogen).
const ALLOWED_MODEL = /^gemini-[\w.-]*(flash|hydrogen)[\w.-]*$/i;

// Einfaches Rate-Limit pro IP (im Speicher, reicht für diesen Zweck).
const hits = new Map(); // ip -> [Zeitstempel, ...]

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT_MAX;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function setCors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-app-code');
  res.setHeader('Access-Control-Max-Age', '86400');
}

const server = http.createServer((req, res) => {
  setCors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  // Health-Check: zeigt nur, ob der Server läuft (keine Geheimnisse).
  if (req.method === 'GET' && url.pathname === '/') {
    sendJson(res, 200, {
      ok: true,
      service: 'LernSnap-Server',
      keyConfigured: Boolean(GEMINI_API_KEY),
      appCodeRequired: Boolean(APP_CODE),
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/gemini') {
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim()
      || req.socket.remoteAddress || 'unknown';

    if (rateLimited(ip)) {
      sendJson(res, 429, { error: 'Zu viele Anfragen. Bitte kurz warten.' });
      return;
    }

    // App-Code prüfen (nur wenn auf dem Server einer gesetzt ist).
    if (APP_CODE && req.headers['x-app-code'] !== APP_CODE) {
      sendJson(res, 401, { error: 'Falscher oder fehlender App-Code.' });
      return;
    }

    if (!GEMINI_API_KEY) {
      sendJson(res, 500, { error: 'Server ist noch nicht fertig eingerichtet (GEMINI_API_KEY fehlt).' });
      return;
    }

    // Body lesen, mit Größen-Limit.
    const chunks = [];
    let size = 0;
    let tooBig = false;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_PAYLOAD) {
        tooBig = true;
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      if (tooBig && !res.headersSent) {
        sendJson(res, 413, { error: 'Anfrage zu groß (max. 20 MB).' });
      }
    });

    req.on('end', async () => {
      if (tooBig) return;

      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        sendJson(res, 400, { error: 'Ungültiges JSON.' });
        return;
      }

      const model = String(payload.model || '');
      const body = payload.body;

      if (!ALLOWED_MODEL.test(model)) {
        sendJson(res, 400, { error: 'Dieses Modell ist nicht erlaubt.' });
        return;
      }
      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { error: 'Feld "body" fehlt.' });
        return;
      }

      try {
        const upstream = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': GEMINI_API_KEY,
            },
            body: JSON.stringify(body),
          }
        );

        const text = await upstream.text();
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        });
        res.end(text);
      } catch (err) {
        sendJson(res, 502, { error: 'Gemini war nicht erreichbar. Bitte nochmal versuchen.' });
      }
    });
    return;
  }

  sendJson(res, 404, { error: 'Nicht gefunden.' });
});

server.listen(PORT, () => {
  console.log(`LernSnap-Server läuft auf Port ${PORT}`);
});
