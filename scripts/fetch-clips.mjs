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

async function pass() {
  const sched = await get(`https://api-web.nhle.com/v1/club-schedule-season/${ME}/now`);
  const games = sched.games || [];
  let old = { games: {} };
  try { old = JSON.parse(readFileSync('data/clips.json', 'utf8')); } catch {}
  const now = Date.now();
  const live = games.filter((g) => ['LIVE', 'CRIT'].includes(g.gameState));
  const fin = games.filter((g) => ['OFF', 'FINAL'].includes(g.gameState)).slice(-10);
  const recent = fin.filter((g) => now - new Date(g.startTimeUTC) < 36 * 3600e3);
  const incomplete = fin.filter((g) => { const o = old.games?.[g.id]; return !o || o.goals.some((x) => !x.clip); });
  const targets = [...new Map([...live, ...recent, ...incomplete].map((g) => [g.id, g])).values()];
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
  if (JSON.stringify(out.games) === JSON.stringify(old.games)) return info;
  mkdirSync('data', { recursive: true });
  writeFileSync('data/clips.json', JSON.stringify({ updated: new Date().toISOString(), ...out }));
  info.changed = true;
  return info;
}

function save() {
  if (!WATCH) return;
  try {
    sh('git add data/clips.json');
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
