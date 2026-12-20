#!/usr/bin/env node
// Supabase sleep prevention for MusicVibe.
//
// Free Supabase projects pause after about a week without activity. GitHub Actions
// runs this every 5 minutes (.github/workflows/sleep-prevention.yml):
//   1. Is the Supabase project online? If not (paused), log it and stop. Once you
//      restore the project, the next run notices within ~5 minutes.
//   2. Once per day (UTC) while online: sign in as the hidden system account
//      ("SupabaseSleepPreventionSystem"), generate a 2 MB MP3 and upload it through
//      the MusicVibe API, then cancel the upload before it's saved. That's real
//      activity for Supabase, but the file is never stored in the MV-Storage repo
//      (so it costs no space) and never appears anywhere on MusicVibe.
//   3. Remember the day in the system account's profile, so it runs once a day.
//
// The system account is a normal user WITHOUT an artist profile, so MusicVibe search,
// feeds, new releases and ProArtists' collaborator search never show it.
//
// Settings (GitHub repo secrets / env):
//   MV_SYSTEM_EMAIL, MV_SYSTEM_PASSWORD   the system account (required)
//   SUPABASE_URL, SUPABASE_ANON_KEY, API_BASE  default to the MusicVibe values
//   FFMPEG  path to ffmpeg (default "ffmpeg")
// Exits 0 for "offline" / "not set up yet" so scheduled runs don't email failures.

const { execFileSync } = require("node:child_process");

const env = process.env;
const SUPABASE_URL = (env.SUPABASE_URL || "https://asuvocgnexepodycgkyp.supabase.co").replace(/\/$/, "");
const ANON_KEY = env.SUPABASE_ANON_KEY || "sb_publishable_8bfS-arj_U_CtTt_wMjqmw_ZhI4cToj";
const API_BASE = (env.API_BASE || "https://mv-storage.vercel.app").replace(/\/$/, "");
const ARTIST = "SupabaseSleepPreventionSystem";
const SIZE = 2 * 1024 * 1024; // 2 MB
const today = new Date().toISOString().slice(0, 10);
const MARK = /Last heartbeat: (\d{4}-\d{2}-\d{2})/;

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const warn = (msg) => console.log(`::warning::${msg}`);

async function http(url, opts = {}, timeoutMs = 20000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
}

async function online() {
  try {
    const r = await http(`${SUPABASE_URL}/auth/v1/health`, { headers: { apikey: ANON_KEY } }, 15000);
    return r.ok;
  } catch { return false; }
}

async function signIn() {
  const r = await http(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.MV_SYSTEM_EMAIL, password: env.MV_SYSTEM_PASSWORD }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`sign-in failed (${r.status} ${body.error_code || body.msg || ""})`);
  return body; // { access_token, user }
}

const rest = (token, path, opts = {}) => http(`${SUPABASE_URL}/rest/v1/${path}`, {
  ...opts,
  headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(opts.headers || {}) },
});

function makeMp3() {
  // A quiet, gentle tone; ~131 s at 128 kbps ≈ 2 MB. Tagged with the system artist.
  const seconds = Math.ceil((SIZE * 8) / 128000) + 1;
  const mp3 = execFileSync(env.FFMPEG || "ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=220:duration=${seconds}`,
    "-af", "volume=-30dB", "-c:a", "libmp3lame", "-b:a", "128k",
    "-metadata", `artist=${ARTIST}`, "-metadata", `title=Heartbeat ${today}`, "-f", "mp3", "pipe:1",
  ], { maxBuffer: 20 * 1024 * 1024 });
  return mp3.subarray(0, SIZE); // exactly 2 MB
}

const api = (token, path, opts = {}) => http(`${API_BASE}${path}`, {
  ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
}, 60000);

async function heartbeat(token) {
  const mp3 = makeMp3();
  // 1. start an upload
  let r = await api(token, "/api/upload/start", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: `${ARTIST} heartbeat ${today}.mp3`, size: mp3.length }),
  });
  const start = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`upload start failed (${r.status} ${start.error || ""})`);
  const { id, chunkSize, partCount } = start;
  try {
    // 2. send all of it
    for (let n = 0; n < partCount; n++) {
      r = await api(token, `/api/upload/chunk?id=${id}&n=${n}`, {
        method: "PUT", headers: { "Content-Type": "application/octet-stream" },
        body: mp3.subarray(n * chunkSize, (n + 1) * chunkSize),
      });
      if (!r.ok) throw new Error(`upload part ${n} failed (${r.status})`);
    }
  } finally {
    // 3. cancel it before it's saved: nothing is kept, nothing shows up anywhere
    r = await api(token, `/api/media/${id}`, { method: "DELETE" });
    if (!r.ok) warn(`couldn't cancel heartbeat upload ${id} (${r.status})`);
  }
  return mp3.length;
}

async function main() {
  if (!(await online())) { log("Supabase is offline (paused?). Waiting for it to come back."); return; }
  log("Supabase is online.");
  if (!env.MV_SYSTEM_EMAIL || !env.MV_SYSTEM_PASSWORD) {
    warn("Not set up yet: add the MV_SYSTEM_EMAIL and MV_SYSTEM_PASSWORD repo secrets.");
    return;
  }
  const { access_token: token, user } = await signIn();
  // already done today?
  let r = await rest(token, `profiles?select=bio,display_name&id=eq.${user.id}`);
  const [profile] = r.ok ? await r.json() : [];
  if (!profile) { warn("The system account has no MusicVibe profile yet: sign in to MusicVibe once with it and pick a username."); return; }
  const last = (profile.bio || "").match(MARK)?.[1];
  if (last === today) { log(`Already sent today's heartbeat (${today}). Nothing to do.`); return; }

  const bytes = await heartbeat(token);
  r = await rest(token, `profiles?id=eq.${user.id}`, {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ bio: `Keeps the MusicVibe Supabase project awake. Last heartbeat: ${today}` }),
  });
  if (!r.ok) warn(`heartbeat sent, but couldn't record the date (${r.status}); will try again next run`);
  log(`Heartbeat sent: uploaded ${(bytes / 1048576).toFixed(1)} MB as ${ARTIST} (cancelled before saving).`);
}

main().catch((e) => { warn(`Sleep prevention run failed: ${e.message}`); });
