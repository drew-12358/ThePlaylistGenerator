#!/usr/bin/env node
/**
 * Collects best-songs-of-the-year lists and keeps the songs worth offering:
 * on two or more lists, or in the top 10 of any one. Saves to
 * ~/.spotify-discover/acclaimed-songs.json, which discover.mjs reads.
 *
 * Each list is fetched once and kept. Missing ones (this year's isn't out yet)
 * are tried again at most weekly.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DIR = join(homedir(), ".spotify-discover");
const PATH = join(DIR, "acclaimed-songs.json");
const TOP = 10;

const unescape = (s) => s
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&rsquo;|&lsquo;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const text = (html) => unescape(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, ""));
const tidy = (s) => s.replace(/\s+/g, " ").replace(/^[\s"“”]+|[\s"“”]+$/g, "");

// First-billed artist, and the title without "[ft. X]".
export const leadArtist = (a) => tidy(a.split(/\s*(?:\/|\s(?:ft|feat)\.?\s|\sfeaturing\s|\sx\s)\s*/i)[0]);
export const plainTitle = (t) => tidy(t.replace(/\s*[([](?:ft|feat|featuring|with)\b[^)\]]*[)\]]/gi, ""));
export const songKey = (a, t) => [leadArtist(a), plainTitle(t)]
  .map((x) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, "and").replace(/^the /, "").replace(/[^\p{L}\p{N}]/gu, "")).join("|");

const SOURCES = {
  // Artist - "Title", best first
  "Said the Gramophone": {
    from: 2014,
    url: (y) => `https://www.saidthegramophone.com/archives/best_songs_of_${y}.php`,
    parse: (html) => [...text(html).matchAll(/^\s*(?:\d+\.\s*)?([^\n"“”]{2,80}?)\s+-\s+["“]([^\n"”]{1,90})["”]/gm)].map((m) => [m[1], m[2]]),
  },
  // <h2>Artist: “Title”</h2>, counting down to #1
  Pitchfork: {
    from: 2019,
    url: (y) => `https://pitchfork.com/features/lists-and-guides/best-songs-${y}/`,
    parse: (html) => [...new Map([...html.matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) => tidy(text(m[1])).match(/^(.+?):\s*["“](.+?)["”]?$/)).filter(Boolean).map((m) => [m[0], [m[1], m[2]]])).values()].reverse(),
  },
  // Wikipedia table rows: rank | song | artist. Voted by listeners.
  "Triple J Hottest 100": {
    from: 2014,
    url: (y) => `https://en.wikipedia.org/w/index.php?action=raw&title=${encodeURIComponent(`Triple J Hottest 100, ${y}`)}`,
    parse: (wiki) => {
      const cell = (x) => tidy(unescape(x.replace(/<ref[\s\S]*?(?:\/>|<\/ref>)/g, "").replace(/\{\{sortname\|([^|}]*)\|([^|}]*)[^}]*\}\}/gi, "$1 $2").replace(/\[\[(?:[^|\]]*\|)?([^\]]*)\]\]/g, "$1").replace(/\{\{[^}]*\}\}/g, "").replace(/<[^>]+>/g, "").replace(/''+/g, "")));
      const rows = new Map();
      for (const row of wiki.split(/\n\|-[^\n]*/)) {
        const c = row.split(/\n\s*[|!]|\|\|/).map((x) => cell(x.replace(/^\s*(?:scope|style|align|data-sort-value|rowspan)[^|]*\|(?!\|)/, ""))).filter(Boolean);
        if (c.length >= 3 && /^\d{1,3}$/.test(c[0]) && +c[0] >= 1 && +c[0] <= 100 && !rows.has(+c[0])) rows.set(+c[0], [c[2], c[1]]);
      }
      return [...rows].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    },
  },
};

/** lists: { "Source|year": [[artist, title], ...] best first } */
export function pickSongs(lists) {
  const songs = new Map();
  for (const [id, rows] of Object.entries(lists)) {
    const [source, year] = id.split("|");
    rows.forEach(([a, t], i) => {
      const k = songKey(a, t);
      const e = songs.get(k) || { artist: leadArtist(a), track: plainTitle(t), year: +year, on: {} };
      e.on[source] = Math.min(e.on[source] ?? 999, i + 1);
      songs.set(k, e);
    });
  }
  return [...songs.values()].filter((e) => Object.keys(e.on).length > 1 || Object.values(e.on).some((r) => r <= TOP));
}

async function main() {
  let data = { lists: {}, tried: {} };
  try { data = { ...data, ...JSON.parse(await readFile(PATH, "utf8")) }; } catch {}
  const jobs = [];
  for (const [name, s] of Object.entries(SOURCES)) for (let y = s.from; y <= new Date().getFullYear(); y++) {
    const id = `${name}|${y}`;
    if (!data.lists[id] && Date.now() - (data.tried[id] || 0) > 7 * 86400e3) jobs.push([id, s, y]);
  }
  const one = async ([id, s, y]) => {
    data.tried[id] = Date.now();
    try {
      let rows = [];
      const url = s.url(y);
      for (const u of id.startsWith("Triple") ? [`https://en.wikipedia.org/w/index.php?action=raw&title=${encodeURIComponent(`Triple J's Hottest 100 of ${y}`)}`, url] : [url]) {
        const r = await fetch(u, { headers: { "User-Agent": "SpotifyDiscovery/1.0" }, signal: AbortSignal.timeout(20000) });
        if (r.ok) rows = s.parse(await r.text());
        if (rows.length) break;
      }
      // A half-read page would rank songs wrongly, so it's all or nothing.
      if (rows.length >= 90 && rows.length <= 110) data.lists[id] = rows;
      else console.log(`  ${id}: not available (${rows.length} songs read)`);
    } catch (e) {
      console.log(`  ${id}: ${e.message}`);
    }
  };
  for (let i = 0; i < jobs.length; i += 3) await Promise.all(jobs.slice(i, i + 3).map(one));
  data.songs = pickSongs(data.lists);
  await mkdir(DIR, { recursive: true });
  await writeFile(PATH, JSON.stringify(data));
  console.log(`Acclaimed songs: ${data.songs.length} from ${Object.keys(data.lists).length} lists (${jobs.length} checked)`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
