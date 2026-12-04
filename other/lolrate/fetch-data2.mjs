#!/usr/bin/env node
// Rift Rater data fetcher.
// Pulls pro-play stats from Leaguepedia (Cargo API) and stores one stat line per player per
// tournament. The website turns those into 0-10 scores (percentile within role) for whichever
// scope you pick (everything, a region, one tournament, one team...). Writes:
//   data/latest.json            <- newest data
//   data/latest.js              <- same data for the website (works when opened as a plain file)
//   data/archive/ratings-YYYY-MM-DD.json   <- dated copy, kept for your records
//
// Usage:   node fetch-data.mjs            (needs Node 18+, no packages)
//          node fetch-data.mjs --test     (tiny query to check the API / field names)
//          node fetch-data.mjs --days=180 --min-games=20
//          node fetch-data.mjs --major-only   (skip the minor leagues: much faster)
//          node fetch-data.mjs --oe           (use Oracle's Elixir CSV files from data/oe/ instead of Cargo: no rate limits)
//          node fetch-data.mjs --oe=file1.csv,file2.csv

import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- login
// Leaguepedia bot-password login (raises the rate limit a lot). Create one at
// https://lol.fandom.com/wiki/Special:BotPasswords  -> username looks like "YourName@rift-rater".
// Leave both empty to run anonymously. The LOL_USER / LOL_PASS environment variables override these.
// WARNING: don't commit this file to git with real credentials in it.
const LOL_USER = 'WolforceBots@RiftRater';
const LOL_PASS = 'moql56513d69rjkcs5fiu5bdes9o4eop';

// ---------------------------------------------------------------- config
const CONFIG = {
  daysBack: 365,      // only games from the last N days
  minGames: 5,        // players with fewer total games are left out of the file
  pageSize: 500,      // Cargo's max rows per request
  delayMs: 2000,      // pause between requests (Leaguepedia rate-limits)
  userAgent: 'RiftRater/1.0 (personal hobby project)'
};

// Leagues to collect, by Leaguepedia's Tournaments.League name (any region). Edit freely.
// Names that don't exist are simply ignored, and the website lists whatever was found.
const LEAGUES = {
  major: ['LoL Champions Korea', 'Tencent LoL Pro League', 'LoL EMEA Championship', 'League of Legends Championship Series',
          'League of Legends Championship Pacific', 'Circuit Brazilian League of Legends',
          'World Championship', 'Mid-Season Invitational', 'First Stand', 'Esports World Cup'],
  minor: ['LCK Challengers League', 'LCK Academy Series', 'North American Challengers League', 'EMEA Masters',
          'Prime League 1st Division', 'La Ligue Française', 'Circuito Desafiante', 'LoL Japan League',
          'Vietnam Championship Series', 'Pacific Championship Series']
};
// Oracle's Elixir (--oe mode) uses short league codes. Unknown codes count as minor, region "Other";
// the script prints them at the end so you can add them here.
const OE_MAJOR = ['LCK', 'LPL', 'LEC', 'LCS', 'LTA N', 'LTA S', 'LTA', 'LCP', 'CBLOL', 'MSI', 'WLDs', 'FST', 'EWC'];
const OE_REGION = { LCK: 'Korea', LCKC: 'Korea', LPL: 'China', LDL: 'China', LEC: 'EMEA', EM: 'EMEA', LCS: 'North America', NACL: 'North America',
  'LTA N': 'Americas', 'LTA S': 'Americas', LTA: 'Americas', LCP: 'Asia Pacific', PCS: 'Asia Pacific', LJL: 'Asia Pacific', VCS: 'Asia Pacific',
  CBLOL: 'Brazil', LLA: 'Latin America', MSI: 'International', WLDs: 'International', FST: 'International', EWC: 'International' };
const OE_ROLE = { top: 'Top', jng: 'Jungle', mid: 'Mid', bot: 'Bot', sup: 'Support' };
const LEAGUE_ORDER = [...LEAGUES.major, ...OE_MAJOR, ...LEAGUES.minor];
const leagueRank = l => { const i = LEAGUE_ORDER.indexOf(l); return i < 0 ? 999 : i; };
const tierOf = league => (LEAGUES.major.includes(league) || OE_MAJOR.includes(league)) ? 'major' : 'minor';
const leagueNames = () => args['major-only'] ? LEAGUES.major : LEAGUE_ORDER;

// The six rating categories. The website reads these from the output file.
const CATEGORIES = [
  { key: 'farming',  label: 'Farming',      hint: 'CS per minute',                      higher: true,  metric: p => p.csm },
  { key: 'damage',   label: 'Damage',       hint: 'Damage to champions per minute',     higher: true,  metric: p => p.dpm },
  { key: 'fighting', label: 'Fight impact', hint: 'Kill participation',                 higher: true,  metric: p => p.kp },
  { key: 'vision',   label: 'Vision',       hint: 'Vision score per minute',            higher: true,  metric: p => p.vspm },
  { key: 'safety',   label: 'Safety',       hint: 'Deaths per minute (fewer = better)', higher: false, metric: p => p.deathsPerMin },
  { key: 'winning',  label: 'Winning',      hint: 'Win rate',                           higher: true,  metric: p => p.winRate }
];
const ROLES = ['Top', 'Jungle', 'Mid', 'Bot', 'Support'];

// ---------------------------------------------------------------- setup
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(HERE, 'data');
const API = 'https://lol.fandom.com/api.php';

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
if (args.days) CONFIG.daysBack = +args.days;
if (args['min-games']) CONFIG.minGames = +args['min-games'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const num = v => (v === '' || v == null || !Number.isFinite(+v)) ? null : +v;
const round = (v, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const q = s => `"${String(s).replace(/"/g, '')}"`;   // Cargo string literal

// ---------------------------------------------------------------- API
// Optional login (much higher rate limits). Set LOL_USER and LOL_PASS, using a bot password
// created at https://lol.fandom.com/wiki/Special:BotPasswords  (username looks like "YourName@rift-rater").
const jar = new Map();
const storeCookies = res => {
  for (const c of (res.headers.getSetCookie ? res.headers.getSetCookie() : [])) {
    const kv = c.split(';')[0], i = kv.indexOf('=');
    if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
  }
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function login() {
  const user = process.env.LOL_USER || LOL_USER, pass = process.env.LOL_PASS || LOL_PASS;
  if (!user || !pass) { log('(not logged in: anonymous access is heavily rate limited, set LOL_USER / LOL_PASS at the top of the script)'); return; }
  const t = await api({ action: 'query', meta: 'tokens', type: 'login' });
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'User-Agent': CONFIG.userAgent, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader() },
    body: new URLSearchParams({ action: 'login', lgname: user, lgpassword: pass, lgtoken: t.query.tokens.logintoken, format: 'json' })
  });
  storeCookies(res);
  const j = await res.json();
  if (j.login?.result !== 'Success') throw new Error('Login failed: ' + JSON.stringify(j.login || j));
  log('Logged in as ' + j.login.lgusername);
}

async function api(params, attempt = 0) {
  const url = API + '?' + new URLSearchParams({ format: 'json', ...params });
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': CONFIG.userAgent, Cookie: cookieHeader() } });
    storeCookies(res);
  } catch (e) {
    if (attempt < 4) { await sleep(5000 * (attempt + 1)); return api(params, attempt + 1); }
    throw new Error('Network error: ' + e.message);
  }
  if (!res.ok) {
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      log(`  HTTP ${res.status}, waiting and retrying...`);
      await sleep(15000 * (attempt + 1));
      return api(params, attempt + 1);
    }
    throw new Error(`HTTP ${res.status} from Leaguepedia`);
  }
  const json = await res.json();
  if (json.error) {
    if (/rate/i.test(json.error.code || '') && attempt < 6) {
      const wait = 20 * (attempt + 1);
      log(`  Rate limited, waiting ${wait}s (attempt ${attempt + 1}/6)...`);
      await sleep(wait * 1000);
      return api(params, attempt + 1);
    }
    throw new Error(`${json.error.code}: ${json.error.info}`);
  }
  return json;
}

const cargo = async params => (await api({ action: 'cargoquery', ...params })).cargoquery.map(r => r.title);

// ---------------------------------------------------------------- queries
const GAME_QUERY = {
  tables: 'ScoreboardGames=SG,ScoreboardPlayers=SP,Tournaments=T',
  join_on: 'SG.GameId=SP.GameId,SG.OverviewPage=T.OverviewPage',
  fields: [
    'SP.Link=Link', 'SP.Name=Name', 'SP.Team=Team', 'SP.Role=Role',
    'SP.Kills=K', 'SP.Deaths=D', 'SP.Assists=A', 'SP.CS=CS',
    'SP.DamageToChampions=Dmg', 'SP.VisionScore=VS', 'SP.TeamKills=TeamKills', 'SP.PlayerWin=Win',
    'SG.DateTime_UTC=Date', 'SG.Gamelength_Number=Len', 'T.League=League', 'T.Region=Region', 'T.Name=TName', 'T.OverviewPage=TPage'
  ].join(','),
  order_by: 'SG.DateTime_UTC,SG.GameId,SP.Link'
};

function whereClause(cutoff) {
  return `SG.DateTime_UTC >= ${q(cutoff + ' 00:00:00')} AND T.League IN (${leagueNames().map(q).join(',')})`;
}

async function fetchGames(cutoff) {
  const rows = [];
  for (let offset = 0; ; offset += CONFIG.pageSize) {
    const page = await cargo({ ...GAME_QUERY, where: whereClause(cutoff), limit: CONFIG.pageSize, offset });
    rows.push(...page);
    log(`  fetched ${rows.length} player-games...`);
    if (page.length < CONFIG.pageSize) break;
    await sleep(CONFIG.delayMs);
  }
  return rows;
}

// ---------------------------------------------------------------- aggregation
// One stat line per player per tournament (per team and role), kept as running totals so the website
// can add them up for any scope. Line layout:
// [player, tournament, team, role, games, wins, minutes, cs, csMinutes, dmg, dmgMinutes,
//  vision, visionMinutes, kills+assists, kp numerator, kp denominator (team kills), deaths]
function aggregate(rows) {
  const drop = { noLink: 0, badRole: 0, badLength: 0, badByLeague: {} };
  const tIdx = new Map(), teamIdx = new Map(), lineMap = new Map(), pl = new Map();
  const tournaments = [], teams = [];
  const idx = (map, list, key, make) => { if (!map.has(key)) { map.set(key, list.length); list.push(make()); } return map.get(key); };

  for (const r of rows) {
    if (!r.Link) { drop.noLink++; continue; }
    if (!ROLES.includes(r.Role)) { drop.badRole++; continue; }
    const minutes = num(r.Len);
    if (!minutes || minutes < 5 || minutes > 90) {   // missing / nonsense game length
      drop.badLength++; drop.badByLeague[r.League] = (drop.badByLeague[r.League] || 0) + 1; continue;
    }
    const ti = idx(tIdx, tournaments, r.TPage, () => ({ id: r.TPage, name: r.TName || r.TPage, league: r.League, region: r.Region, tier: tierOf(r.League), start: r.Date, end: r.Date }));
    const t = tournaments[ti];
    if (r.Date < t.start) t.start = r.Date;
    if (r.Date > t.end) t.end = r.Date;
    const tm = idx(teamIdx, teams, r.Team || '', () => r.Team || '');
    const key = [r.Link, ti, tm, r.Role].join('|');
    let l = lineMap.get(key);
    if (!l) lineMap.set(key, l = [r.Link, ti, tm, ROLES.indexOf(r.Role), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const k = num(r.K) ?? 0, d = num(r.D) ?? 0, a = num(r.A) ?? 0, tk = num(r.TeamKills);
    const cs = num(r.CS), dmg = num(r.Dmg), vs = num(r.VS);
    l[4]++; if (/^(yes|1|true)$/i.test(r.Win)) l[5]++;
    l[6] += minutes;
    if (cs != null) { l[7] += cs; l[8] += minutes; }
    if (dmg != null) { l[9] += dmg; l[10] += minutes; }
    if (vs != null) { l[11] += vs; l[12] += minutes; }
    l[13] += k + a; l[16] += d;
    if (tk) { l[14] += k + a; l[15] += tk; }

    let p = pl.get(r.Link);
    if (!p) pl.set(r.Link, p = { id: r.Link, name: r.Name || r.Link, games: 0, last: '' });
    p.games++;
    if (r.Date >= p.last) { p.last = r.Date; p.name = r.Name || p.name; }
  }

  const players = [...pl.values()].filter(p => p.games >= CONFIG.minGames).sort((a, b) => b.games - a.games);
  const pIdx = new Map(players.map((p, i) => [p.id, i]));
  const order = tournaments.map((_, i) => i).sort((a, b) =>
    leagueRank(tournaments[a].league) - leagueRank(tournaments[b].league) || String(tournaments[a].league).localeCompare(tournaments[b].league) || tournaments[b].end.localeCompare(tournaments[a].end));
  const remap = []; order.forEach((old, n) => remap[old] = n);
  const lines = [...lineMap.values()].filter(l => pIdx.has(l[0])).map(l => {
    l[0] = pIdx.get(l[0]); l[1] = remap[l[1]];
    for (const i of [6, 8, 10, 12]) l[i] = round(l[i], 1);
    return l;
  });
  const sorted = order.map(i => ({ ...tournaments[i], start: tournaments[i].start.slice(0, 10), end: tournaments[i].end.slice(0, 10) }));
  return { players, tournaments: sorted, teams, lines, drop };
}

// ---------------------------------------------------------------- enrichment (optional, never fatal)
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

async function addProfiles(players) {
  try {
    const byId = new Map(players.map(p => [p.id, p]));
    for (const ids of chunks(players.map(p => p.id), 40)) {
      const rows = await cargo({
        tables: 'Players=P',
        fields: 'P._pageName=Page,P.Name=RealName,P.Country=Country',
        where: `P._pageName IN (${ids.map(q).join(',')})`,
        limit: 500
      });
      for (const r of rows) {
        const p = byId.get(r.Page);
        if (p) { p.realName = r.RealName || ''; p.country = r.Country || ''; }
      }
      await sleep(CONFIG.delayMs);
    }
  } catch (e) { log('  (skipped real names / countries: ' + e.message + ')'); }
}

async function addImages(players) {
  let found = 0;
  try {
    for (const batch of chunks(players, 40)) {
      const json = await api({
        action: 'query', redirects: '1', prop: 'pageimages', piprop: 'thumbnail', pithumbsize: '160',
        titles: batch.map(p => p.id).join('|')
      });
      const qy = json.query || {};
      const alias = {};
      (qy.normalized || []).forEach(x => alias[x.from] = x.to);
      (qy.redirects || []).forEach(x => alias[x.from] = x.to);
      const pages = {};
      Object.values(qy.pages || {}).forEach(pg => pages[pg.title] = pg);
      for (const p of batch) {
        let t = p.id;
        for (let i = 0; i < 3 && alias[t]; i++) t = alias[t];
        const src = pages[t]?.thumbnail?.source;
        if (src) { p.image = src; found++; }
      }
      await sleep(CONFIG.delayMs);
    }
  } catch (e) { log('  (image lookup stopped: ' + e.message + ')'); }
  log(`  images found for ${found} of ${players.length} players`);
}

// ---------------------------------------------------------------- Oracle's Elixir CSV (--oe)
// Free per-game data from https://oracleselixir.com/tools/downloads (one CSV per year, updated daily).
// Rows are converted to the same shape as the Cargo rows, so everything after this is shared.
function* csvRows(text) {
  let row = [], f = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else inQ = false; } else f += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); f = ''; yield row; row = []; }
    else f += c;
  }
  if (f || row.length) { row.push(f); yield row; }
}

function oeRows(files, cutoff) {
  const out = [];
  const need = ['league', 'year', 'split', 'playoffs', 'date', 'position', 'playername', 'playerid', 'teamname', 'gamelength', 'result', 'kills', 'deaths', 'assists', 'teamkills'];
  for (const f of files) {
    log('  reading ' + f);
    const it = csvRows(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    const head = it.next().value.map(h => h.trim().toLowerCase());
    const miss = need.filter(n => !head.includes(n));
    if (miss.length) throw new Error(`${f}: missing columns ${miss.join(', ')}.\nColumns found: ${head.join(', ')}`);
    const c = Object.fromEntries([...need, 'damagetochampions', 'visionscore', 'total cs'].map(n => [n, head.indexOf(n)]));
    for (const r of it) {
      const role = OE_ROLE[(r[c.position] || '').toLowerCase()];
      const name = r[c.playername];
      const date = r[c.date] || '';
      if (!role || !name || date < cutoff) continue;       // team rows, empty rows, outside the window
      const league = r[c.league];
      if (args['major-only'] && !OE_MAJOR.includes(league)) continue;
      const split = r[c.split] || '', po = r[c['playoffs']] === '1';
      out.push({
        Link: r[c.playerid] || 'name:' + name, Name: name, Team: r[c.teamname], Role: role,
        K: r[c.kills], D: r[c.deaths], A: r[c.assists], CS: r[c['total cs']], Dmg: r[c.damagetochampions], VS: r[c.visionscore],
        TeamKills: r[c.teamkills], Win: r[c.result], Date: date, Len: (num(r[c.gamelength]) || 0) / 60,
        League: league, Region: OE_REGION[league] || 'Other',
        TPage: [league, r[c.year], split, po ? 1 : 0].join('|'),
        TName: [league, r[c.year], split].filter(Boolean).join(' ') + (po ? ' Playoffs' : '')
      });
    }
  }
  return out;
}

// Match Oracle's Elixir player names to Leaguepedia pages (for links, photos, countries). Never fatal.
async function resolvePages(players) {
  let hit = 0;
  players.forEach(p => { p.id = p.name; });
  try {
    for (const batch of chunks(players, 40)) {
      const names = [...new Set(batch.map(p => p.name))];
      const rows = await cargo({ tables: 'PlayerRedirects=PR', fields: 'PR.AllName=AllName,PR.OverviewPage=Page',
        where: `PR.AllName IN (${names.map(q).join(',')})`, limit: 500 });
      const m = new Map();
      for (const r of rows) { const k = r.AllName.toLowerCase(); m.set(k, m.has(k) && m.get(k) !== r.Page ? null : r.Page); }   // ambiguous names stay unmatched
      for (const p of batch) { const pg = m.get(p.name.toLowerCase()); if (pg) { p.id = pg; hit++; } }
      await sleep(CONFIG.delayMs);
    }
  } catch (e) { log('  (name matching stopped: ' + e.message + ')'); }
  log(`  matched ${hit} of ${players.length} players to Leaguepedia pages`);
}

function leagueSummary(tournaments) {
  const m = new Map();
  for (const t of tournaments) {
    const e = m.get(t.league) || { name: t.league, region: t.region, tier: t.tier, tournaments: 0 };
    e.tournaments++; m.set(t.league, e);
  }
  return [...m.values()].sort((a, b) => leagueRank(a.name) - leagueRank(b.name));
}

// ---------------------------------------------------------------- main
async function main() {
  await login();
  if (args.test) {
    log('Test query (5 rows, last 30 days)...');
    const cutoff = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
    const rows = await cargo({ ...GAME_QUERY, where: whereClause(cutoff), limit: 5 });
    console.table(rows);
    log(rows.length ? 'OK: the API and field names work.' : 'Query worked but returned 0 rows: check LEAGUES / dates.');
    return;
  }

  const cutoff = new Date(Date.now() - CONFIG.daysBack * 864e5).toISOString().slice(0, 10);
  const OE = args.oe != null;
  let rows;
  if (OE) {
    const dir = path.join(DATA_DIR, 'oe');
    const files = typeof args.oe === 'string' ? args.oe.split(',') : readdirSync(dir).filter(f => /\.csv$/i.test(f)).map(f => path.join(dir, f));
    if (!files.length) throw new Error('No CSV files. Put Oracle\'s Elixir CSVs in data/oe/ or pass --oe=file.csv');
    log(`Reading Oracle's Elixir data since ${cutoff}${args['major-only'] ? ' (major only)' : ''}...`);
    rows = oeRows(files, cutoff);
  } else {
    log(`Fetching games since ${cutoff} for ${leagueNames().length} leagues${args['major-only'] ? ' (major only)' : ''}...`);
    rows = await fetchGames(cutoff);
  }
  if (!rows.length) throw new Error('No rows returned. Run with --test and check the LEAGUES names.');

  log('Aggregating...');
  const { players, tournaments, teams, lines, drop } = aggregate(rows);
  if (!players.length) throw new Error(`No player has ${CONFIG.minGames}+ games. Try --min-games=1 or --days=730.`);
  log(`Rows fetched: ${rows.length}. Dropped: ${drop.noLink} without a player link, ${drop.badRole} with an unexpected role, ${drop.badLength} with a missing or odd game length.`);
  if (drop.badLength) console.table(Object.entries(drop.badByLeague).map(([league, droppedRows]) => ({ league, droppedRows })));

  if (OE) { log('Matching player names to Leaguepedia pages...'); await resolvePages(players); }
  log(`Looking up profiles and photos for ${players.length} players...`);
  await addProfiles(players);
  await addImages(players);

  const now = new Date();
  const result = {
    version: 2,
    generatedAt: now.toISOString(),
    dateFrom: cutoff,
    source: OE ? 'Oracle\'s Elixir (oracleselixir.com) + Leaguepedia profiles' : 'Leaguepedia (Cargo API)',
    config: OE ? { daysBack: CONFIG.daysBack, minGames: CONFIG.minGames } : { leagues: leagueNames(), daysBack: CONFIG.daysBack, minGames: CONFIG.minGames },
    categories: CATEGORIES.map(({ key, label, hint }) => ({ key, label, hint })),
    leagues: leagueSummary(tournaments),
    tournaments, teams,
    players: players.map(p => ({ id: p.id, name: p.name, realName: p.realName || '', country: p.country || '', image: p.image || '' })),
    lines
  };

  await mkdir(path.join(DATA_DIR, 'archive'), { recursive: true });
  const json = JSON.stringify(result);
  const day = now.toISOString().slice(0, 10);
  await writeFile(path.join(DATA_DIR, 'latest.json'), json);
  await writeFile(path.join(DATA_DIR, 'latest.js'), 'window.RIFT_DATA = ' + json + ';\n');
  await writeFile(path.join(DATA_DIR, 'archive', `ratings-${day}.json`), json);

  log(`\nDone: ${players.length} players, ${tournaments.length} tournaments, ${lines.length} stat lines -> data/latest.json (+ archive/ratings-${day}.json)`);
  console.table(leagueSummary(tournaments));
  const other = leagueSummary(tournaments).filter(l => l.region === 'Other').map(l => l.name);
  if (OE && other.length) log('Leagues with no region yet (add them to OE_REGION): ' + other.join(', '));
}

main().catch(e => { console.error('\nFailed: ' + e.message); process.exit(1); });
