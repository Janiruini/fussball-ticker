// Fußball-Ticker – kleiner Server auf Cloudflare Workers (Gratis-Tarif)
//
// Aufgaben:
// 1. API-Football-Schlüssel sicher aufbewahren (liegt als Secret bei Cloudflare, nicht im Repo).
// 2. Für deine Lieblingsteams nach jedem Spiel automatisch Aufstellung + Statistik holen
// und dauerhaft speichern (umgeht das Gestern-bis-morgen-Fenster des Gratis-Tarifs).
// 3. football-data.org weiterreichen (geht direkt aus dem Browser nicht).
//
// Benötigt (im Cloudflare-Dashboard einzurichten):
// - KV-Namespace, gebunden als  KV
// - Secret  AF_KEY     = API-Football-Schlüssel
// - Secret  APP_TOKEN  = ein selbst ausgedachtes Passwort (muss auch in der App eingetragen werden)
// - Secret  FD_KEY     = football-data.org-Token (optional)
// - Cron-Trigger  * /5 * * * *  (alle 5 Minuten, ohne Leerzeichen zwischen * und /5)

const AF = 'https://v3.football.api-sports.io';
const FD = 'https://api.football-data.org/v4';
const DAILY_LIMIT = 90;                       // bleibt sicher unter den 100 Gratis-Abrufen
const FINISHED = ['FT', 'AET', 'PEN', 'AWD', 'WO', 'CANC', 'ABD'];
const MIN = 60_000;

const cors = (extra = {}) => ({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'X-App-Token, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  ...extra,
});
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: cors({ 'Content-Type': 'application/json' }) });

// Datum in deutscher Zeit, Format JJJJ-MM-TT
const day = (offsetDays = 0) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin' }).format(new Date(Date.now() + offsetDays * 86_400_000));

async function getJ(env, key) { const v = await env.KV.get(key); return v ? JSON.parse(v) : null; }
async function putJ(env, key, val, ttlSeconds) {
  await env.KV.put(key, JSON.stringify(val), ttlSeconds ? { expirationTtl: ttlSeconds } : undefined);
}

async function usedToday(env) { return +(await env.KV.get('use:' + day()) || 0); }

/** Ein Abruf bei API-Football – mit Tageszähler */
async function af(env, path) {
  const key = 'use:' + day();
  const n = +(await env.KV.get(key) || 0);
  if (n >= DAILY_LIMIT) throw new Error(`Tageslimit des Servers erreicht (${n} Abrufe).`);
  const r = await fetch(AF + path, { headers: { 'x-apisports-key': env.AF_KEY } });
  await env.KV.put(key, String(n + 1), { expirationTtl: 3 * 86_400 });
  const j = await r.json();
  const errs = j.errors && (Array.isArray(j.errors) ? j.errors : Object.values(j.errors));
  if (errs && errs.length) throw new Error(errs.join(' '));
  return j.response;
}

/** Spiele eines Teams an einem Tag (gespeichert, damit nur 1 Abruf pro Team und Tag nötig ist) */
// API-Football verlangt bei der Suche nach Team + Datum die Saison (Startjahr, z. B. 2026 für 2026/27)
function seasonsFor(date) {
  const [y, m] = date.split('-').map(Number);
  const club = m >= 7 ? y : y - 1;
  return club === y ? [club] : [club, y];   // Nationalteams zählen oft nach Kalenderjahr
}
async function findFixtures(env, team, date, force = false) {
  const key = `find:${team}:${date}`, errKey = `err:${key}`;
  const hit = await getJ(env, key);
  if (hit && !force) return hit;
  // Nach einem Fehler eine Stunde Pause, damit keine Abrufe verschwendet werden
  const err = await getJ(env, errKey);
  if (err) throw new Error(err.msg);
  let list = [];
  try {
    for (const season of seasonsFor(date)) {
      const res = await af(env, `/fixtures?team=${team}&season=${season}&date=${date}&timezone=Europe/Berlin`);
      list = res.map(x => ({ id: x.fixture.id, ts: x.fixture.timestamp * 1000, status: x.fixture.status.short }));
      if (list.length) break;
    }
  } catch (e) {
    if (!/Tageslimit/.test(e.message)) await putJ(env, errKey, { msg: e.message }, 3600);
    throw e;
  }
  await putJ(env, key, list, list.length ? 30 * 86_400 : 12 * 3600);
  return list;
}

/** Spieldetails (Aufstellung, Statistik, Ereignisse). Beendete Spiele werden für immer gespeichert. */
async function fixture(env, id, maxAgeMs) {
  const key = 'fx:' + id;
  const rec = await getJ(env, key);
  if (rec && (rec.final || Date.now() - rec.t < maxAgeMs)) return rec;
  try {
    const res = await af(env, `/fixtures?id=${id}`);
    if (!res.length) throw new Error('Spiel nicht gefunden.');
    const data = res[0];
    const final = FINISHED.includes(data.fixture?.status?.short);
    const out = { t: Date.now(), final, data };
    await putJ(env, key, out);
    return out;
  } catch (e) {
    if (rec) return { ...rec, stale: true, note: e.message };
    throw e;
  }
}

async function handle(req, env) {
  const url = new URL(req.url);
  const p = url.pathname;

  if (req.method === 'OPTIONS') return new Response(null, { headers: cors() });
  if (!env.APP_TOKEN || req.headers.get('X-App-Token') !== env.APP_TOKEN) return json({ error: 'Falscher oder fehlender App-Token.' }, 401);

  if (p === '/status') {
    return json({ ok: true, version: 2, used: await usedToday(env), limit: DAILY_LIMIT, teams: (await getJ(env, 'teams')) || [], af: !!env.AF_KEY, fd: !!env.FD_KEY });
  }

  // Teams festlegen, für die der Server automatisch Daten sammelt: { "teams": [157, 165] }
  if (p === '/teams' && req.method === 'POST') {
    const body = await req.json().catch(() => ({}));
    // Format: [{ id: 157, dates: ["2026-12-05", ...] }] – die App schickt die Spieltage mit,
    // damit der Server nur an Tagen mit Spiel bei API-Football nachfragt.
    const teams = (body.teams || []).map(t => typeof t === 'object' ? { id: Number(t.id), dates: (t.dates || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60) } : { id: Number(t), dates: null })
      .filter(t => t.id).slice(0, 5);
    await putJ(env, 'teams', teams);
    return json({ ok: true, teams });
  }

  try {
    if (p === '/af/team') {
      const q = (url.searchParams.get('search') || '').trim();
      if (q.length < 3) return json({ error: 'Suchbegriff zu kurz.' }, 400);
      const key = 'team:' + q.toLowerCase();
      let res = await getJ(env, key);
      if (!res) { res = await af(env, `/teams?search=${encodeURIComponent(q)}`); await putJ(env, key, res); }
      return json({ response: res });
    }
    if (p === '/af/find') {
      const team = url.searchParams.get('team'), date = url.searchParams.get('date');
      if (!team || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return json({ error: 'team und date nötig.' }, 400);
      const cached = await getJ(env, `find:${team}:${date}`);
      if (cached) return json({ response: cached });
      if (![day(-1), day(), day(1)].includes(date)) return json({ error: 'Für dieses Datum hat der Server keine gespeicherten Daten.' }, 404);
      return json({ response: await findFixtures(env, team, date) });
    }
    if (p === '/af/fixture') {
      const id = url.searchParams.get('id');
      if (!id) return json({ error: 'id nötig.' }, 400);
      return json(await fixture(env, id, 2 * MIN));
    }
    if (p.startsWith('/fd/')) {
      if (!env.FD_KEY) return json({ error: 'Kein football-data.org-Token hinterlegt.' }, 400);
      const target = FD + p.slice(3) + url.search;
      const cache = caches.default, ck = new Request(target);
      let r = await cache.match(ck);
      if (!r) {
        const up = await fetch(target, { headers: { 'X-Auth-Token': env.FD_KEY } });
        r = new Response(up.body, { status: up.status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=60' } });
        if (up.ok) await cache.put(ck, r.clone());
      }
      return new Response(r.body, { status: r.status, headers: cors({ 'Content-Type': 'application/json' }) });
    }
  } catch (e) {
    return json({ error: e.message || 'Fehler' }, 502);
  }
  return json({ error: 'Unbekannter Pfad.' }, 404);
}

/** Läuft alle 5 Minuten: sammelt Daten zu den Spielen deiner Teams */
async function cron(env) {
  if (!env.AF_KEY) return;
  const teams = (await getJ(env, 'teams')) || [];
  const now = Date.now();
  for (const entry of teams) {
    const team = typeof entry === 'object' ? entry.id : entry;
    const dates = typeof entry === 'object' && entry.dates ? entry.dates : null;
    for (const date of [day(-1), day()]) {
      if (dates && !dates.includes(date)) continue;   // an diesem Tag kein Spiel – keinen Abruf verschwenden
      let list;
      try { list = await findFixtures(env, team, date); } catch { continue; }
      for (const f of list) {
        const rec = await getJ(env, 'fx:' + f.id);
        if (rec?.final) continue;
        const sinceKickoff = now - f.ts;
        let due = false;
        if (sinceKickoff < -60 * MIN) due = false;                         // mehr als 1 Std. vor Anpfiff: nichts tun
        else if (sinceKickoff < 0) due = !rec;                              // Aufstellung einmal vor Anpfiff
        else if (sinceKickoff < 115 * MIN) due = !rec || now - rec.t > 15 * MIN;   // läuft: alle 15 Min.
        else due = !rec || now - rec.t > 10 * MIN;                          // danach, bis das Endergebnis gespeichert ist
        if (!due) continue;
        try { await fixture(env, f.id, 0); } catch { /* nächster Versuch beim nächsten Lauf */ }
      }
    }
  }
}

export default {
  fetch: (req, env) => handle(req, env),
  scheduled: (event, env, ctx) => ctx.waitUntil(cron(env)),
};
