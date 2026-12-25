#!/usr/bin/env node

/**
 * Fetch listen history from ListenBrainz
 *
 * Pages backwards through /1/user/{user}/listens and caches every listen with its
 * timestamp. Re-running is incremental — it stops at the newest listen already cached.
 * (Was Last.fm until its API went Pro-only in 2026-12; older entries came from there.)
 *
 * Output: ~/.spotify-discover/scrobbles.json
 *   { user, lastFetchedTs, scrobbles: [{ artist, track, album, ts }] }
 *
 * The `ts` field is a Unix epoch (seconds).
 *
 * Usage:
 *   node fetch-scrobbles.mjs              # Incremental (default)
 *   node fetch-scrobbles.mjs --full       # Refetch everything from scratch
 *   node fetch-scrobbles.mjs --max 50     # Cap pages fetched per run (default: unlimited)
 */

import "dotenv/config";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_DIR = join(homedir(), ".spotify-discover");
const SCROBBLES_PATH = join(CONFIG_DIR, "scrobbles.json");

const LISTENBRAINZ_USER = process.env.LISTENBRAINZ_USER;
const PAGE_LIMIT = 1000; // ListenBrainz max
const PAGE_DELAY_MS = 250;

const args = process.argv.slice(2);
const forceFull = args.includes("--full");
const maxPagesArg = parseInt(args[args.indexOf("--max") + 1]);
const maxPages = Number.isFinite(maxPagesArg) && maxPagesArg > 0 ? maxPagesArg : Infinity;

if (!LISTENBRAINZ_USER) {
  console.error("LISTENBRAINZ_USER missing from .env");
  process.exit(1);
}

async function ensureConfigDir() {
  if (!existsSync(CONFIG_DIR)) await mkdir(CONFIG_DIR, { recursive: true });
}

async function loadJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return null; }
}

async function saveJson(path, data) {
  await ensureConfigDir();
  await writeFile(path, JSON.stringify(data, null, 2));
}

// Newest-first page of listens older than maxTs.
async function fetchPage(maxTs) {
  const url = `https://api.listenbrainz.org/1/user/${encodeURIComponent(LISTENBRAINZ_USER)}/listens?count=${PAGE_LIMIT}&max_ts=${maxTs}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`ListenBrainz ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).payload.listens;
}

function normalize(listen) {
  const m = listen.track_metadata || {};
  if (!listen.listened_at || !m.artist_name || !m.track_name) return null;
  const mbid = m.mbid_mapping?.recording_mbid || m.additional_info?.recording_mbid || null;
  return { artist: m.artist_name, track: m.track_name, album: m.release_name || "", ts: listen.listened_at, mbid };
}

async function main() {
  // Listens saved before recording IDs were kept get refetched once in full.
  const prior = await loadJson(SCROBBLES_PATH);
  const full = forceFull || Boolean(prior?.scrobbles?.some((s) => !("mbid" in s)));
  const existing = full ? null : prior;
  const lastTs = existing?.lastFetchedTs || 0;
  const cached = new Map();
  if (existing?.scrobbles) {
    for (const s of existing.scrobbles) cached.set(`${s.ts}:${s.artist}:${s.track}`, s);
  }

  console.log(`User: ${LISTENBRAINZ_USER}`);
  console.log(`Mode: ${full ? "full backfill" : (lastTs ? `incremental from ${new Date(lastTs * 1000).toISOString()}` : "first run (full)")}`);
  console.log(`Cached scrobbles: ${cached.size}`);

  let added = 0;
  let maxTs = Math.floor(Date.now() / 1000) + 1;
  for (let page = 1; page <= maxPages; page++) {
    let listens;
    try {
      listens = await fetchPage(maxTs);
    } catch (err) {
      console.error(`  Page ${page} failed: ${err.message}`);
      process.exitCode = 1;
      break;
    }
    if (listens.length === 0) break;

    let newOnPage = 0;
    let reachedCached = false;
    for (const l of listens) {
      const s = normalize(l);
      if (!s) continue;
      if (!full && s.ts <= lastTs) { reachedCached = true; break; }
      const key = `${s.ts}:${s.artist}:${s.track}`;
      if (!cached.has(key)) { cached.set(key, s); newOnPage++; added++; }
    }
    maxTs = listens[listens.length - 1].listened_at;
    console.log(`  Page ${page}: ${listens.length} listens, ${newOnPage} new (oldest: ${new Date(maxTs * 1000).toISOString()})`);
    if (reachedCached || listens.length < PAGE_LIMIT) break;
    await new Promise((r) => setTimeout(r, PAGE_DELAY_MS));
  }

  // Sort newest-first for stable output
  const scrobbles = [...cached.values()].sort((a, b) => b.ts - a.ts);
  const newestTs = scrobbles[0]?.ts || lastTs;

  await saveJson(SCROBBLES_PATH, {
    user: LISTENBRAINZ_USER,
    lastFetchedTs: newestTs,
    scrobbles,
  });

  console.log(`\nDone. ${added} new scrobbles. Total: ${scrobbles.length}.`);
  if (scrobbles.length > 0) {
    const oldest = scrobbles[scrobbles.length - 1].ts;
    const newest = scrobbles[0].ts;
    const days = (newest - oldest) / 86400;
    console.log(`Range: ${new Date(oldest * 1000).toISOString().slice(0, 10)} → ${new Date(newest * 1000).toISOString().slice(0, 10)} (${days.toFixed(0)} days)`);
  }
  console.log(`Saved: ${SCROBBLES_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
