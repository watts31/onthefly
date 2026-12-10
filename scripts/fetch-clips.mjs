// Runs on GitHub's servers. Collects NHL goal-clip IDs for this team's live and recent games into
// data/clips.json, which the app reads (phones can't read the NHL API directly).
// GitHub only starts scheduled runs every few hours, so on game days this run stays on as a watcher:
// it waits for puck drop, checks for new clips every minute during the game, saves each one right away,
// and hands off to a fresh run before GitHub's 6-hour limit so it's never off duty at game time.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execSync } from 'node:child_process';
const ME = 'PHI';
const WATCH = process.env.WATCH === '1';            // only the GitHub job watches; a manual local run does one pass
const START = Date.now(), MAX_RUN = 5.5 * 3600e3;   // hand off before GitHub's 6-hour job limit
const BRIDGE = 26 * 3600e3;                          // keep watching if the next game starts within about a day
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (u) => { const r = await fetch(u, { headers: { 'User-Agent': 'goal-clips (personal app)' } }); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); };
const sh = (c) => execSync(c, { stdio: 'pipe' }).toString().trim();

// ---------- Game Score for every player in a game ----------
// Dom Luszczyszyn's public Game Score formula (Hockey Graphs, 2016). Who was on the ice for each shot comes
// from the NHL's shift charts, so shot attempts (Corsi) and goals for/against are counted per player.
const secs = (t) => { const [m, s] = String(t || '0:0').split(':').map(Number); return m * 60 + (s || 0); };
async function gameScore(id) {
  const [pbp, box, sh] = await Promise.all([
    get(`https://api-web.nhle.com/v1/gamecenter/${id}/play-by-play`),
    get(`https://api-web.nhle.com/v1/gamecenter/${id}/boxscore`),
    get(`https://api.nhle.com/stats/rest/en/shiftcharts?cayenneExp=gameId=${id}`).catch(() => ({ data: [] })),
  ]);
  const team = {}, P = {};
  const abbr = { [pbp.homeTeam.id]: pbp.homeTeam.abbrev, [pbp.awayTeam.id]: pbp.awayTeam.abbrev };
  for (const r of pbp.rosterSpots || []) {
    team[r.playerId] = abbr[r.teamId];
    P[r.playerId] = { id: r.playerId, n: `${r.firstName?.default || ''} ${r.lastName?.default || ''}`.trim(), num: r.sweaterNumber ?? '', team: abbr[r.teamId], pos: r.positionCode,
      g: 0, a1: 0, a2: 0, sog: 0, blk: 0, pd: 0, pt: 0, fow: 0, fol: 0, cf: 0, ca: 0, gf: 0, ga: 0, sv: 0, gaa: 0, toi: 0 };
  }
  const shifts = (sh.data || []).filter((x) => x.typeCode === 517 && x.startTime && x.endTime)
    .map((x) => ({ id: x.playerId, p: x.period, a: secs(x.startTime), b: secs(x.endTime) }));
  for (const x of shifts) if (P[x.id]) P[x.id].toi += x.b - x.a;
  const onIce = (per, t) => shifts.filter((x) => x.p === per && x.a < t && t <= x.b).map((x) => x.id);
  const add = (id, k, v = 1) => { if (P[id]) P[id][k] += v; };
  for (const pl of pbp.plays || []) {
    if (pl.periodDescriptor?.periodType === 'SO') continue;
    const d = pl.details || {}, k = pl.typeDescKey, per = pl.periodDescriptor?.number, t = secs(pl.timeInPeriod);
    if (k === 'goal') { add(d.scoringPlayerId, 'g'); add(d.assist1PlayerId, 'a1'); add(d.assist2PlayerId, 'a2'); add(d.scoringPlayerId, 'sog'); }
    if (k === 'shot-on-goal') add(d.shootingPlayerId, 'sog');
    if (k === 'blocked-shot') add(d.blockingPlayerId, 'blk');
    if (k === 'penalty') { add(d.committedByPlayerId, 'pt'); add(d.drawnByPlayerId, 'pd'); }
    if (k === 'faceoff') { add(d.winningPlayerId, 'fow'); add(d.losingPlayerId, 'fol'); }
    if (['goal', 'shot-on-goal', 'missed-shot', 'blocked-shot'].includes(k)) {
      const shooter = d.shootingPlayerId || d.scoringPlayerId, ft = team[shooter] || abbr[d.eventOwnerTeamId];
      for (const id of onIce(per, t)) {
        if (!P[id] || P[id].pos === 'G') continue;
        const mine = P[id].team === ft;
        P[id][mine ? 'cf' : 'ca']++;
        if (k === 'goal') P[id][mine ? 'gf' : 'ga']++;
      }
    }
  }
  for (const side of ['homeTeam', 'awayTeam']) for (const gk of box.playerByGameStats?.[side]?.goalies || []) {
    if (P[gk.playerId]) { P[gk.playerId].sv = gk.saves || 0; P[gk.playerId].gaa = gk.goalsAgainst || 0; P[gk.playerId].toi = secs(gk.toi); }
  }
  const r2 = (v) => Math.round(v * 100) / 100;
  const players = Object.values(P).filter((p) => p.toi > 0).map((p) => {
    if (p.pos === 'G') { const gs = -0.75 * p.gaa + 0.1 * p.sv; return { id: p.id, n: p.n, num: p.num, team: p.team, pos: 'G', gs: r2(gs), sv: p.sv, ga: p.gaa, toi: Math.round(p.toi / 60) }; }
    const parts = [0.75 * p.g + 0.7 * p.a1 + 0.55 * p.a2 + 0.075 * p.sog, 0.05 * (p.cf - p.ca) + 0.15 * (p.gf - p.ga), 0.05 * p.blk + 0.15 * (p.pd - p.pt), 0.01 * (p.fow - p.fol)].map(r2);
    return { id: p.id, n: p.n, num: p.num, team: p.team, pos: p.pos, gs: r2(parts.reduce((a, b) => a + b, 0)), parts,
      g: p.g, a: p.a1 + p.a2, sog: p.sog, cf: p.cf, ca: p.ca, gf: p.gf, ga: p.ga, blk: p.blk, pd: p.pd, pt: p.pt, fow: p.fow, fol: p.fol, toi: Math.round(p.toi / 60) };
  }).sort((a, b) => b.gs - a.gs);
  return { state: pbp.gameState, shifts: shifts.length > 0, players };
}

async function pass() {
  const sched = await get(`https://api-web.nhle.com/v1/club-schedule-season/${ME}/now`);
  const games = sched.games || [];
  let old = { games: {} };
  try { old = JSON.parse(readFileSync('data/clips.json', 'utf8')); } catch {}
  let oldGS = { games: {} };
  try { oldGS = JSON.parse(readFileSync('data/gamescore.json', 'utf8')); } catch {}

  const now = Date.now();
  const live = games.filter((g) => ['LIVE', 'CRIT'].includes(g.gameState));
  const fin = games.filter((g) => ['OFF', 'FINAL'].includes(g.gameState)).slice(-10);
  const recent = fin.filter((g) => now - new Date(g.startTimeUTC) < 36 * 3600e3);
  const incomplete = fin.filter((g) => { const o = old.games?.[g.id]; return !o || o.goals.some((x) => !x.clip); });
  const noGS = fin.filter((g) => !oldGS.games?.[g.id]?.shifts);
  const targets = [...new Map([...live, ...recent, ...incomplete, ...noGS].map((g) => [g.id, g])).values()];
  const upcoming = games.filter((g) => ['FUT', 'PRE'].includes(g.gameState)).map((g) => new Date(g.startTimeUTC).getTime()).filter((t) => t > now - 3600e3).sort((a, b) => a - b);
  const info = { live: live.length > 0, next: upcoming[0] ?? null, changed: false, missing: 0 };
  if (!targets.length) return info;
  const out = { games: {} };
  const keep = new Set([...fin.map((g) => g.id), ...live.map((g) => g.id)]);
  for (const [id, v] of Object.entries(old.games || {})) if (keep.has(+id)) out.games[id] = v;
  for (const g of targets) {
    try {
      const d = await get(`https://api-web.nhle.com/v1/gamecenter/${g.id}/landing`);
      const goals = [];
      for (const per of d.summary?.scoring || []) for (const x of per.goals || []) goals.push({
        p: per.periodDescriptor?.number, t: x.timeInPeriod, team: x.teamAbbrev?.default || x.teamAbbrev,
        first: x.firstName?.default, last: x.lastName?.default, clip: x.highlightClip || null,
        as: x.awayScore, hs: x.homeScore, str: x.strength || '',
      });
      out.games[g.id] = { date: new Date(g.startTimeUTC).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
        home: g.homeTeam?.abbrev, away: g.awayTeam?.abbrev, state: d.gameState, goals };
      // a just-finished game still counts as "on" until its clips are in (or 45 minutes pass)
      if (recent.includes(g) && now - new Date(g.startTimeUTC) < 4.5 * 3600e3) info.missing += goals.filter((x) => !x.clip).length;
    } catch (e) { console.warn(e.message); }
  }
  // Game Score: refresh live games every pass; finished games until they have shift data
  const gsOut = { games: {} };
  for (const [id, v] of Object.entries(oldGS.games || {})) if (keep.has(+id)) gsOut.games[id] = v;
  for (const g of targets) {
    const prev = gsOut.games[g.id];
    if (prev && ['OFF', 'FINAL'].includes(prev.state) && prev.shifts) continue;
    try {
      const r = await gameScore(g.id);
      gsOut.games[g.id] = { date: new Date(g.startTimeUTC).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), home: g.homeTeam?.abbrev, away: g.awayTeam?.abbrev, ...r };
    } catch (e) { console.warn('game score', g.id, e.message); }
  }
  if (JSON.stringify(gsOut.games) !== JSON.stringify(oldGS.games)) {
    mkdirSync('data', { recursive: true });
    writeFileSync('data/gamescore.json', JSON.stringify({ updated: new Date().toISOString(), ...gsOut }));
    info.changed = true;
  }
  if (JSON.stringify(out.games) === JSON.stringify(old.games)) return info;
  mkdirSync('data', { recursive: true });
  writeFileSync('data/clips.json', JSON.stringify({ updated: new Date().toISOString(), ...out }));
  info.changed = true;
  return info;
}

function save() {
  if (!WATCH) return;
  try {
    sh('git add data/clips.json data/gamescore.json 2>/dev/null || git add data/clips.json');
    if (!sh('git diff --cached --name-only')) return;
    sh('git commit -m "Update goal clips"');
    for (let i = 0; i < 4; i++) { try { sh('git pull --rebase -q && git push -q'); console.log('pushed', new Date().toISOString()); return; } catch { execSync('sleep 4'); } }
  } catch (e) { console.warn('save failed', e.message); }
}
function handOff() {
  try { sh(`gh workflow run clips.yml -R ${process.env.GITHUB_REPOSITORY} --ref main`); console.log('handed off to a fresh run'); } catch (e) { console.warn('hand-off failed', e.message); }
}

let idleSince = null;
for (;;) {
  let info;
  try { info = await pass(); } catch (e) { console.warn(e.message); info = { live: false, next: null, changed: false, missing: 0 }; }
  if (info.changed) { console.log('clips updated'); save(); }
  if (!WATCH) break;
  const now = Date.now(), elapsed = now - START;
  const soon = info.next && info.next - now < 15 * 60e3;
  if (info.live || soon || info.missing) { idleSince = null; }
  else { idleSince ??= now; }
  // game finished and clips are in (or 45 min have passed): stop, unless another game is coming soon
  const nextIn = info.next ? info.next - now : Infinity;
  const done = !info.live && !soon && (!info.missing || (idleSince && now - idleSince > 45 * 60e3));
  if (done && nextIn > BRIDGE) { console.log('No game coming up soon; stopping.'); break; }
  if (elapsed > MAX_RUN) { handOff(); break; }
  // poll every minute around games; otherwise sleep until 10 minutes before puck drop (in chunks)
  const wait = info.live || soon || info.missing ? 60e3 : Math.max(60e3, Math.min(nextIn - 10 * 60e3, MAX_RUN - elapsed + 60e3, 30 * 60e3));
  await sleep(wait);
}
