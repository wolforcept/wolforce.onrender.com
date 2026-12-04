#!/usr/bin/env node
// Rift Rater diagnostics: shows what Leaguepedia really holds, so we can see where games go missing.
// Run:  LOL_USER='Name@RiftRater' LOL_PASS='...' node diagnose.mjs > diag.txt     (Node 18+)
// (Mac/Linux syntax above; on Windows PowerShell:  $env:LOL_USER='...'; $env:LOL_PASS='...'; node diagnose.mjs > diag.txt)
// It only reads. It makes about 6 small requests, and uses no region filter, so we see every region.

const API = 'https://lol.fandom.com/api.php';
const UA = 'RiftRater/1.0 (personal hobby project, diagnostics)';
const jar = new Map();
const store = res => { for (const c of (res.headers.getSetCookie?.() || [])) { const kv = c.split(';')[0], i = kv.indexOf('='); if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const q = s => `"${s}"`;

async function api(params, post = false, attempt = 0) {
  const body = new URLSearchParams({ format: 'json', ...params });
  const res = await fetch(post ? API : API + '?' + body, {
    method: post ? 'POST' : 'GET',
    headers: { 'User-Agent': UA, Cookie: cookie(), ...(post ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body: post ? body : undefined
  });
  store(res);
  const j = await res.json();
  if (j.error && /rate/i.test(j.error.code || '') && attempt < 6) { await sleep(20000 * (attempt + 1)); return api(params, post, attempt + 1); }
  if (j.error) throw new Error(j.error.code + ': ' + j.error.info);
  return j;
}
const cargo = async p => (await api({ action: 'cargoquery', limit: 500, ...p })).cargoquery.map(r => r.title);

const user = process.env.LOL_USER, pass = process.env.LOL_PASS;
if (user && pass) {
  const t = await api({ action: 'query', meta: 'tokens', type: 'login' });
  const j = await api({ action: 'login', lgname: user, lgpassword: pass, lgtoken: t.query.tokens.logintoken }, true);
  console.log('login:', j.login?.result);
}

const since = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10) + ' 00:00:00';
const base = { tables: 'ScoreboardGames=SG,ScoreboardPlayers=SP,Tournaments=T', join_on: 'SG.GameId=SP.GameId,SG.OverviewPage=T.OverviewPage' };
const dateWhere = `SG.DateTime_UTC >= ${q(since)}`;

async function step(title, params, sort) {
  console.log('\n=== ' + title);
  try { const rows = await cargo({ ...base, ...params }); if (sort) rows.sort(sort); console.log(rows.length + ' rows'); console.table(rows); }
  catch (e) { console.log('FAILED: ' + e.message); }
  await sleep(3000);
}
const byRows = (a, b) => b.Rows - a.Rows;

// 1. Every region + league in the last year (player-rows / 10 is roughly the number of games)
await step('1. All regions and leagues, last 365 days (no region filter)', {
  fields: 'T.Region=Region,T.League=League,COUNT(*)=Rows,COUNT(DISTINCT SP.Link)=Players',
  where: dateWhere, group_by: 'T.Region,T.League', order_by: 'COUNT(*) DESC'
}, byRows);

// 2. Same, but only rows with a missing or zero game length (our script silently drops these)
await step('2. Rows with missing/zero game length (dropped by the script)', {
  fields: 'T.Region=Region,T.League=League,COUNT(*)=Rows',
  where: `${dateWhere} AND (SG.Gamelength_Number IS NULL OR SG.Gamelength_Number = 0)`, group_by: 'T.Region,T.League'
}, byRows);

// 3. Rows whose role is not Top/Jungle/Mid/Bot/Support (also dropped)
await step('3. Rows with an unexpected role (dropped by the script)', {
  fields: 'SP.Role=Role,COUNT(*)=Rows',
  where: `${dateWhere} AND SP.Role NOT IN ("Top","Jungle","Mid","Bot","Support")`, group_by: 'SP.Role'
}, byRows);

// 4. First Stand 2026: which teams and how many player-rows each
await step('4. First Stand (2026): rows per team', {
  fields: 'SP.Team=Team,COUNT(*)=Rows,COUNT(DISTINCT SP.Link)=Players',
  where: `T.League="First Stand" AND SG.DateTime_UTC >= "2026-01-01 00:00:00"`, group_by: 'SP.Team'
}, byRows);

// 5. European leagues, whatever they are called (to see where LEC games live)
await step('5. Any league containing "EMEA", "LEC" or "Europe" (last 365 days)', {
  fields: 'T.Region=Region,T.League=League,COUNT(*)=Rows',
  where: `${dateWhere} AND (T.League LIKE "%EMEA%" OR T.League LIKE "%LEC%" OR T.Region LIKE "%Europe%" OR T.Region LIKE "%EMEA%")`,
  group_by: 'T.Region,T.League'
}, byRows);

// 6. G2 specifically: where do their rows come from?
await step('6. Rows for team "G2 Esports" by league', {
  fields: 'T.Region=Region,T.League=League,COUNT(*)=Rows',
  where: `${dateWhere} AND SP.Team="G2 Esports"`, group_by: 'T.Region,T.League'
}, byRows);

console.log('\nDone. Paste this whole output back.');
