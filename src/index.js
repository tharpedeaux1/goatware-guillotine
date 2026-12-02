// Guillotine League: Cloudflare Worker + D1
// Live stats: Sleeper (player stats/projections) + ESPN (game clock/scores). Both are free, keyless, unofficial endpoints.

const SLEEPER = 'https://api.sleeper.app/v1';
const ESPN_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';
const FANTASY_POS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const TEAM_ALIASES = { WSH: 'WAS', JAC: 'JAX', LA: 'LAR' };
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; GuillotineLeague/1.0)' };

// Always kept in the stored stat blobs (in addition to every key in the scoring weights).
const KEEP_KEYS = [
  'pts_ppr', 'pts_half_ppr', 'pts_std', 'gp',
  'pass_att', 'pass_cmp', 'pass_yd', 'pass_td', 'pass_int',
  'rush_att', 'rush_yd', 'rush_td', 'rec_tgt', 'rec', 'rec_yd', 'rec_td', 'fum_lost',
  'fgm', 'fga', 'xpm', 'xpa', 'sack', 'int', 'fum_rec', 'def_td', 'pts_allow', 'yds_allow',
];

// Half-PPR defaults using Sleeper stat keys. Edit in Admin > League settings.
const DEFAULT_WEIGHTS = {
  pass_yd: 0.04, pass_td: 4, pass_int: -1, pass_2pt: 2,
  rush_yd: 0.1, rush_td: 6, rush_2pt: 2,
  rec: 0.5, rec_yd: 0.1, rec_td: 6, rec_2pt: 2,
  fum_lost: -2, st_td: 6,
  fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, xpm: 1, fgmiss: -1, xpmiss: -1,
  sack: 1, int: 2, fum_rec: 2, def_td: 6, def_st_td: 6, safe: 2, blk_kick: 2,
  pts_allow_0: 10, pts_allow_1_6: 7, pts_allow_7_13: 4, pts_allow_14_20: 1,
  pts_allow_21_27: 0, pts_allow_28_34: -1, pts_allow_35p: -4,
};

const DEFAULT_SETTINGS = {
  league_name: 'Guillotine League',
  season: null,
  current_week: null,
  first_week: 1,                   // NFL week that was the league's Week 1 (for display)
  faab_budget: 1000,
  cuts_per_week: 1,
  cuts_overrides: {},              // e.g. { "1": 2 } to cut two teams in week 1
  roster_slots: { QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, K: 1, DEF: 1, BN: 6 },
  flex_eligibility: { FLEX: ['RB', 'WR', 'TE'], SUPERFLEX: ['QB', 'RB', 'WR', 'TE'] },
  ir_statuses: ['IR', 'Out', 'PUP', 'NFI', 'COV'], // injury designations allowed in an IR slot
  instant_free_agents: true,       // unrostered players not on waivers can be added immediately
  auto_waivers: true,              // process FAAB claims on the Wednesday cron
  auto_finalize: true,             // run the weekly cut on the Tuesday cron once every game is final
  scoring: { preset: 'custom', weights: DEFAULT_WEIGHTS }, // preset: custom | ppr | half_ppr | std
  champion_team_id: null,
  last_waiver_run: null,
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const normTeam = (abbr) => (abbr ? TEAM_ALIASES[abbr] || abbr : null);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      await ensureSchema(env);
      return await route(await withSession(env, request), env, ctx, url);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      return json({ error: err.message || 'Server error' }, status);
    }
  },

  // One cron trigger ("*/2 * * * *"). Weekly and daily jobs are scheduled inside, so the
  // Worker fits the free plan's limits (5 cron triggers per account, 10 ms CPU per run).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env).catch((e) => console.error('tick failed', e)));
  },
};

// ---------------------------------------------------------------- schema + scheduler

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  "CREATE TABLE IF NOT EXISTS teams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, owner TEXT NOT NULL DEFAULT '', email TEXT, token TEXT NOT NULL UNIQUE, faab INTEGER NOT NULL DEFAULT 1000, eliminated_week INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))",
  "CREATE TABLE IF NOT EXISTS players (id TEXT PRIMARY KEY, name TEXT NOT NULL, pos TEXT NOT NULL, team TEXT, status TEXT, injury TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
  'CREATE INDEX IF NOT EXISTS idx_players_pos ON players(pos)',
  "CREATE TABLE IF NOT EXISTS rosters (player_id TEXT PRIMARY KEY, team_id INTEGER NOT NULL, slot TEXT NOT NULL DEFAULT 'BN', acquired_at TEXT NOT NULL DEFAULT (datetime('now')))",
  'CREATE INDEX IF NOT EXISTS idx_rosters_team ON rosters(team_id)',
  "CREATE TABLE IF NOT EXISTS waiver_wire (player_id TEXT PRIMARY KEY, since TEXT NOT NULL DEFAULT (datetime('now')))",
  "CREATE TABLE IF NOT EXISTS claims (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, player_id TEXT NOT NULL, drop_player_id TEXT, bid INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', reason TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), processed_at TEXT)",
  'CREATE INDEX IF NOT EXISTS idx_claims_status ON claims(status)',
  'CREATE TABLE IF NOT EXISTS games (season INTEGER NOT NULL, week INTEGER NOT NULL, game_id TEXT NOT NULL, home TEXT, away TEXT, kickoff TEXT, state TEXT, period INTEGER, clock TEXT, detail TEXT, home_score INTEGER, away_score INTEGER, PRIMARY KEY (season, week, game_id))',
  'CREATE TABLE IF NOT EXISTS stat_blobs (season INTEGER NOT NULL, week INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, fetched_at TEXT NOT NULL, PRIMARY KEY (season, week, kind))',
  'CREATE TABLE IF NOT EXISTS team_weeks (season INTEGER NOT NULL, week INTEGER NOT NULL, team_id INTEGER NOT NULL, points REAL NOT NULL, bench REAL NOT NULL DEFAULT 0, rank INTEGER, eliminated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (season, week, team_id))',
  'CREATE TABLE IF NOT EXISTS weekly_lineups (season INTEGER NOT NULL, week INTEGER NOT NULL, team_id INTEGER NOT NULL, player_id TEXT NOT NULL, slot TEXT NOT NULL, points REAL, PRIMARY KEY (season, week, team_id, player_id))',
  "CREATE TABLE IF NOT EXISTS transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')), week INTEGER, type TEXT NOT NULL, team_id INTEGER, player_id TEXT, detail TEXT)",
  'CREATE TABLE IF NOT EXISTS presence (vid TEXT PRIMARY KEY, team_id INTEGER, page TEXT, last_seen INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_presence_seen ON presence(last_seen)',
  'CREATE TABLE IF NOT EXISTS player_news (player_id TEXT PRIMARY KEY, items TEXT NOT NULL, fetched_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, from_team INTEGER NOT NULL, to_team INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER)',
  'CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_team, read_at)',
  'CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(from_team, to_team, id)',
  'CREATE TABLE IF NOT EXISTS league_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS league_reads (team_id INTEGER PRIMARY KEY, last_id INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, team_id INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_team ON sessions(team_id)',
  'CREATE TABLE IF NOT EXISTS login_attempts (k TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL)',
];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q))); // all IF NOT EXISTS, so safe to repeat
  for (const q of ['ALTER TABLE teams ADD COLUMN logo TEXT', 'ALTER TABLE teams ADD COLUMN logo_v INTEGER', 'ALTER TABLE claims ADD COLUMN run_id INTEGER', 'ALTER TABLE players ADD COLUMN espn_id TEXT', 'ALTER TABLE teams ADD COLUMN pw_hash TEXT']) {
    try { await env.DB.prepare(q).run(); } catch { /* column already exists */ }
  }
  // One-time fix: players dropped to make room for waiver wins used to go back on waivers. They're free agents now.
  if (!(await getKV(env, 'fix_news_v2'))) {
    await env.DB.batch([
      env.DB.prepare("UPDATE players SET espn_id = NULL WHERE espn_id = 'none'"),
      env.DB.prepare("DELETE FROM player_news WHERE items = '[]'"),
    ]);
    await setKV(env, 'fix_news_v2', Date.now());
  }
  if (!(await getKV(env, 'fix_run_drops_v1'))) {
    await env.DB.prepare(`DELETE FROM waiver_wire WHERE player_id IN (SELECT drop_player_id FROM claims
      WHERE status = 'won' AND drop_player_id IS NOT NULL AND run_id IS NOT NULL)`).run();
    await setKV(env, 'fix_run_drops_v1', Date.now());
  }
  schemaReady = true;
}

// Runs every 2 minutes. Each run does at most one heavy job so it stays inside the CPU budget.
async function tick(env) {
  await ensureSchema(env);
  const live = await syncLive(env);
  if (live.heavy) return;

  const s = await getSettings(env);
  const now = new Date();
  const day = now.getUTCDay();
  const hour = now.getUTCHours();
  const today = now.toISOString().slice(0, 10);

  // Tuesday 10:00 UTC onward: make the cut once every game of the week is final.
  if (s.auto_finalize && day === 2 && hour >= 10 && s.season && s.current_week <= 18) {
    const lastTry = Number((await getKV(env, 'finalize_try')) || 0);
    const games = await loadGames(env, s.season, s.current_week);
    if (games.length && games.every((g) => g.state === 'post') && Date.now() - lastTry > 3600e3) {
      await setKV(env, 'finalize_try', Date.now());
      await finalizeWeek(env, { force: false });
      return;
    }
  }

  // Wednesday 16:00 UTC onward: process FAAB claims once.
  if (s.auto_waivers && day === 3 && hour >= 16 && (await getKV(env, 'waivers_ran')) !== today) {
    await setKV(env, 'waivers_ran', today);
    await processWaivers(env);
    return;
  }

  // Season points: score one past week per run, then add them up.
  if (await seasonPointsStep(env, s)) return;
  // Map ESPN player IDs from team rosters (one team per run), then keep rostered players' news fresh.
  if (await espnRosterStep(env)) return;
  await newsStep(env, 4);

  // Forget devices not seen in 30 days.
  if ((await getKV(env, 'presence_cleaned')) !== today) {
    await setKV(env, 'presence_cleaned', today);
    await env.DB.prepare('DELETE FROM presence WHERE last_seen < ?').bind(Date.now() - 30 * 86400e3).run();
  }

  // Refresh one position of the NFL player list per run, each about once a day.
  let oldest = null;
  for (const pos of FANTASY_POS) {
    const at = Number((await getKV(env, `players_at:${pos}`)) || 0);
    if (!oldest || at < oldest.at) oldest = { pos, at };
  }
  if (Date.now() - oldest.at > 20 * 3600e3) await syncPlayerPosition(env, oldest.pos);
}

// ---------------------------------------------------------------- routing

async function route(req, env, ctx, url) {
  const p = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  const body = async () => {
    try { return await req.json(); } catch { throw new HttpError(400, 'Request body must be JSON.'); }
  };
  let mt;

  // Public
  if (m === 'GET' && p === '/api/live') return json(await apiLive(env, ctx));
  if (m === 'GET' && (mt = p.match(/^\/api\/teams\/(\d+)$/))) return json(await apiTeam(env, Number(mt[1]), req));
  if (m === 'GET' && p === '/api/graveyard') return json(await apiGraveyard(env));
  if (m === 'GET' && p === '/api/players') return json(await apiPlayers(env, url, req));
  if (m === 'GET' && p === '/api/waivers/results') return json(await apiWaiverResults(env));
  if (m === 'GET' && (mt = p.match(/^\/api\/players\/([^/]+)\/news$/))) return json(await apiPlayerNews(env, decodeURIComponent(mt[1]), url.searchParams.get('espn') || url.searchParams.get('debug') === '1'));
  if (m === 'GET' && (mt = p.match(/^\/api\/teams\/(\d+)\/news$/))) return json(await apiTeamNews(env, Number(mt[1])));
  if (m === 'GET' && (mt = p.match(/^\/api\/players\/([^/]+)$/))) return json(await apiPlayer(env, decodeURIComponent(mt[1])));
  if (m === 'GET' && p === '/api/activity') return json(await apiActivity(env));
  if (m === 'POST' && p === '/api/presence') return json(await apiPresence(env, req, await body()));
  if (m === 'POST' && p === '/api/auth/login') return apiLogin(env, req, await body());
  if (m === 'POST' && p === '/api/auth/logout') return apiLogout(env, req);
  if (m === 'GET' && (mt = p.match(/^\/api\/logos\/(\d+)$/))) return serveLogo(env, Number(mt[1]));

  // Team owner (secret link token)
  if (p === '/api/me' || p.startsWith('/api/me/')) {
    let team;
    try { team = await requireOwner(env, req); } catch (e) {
      // A stale or replaced link: clear the saved cookie so the browser stops sending it.
      if (m === 'GET' && p === '/api/me' && e.status === 401) {
        const r = json({ error: e.message }, 401);
        r.headers.append('set-cookie', teamCookie(null));
        return r;
      }
      throw e;
    }
    if (m === 'GET' && p === '/api/me') {
      // Refresh the long-lived cookie on every visit.
      const r = json({ team: { id: team.id, name: team.name, owner: team.owner, email: team.email || '', faab: team.faab, eliminated_week: team.eliminated_week, has_password: !!team.pw_hash }, token: team.token });
      r.headers.append('set-cookie', teamCookie(team.token));
      return r;
    }
    if (m === 'POST' && p === '/api/me/lineup') return json(await setLineup(env, team, await body()));
    if (m === 'POST' && p === '/api/me/password') return apiSetPassword(env, team, await body());
    if (m === 'GET' && p === '/api/me/unread') return json(await apiUnread(env, team));
    if (m === 'GET' && p === '/api/me/league-chat') return json(await apiLeagueChat(env, team, Number(url.searchParams.get('after') || 0)));
    if (m === 'POST' && p === '/api/me/league-chat') return json(await apiLeagueChatSend(env, team, await body()));
    if (m === 'GET' && (mt = p.match(/^\/api\/me\/chats\/(\d+)$/))) return json(await apiChat(env, team, Number(mt[1]), Number(url.searchParams.get('after') || 0)));
    if (m === 'POST' && (mt = p.match(/^\/api\/me\/chats\/(\d+)$/))) return json(await apiSendChat(env, team, Number(mt[1]), await body()));
    if (m === 'PUT' && p === '/api/me/logo') return json(await saveLogo(env, team.id, (await body()).data));
    if (m === 'DELETE' && p === '/api/me/logo') return json(await saveLogo(env, team.id, null));
    if (m === 'POST' && p === '/api/me/add') return json(await addFreeAgent(env, team, await body()));
    if (m === 'POST' && p === '/api/me/drop') return json(await dropPlayer(env, team, await body()));
    if (m === 'POST' && p === '/api/me/claims') return json(await createClaim(env, team, await body()));
    if (m === 'DELETE' && (mt = p.match(/^\/api\/me\/claims\/(\d+)$/))) return json(await cancelClaim(env, team, Number(mt[1])));
  }

  // Commissioner
  if (p.startsWith('/api/admin')) {
    requireAdmin(env, req);
    if (m === 'GET' && p === '/api/admin/overview') return json(await adminOverview(env));
    if (m === 'PUT' && p === '/api/admin/settings') return json(await adminSettings(env, await body()));
    if (m === 'POST' && p === '/api/admin/import') return json(await adminImport(env, await body()));
    if (m === 'POST' && p === '/api/admin/sync') {
      const b = await body();
      if (b.what === 'players') return json(await syncPlayerPosition(env, b.pos));
      return json(await syncLive(env, { force: true }));
    }
    if (m === 'POST' && p === '/api/admin/finalize') return json(await finalizeWeek(env, { force: !!(await body()).force }));
    if (m === 'POST' && p === '/api/admin/waivers') return json(await processWaivers(env));
    if (m === 'PUT' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)$/))) return json(await adminUpdateTeam(env, Number(mt[1]), await body()));
    if (m === 'POST' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/token$/))) return json(await adminNewToken(env, Number(mt[1])));
    if (m === 'POST' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/reset-password$/))) return json(await adminResetPassword(env, Number(mt[1])));
    if (m === 'POST' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/cut$/))) return json(await adminCutTeam(env, Number(mt[1]), await body()));
    if (m === 'DELETE' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/logo$/))) return json(await saveLogo(env, Number(mt[1]), null));
    if (m === 'POST' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/players$/))) return json(await adminAddPlayer(env, Number(mt[1]), await body()));
    if (m === 'POST' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/slot$/))) return json(await adminSetSlot(env, Number(mt[1]), await body()));
    if (m === 'DELETE' && (mt = p.match(/^\/api\/admin\/teams\/(\d+)\/players\/([^/]+)$/))) return json(await adminRemovePlayer(env, Number(mt[1]), decodeURIComponent(mt[2]), url.searchParams.get('to')));
    if (m === 'POST' && p === '/api/admin/reset') return json(await adminReset(env, await body()));
  }

  throw new HttpError(404, 'Not found.');
}

function requireAdmin(env, req) {
  if (!env.ADMIN_KEY) throw new HttpError(500, 'ADMIN_KEY secret is not set. Run: npx wrangler secret put ADMIN_KEY');
  if (req.headers.get('x-admin-key') !== env.ADMIN_KEY) throw new HttpError(401, 'Commissioner key is incorrect.');
}

// The owner's private token comes from the page (header) or from a server-set cookie.
// Safari wipes a site's local storage after about a week without visits, but keeps server-set cookies.
const TEAM_COOKIE = 'gl_team';
function teamToken(req) {
  const h = req.headers.get('x-team-token');
  if (h) return h;
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)gl_team=([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}
const teamCookie = (token) => token
  ? `${TEAM_COOKIE}=${token}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`
  : `${TEAM_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

// ---------------------------------------------------------------- passwords and sessions
// Passwords: PBKDF2-SHA256 with a random salt per owner. 20,000 rounds keeps each check to a few
// milliseconds of CPU, which matters on the free Workers plan; the attempt limits below do the rest.
const PW_ITER = 20000;
const SESSION_DAYS = 400;
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));

async function pbkdf2(password, salt, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
}
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PW_ITER}$${b64(salt)}$${b64(await pbkdf2(password, salt, PW_ITER))}`;
}
async function checkPassword(password, stored) {
  if (!stored) return false;
  const [, iter, salt, hash] = stored.split('$');
  const got = new Uint8Array(await pbkdf2(password, unb64(salt), Number(iter)));
  const want = unb64(hash);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}
function validatePassword(pw) {
  pw = String(pw || '');
  if (pw.length < 8) throw new HttpError(400, 'Passwords need at least 8 characters.');
  if (pw.length > 200) throw new HttpError(400, 'That password is too long.');
  return pw;
}

const sessionCookie = (id) => id
  ? `gl_session=${id}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`
  : 'gl_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax';

async function createSession(env, teamId) {
  const id = [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  await env.DB.prepare('INSERT INTO sessions (id, team_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(id, teamId, now, now + SESSION_DAYS * 86400e3).run();
  return id;
}

// A signed-in session stands in for the private link: requests carry the team's token from then on.
async function withSession(env, req) {
  if (req.headers.get('x-team-token')) return req;
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)gl_session=([a-f0-9]{48})/);
  if (!m) return req;
  const row = await env.DB.prepare('SELECT t.token FROM sessions s JOIN teams t ON t.id = s.team_id WHERE s.id = ? AND s.expires_at > ?').bind(m[1], Date.now()).first();
  if (!row) return req;
  const headers = new Headers(req.headers);
  headers.set('x-team-token', row.token);
  return new Request(req, { headers });
}

// At most 8 wrong passwords per email and 30 per network address in 15 minutes.
async function tooManyAttempts(env, key, limit) {
  const r = await env.DB.prepare('SELECT count, window_start FROM login_attempts WHERE k = ?').bind(key).first();
  return !!r && Date.now() - r.window_start < 15 * 60e3 && r.count >= limit;
}
async function noteFailure(env, key) {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO login_attempts (k, count, window_start) VALUES (?, 1, ?)
    ON CONFLICT(k) DO UPDATE SET count = CASE WHEN ? - window_start > 900000 THEN 1 ELSE count + 1 END,
      window_start = CASE WHEN ? - window_start > 900000 THEN ? ELSE window_start END`).bind(key, now, now, now, now).run();
}

async function apiLogin(env, req, { email, password }) {
  const em = String(email || '').trim().toLowerCase();
  if (!em || !password) throw new HttpError(400, 'Enter your email and password.');
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  if (await tooManyAttempts(env, `e:${em}`, 8) || await tooManyAttempts(env, `ip:${ip}`, 30)) {
    throw new HttpError(429, 'Too many sign-in attempts. Wait 15 minutes and try again, or ask the commissioner to reset your password.');
  }
  const team = await env.DB.prepare('SELECT * FROM teams WHERE lower(trim(email)) = ? AND pw_hash IS NOT NULL').bind(em).first();
  if (!team || !(await checkPassword(String(password), team.pw_hash))) {
    await noteFailure(env, `e:${em}`);
    await noteFailure(env, `ip:${ip}`);
    throw new HttpError(401, "That email and password don't match. If you've never set a password, open your team link from the commissioner first.");
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE k = ?').bind(`e:${em}`).run();
  const id = await createSession(env, team.id);
  const r = json({ ok: true, team: { id: team.id, name: team.name }, token: team.token });
  r.headers.append('set-cookie', sessionCookie(id));
  r.headers.append('set-cookie', teamCookie(team.token));
  return r;
}

async function apiLogout(env, req) {
  const m = (req.headers.get('cookie') || '').match(/(?:^|;\s*)gl_session=([a-f0-9]{48})/);
  if (m) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(m[1]).run();
  const r = json({ ok: true });
  r.headers.append('set-cookie', sessionCookie(null));
  r.headers.append('set-cookie', teamCookie(null));
  return r;
}

// Set a password from the private link, or change it (current password required once one exists).
async function apiSetPassword(env, team, { password, current }) {
  const pw = validatePassword(password);
  if (!team.email) throw new HttpError(400, 'Your team has no email on file yet. Ask the commissioner to add it, since you sign in with it.');
  if (team.pw_hash && !(await checkPassword(String(current || ''), team.pw_hash))) throw new HttpError(401, 'Your current password is not right.');
  await env.DB.prepare('UPDATE teams SET pw_hash = ? WHERE id = ?').bind(await hashPassword(pw), team.id).run();
  await env.DB.prepare('DELETE FROM sessions WHERE team_id = ?').bind(team.id).run(); // sign out other devices
  const id = await createSession(env, team.id);
  const r = json({ ok: true });
  r.headers.append('set-cookie', sessionCookie(id));
  return r;
}

async function requireOwner(env, req) {
  const token = teamToken(req);
  if (!token) throw new HttpError(401, 'Open your team link from the commissioner to manage your team.');
  const team = await env.DB.prepare('SELECT * FROM teams WHERE token = ?').bind(token).first();
  if (!team) throw new HttpError(401, 'Your team link is no longer valid. Ask the commissioner for a new one.');
  return team;
}

function assertAlive(team) {
  if (team.eliminated_week) throw new HttpError(403, `${team.name} was cut in week ${team.eliminated_week}.`);
}

// ---------------------------------------------------------------- settings / kv

async function getKV(env, key) {
  const r = await env.DB.prepare('SELECT value FROM kv WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}
async function setKV(env, key, value) {
  await env.DB.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, String(value)).run();
}
async function getSettings(env) {
  const raw = await getKV(env, 'league');
  return { ...DEFAULT_SETTINGS, ...(raw ? JSON.parse(raw) : {}) };
}
async function saveSettings(env, s) { await setKV(env, 'league', JSON.stringify(s)); }

async function ensureSeasonWeek(env, s) {
  if (s.season && s.current_week) return s;
  const res = await fetch(`${SLEEPER}/state/nfl`, { headers: UA });
  if (!res.ok) throw new Error(`Sleeper state returned ${res.status}`);
  const st = await res.json();
  s.season = s.season || Number(st.league_season || st.season);
  s.current_week = s.current_week || Math.min(18, Math.max(1, Number(st.week) || 1));
  await saveSettings(env, s);
  return s;
}

// Active roster limit: every slot except IR. IR spots are extra and only for injured players.
const rosterMax = (s) => Object.entries(s.roster_slots).filter(([k]) => k !== 'IR').reduce((a, [, b]) => a + Number(b || 0), 0);
const irMax = (s) => Number(s.roster_slots.IR || 0);
const irEligible = (injury, s) => !!injury && (s.ir_statuses || DEFAULT_SETTINGS.ir_statuses).includes(injury);
const cutsForWeek = (s, week) => Number(s.cuts_overrides?.[week] ?? s.cuts_per_week ?? 1);
const isStarter = (slot) => slot !== 'BN' && slot !== 'IR';

function eligible(pos, slot, s) {
  if (slot === 'BN') return true;
  const flex = s.flex_eligibility?.[slot];
  return flex ? flex.includes(pos) : pos === slot;
}

// ---------------------------------------------------------------- data sync

// Uses Sleeper's per-position season projections, which carry player names and teams.
// About 1 MB at most (WR), versus 14 MB for the full player file, so it fits the free plan.
async function syncPlayerPosition(env, pos) {
  pos = String(pos || '').toUpperCase();
  if (!FANTASY_POS.includes(pos)) throw new HttpError(400, `Unknown position ${pos}.`);
  const s = await ensureSeasonWeek(env, await getSettings(env));
  const res = await fetch(`https://api.sleeper.com/projections/nfl/${s.season}?season_type=regular&position[]=${pos}`, { headers: UA });
  if (!res.ok) throw new Error(`Sleeper ${pos} list returned ${res.status}`);
  const data = await res.json();
  const stmt = env.DB.prepare(`INSERT INTO players (id, name, pos, team, status, injury, updated_at)
    VALUES (?, ?, ?, ?, NULL, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, pos = excluded.pos, team = excluded.team,
      injury = excluded.injury, updated_at = excluded.updated_at`);
  const stmts = [];
  for (const row of Array.isArray(data) ? data : []) {
    const pl = row.player;
    if (!pl || !pl.team || !row.player_id) continue;
    const name = `${pl.first_name || ''} ${pl.last_name || ''}`.trim() || row.player_id;
    stmts.push(stmt.bind(String(row.player_id), name, pos, normTeam(pl.team), pl.injury_status || null));
  }
  if (stmts.length > 10) {
    // Players at this position not in today's list are no longer on an NFL roster.
    stmts.push(env.DB.prepare("UPDATE players SET team = NULL WHERE pos = ? AND updated_at < datetime('now', '-1 hour')").bind(pos));
  }
  for (let i = 0; i < stmts.length; i += 400) await env.DB.batch(stmts.slice(i, i + 400));
  await setKV(env, `players_at:${pos}`, Date.now());
  await setKV(env, 'players_at', Date.now());
  return { ok: true, pos, players: stmts.length };
}

async function syncGames(env, season, week) {
  const res = await fetch(`${ESPN_SCOREBOARD}?seasontype=2&week=${week}&dates=${season}`, { headers: UA });
  if (!res.ok) throw new Error(`ESPN scoreboard returned ${res.status}`);
  const data = await res.json();
  const stmt = env.DB.prepare(`INSERT INTO games (season, week, game_id, home, away, kickoff, state, period, clock, detail, home_score, away_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(season, week, game_id) DO UPDATE SET home = excluded.home, away = excluded.away, kickoff = excluded.kickoff,
      state = excluded.state, period = excluded.period, clock = excluded.clock, detail = excluded.detail,
      home_score = excluded.home_score, away_score = excluded.away_score`);
  const stmts = [];
  for (const ev of data.events || []) {
    const comp = ev.competitions?.[0];
    const home = comp?.competitors?.find((c) => c.homeAway === 'home');
    const away = comp?.competitors?.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;
    const st = comp.status || ev.status || {};
    stmts.push(stmt.bind(
      season, week, String(ev.id),
      normTeam(home.team?.abbreviation), normTeam(away.team?.abbreviation),
      ev.date || comp.date, st.type?.state || 'pre', Number(st.period || 0), st.displayClock || '',
      st.type?.shortDetail || '', Number(home.score || 0), Number(away.score || 0),
    ));
  }
  if (stmts.length) await env.DB.batch(stmts);
  await setKV(env, `games_at:${season}:${week}`, Date.now());
}

function normalizeStatsPayload(data) {
  if (Array.isArray(data)) {
    const out = {};
    for (const it of data) if (it && it.player_id) out[it.player_id] = it.stats || {};
    return out;
  }
  return data || {};
}

async function syncBlob(env, kind, season, week, s) {
  const path = kind === 'stats' ? 'stats' : 'projections';
  const res = await fetch(`${SLEEPER}/${path}/nfl/regular/${season}/${week}`, { headers: UA });
  if (!res.ok) throw new Error(`Sleeper ${path} returned ${res.status}`);
  const raw = normalizeStatsPayload(await res.json());
  const keep = new Set([...KEEP_KEYS, ...Object.keys(s.scoring?.weights || {}),
    ...(s.scoring?.bonuses || []).map((b) => b.stat), ...(s.scoring?.ranges || []).map((r) => r.stat)]);
  const compact = {};
  for (const [pid, st] of Object.entries(raw)) {
    if (!st) continue;
    const o = {};
    let any = false;
    for (const k in st) if (keep.has(k) && st[k] != null && st[k] !== 0) { o[k] = st[k]; any = true; }
    if (any) compact[pid] = o;
  }
  await env.DB.prepare(`INSERT INTO stat_blobs (season, week, kind, data, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(season, week, kind) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`)
    .bind(season, week, kind, JSON.stringify(compact), new Date().toISOString()).run();
  await setKV(env, `${kind}_at:${season}:${week}`, Date.now());
}

async function loadBlob(env, kind, season, week) {
  const r = await env.DB.prepare('SELECT data FROM stat_blobs WHERE season = ? AND week = ? AND kind = ?').bind(season, week, kind).first();
  return r ? JSON.parse(r.data) : {};
}

async function loadGames(env, season, week) {
  const r = await env.DB.prepare('SELECT * FROM games WHERE season = ? AND week = ? ORDER BY kickoff').bind(season, week).all();
  return r.results;
}

// Called by the 2-minute cron and lazily by page views. Only hits upstream APIs when it matters.
async function syncLive(env, { force = false } = {}) {
  const now = Date.now();
  if (!force) {
    const lock = Number((await getKV(env, 'sync_lock')) || 0);
    if (now - lock < 45000) return { skipped: true, heavy: false };
  }
  await setKV(env, 'sync_lock', now);

  const s = await ensureSeasonWeek(env, await getSettings(env));
  const { season, current_week: week } = s;
  if (week > 18) return { season, week, done: true, heavy: false };

  let games = await loadGames(env, season, week);
  const gamesAt = Number((await getKV(env, `games_at:${season}:${week}`)) || 0);
  const anyLive = games.some((g) => g.state === 'in');
  const startingSoon = games.some((g) => g.state === 'pre' && Date.parse(g.kickoff) - now < 10 * 60e3);
  if (force || !games.length || anyLive || startingSoon || now - gamesAt > 30 * 60e3) {
    await syncGames(env, season, week);
    games = await loadGames(env, season, week);
  }

  const liveNow = games.some((g) => g.state === 'in');
  const recentFinal = games.some((g) => g.state === 'post' && now - Date.parse(g.kickoff) < 8 * 3600e3);
  const statsAt = Number((await getKV(env, `stats_at:${season}:${week}`)) || 0);
  let heavy = false;
  if (force || liveNow || (recentFinal && now - statsAt > 5 * 60e3) || now - statsAt > 6 * 3600e3) {
    await syncBlob(env, 'stats', season, week, s);
    heavy = true;
  }
  const projAt = Number((await getKV(env, `proj_at:${season}:${week}`)) || 0);
  // Outside of a forced sync, projections refresh on their own run so each run parses one file.
  if (force || (!heavy && now - projAt > 6 * 3600e3)) {
    await syncBlob(env, 'proj', season, week, s);
    heavy = true;
  }

  return { ok: true, season, week, live: liveNow, games: games.length, heavy };
}

// ---------------------------------------------------------------- scoring

// Custom scoring = per-stat weights, plus optional
//   bonuses: [{ stat, at, points }]       e.g. +3 when rush_yd reaches 100 (each threshold counts once)
//   ranges:  [{ stat, min, max, points }] e.g. +7 when a defense allows 0-99 yards
function scoringLines(st, scoring) {
  const lines = [];
  if (!st) return lines;
  for (const [k, w] of Object.entries(scoring?.weights || {})) {
    const v = Number(st[k]);
    if (v && Number(w)) lines.push({ key: k, value: v, weight: Number(w), points: v * Number(w) });
  }
  for (const b of scoring?.bonuses || []) {
    const v = Number(st[b.stat]);
    if (v >= Number(b.at)) lines.push({ key: `${b.stat} ${b.at}+ bonus`, value: v, weight: null, points: Number(b.points), bonus: true });
  }
  for (const r of scoring?.ranges || []) {
    if (st[r.stat] == null) continue;
    const v = Number(st[r.stat]);
    if (v >= Number(r.min) && v <= Number(r.max)) lines.push({ key: `${r.stat} ${r.min}-${r.max}`, value: v, weight: null, points: Number(r.points), bonus: true });
  }
  return lines;
}

function playerPoints(st, scoring) {
  if (!st) return 0;
  if (scoring?.preset && scoring.preset !== 'custom') return round2(st[`pts_${scoring.preset}`]);
  return round2(scoringLines(st, scoring).reduce((a, l) => a + l.points, 0));
}

function gameIndex(games) {
  const by = {};
  for (const g of games) { if (g.home) by[g.home] = g; if (g.away) by[g.away] = g; }
  return by;
}

function gameProgress(g) {
  if (!g || g.state === 'pre') return 0;
  if (g.state === 'post') return 1;
  const [mm, ss] = String(g.clock || '15:00').split(':').map(Number);
  const left = (mm || 0) + (ss || 0) / 60;
  if (g.period > 4) return 0.98;
  const elapsed = (Math.max(1, g.period) - 1) * 15 + (15 - left);
  return Math.min(0.99, Math.max(0, elapsed / 60));
}

const isLocked = (g, now) => !!g && (g.state !== 'pre' || Date.parse(g.kickoff) <= now);

function gameFor(g, team) {
  if (!g) return null;
  const home = g.home === team;
  return {
    opp: home ? g.away : g.home, home, state: g.state, detail: g.detail, kickoff: g.kickoff,
    team_score: home ? g.home_score : g.away_score, opp_score: home ? g.away_score : g.home_score,
  };
}

function decoratePlayer(r, gameBy, stats, proj, s, now) {
  const g = r.nfl ? gameBy[r.nfl] : null;
  const points = playerPoints(stats[r.player_id], s.scoring);
  const projPts = playerPoints(proj[r.player_id], s.scoring);
  const state = g ? g.state : 'bye';
  const progress = gameProgress(g);
  const projected = state === 'pre' ? projPts : state === 'in' ? points + projPts * (1 - progress) : points;
  return {
    id: r.player_id, name: r.name || r.player_id, pos: r.pos, nfl: r.nfl, injury: r.injury || null,
    slot: r.slot, points, proj: projPts, projected: round2(projected), state,
    locked: isLocked(g, now), game: gameFor(g, r.nfl),
  };
}

async function buildWeek(env, s) {
  const { season, current_week: week } = s;
  const now = Date.now();
  const [teamsR, rosterR, games, stats, proj, totalsR] = await Promise.all([
    env.DB.prepare('SELECT id, name, owner, faab, eliminated_week, logo_v FROM teams ORDER BY id').all(),
    env.DB.prepare(`SELECT r.player_id, r.team_id, r.slot, p.name, p.pos, p.team AS nfl, p.injury
      FROM rosters r LEFT JOIN players p ON p.id = r.player_id`).all(),
    loadGames(env, season, week),
    loadBlob(env, 'stats', season, week),
    loadBlob(env, 'proj', season, week),
    env.DB.prepare('SELECT team_id, SUM(points) AS total FROM team_weeks WHERE season = ? GROUP BY team_id').bind(season).all(),
  ]);
  const spts = await loadBlob(env, 'spts', season, 0);
  const gameBy = gameIndex(games);
  const totals = Object.fromEntries(totalsR.results.map((r) => [r.team_id, r.total || 0]));
  const order = Object.keys(s.roster_slots);
  const teams = teamsR.results.map((t) => ({
    ...t, points: 0, projected: 0, bench_points: 0, season_total: round2(totals[t.id]), starters: [], bench: [],
  }));
  const byId = Object.fromEntries(teams.map((t) => [t.id, t]));
  for (const r of rosterR.results) {
    const t = byId[r.team_id];
    if (!t) continue;
    const pl = decoratePlayer(r, gameBy, stats, proj, s, now);
    pl.season_pts = round2((spts[r.player_id] || 0) + pl.points);
    if (isStarter(r.slot) && Number(s.roster_slots[r.slot]) > 0 && r.slot !== 'IR') { t.starters.push(pl); t.points += pl.points; t.projected += pl.projected; }
    else { t.bench.push(pl); if (r.slot !== 'IR') t.bench_points += pl.points; }
  }
  for (const t of teams) {
    t.points = round2(t.points); t.projected = round2(t.projected); t.bench_points = round2(t.bench_points);
    t.starters.sort((a, b) => order.indexOf(a.slot) - order.indexOf(b.slot));
    t.bench.sort((a, b) => FANTASY_POS.indexOf(a.pos) - FANTASY_POS.indexOf(b.pos) || b.proj - a.proj);
  }
  return { season, week, games, teams, gameBy, stats, proj };
}

const byProjection = (a, b) => b.projected - a.projected || b.points - a.points;

// ---------------------------------------------------------------- public API

async function apiLive(env, ctx) {
  let s = await getSettings(env);
  const gamesAt = s.season ? Number((await getKV(env, `games_at:${s.season}:${s.current_week}`)) || 0) : 0;
  if (!gamesAt) {
    await syncLive(env, { force: true });
    s = await getSettings(env);
  }
  const wk = await buildWeek(env, s);
  const alive = wk.teams.filter((t) => !t.eliminated_week).sort(byProjection);
  const cuts = Math.min(cutsForWeek(s, wk.week), Math.max(alive.length - 1, 0));
  const champion = s.champion_team_id ? wk.teams.find((t) => t.id === s.champion_team_id) : null;
  return {
    league: s.league_name, season: wk.season, week: wk.week, first_week: s.first_week || 1, cuts,
    champion: champion ? { id: champion.id, name: champion.name, owner: champion.owner } : null,
    eliminated_count: wk.teams.length - alive.length,
    stats_updated: Number((await getKV(env, `stats_at:${wk.season}:${wk.week}`)) || 0),
    alive: alive.map((t) => ({
      id: t.id, name: t.name, owner: t.owner, points: t.points, projected: t.projected,
      season_total: t.season_total, faab: t.faab, logo_v: t.logo_v,
      pips: t.starters.map((p) => p.state),
    })),
    games: wk.games.map((g) => ({
      id: g.game_id, home: g.home, away: g.away, state: g.state, detail: g.detail,
      kickoff: g.kickoff, home_score: g.home_score, away_score: g.away_score,
    })),
  };
}

async function apiTeam(env, id, req) {
  const s = await getSettings(env);
  const wk = await buildWeek(env, s);
  const t = wk.teams.find((x) => x.id === id);
  if (!t) throw new HttpError(404, 'Team not found.');
  const token = teamToken(req);
  const row = await env.DB.prepare('SELECT token FROM teams WHERE id = ?').bind(id).first();
  const is_owner = !!token && row?.token === token;
  const history = (await env.DB.prepare(
    'SELECT week, points, bench, rank, eliminated FROM team_weeks WHERE season = ? AND team_id = ? ORDER BY week DESC',
  ).bind(wk.season, id).all()).results;
  let claims = [];
  if (is_owner) {
    claims = (await env.DB.prepare(`SELECT c.id, c.bid, c.status, c.reason, c.created_at, c.player_id,
        p.name AS player, p.pos, p.team AS nfl, d.name AS drop_name,
        CASE WHEN c.status = 'pending' THEN (SELECT COUNT(*) FROM claims o WHERE o.player_id = c.player_id AND o.status = 'pending' AND o.team_id != c.team_id) END AS other_bids,
        (SELECT w.bid FROM claims w WHERE w.player_id = c.player_id AND w.run_id = c.run_id AND w.status = 'won') AS winning_bid
      FROM claims c LEFT JOIN players p ON p.id = c.player_id LEFT JOIN players d ON d.id = c.drop_player_id
      WHERE c.team_id = ? ORDER BY c.id DESC LIMIT 30`).bind(id).all()).results;
  }
  return {
    season: wk.season, week: wk.week, first_week: s.first_week || 1, is_owner,
    team: {
      id: t.id, name: t.name, owner: t.owner, faab: t.faab, eliminated_week: t.eliminated_week, logo_v: t.logo_v,
      points: t.points, projected: t.projected, bench_points: t.bench_points, season_total: t.season_total,
    },
    starters: t.starters, bench: t.bench,
    slots: s.roster_slots, flex: s.flex_eligibility, roster_max: rosterMax(s), ir_max: irMax(s), ir_statuses: s.ir_statuses || DEFAULT_SETTINGS.ir_statuses,
    history, claims, byes: await getByes(env, wk.season),
  };
}

async function apiGraveyard(env) {
  const s = await getSettings(env);
  const r = await env.DB.prepare(`SELECT t.id, t.name, t.owner, t.eliminated_week, t.logo_v, tw.points
    FROM teams t LEFT JOIN team_weeks tw ON tw.team_id = t.id AND tw.week = t.eliminated_week AND tw.season = ?
    WHERE t.eliminated_week IS NOT NULL ORDER BY t.eliminated_week DESC, tw.points ASC`).bind(s.season).all();
  return { first_week: s.first_week || 1, teams: r.results };
}

async function apiPlayers(env, url, req) {
  const s = await getSettings(env);
  const token = teamToken(req);
  const me = token ? await env.DB.prepare('SELECT id FROM teams WHERE token = ?').bind(token).first() : null;
  const pending = (await env.DB.prepare(`SELECT c.id, c.player_id, c.team_id, c.bid, c.drop_player_id, d.name AS drop_name
    FROM claims c LEFT JOIN players d ON d.id = c.drop_player_id WHERE c.status = 'pending'`).all()).results;
  const otherBids = {};
  const myBids = {};
  for (const c of pending) {
    if (me && c.team_id === me.id) myBids[c.player_id] = { id: c.id, bid: c.bid, drop_player_id: c.drop_player_id, drop_name: c.drop_name };
    else otherBids[c.player_id] = (otherBids[c.player_id] || 0) + 1;
  }
  const pos = (url.searchParams.get('pos') || '').toUpperCase();
  const q = (url.searchParams.get('q') || '').trim();
  const all = url.searchParams.get('all') === '1';
  const rows = (await env.DB.prepare(`SELECT p.id, p.name, p.pos, p.team AS nfl, p.injury, r.team_id, t.name AS fantasy_team,
      CASE WHEN w.player_id IS NULL THEN 0 ELSE 1 END AS on_waivers
    FROM players p
    LEFT JOIN rosters r ON r.player_id = p.id
    LEFT JOIN teams t ON t.id = r.team_id
    LEFT JOIN waiver_wire w ON w.player_id = p.id
    WHERE (?1 = '' OR p.pos = ?1) AND (?2 = '' OR p.name LIKE ?2) AND (?3 = 1 OR r.player_id IS NULL)`)
    .bind(pos, q ? `%${q}%` : '', all ? 1 : 0).all()).results;
  const [games, stats, proj, spts] = await Promise.all([
    loadGames(env, s.season, s.current_week),
    loadBlob(env, 'stats', s.season, s.current_week),
    loadBlob(env, 'proj', s.season, s.current_week),
    loadBlob(env, 'spts', s.season, 0),
  ]);
  const gameBy = gameIndex(games);
  const now = Date.now();
  const players = rows.map((r) => {
    const g = r.nfl ? gameBy[r.nfl] : null;
    return {
      id: r.id, name: r.name, pos: r.pos, nfl: r.nfl, injury: r.injury,
      team_id: r.team_id, fantasy_team: r.fantasy_team, on_waivers: !!r.on_waivers,
      points: playerPoints(stats[r.id], s.scoring), proj: playerPoints(proj[r.id], s.scoring),
      locked: isLocked(g, now), game: gameFor(g, r.nfl), state: g ? g.state : 'bye',
      other_bids: otherBids[r.id] || 0, my_bid: myBids[r.id] || null,
      season_pts: round2((spts[r.id] || 0) + playerPoints(stats[r.id], s.scoring)),
    };
  }).sort((a, b) => (b.my_bid ? 1 : 0) - (a.my_bid ? 1 : 0) || b.proj - a.proj || b.points - a.points).slice(0, 150);
  return { week: s.current_week, first_week: s.first_week || 1, instant_free_agents: s.instant_free_agents, players, byes: await getByes(env, s.season) };
}

async function apiPlayer(env, id) {
  const s = await getSettings(env);
  const p = await env.DB.prepare(`SELECT p.*, t.name AS fantasy_team FROM players p
    LEFT JOIN rosters r ON r.player_id = p.id LEFT JOIN teams t ON t.id = r.team_id WHERE p.id = ?`).bind(id).first();
  if (!p) throw new HttpError(404, 'Player not found.');
  const [stats, proj, spts] = await Promise.all([
    loadBlob(env, 'stats', s.season, s.current_week),
    loadBlob(env, 'proj', s.season, s.current_week),
    loadBlob(env, 'spts', s.season, 0),
  ]);
  const st = stats[id] || {};
  const weights = s.scoring?.weights || {};
  const scored = scoringLines(st, s.scoring).map((l) => ({ ...l, points: round2(l.points) }));
  const unscored = Object.entries(st)
    .filter(([k]) => !['pts_ppr', 'pts_half_ppr', 'pts_std'].includes(k) && !Number(weights[k]))
    .map(([key, value]) => ({ key, value, weight: null, points: null }));
  const breakdown = [...scored.sort((a, b) => Math.abs(b.points) - Math.abs(a.points)), ...unscored];
  return {
    week: s.current_week, first_week: s.first_week || 1, preset: s.scoring?.preset || 'custom',
    player: { id: p.id, name: p.name, pos: p.pos, nfl: p.team, injury: p.injury, fantasy_team: p.fantasy_team },
    points: playerPoints(st, s.scoring), proj: playerPoints(proj[id], s.scoring), breakdown,
    season_pts: round2((spts[id] || 0) + playerPoints(st, s.scoring)),
  };
}

// Results of the last few waiver runs. Only processed bids are ever shown; pending bids stay secret.
async function apiWaiverResults(env) {
  const s = await getSettings(env);
  const rows = (await env.DB.prepare(`SELECT c.run_id, c.player_id, c.team_id, c.bid, c.status, c.reason,
      p.name AS player, p.pos, p.team AS nfl, t.name AS team, t.logo_v
    FROM claims c LEFT JOIN players p ON p.id = c.player_id LEFT JOIN teams t ON t.id = c.team_id
    WHERE c.run_id IN (SELECT DISTINCT run_id FROM claims WHERE run_id IS NOT NULL ORDER BY run_id DESC LIMIT 3)
    ORDER BY c.run_id DESC, c.player_id, c.bid DESC`).all()).results;
  const runs = [];
  for (const r of rows) {
    let run = runs.find((x) => x.run_id === r.run_id);
    if (!run) { run = { run_id: r.run_id, players: [] }; runs.push(run); }
    let pl = run.players.find((x) => x.player_id === r.player_id);
    if (!pl) { pl = { player_id: r.player_id, player: r.player, pos: r.pos, nfl: r.nfl, winner: null, bids: [] }; run.players.push(pl); }
    pl.bids.push({ team_id: r.team_id, team: r.team, logo_v: r.logo_v, bid: r.bid, status: r.status, reason: r.reason });
    if (r.status === 'won') pl.winner = { team_id: r.team_id, team: r.team, bid: r.bid };
  }
  for (const run of runs) run.players.sort((a, b) => (b.winner ? b.winner.bid : -1) - (a.winner ? a.winner.bid : -1));
  return { first_week: s.first_week || 1, runs };
}

async function apiActivity(env) {
  const r = await env.DB.prepare(`SELECT x.id, x.created_at, x.week, x.type, x.detail, x.team_id, t.name AS team, p.name AS player, p.pos
    FROM transactions x LEFT JOIN teams t ON t.id = x.team_id LEFT JOIN players p ON p.id = x.player_id
    ORDER BY x.id DESC LIMIT 150`).all();
  return { items: r.results };
}

// ---------------------------------------------------------------- bye weeks
// One small Sleeper schedule file per season gives every team's bye week (NFL week numbers).
async function getByes(env, season) {
  const raw = await getKV(env, `byes:${season}`);
  if (raw) {
    const saved = JSON.parse(raw);
    if (Date.now() - saved.at < 7 * 86400e3) return saved.byes;
  }
  try {
    const res = await fetch(`https://api.sleeper.app/schedule/nfl/regular/${season}`, { headers: UA });
    if (!res.ok) throw new Error(`Sleeper schedule returned ${res.status}`);
    const games = await res.json();
    const played = {};
    for (const g of games) for (const t of [g.home, g.away]) {
      const team = normTeam(t);
      (played[team] = played[team] || new Set()).add(Number(g.week));
    }
    const byes = {};
    for (const [team, weeks] of Object.entries(played)) {
      for (let w = 1; w <= 18; w++) if (!weeks.has(w)) { byes[team] = w; break; }
    }
    await setKV(env, `byes:${season}`, JSON.stringify({ at: Date.now(), byes }));
    return byes;
  } catch (e) {
    console.error(e);
    return raw ? JSON.parse(raw).byes : {};
  }
}

// ---------------------------------------------------------------- season points
// Each past week is scored with the league's own rules (so per-game bonuses count), stored, then summed.
function scoringHash(s) {
  const str = JSON.stringify(s.scoring || {});
  let h = 0;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0;
  return String(h);
}

async function seasonPointsStep(env, s) {
  if (!s.season || !s.current_week) return false;
  const hash = scoringHash(s);
  for (let w = 1; w < Math.min(s.current_week, 19); w++) {
    if ((await getKV(env, `wpts:${s.season}:${w}`)) === hash) continue;
    const res = await fetch(`${SLEEPER}/stats/nfl/regular/${s.season}/${w}`, { headers: UA });
    if (!res.ok) throw new Error(`Sleeper week ${w} stats returned ${res.status}`);
    const raw = normalizeStatsPayload(await res.json());
    const pts = {};
    for (const [pid, st] of Object.entries(raw)) {
      const p = playerPoints(st, s.scoring);
      if (p) pts[pid] = p;
    }
    await env.DB.prepare(`INSERT INTO stat_blobs (season, week, kind, data, fetched_at) VALUES (?, ?, 'wpts', ?, ?)
      ON CONFLICT(season, week, kind) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`)
      .bind(s.season, w, JSON.stringify(pts), new Date().toISOString()).run();
    await setKV(env, `wpts:${s.season}:${w}`, hash);
    await setKV(env, `spts_dirty:${s.season}`, 1);
    return true;
  }
  if ((await getKV(env, `spts_dirty:${s.season}`)) === '1' || (await getKV(env, `spts_week:${s.season}`)) !== String(s.current_week)) {
    const rows = (await env.DB.prepare("SELECT week, data FROM stat_blobs WHERE season = ? AND kind = 'wpts' AND week < ?").bind(s.season, s.current_week).all()).results;
    const total = {};
    for (const r of rows) for (const [pid, p] of Object.entries(JSON.parse(r.data))) total[pid] = round2((total[pid] || 0) + p);
    await env.DB.prepare(`INSERT INTO stat_blobs (season, week, kind, data, fetched_at) VALUES (?, 0, 'spts', ?, ?)
      ON CONFLICT(season, week, kind) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`)
      .bind(s.season, JSON.stringify(total), new Date().toISOString()).run();
    await setKV(env, `spts_dirty:${s.season}`, 0);
    await setKV(env, `spts_week:${s.season}`, s.current_week);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- player news (ESPN, RotoWire blurbs)
const NEWS_DAYS = 7;
const NEWS_TTL = 2 * 3600e3;
const ESPN_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
  Accept: 'application/json',
};

// ESPN IDs come from ESPN's team rosters (espnRosterStep). ESPN's search API refuses requests from Cloudflare.
async function resolveEspnId(env, p, diag) {
  if (diag) diag.stored_espn_id = p.espn_id || null;
  return p.espn_id && p.espn_id !== 'none' ? p.espn_id : null;
}

// Map ESPN IDs for one NFL team per run, refreshing each team weekly.
const ESPN_TEAMS = ['ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET', 'GB', 'HOU', 'IND', 'JAX', 'KC',
  'LV', 'LAC', 'LAR', 'MIA', 'MIN', 'NE', 'NO', 'NYG', 'NYJ', 'PHI', 'PIT', 'SF', 'SEA', 'TB', 'TEN', 'WSH'];
async function espnRosterStep(env) {
  let pick = null;
  for (const abbr of ESPN_TEAMS) {
    const at = Number((await getKV(env, `espn_roster_at:${abbr}`)) || 0);
    if (Date.now() - at > 6 * 86400e3 && (!pick || at < pick.at)) pick = { abbr, at };
  }
  if (!pick) return false;
  await setKV(env, `espn_roster_at:${pick.abbr}`, Date.now());
  const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams/${pick.abbr.toLowerCase()}/roster`, { headers: ESPN_HEADERS });
  if (!res.ok) { console.error(`ESPN roster ${pick.abbr} returned ${res.status}`); return true; }
  const data = await res.json();
  const ids = new Map();
  for (const grp of data.athletes || []) for (const a of grp.items || []) if (a.fullName && a.id) ids.set(normName(a.fullName), String(a.id));
  const team = normTeam(pick.abbr);
  const ours = (await env.DB.prepare("SELECT id, name FROM players WHERE team = ? AND pos != 'DEF'").bind(team).all()).results;
  const stmts = [];
  for (const p of ours) {
    const espnId = ids.get(normName(p.name));
    if (espnId) stmts.push(env.DB.prepare('UPDATE players SET espn_id = ? WHERE id = ?').bind(espnId, p.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return true;
}

const stripHtml = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

async function fetchNews(env, p, diag, forceEspnId) {
  const espnId = forceEspnId || await resolveEspnId(env, p, diag);
  if (diag) diag.espn_id = espnId;
  if (!espnId) return []; // don't cache a failed lookup
  let items = [];
  try {
    const res = await fetch(`https://site.api.espn.com/apis/fantasy/v2/games/ffl/news/players?limit=12&playerId=${espnId}`, { headers: ESPN_HEADERS });
    if (diag) diag.news_status = res.status;
    if (!res.ok) return [];
    const feed = (await res.json()).feed || [];
    if (diag) diag.news_feed = feed.length;
    items = feed
      .filter((x) => x.type === 'Rotowire' && x.published)
      .map((x) => ({ id: String(x.id), headline: stripHtml(x.headline), story: stripHtml(x.story), published: x.published }));
  } catch (e) {
    if (diag) diag.news_error = String(e.message || e);
    return [];
  }
  await env.DB.prepare(`INSERT INTO player_news (player_id, items, fetched_at) VALUES (?, ?, ?)
    ON CONFLICT(player_id) DO UPDATE SET items = excluded.items, fetched_at = excluded.fetched_at`).bind(p.id, JSON.stringify(items), Date.now()).run();
  return items;
}

const recentNews = (items) => {
  const cutoff = Date.now() - NEWS_DAYS * 86400e3;
  return items.filter((x) => Date.parse(x.published) >= cutoff).sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
};

async function newsForPlayers(env, players, fetchLimit) {
  const ids = players.map((p) => p.id);
  if (!ids.length) return { byPlayer: {}, missing: 0 };
  const cached = Object.fromEntries((await env.DB.prepare(`SELECT player_id, items, fetched_at FROM player_news WHERE player_id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids).all()).results.map((r) => [r.player_id, r]));
  const byPlayer = {};
  let fetched = 0;
  let missing = 0;
  for (const p of players) {
    const c = cached[p.id];
    if (c && Date.now() - c.fetched_at < NEWS_TTL) { byPlayer[p.id] = JSON.parse(c.items); continue; }
    if (!p.espn_id || p.espn_id === 'none') { if (c) byPlayer[p.id] = JSON.parse(c.items); else missing += 1; continue; }
    if (fetched < fetchLimit) { fetched += 1; byPlayer[p.id] = await fetchNews(env, p); continue; }
    if (c) byPlayer[p.id] = JSON.parse(c.items);
    else missing += 1;
  }
  return { byPlayer, missing };
}

async function newsStep(env, limit) {
  const stale = (await env.DB.prepare(`SELECT p.id, p.name, p.pos, p.espn_id FROM rosters r JOIN players p ON p.id = r.player_id
    LEFT JOIN player_news n ON n.player_id = p.id WHERE p.pos != 'DEF' AND p.espn_id IS NOT NULL AND p.espn_id != 'none'
      AND (n.fetched_at IS NULL OR n.fetched_at < ?)
    ORDER BY n.fetched_at IS NOT NULL, n.fetched_at LIMIT ?`).bind(Date.now() - NEWS_TTL, limit).all()).results;
  for (const p of stale) await fetchNews(env, p);
}

async function apiPlayerNews(env, id, debug) {
  const p = await env.DB.prepare('SELECT id, name, pos, espn_id FROM players WHERE id = ?').bind(id).first();
  if (!p) throw new HttpError(404, 'Player not found.');
  if (debug) {
    const diag = { player: p.name };
    const items = await fetchNews(env, p, diag, debug === true ? null : debug);
    return { diag, items: recentNews(items).length };
  }
  const { byPlayer } = await newsForPlayers(env, [p], 1);
  return { items: recentNews(byPlayer[p.id] || []) };
}

async function apiTeamNews(env, teamId) {
  const players = (await env.DB.prepare(`SELECT p.id, p.name, p.pos, p.team AS nfl, p.espn_id FROM rosters r JOIN players p ON p.id = r.player_id
    WHERE r.team_id = ? AND p.pos != 'DEF'`).bind(teamId).all()).results;
  const { byPlayer, missing } = await newsForPlayers(env, players, 6);
  const items = [];
  for (const p of players) for (const n of recentNews(byPlayer[p.id] || [])) items.push({ ...n, player_id: p.id, player: p.name, pos: p.pos, nfl: p.nfl });
  items.sort((a, b) => Date.parse(b.published) - Date.parse(a.published));
  return { items: items.slice(0, 15), missing };
}

// ---------------------------------------------------------------- team logos
// Stored as small data URIs (the browser resizes to 256x256 before upload). logo_v busts caches on change.

async function saveLogo(env, teamId, data) {
  if (data != null) {
    if (typeof data !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) throw new HttpError(400, 'Logos must be PNG, JPG or WebP images.');
    if (data.length > 300000) throw new HttpError(413, 'That logo is too large. Try a smaller image.');
  }
  const r = await env.DB.prepare('UPDATE teams SET logo = ?, logo_v = ? WHERE id = ?').bind(data, data ? Date.now() : null, teamId).run();
  if (!r.meta.changes) throw new HttpError(404, 'Team not found.');
  return { ok: true, logo_v: data ? Date.now() : null };
}

async function serveLogo(env, teamId) {
  const r = await env.DB.prepare('SELECT logo FROM teams WHERE id = ?').bind(teamId).first();
  if (!r || !r.logo) return new Response('Not found', { status: 404 });
  const [head, b64] = r.logo.split(',');
  const type = head.slice(5, head.indexOf(';'));
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable' } });
}

// ---------------------------------------------------------------- presence

const ONLINE_MS = 2 * 60e3;
const PAGES = ['live', 'team', 'players', 'graveyard', 'activity'];

// Each open tab sends a heartbeat about every 45 seconds while visible.
async function apiPresence(env, req, body) {
  const vid = String(body.vid || '');
  if (!/^[a-z0-9]{8,40}$/i.test(vid)) throw new HttpError(400, 'Bad visitor id.');
  const page = PAGES.includes(body.page) ? body.page : 'live';
  const token = teamToken(req);
  const team = token ? await env.DB.prepare('SELECT id FROM teams WHERE token = ?').bind(token).first() : null;
  await env.DB.prepare(`INSERT INTO presence (vid, team_id, page, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(vid) DO UPDATE SET team_id = excluded.team_id, page = excluded.page, last_seen = excluded.last_seen`)
    .bind(vid, team ? team.id : null, page, Date.now()).run();
  return onlineSummary(env);
}

async function onlineSummary(env) {
  const since = Date.now() - ONLINE_MS;
  const rows = (await env.DB.prepare(`SELECT p.team_id, p.page, p.last_seen, t.name, t.owner, t.logo_v
    FROM presence p LEFT JOIN teams t ON t.id = p.team_id WHERE p.last_seen > ? ORDER BY p.last_seen DESC`).bind(since).all()).results;
  const owners = new Map();
  let guests = 0;
  for (const r of rows) {
    if (!r.team_id || !r.name) { guests += 1; continue; }
    if (!owners.has(r.team_id)) owners.set(r.team_id, { team_id: r.team_id, team: r.name, owner: r.owner, page: r.page, logo_v: r.logo_v });
  }
  return { owners: [...owners.values()], guests };
}

// ---------------------------------------------------------------- owner-to-owner chat

async function apiUnread(env, me) {
  const rows = (await env.DB.prepare(`SELECT m.from_team AS team_id, COUNT(*) AS count, t.name AS team, t.owner, t.logo_v
    FROM messages m JOIN teams t ON t.id = m.from_team WHERE m.to_team = ? AND m.read_at IS NULL GROUP BY m.from_team`).bind(me.id).all()).results;
  const read = await env.DB.prepare('SELECT last_id FROM league_reads WHERE team_id = ?').bind(me.id).first();
  const league = (await env.DB.prepare('SELECT COUNT(*) AS n FROM league_messages WHERE id > ? AND team_id != ?').bind(read ? read.last_id : 0, me.id).first()).n;
  return { total: rows.reduce((n, r) => n + r.count, 0), from: rows, league };
}

// League chat: one room for every owner. Viewing it marks it read.
async function apiLeagueChat(env, me, after) {
  const cols = 'SELECT m.id, m.team_id, m.body, m.created_at, t.name AS team, t.owner, t.logo_v FROM league_messages m LEFT JOIN teams t ON t.id = m.team_id';
  const rows = after > 0
    ? (await env.DB.prepare(`${cols} WHERE m.id > ? ORDER BY m.id LIMIT 100`).bind(after).all()).results
    : (await env.DB.prepare(`${cols} ORDER BY m.id DESC LIMIT 100`).all()).results.reverse();
  if (rows.length) {
    const last = rows[rows.length - 1].id;
    await env.DB.prepare(`INSERT INTO league_reads (team_id, last_id) VALUES (?, ?)
      ON CONFLICT(team_id) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`).bind(me.id, last).run();
  }
  return { messages: rows.map((r) => ({ ...r, mine: r.team_id === me.id })) };
}

async function apiLeagueChatSend(env, me, { body }) {
  const text = String(body || '').trim();
  if (!text) throw new HttpError(400, 'Type a message first.');
  if (text.length > 500) throw new HttpError(400, 'Messages can be up to 500 characters.');
  const r = await env.DB.prepare('INSERT INTO league_messages (team_id, body, created_at) VALUES (?, ?, ?) RETURNING id, created_at').bind(me.id, text, Date.now()).first();
  await env.DB.prepare(`INSERT INTO league_reads (team_id, last_id) VALUES (?, ?)
    ON CONFLICT(team_id) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)`).bind(me.id, r.id).run();
  return { ok: true };
}

async function chatPartner(env, me, otherId) {
  if (otherId === me.id) throw new HttpError(400, "You can't message your own team.");
  const other = await env.DB.prepare('SELECT id, name, owner, logo_v FROM teams WHERE id = ?').bind(otherId).first();
  if (!other) throw new HttpError(404, 'Team not found.');
  return other;
}

async function apiChat(env, me, otherId, after) {
  const other = await chatPartner(env, me, otherId);
  const pair = '((from_team = ?1 AND to_team = ?2) OR (from_team = ?2 AND to_team = ?1))';
  const rows = after > 0
    ? (await env.DB.prepare(`SELECT id, from_team, body, created_at FROM messages WHERE ${pair} AND id > ?3 ORDER BY id LIMIT 100`).bind(me.id, otherId, after).all()).results
    : (await env.DB.prepare(`SELECT id, from_team, body, created_at FROM messages WHERE ${pair} ORDER BY id DESC LIMIT 60`).bind(me.id, otherId).all()).results.reverse();
  if (rows.some((r) => r.from_team === otherId)) {
    await env.DB.prepare('UPDATE messages SET read_at = ? WHERE to_team = ? AND from_team = ? AND read_at IS NULL').bind(Date.now(), me.id, otherId).run();
  }
  return {
    team: other,
    messages: rows.map((r) => ({ id: r.id, mine: r.from_team === me.id, body: r.body, created_at: r.created_at })),
  };
}

async function apiSendChat(env, me, otherId, { body }) {
  await chatPartner(env, me, otherId);
  const text = String(body || '').trim();
  if (!text) throw new HttpError(400, 'Type a message first.');
  if (text.length > 500) throw new HttpError(400, 'Messages can be up to 500 characters.');
  const r = await env.DB.prepare('INSERT INTO messages (from_team, to_team, body, created_at) VALUES (?, ?, ?, ?) RETURNING id, created_at')
    .bind(me.id, otherId, text, Date.now()).first();
  return { ok: true, message: { id: r.id, mine: true, body: text, created_at: r.created_at } };
}

// ---------------------------------------------------------------- owner actions

async function teamRoster(env, teamId) {
  return (await env.DB.prepare(`SELECT r.player_id, r.slot, p.name, p.pos, p.team AS nfl, p.injury
    FROM rosters r LEFT JOIN players p ON p.id = r.player_id WHERE r.team_id = ?`).bind(teamId).all()).results;
}

async function setLineup(env, team, body) {
  assertAlive(team);
  const s = await getSettings(env);
  const desired = body.slots || {};
  const [roster, games] = await Promise.all([teamRoster(env, team.id), loadGames(env, s.season, s.current_week)]);
  const gameBy = gameIndex(games);
  const now = Date.now();
  const counts = {};
  const updates = [];
  for (const r of roster) {
    if (!(Number(s.roster_slots[r.slot]) > 0)) r.slot = 'BN'; // slot was removed in settings
    const next = String(desired[r.player_id] ?? r.slot).toUpperCase();
    if (!(Number(s.roster_slots[next]) > 0) && next !== 'BN') throw new HttpError(400, `There is no ${next} slot in this league.`);
    if (next !== r.slot && isLocked(gameBy[r.nfl], now)) throw new HttpError(400, `${r.name} is locked because his game has started.`);
    if (next === 'IR') {
      if (next !== r.slot && !irEligible(r.injury, s)) throw new HttpError(400, `${r.name} isn't eligible for IR. Only players listed as ${(s.ir_statuses || DEFAULT_SETTINGS.ir_statuses).join(', ')} can go there.`);
    } else if (!eligible(r.pos, next, s)) throw new HttpError(400, `${r.name} (${r.pos}) can't play ${next}.`);
    counts[next] = (counts[next] || 0) + 1;
    updates.push(env.DB.prepare('UPDATE rosters SET slot = ? WHERE player_id = ? AND team_id = ?').bind(next, r.player_id, team.id));
  }
  for (const [slot, n] of Object.entries(counts)) {
    if (slot !== 'BN' && n > Number(s.roster_slots[slot])) throw new HttpError(400, `Too many players at ${slot}: ${n} of ${s.roster_slots[slot]}.`);
  }
  const active = roster.length - (counts.IR || 0);
  const wasActive = roster.filter((r) => r.slot !== 'IR').length;
  if (active > rosterMax(s) && active > wasActive) throw new HttpError(400, `That would give you ${active} active players. The limit is ${rosterMax(s)}, so drop someone before activating a player from IR.`);
  if (updates.length) await env.DB.batch(updates);
  return { ok: true, changed: updates.length };
}

async function addFreeAgent(env, team, { player_id, drop_player_id }) {
  assertAlive(team);
  const s = await getSettings(env);
  if (!s.instant_free_agents) throw new HttpError(409, 'All adds go through waivers in this league. Place a bid instead.');
  const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(player_id).first();
  if (!p) throw new HttpError(404, 'Player not found.');
  if (await env.DB.prepare('SELECT 1 FROM rosters WHERE player_id = ?').bind(player_id).first()) throw new HttpError(409, `${p.name} is already on a roster.`);
  if (await env.DB.prepare('SELECT 1 FROM waiver_wire WHERE player_id = ?').bind(player_id).first()) throw new HttpError(409, `${p.name} is on waivers. Place a bid instead.`);
  const gameBy = gameIndex(await loadGames(env, s.season, s.current_week));
  const now = Date.now();
  if (isLocked(gameBy[p.team], now)) throw new HttpError(409, `${p.name}'s game has started. Try again after it ends.`);
  const roster = await teamRoster(env, team.id);
  let drop = null;
  if (drop_player_id) {
    drop = roster.find((r) => r.player_id === drop_player_id);
    if (!drop) throw new HttpError(400, 'The player you chose to drop is not on your roster.');
    if (drop.slot !== 'IR' && isLocked(gameBy[drop.nfl], now)) throw new HttpError(409, `${drop.name} is locked and can't be dropped right now.`);
  }
  const activeNow = roster.filter((r) => r.slot !== 'IR').length;
  const activeAfter = activeNow + 1 - (drop && drop.slot !== 'IR' ? 1 : 0);
  if (activeAfter > rosterMax(s)) {
    throw new HttpError(409, activeNow > rosterMax(s)
      ? `You have ${activeNow} active players, over the ${rosterMax(s)}-player limit. Drop ${activeNow - rosterMax(s) + 1 - (drop && drop.slot !== 'IR' ? 1 : 0)} more before adding.`
      : `Your roster is full (${rosterMax(s)} active players). Choose a player to drop.`);
  }
  const stmts = [];
  if (drop) stmts.push(...dropStatements(env, team, drop, s));
  stmts.push(env.DB.prepare("INSERT INTO rosters (player_id, team_id, slot) VALUES (?, ?, 'BN')").bind(player_id, team.id));
  stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'add', ?, ?, 'Free agent')").bind(s.current_week, team.id, player_id));
  try { await env.DB.batch(stmts); } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, `${p.name} was just added by another team.`);
    throw e;
  }
  return { ok: true };
}

function dropStatements(env, team, drop, s) {
  return [
    env.DB.prepare('DELETE FROM rosters WHERE player_id = ? AND team_id = ?').bind(drop.player_id, team.id),
    env.DB.prepare('INSERT OR IGNORE INTO waiver_wire (player_id) VALUES (?)').bind(drop.player_id),
    env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id) VALUES (?, 'drop', ?, ?)").bind(s.current_week, team.id, drop.player_id),
  ];
}

async function dropPlayer(env, team, { player_id }) {
  assertAlive(team);
  const s = await getSettings(env);
  const roster = await teamRoster(env, team.id);
  const drop = roster.find((r) => r.player_id === player_id);
  if (!drop) throw new HttpError(400, 'That player is not on your roster.');
  const gameBy = gameIndex(await loadGames(env, s.season, s.current_week));
  if (drop.slot !== 'IR' && isLocked(gameBy[drop.nfl], Date.now())) throw new HttpError(409, `${drop.name} is locked and can't be dropped right now.`);
  await env.DB.batch(dropStatements(env, team, drop, s));
  return { ok: true };
}

async function createClaim(env, team, { player_id, drop_player_id, bid }) {
  assertAlive(team);
  const amount = Number(bid);
  if (!Number.isInteger(amount) || amount < 0) throw new HttpError(400, 'Bids must be a whole number of dollars, $0 or more.');
  if (amount > team.faab) throw new HttpError(400, `You have $${team.faab} of FAAB left.`);
  const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(player_id).first();
  if (!p) throw new HttpError(404, 'Player not found.');
  if (await env.DB.prepare('SELECT 1 FROM rosters WHERE player_id = ?').bind(player_id).first()) throw new HttpError(409, `${p.name} is already on a roster.`);
  if (drop_player_id && !(await env.DB.prepare('SELECT 1 FROM rosters WHERE player_id = ? AND team_id = ?').bind(drop_player_id, team.id).first())) {
    throw new HttpError(400, 'The player you chose to drop is not on your roster.');
  }
  const existing = await env.DB.prepare("SELECT id FROM claims WHERE team_id = ? AND player_id = ? AND status = 'pending'").bind(team.id, player_id).first();
  if (existing) {
    await env.DB.prepare('UPDATE claims SET bid = ?, drop_player_id = ? WHERE id = ?').bind(amount, drop_player_id || null, existing.id).run();
    return { ok: true, updated: true };
  }
  await env.DB.prepare('INSERT INTO claims (team_id, player_id, drop_player_id, bid) VALUES (?, ?, ?, ?)').bind(team.id, player_id, drop_player_id || null, amount).run();
  return { ok: true, updated: false };
}

async function cancelClaim(env, team, id) {
  const r = await env.DB.prepare("DELETE FROM claims WHERE id = ? AND team_id = ? AND status = 'pending'").bind(id, team.id).run();
  if (!r.meta.changes) throw new HttpError(404, 'That bid is no longer pending.');
  return { ok: true };
}

// ---------------------------------------------------------------- weekly cut

async function finalizeWeek(env, { force = false } = {}) {
  const s = await getSettings(env);
  // Pull final stats only if the 2-minute sync hasn't in the last 5 minutes (keeps this run light).
  const statsAt = Number((await getKV(env, `stats_at:${s.season}:${s.current_week}`)) || 0);
  if (Date.now() - statsAt > 5 * 60e3) {
    await syncGames(env, s.season, s.current_week);
    await syncBlob(env, 'stats', s.season, s.current_week, s);
  }
  const week = s.current_week;
  const wk = await buildWeek(env, s);
  if (!wk.games.length && !force) throw new HttpError(409, 'No NFL games found for this week. Sync live stats first.');
  const unfinished = wk.games.filter((g) => g.state !== 'post');
  if (unfinished.length && !force) throw new HttpError(409, `${unfinished.length} game(s) are not final yet. Use force to cut anyway.`);
  const already = await env.DB.prepare('SELECT COUNT(*) AS n FROM team_weeks WHERE season = ? AND week = ?').bind(s.season, week).first();
  if (already.n) throw new HttpError(409, `Week ${week} is already finalized.`);
  const alive = wk.teams.filter((t) => !t.eliminated_week);
  if (alive.length < 2) throw new HttpError(409, 'Only one team is left. The season is over.');

  // Lowest score is cut. Ties: lower season total, then lower bench points.
  const ordered = [...alive].sort((a, b) => a.points - b.points
    || (a.season_total + a.points) - (b.season_total + b.points)
    || a.bench_points - b.bench_points || b.id - a.id);
  const n = Math.min(cutsForWeek(s, week), alive.length - 1);
  const cut = ordered.slice(0, n);
  const cutIds = new Set(cut.map((t) => t.id));
  const ranked = [...alive].sort((a, b) => b.points - a.points);

  const stmts = [];
  const lineupStmt = env.DB.prepare('INSERT OR REPLACE INTO weekly_lineups (season, week, team_id, player_id, slot, points) VALUES (?, ?, ?, ?, ?, ?)');
  ranked.forEach((t, i) => {
    stmts.push(env.DB.prepare('INSERT INTO team_weeks (season, week, team_id, points, bench, rank, eliminated) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(s.season, week, t.id, t.points, t.bench_points, i + 1, cutIds.has(t.id) ? 1 : 0));
    for (const p of [...t.starters, ...t.bench]) stmts.push(lineupStmt.bind(s.season, week, t.id, p.id, p.slot, p.points));
  });
  for (const t of cut) {
    stmts.push(env.DB.prepare('UPDATE teams SET eliminated_week = ? WHERE id = ?').bind(week, t.id));
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO waiver_wire (player_id) SELECT player_id FROM rosters WHERE team_id = ?').bind(t.id));
    stmts.push(env.DB.prepare("UPDATE claims SET status = 'failed', reason = 'Team was cut', processed_at = datetime('now') WHERE team_id = ? AND status = 'pending'").bind(t.id));
    stmts.push(env.DB.prepare('DELETE FROM rosters WHERE team_id = ?').bind(t.id));
    stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, detail) VALUES (?, 'eliminated', ?, ?)")
      .bind(week, t.id, `Cut with ${t.points.toFixed(2)} pts`));
  }
  await env.DB.batch(stmts);

  const remaining = alive.length - cut.length;
  s.current_week = week + 1;
  if (remaining === 1) s.champion_team_id = ordered[ordered.length - 1].id;
  await saveSettings(env, s);
  return { ok: true, week, eliminated: cut.map((t) => ({ id: t.id, name: t.name, points: t.points })), next_week: s.current_week, champion_team_id: s.champion_team_id };
}

// ---------------------------------------------------------------- FAAB waivers

async function processWaivers(env) {
  const s = await getSettings(env);
  const claims = (await env.DB.prepare("SELECT * FROM claims WHERE status = 'pending' ORDER BY created_at, id").all()).results;
  const teams = Object.fromEntries((await env.DB.prepare('SELECT id, name, faab, eliminated_week FROM teams').all()).results.map((t) => [t.id, t]));
  const rosterRows = (await env.DB.prepare('SELECT player_id, team_id, slot FROM rosters').all()).results;
  const owner = Object.fromEntries(rosterRows.map((r) => [r.player_id, r.team_id]));
  const onIR = new Set(rosterRows.filter((r) => r.slot === 'IR').map((r) => r.player_id));
  const totals = Object.fromEntries((await env.DB.prepare('SELECT team_id, SUM(points) AS total FROM team_weeks WHERE season = ? GROUP BY team_id').bind(s.season).all()).results.map((r) => [r.team_id, r.total || 0]));
  const counts = {};
  for (const r of rosterRows) if (r.slot !== 'IR') counts[r.team_id] = (counts[r.team_id] || 0) + 1; // active players only
  const max = rosterMax(s);

  const stmts = [];
  const newlyDropped = [];
  const runId = Date.now();
  const resolve = (c, status, reason) => stmts.push(env.DB.prepare("UPDATE claims SET status = ?, reason = ?, run_id = ?, processed_at = datetime('now') WHERE id = ?").bind(status, reason, runId, c.id));
  let pending = [...claims];
  let won = 0;
  while (pending.length) {
    // Highest bid wins. Ties go to the team with the lower season total, then the earlier bid.
    pending.sort((a, b) => b.bid - a.bid || (totals[a.team_id] || 0) - (totals[b.team_id] || 0) || a.id - b.id);
    const c = pending.shift();
    const team = teams[c.team_id];
    let reason = null;
    if (!team || team.eliminated_week) reason = 'Team was cut';
    else if (owner[c.player_id]) reason = 'Player was already claimed';
    else if (c.bid > team.faab) reason = 'Not enough FAAB left';
    else if (c.drop_player_id && owner[c.drop_player_id] !== c.team_id) reason = 'Drop player is no longer on the roster';
    else if ((counts[c.team_id] || 0) + 1 - (c.drop_player_id && !onIR.has(c.drop_player_id) ? 1 : 0) > max) reason = c.drop_player_id ? `Roster would be over the ${max}-player limit` : 'Roster is full and no drop was chosen';
    if (reason) { resolve(c, reason === 'Player was already claimed' ? 'lost' : 'failed', reason); continue; }

    team.faab -= c.bid;
    owner[c.player_id] = c.team_id;
    counts[c.team_id] = (counts[c.team_id] || 0) + 1;
    stmts.push(env.DB.prepare("INSERT INTO rosters (player_id, team_id, slot) VALUES (?, ?, 'BN')").bind(c.player_id, c.team_id));
    stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'waiver', ?, ?, ?)").bind(s.current_week, c.team_id, c.player_id, `$${c.bid}`));
    if (c.drop_player_id) {
      delete owner[c.drop_player_id];
      if (!onIR.has(c.drop_player_id)) counts[c.team_id] -= 1;
      newlyDropped.push(c.drop_player_id);
      stmts.push(env.DB.prepare('DELETE FROM rosters WHERE player_id = ?').bind(c.drop_player_id));
      stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id) VALUES (?, 'drop', ?, ?)").bind(s.current_week, c.team_id, c.drop_player_id));
    }
    resolve(c, 'won', `Won for $${c.bid}`);
    won += 1;
    for (const o of pending.filter((x) => x.player_id === c.player_id)) resolve(o, 'lost', `Outbid by ${team.name}`);
    pending = pending.filter((x) => x.player_id !== c.player_id);
  }
  for (const t of Object.values(teams)) stmts.push(env.DB.prepare('UPDATE teams SET faab = ? WHERE id = ?').bind(t.faab, t.id));
  stmts.push(env.DB.prepare('DELETE FROM waiver_wire'));
  await env.DB.batch(stmts);
  s.last_waiver_run = new Date().toISOString();
  await saveSettings(env, s);
  return { ok: true, processed: claims.length, won };
}

// ---------------------------------------------------------------- commissioner

async function adminOverview(env) {
  const s = await getSettings(env);
  const teams = (await env.DB.prepare(`SELECT t.id, t.name, t.owner, t.email, t.token, t.faab, t.eliminated_week, t.logo_v, (t.pw_hash IS NOT NULL) AS has_password,
      (SELECT COUNT(*) FROM rosters r WHERE r.team_id = t.id AND r.slot != 'IR') AS roster_size,
      (SELECT COUNT(*) FROM rosters r WHERE r.team_id = t.id AND r.slot = 'IR') AS ir_size FROM teams t ORDER BY t.name`).all()).results;
  const seen = Object.fromEntries((await env.DB.prepare('SELECT team_id, MAX(last_seen) AS t FROM presence WHERE team_id IS NOT NULL GROUP BY team_id').all()).results.map((r) => [r.team_id, r.t]));
  for (const t of teams) t.last_seen = seen[t.id] || null;
  const playerCount = (await env.DB.prepare('SELECT COUNT(*) AS n FROM players').first()).n;
  const pendingClaims = (await env.DB.prepare("SELECT COUNT(*) AS n FROM claims WHERE status = 'pending'").first()).n;
  const wk = s.season ? `${s.season}:${s.current_week}` : '';
  return {
    settings: s, teams, roster_max: rosterMax(s), ir_max: irMax(s), player_count: playerCount, pending_claims: pendingClaims,
    synced: {
      players: Number((await getKV(env, 'players_at')) || 0),
      games: Number((await getKV(env, `games_at:${wk}`)) || 0),
      stats: Number((await getKV(env, `stats_at:${wk}`)) || 0),
      proj: Number((await getKV(env, `proj_at:${wk}`)) || 0),
    },
  };
}

async function adminSettings(env, body) {
  const current = await getSettings(env);
  const next = { ...current, ...(body.settings || {}) };
  next.season = Number(next.season) || current.season;
  next.current_week = Math.max(1, Math.min(18, Number(next.current_week) || current.current_week || 1));
  next.faab_budget = Math.max(0, Number(next.faab_budget) || 0);
  next.cuts_per_week = Math.max(1, Number(next.cuts_per_week) || 1);
  next.first_week = Math.max(1, Math.min(18, Number(next.first_week) || 1));
  if (!next.roster_slots || typeof next.roster_slots !== 'object') throw new HttpError(400, 'roster_slots must be an object like {"QB":1,"BN":6}.');
  for (const [k, v] of Object.entries(next.roster_slots)) {
    if (!Number.isInteger(Number(v)) || Number(v) < 0) throw new HttpError(400, `roster_slots.${k} must be a whole number.`);
  }
  if (!('BN' in next.roster_slots)) throw new HttpError(400, 'roster_slots needs a BN (bench) entry.');
  const weights = next.scoring?.weights || {};
  for (const [k, v] of Object.entries(weights)) if (!Number.isFinite(Number(v))) throw new HttpError(400, `Scoring weight ${k} must be a number.`);
  for (const b of next.scoring?.bonuses || []) {
    if (!b.stat || !Number.isFinite(Number(b.at)) || !Number.isFinite(Number(b.points))) throw new HttpError(400, 'Each scoring bonus needs stat, at and points, like {"stat":"rush_yd","at":100,"points":3}.');
  }
  for (const r of next.scoring?.ranges || []) {
    if (!r.stat || !Number.isFinite(Number(r.min)) || !Number.isFinite(Number(r.max)) || !Number.isFinite(Number(r.points))) throw new HttpError(400, 'Each scoring range needs stat, min, max and points, like {"stat":"yds_allow","min":0,"max":99,"points":7}.');
  }
  await saveSettings(env, next);
  const benched = await normalizeLineups(env, next);
  // Re-pull stats so any newly added scoring keys are captured.
  let sync = null;
  try { sync = await syncLive(env, { force: true }); } catch (e) { sync = { error: e.message }; }
  return { ok: true, settings: next, sync, benched };
}

async function adminUpdateTeam(env, id, body) {
  const t = await env.DB.prepare('SELECT * FROM teams WHERE id = ?').bind(id).first();
  if (!t) throw new HttpError(404, 'Team not found.');
  const name = body.name ?? t.name;
  const owner = body.owner ?? t.owner;
  const email = body.email ?? t.email;
  const faab = body.faab != null ? Number(body.faab) : t.faab;
  const elim = 'eliminated_week' in body ? (body.eliminated_week ? Number(body.eliminated_week) : null) : t.eliminated_week;
  if (!String(name).trim()) throw new HttpError(400, 'Team name can\'t be blank.');
  if (!Number.isInteger(faab) || faab < 0) throw new HttpError(400, 'FAAB must be a whole number, $0 or more.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, `"${email}" doesn't look like an email address.`);
  try {
    await env.DB.prepare('UPDATE teams SET name = ?, owner = ?, email = ?, faab = ?, eliminated_week = ? WHERE id = ?')
      .bind(String(name).trim(), String(owner || '').trim(), email ? String(email).trim() : null, faab, elim, id).run();
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) throw new HttpError(409, `Another team is already named "${name}".`);
    throw e;
  }
  return { ok: true };
}

// Manually cut a team (for weeks scored outside the site, or corrections).
// body: { week: NFL week number, points?: final score }. Released players go to waivers.
async function adminCutTeam(env, id, body) {
  const s = await getSettings(env);
  const t = await env.DB.prepare('SELECT * FROM teams WHERE id = ?').bind(id).first();
  if (!t) throw new HttpError(404, 'Team not found.');
  if (t.eliminated_week) throw new HttpError(409, `${t.name} was already cut.`);
  const week = Number(body.week);
  if (!Number.isInteger(week) || week < 1 || week > 18) throw new HttpError(400, 'Pick the week this team was cut.');
  const hasPoints = body.points !== '' && body.points != null && Number.isFinite(Number(body.points));
  const leagueWeek = week - (s.first_week || 1) + 1;
  const stmts = [
    env.DB.prepare('UPDATE teams SET eliminated_week = ? WHERE id = ?').bind(week, id),
    env.DB.prepare("UPDATE claims SET status = 'failed', reason = 'Team was cut', processed_at = datetime('now') WHERE team_id = ? AND status = 'pending'").bind(id),
  ];
  stmts.push(env.DB.prepare('INSERT OR IGNORE INTO waiver_wire (player_id) SELECT player_id FROM rosters WHERE team_id = ?').bind(id));
  stmts.push(env.DB.prepare('DELETE FROM rosters WHERE team_id = ?').bind(id));
  // Record the final score for past weeks only, so the current week can still be finalized normally.
  if (hasPoints && week < s.current_week) {
    stmts.push(env.DB.prepare('INSERT OR REPLACE INTO team_weeks (season, week, team_id, points, bench, rank, eliminated) VALUES (?, ?, ?, ?, 0, NULL, 1)')
      .bind(s.season, week, id, round2(body.points)));
  }
  stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, detail) VALUES (?, 'eliminated', ?, ?)")
    .bind(week, id, `Cut in week ${leagueWeek} by the commissioner${hasPoints ? ` with ${Number(body.points).toFixed(2)} pts` : ''}. Players released to waivers`));
  await env.DB.batch(stmts);

  const alive = (await env.DB.prepare('SELECT id FROM teams WHERE eliminated_week IS NULL').all()).results;
  if (alive.length === 1) { s.champion_team_id = alive[0].id; await saveSettings(env, s); }
  return { ok: true, team: t.name, week };
}

// Commissioner roster changes. These skip game locks and waivers because they're corrections.
async function adminAddPlayer(env, teamId, { player_id, move = false }) {
  const s = await getSettings(env);
  const team = await env.DB.prepare('SELECT * FROM teams WHERE id = ?').bind(teamId).first();
  if (!team) throw new HttpError(404, 'Team not found.');
  if (team.eliminated_week) throw new HttpError(409, `${team.name} has been cut.`);
  const p = await env.DB.prepare('SELECT * FROM players WHERE id = ?').bind(player_id).first();
  if (!p) throw new HttpError(404, 'Player not found.');
  const current = await env.DB.prepare('SELECT r.team_id, t.name FROM rosters r JOIN teams t ON t.id = r.team_id WHERE r.player_id = ?').bind(player_id).first();
  if (current && current.team_id === teamId) throw new HttpError(409, `${p.name} is already on ${team.name}.`);
  if (current && !move) throw new HttpError(409, `${p.name} is on ${current.name}. Confirm the move to take him off that roster.`);
  const count = (await env.DB.prepare("SELECT COUNT(*) AS n FROM rosters WHERE team_id = ? AND slot != 'IR'").bind(teamId).first()).n;
  if (count >= rosterMax(s)) throw new HttpError(409, `${team.name} has ${count} active players, and the limit is ${rosterMax(s)}. Remove a player first.`);
  const stmts = [];
  if (current) {
    stmts.push(env.DB.prepare('DELETE FROM rosters WHERE player_id = ?').bind(player_id));
    stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'drop', ?, ?, ?)")
      .bind(s.current_week, current.team_id, player_id, `Moved to ${team.name} by the commissioner`));
  }
  stmts.push(env.DB.prepare("INSERT INTO rosters (player_id, team_id, slot) VALUES (?, ?, 'BN')").bind(player_id, teamId));
  stmts.push(env.DB.prepare('DELETE FROM waiver_wire WHERE player_id = ?').bind(player_id));
  stmts.push(env.DB.prepare("UPDATE claims SET status = 'failed', reason = 'Added to a roster by the commissioner', processed_at = datetime('now') WHERE player_id = ? AND status = 'pending'").bind(player_id));
  stmts.push(env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'add', ?, ?, 'Added by the commissioner')")
    .bind(s.current_week, teamId, player_id));
  await env.DB.batch(stmts);
  return { ok: true, player: p.name, team: team.name, moved_from: current ? current.name : null };
}

async function adminRemovePlayer(env, teamId, playerId, to) {
  const s = await getSettings(env);
  const row = await env.DB.prepare('SELECT r.player_id, p.name FROM rosters r LEFT JOIN players p ON p.id = r.player_id WHERE r.team_id = ? AND r.player_id = ?')
    .bind(teamId, playerId).first();
  if (!row) throw new HttpError(404, 'That player is not on this roster.');
  const toWaivers = to !== 'free_agents';
  const stmts = [
    env.DB.prepare('DELETE FROM rosters WHERE player_id = ? AND team_id = ?').bind(playerId, teamId),
    toWaivers
      ? env.DB.prepare('INSERT OR IGNORE INTO waiver_wire (player_id) VALUES (?)').bind(playerId)
      : env.DB.prepare('DELETE FROM waiver_wire WHERE player_id = ?').bind(playerId),
    env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'drop', ?, ?, ?)")
      .bind(s.current_week, teamId, playerId, `Removed by the commissioner, to ${toWaivers ? 'waivers' : 'free agency'}`),
  ];
  await env.DB.batch(stmts);
  return { ok: true, player: row.name || playerId, to: toWaivers ? 'waivers' : 'free_agents' };
}

// Make the rosters of the teams in a CSV match it exactly. Other teams are untouched.
// Kept players keep their lineup slot; new players go to the bench; players not listed are released.
// body: { csv, preview: bool, release: 'free_agents' | 'waivers' }
async function adminRosterSync(env, body) {
  const incoming = csvToTeams(body.csv || '');
  if (!incoming.length) throw new HttpError(400, 'Nothing to sync. Paste CSV rows first.');
  const s = await getSettings(env);
  const toWaivers = body.release === 'waivers';
  const all = (await env.DB.prepare('SELECT id, name, pos, team FROM players').all()).results;
  const byId = Object.fromEntries(all.map((p) => [p.id, p]));
  const idx = new Map();
  for (const p of all) { const k = normName(p.name); if (!idx.has(k)) idx.set(k, []); idx.get(k).push(p); }
  const teams = (await env.DB.prepare('SELECT id, name, eliminated_week FROM teams').all()).results;
  const rosters = (await env.DB.prepare('SELECT player_id, team_id FROM rosters').all()).results;
  const owner = Object.fromEntries(rosters.map((r) => [r.player_id, r.team_id]));
  const teamName = Object.fromEntries(teams.map((t) => [t.id, t.name]));
  const max = rosterMax(s);

  const changes = [];
  const unmatched = [];
  const problems = [];
  const listed = new Map(); // player id -> team name in the CSV
  for (const t of incoming) {
    const team = teams.find((x) => x.name.toLowerCase() === String(t.name).toLowerCase());
    if (!team) { problems.push(`"${t.name}" isn't a team in the league. Check the spelling.`); continue; }
    if (team.eliminated_week) { problems.push(`${team.name} has been cut, so it was skipped.`); continue; }
    const want = new Set();
    for (const pl of t.players || []) {
      const m = matchPlayer(pl, all, idx, byId);
      if (!m) { unmatched.push({ team: t.name, player: pl.name || pl.id, pos: pl.pos || '', nfl: pl.team || '' }); continue; }
      if (listed.has(m.id)) { problems.push(`${m.name} is listed on both ${listed.get(m.id)} and ${team.name}.`); continue; }
      listed.set(m.id, team.name);
      want.add(m.id);
    }
    const current = rosters.filter((r) => r.team_id === team.id).map((r) => r.player_id);
    const adds = [...want].filter((id) => owner[id] !== team.id);
    const removes = current.filter((id) => !want.has(id));
    if (want.size > max + irMax(s)) problems.push(`${team.name} would have ${want.size} players, over the ${max} active + ${irMax(s)} IR limit.`);
    changes.push({
      team_id: team.id, team: team.name, size: want.size,
      adds: adds.map((id) => ({ id, name: byId[id]?.name || id, pos: byId[id]?.pos, nfl: byId[id]?.team, from: owner[id] ? teamName[owner[id]] : null })),
      removes: removes.map((id) => ({ id, name: byId[id]?.name || id, pos: byId[id]?.pos, nfl: byId[id]?.team })),
    });
  }
  // A player moving to a team in this file from a team not in this file is fine; one leaving a synced team is handled there.
  if (body.preview || unmatched.length || problems.some((p) => !p.endsWith('was skipped.'))) {
    return { ok: true, preview: true, applied: false, changes, unmatched, problems };
  }

  const stmts = [];
  const log = (type, teamId, pid, detail) => stmts.push(env.DB.prepare('INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, ?, ?, ?, ?)').bind(s.current_week, type, teamId, pid, detail));
  for (const c of changes) {
    for (const r of c.removes) {
      if (listed.has(r.id)) continue; // moving to another team in this file; the add below handles it
      stmts.push(env.DB.prepare('DELETE FROM rosters WHERE player_id = ? AND team_id = ?').bind(r.id, c.team_id));
      stmts.push(toWaivers
        ? env.DB.prepare('INSERT OR IGNORE INTO waiver_wire (player_id) VALUES (?)').bind(r.id)
        : env.DB.prepare('DELETE FROM waiver_wire WHERE player_id = ?').bind(r.id));
      log('drop', c.team_id, r.id, `Roster sync, to ${toWaivers ? 'waivers' : 'free agency'}`);
    }
  }
  for (const c of changes) {
    for (const a of c.adds) {
      if (owner[a.id]) log('drop', owner[a.id], a.id, `Moved to ${c.team} by roster sync`);
      stmts.push(env.DB.prepare(`INSERT INTO rosters (player_id, team_id, slot) VALUES (?, ?, 'BN')
        ON CONFLICT(player_id) DO UPDATE SET team_id = excluded.team_id, slot = 'BN'`).bind(a.id, c.team_id));
      stmts.push(env.DB.prepare('DELETE FROM waiver_wire WHERE player_id = ?').bind(a.id));
      stmts.push(env.DB.prepare("UPDATE claims SET status = 'failed', reason = 'Added to a roster by the commissioner', processed_at = datetime('now') WHERE player_id = ? AND status = 'pending'").bind(a.id));
      log('add', c.team_id, a.id, 'Roster sync');
    }
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { ok: true, preview: false, applied: true, changes, unmatched, problems };
}

// When lineup slots change, players whose slot was removed or overfilled move to another open slot
// they qualify for (their own position first, then flex slots). Only if nothing fits do they go to the bench.
async function normalizeLineups(env, s) {
  const rows = (await env.DB.prepare(`SELECT r.player_id, r.team_id, r.slot, p.name, p.pos, t.name AS team FROM rosters r
    LEFT JOIN players p ON p.id = r.player_id LEFT JOIN teams t ON t.id = r.team_id
    WHERE r.slot NOT IN ('BN', 'IR') ORDER BY r.team_id, r.acquired_at`).all()).results;
  const cap = (slot) => Number(s.roster_slots[slot] || 0);
  const used = {};
  const homeless = [];
  for (const r of rows) {
    const k = `${r.team_id}:${r.slot}`;
    if ((used[k] || 0) < cap(r.slot)) used[k] = (used[k] || 0) + 1;
    else homeless.push(r);
  }
  const order = Object.keys(s.roster_slots).filter((k) => k !== 'BN' && k !== 'IR' && cap(k) > 0);
  const flexKeys = Object.keys(s.flex_eligibility || {});
  const moved = [];
  for (const r of homeless) {
    const options = [...order.filter((k) => !flexKeys.includes(k)), ...order.filter((k) => flexKeys.includes(k))]
      .filter((k) => eligible(r.pos, k, s));
    const to = options.find((k) => (used[`${r.team_id}:${k}`] || 0) < cap(k)) || 'BN';
    if (to !== 'BN') used[`${r.team_id}:${to}`] = (used[`${r.team_id}:${to}`] || 0) + 1;
    moved.push({ id: r.player_id, player: r.name, team: r.team, from: r.slot, to });
  }
  for (let i = 0; i < moved.length; i += 100) {
    await env.DB.batch(moved.slice(i, i + 100).map((m) => env.DB.prepare('UPDATE rosters SET slot = ? WHERE player_id = ?').bind(m.to, m.id)));
  }
  return moved.map(({ player, team, from, to }) => ({ player, team, from, to }));
}

// Commissioner override: put any player in any slot that exists and has room.
// Skips game locks, position rules and IR eligibility, but still respects slot sizes.
async function adminSetSlot(env, teamId, { player_id, slot }) {
  const s = await getSettings(env);
  slot = String(slot || '').toUpperCase();
  if (slot !== 'BN' && !(Number(s.roster_slots[slot]) > 0)) throw new HttpError(400, `There is no ${slot} slot in this league.`);
  const row = await env.DB.prepare('SELECT r.slot, p.name FROM rosters r LEFT JOIN players p ON p.id = r.player_id WHERE r.team_id = ? AND r.player_id = ?').bind(teamId, player_id).first();
  if (!row) throw new HttpError(404, 'That player is not on this roster.');
  if (row.slot === slot) return { ok: true, unchanged: true };
  if (slot !== 'BN') {
    const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM rosters WHERE team_id = ? AND slot = ?').bind(teamId, slot).first()).n;
    if (n >= Number(s.roster_slots[slot])) throw new HttpError(409, `${slot} is full on this team. Move that player out first.`);
  }
  await env.DB.batch([
    env.DB.prepare('UPDATE rosters SET slot = ? WHERE team_id = ? AND player_id = ?').bind(slot, teamId, player_id),
    env.DB.prepare("INSERT INTO transactions (week, type, team_id, player_id, detail) VALUES (?, 'lineup', ?, ?, ?)")
      .bind(s.current_week, teamId, player_id, `Moved from ${row.slot} to ${slot} by the commissioner`),
  ]);
  return { ok: true, player: row.name, from: row.slot, to: slot };
}

const newToken = () => crypto.randomUUID().replace(/-/g, '').slice(0, 24);

async function adminNewToken(env, id) {
  const token = newToken();
  const r = await env.DB.prepare('UPDATE teams SET token = ? WHERE id = ?').bind(token, id).run();
  if (!r.meta.changes) throw new HttpError(404, 'Team not found.');
  await env.DB.prepare('DELETE FROM sessions WHERE team_id = ?').bind(id).run(); // sign the team out everywhere
  return { ok: true, token };
}

// Clears the password, signs the team out everywhere and issues a fresh link to set a new one.
async function adminResetPassword(env, id) {
  const r = await adminNewToken(env, id);
  await env.DB.prepare('UPDATE teams SET pw_hash = NULL WHERE id = ?').bind(id).run();
  const t = await env.DB.prepare('SELECT email FROM teams WHERE id = ?').bind(id).first();
  if (t?.email) await env.DB.prepare('DELETE FROM login_attempts WHERE k = ?').bind(`e:${t.email.trim().toLowerCase()}`).run();
  return r;
}

async function adminReset(env, body) {
  if (body.confirm !== 'RESET') throw new HttpError(400, 'Type RESET to confirm.');
  await env.DB.batch(['teams', 'rosters', 'claims', 'team_weeks', 'weekly_lineups', 'waiver_wire', 'transactions']
    .map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  const s = await getSettings(env);
  s.champion_team_id = null;
  s.last_waiver_run = null;
  await saveSettings(env, s);
  return { ok: true };
}

// ---------------------------------------------------------------- import

function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function csvToTeams(csv) {
  const rows = parseCSV(csv);
  if (rows.length < 2) throw new HttpError(400, 'The CSV needs a header row and at least one data row.');
  const header = rows[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
  const col = (names) => header.findIndex((h) => names.includes(h));
  const ix = {
    team: col(['team', 'team_name', 'fantasy_team']), owner: col(['owner', 'manager', 'owner_name']),
    email: col(['email', 'owner_email']), player: col(['player', 'player_name', 'name']),
    pos: col(['pos', 'position']), nfl: col(['nfl_team', 'nfl', 'pro_team']), slot: col(['slot', 'lineup_slot']),
    faab: col(['faab', 'budget']), id: col(['player_id', 'sleeper_id']),
  };
  if (ix.team < 0) throw new HttpError(400, 'The CSV needs a "team" column.');
  const teams = new Map();
  for (const r of rows.slice(1)) {
    const get = (k) => (ix[k] >= 0 ? (r[ix[k]] || '').trim() : '');
    const name = get('team');
    if (!name) continue;
    if (!teams.has(name)) teams.set(name, { name, owner: '', email: '', faab: null, players: [] });
    const t = teams.get(name);
    if (get('owner')) t.owner = get('owner');
    if (get('email')) t.email = get('email');
    if (get('faab')) t.faab = Number(get('faab'));
    if (get('player') || get('id')) t.players.push({ name: get('player'), pos: get('pos'), team: get('nfl'), slot: get('slot'), id: get('id') });
  }
  return [...teams.values()];
}

const normName = (n) => String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[.'’`]/g, '').replace(/-/g, ' ').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/\s+/g, ' ').trim();
const normPos = (p) => {
  const x = String(p || '').toUpperCase().replace(/[^A-Z]/g, '');
  return { DST: 'DEF', D: 'DEF', DEFENSE: 'DEF', PK: 'K' }[x] || x;
};

function matchPlayer(pl, all, idx, byId) {
  if (pl.id && byId[pl.id]) return byId[pl.id];
  const pos = normPos(pl.pos);
  const team = pl.team ? normTeam(pl.team.toUpperCase()) : null;
  if (pos === 'DEF' && team && byId[team]) return byId[team];
  const key = normName(pl.name);
  let cands = idx.get(key) || [];
  if (!cands.length && (pos === 'DEF' || !pos)) cands = all.filter((p) => p.pos === 'DEF' && key && normName(p.name).includes(key));
  if (pos) cands = cands.filter((c) => c.pos === pos);
  if (cands.length > 1 && team) cands = cands.filter((c) => c.team === team);
  if (cands.length > 1) cands = cands.filter((c) => c.team);
  return cands.length === 1 ? cands[0] : null;
}

async function autoLineup(env, teamId, s, proj) {
  const roster = (await teamRoster(env, teamId)).map((r) => ({ ...r, proj: playerPoints(proj[r.player_id], s.scoring) }))
    .sort((a, b) => b.proj - a.proj);
  const flexKeys = Object.keys(s.flex_eligibility || {});
  const slotList = [];
  for (const [slot, n] of Object.entries(s.roster_slots)) if (slot !== 'BN' && slot !== 'IR' && !flexKeys.includes(slot)) for (let i = 0; i < n; i++) slotList.push(slot);
  for (const [slot, n] of Object.entries(s.roster_slots)) if (flexKeys.includes(slot)) for (let i = 0; i < n; i++) slotList.push(slot);
  const used = new Set();
  const stmts = [];
  for (const slot of slotList) {
    const pick = roster.find((r) => !used.has(r.player_id) && eligible(r.pos, slot, s));
    if (!pick) continue;
    used.add(pick.player_id);
    stmts.push(env.DB.prepare('UPDATE rosters SET slot = ? WHERE player_id = ?').bind(slot, pick.player_id));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

async function adminImport(env, body) {
  if (body.sync) return adminRosterSync(env, body);
  const incoming = body.csv ? csvToTeams(body.csv) : body.teams;
  if (!Array.isArray(incoming) || !incoming.length) throw new HttpError(400, 'Nothing to import. Paste CSV rows or send a teams array.');
  if (!(await env.DB.prepare('SELECT COUNT(*) AS n FROM players').first()).n) throw new HttpError(409, 'Load the NFL player list first (Commissioner > Sync NFL player list).');
  const s = await ensureSeasonWeek(env, await getSettings(env));
  const all = (await env.DB.prepare('SELECT id, name, pos, team FROM players').all()).results;
  const proj = await loadBlob(env, 'proj', s.season, s.current_week);
  const byId = Object.fromEntries(all.map((p) => [p.id, p]));
  const idx = new Map();
  for (const p of all) {
    const k = normName(p.name);
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(p);
  }
  if (body.replace) {
    await env.DB.batch(['teams', 'rosters', 'claims', 'team_weeks', 'weekly_lineups', 'waiver_wire', 'transactions']
      .map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    s.champion_team_id = null;
    await saveSettings(env, s);
  }
  const existing = (await env.DB.prepare('SELECT id, name, token FROM teams').all()).results;
  const report = [];
  const unmatched = [];
  const claimed = new Map();
  for (const t of incoming) {
    if (!t.name) continue;
    let row = existing.find((e) => e.name.toLowerCase() === String(t.name).toLowerCase());
    if (!row) {
      row = await env.DB.prepare('INSERT INTO teams (name, owner, email, token, faab) VALUES (?, ?, ?, ?, ?) RETURNING id, name, token')
        .bind(t.name, t.owner || '', t.email || null, newToken(), Number.isFinite(t.faab) ? t.faab : s.faab_budget).first();
      existing.push(row);
    } else {
      await env.DB.prepare('UPDATE teams SET owner = COALESCE(NULLIF(?, \'\'), owner), email = COALESCE(NULLIF(?, \'\'), email) WHERE id = ?')
        .bind(t.owner || '', t.email || '', row.id).run();
    }
    const stmts = [];
    let anySlot = false;
    let added = 0;
    for (const pl of t.players || []) {
      const m = matchPlayer(pl, all, idx, byId);
      if (!m) { unmatched.push({ team: t.name, player: pl.name || pl.id, pos: pl.pos || '', nfl: pl.team || '' }); continue; }
      if (claimed.has(m.id)) { unmatched.push({ team: t.name, player: m.name, pos: m.pos, nfl: m.team, note: `Also listed on ${claimed.get(m.id)}` }); continue; }
      claimed.set(m.id, t.name);
      let slot = String(pl.slot || '').toUpperCase();
      if (!(slot in s.roster_slots) || !eligible(m.pos, slot, s)) slot = 'BN';
      if (slot !== 'BN') anySlot = true;
      stmts.push(env.DB.prepare(`INSERT INTO rosters (player_id, team_id, slot) VALUES (?, ?, ?)
        ON CONFLICT(player_id) DO UPDATE SET team_id = excluded.team_id, slot = excluded.slot`).bind(m.id, row.id, slot));
      added += 1;
    }
    if (stmts.length) await env.DB.batch(stmts);
    if (added && !anySlot) await autoLineup(env, row.id, s, proj);
    report.push({ id: row.id, team: row.name, players: added, token: row.token });
  }
  await env.DB.prepare("INSERT INTO transactions (week, type, detail) VALUES (?, 'import', ?)")
    .bind(s.current_week, `Imported ${report.length} teams`).run();
  return { ok: true, teams: report, unmatched };
}
