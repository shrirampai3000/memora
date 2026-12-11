// memora — AI that knows everything you've seen, said, or heard
// https://github.com/shrirampai3000/memora

/**
 * Accuracy eval for the browser-dev screen-memory chat.
 *
 * Asks a fixed set of natural-language questions against the LIVE engine and
 * grades each answer against ground truth computed with simple, independent
 * SQL over the same `frames` table. Expectations are derived from the data at
 * run time, so the suite stays valid as new frames are captured.
 *
 *   MEMORA_LOCAL_API_KEY=<token> bun scripts/eval-chat-accuracy.ts [--verbose] [--only id,id]
 *
 * Requires the engine on 127.0.0.1:3030 (override with MEMORA_ENGINE_URL).
 */

import { answerScreenQuestion } from "../lib/dev/screen-memory-qa";

const ORIGIN = process.env.MEMORA_ENGINE_URL ?? "http://127.0.0.1:3030";
const API_KEY = process.env.MEMORA_LOCAL_API_KEY ?? process.env.MEMORA_API_KEY ?? "";
const VERBOSE = process.argv.includes("--verbose");
const onlyIdx = process.argv.indexOf("--only");
const ONLY = onlyIdx > 0 ? new Set(process.argv[onlyIdx + 1].split(",")) : null;

type Row = Record<string, any>;

async function sql(query: string): Promise<Row[]> {
  const resp = await fetch(`${ORIGIN}/raw_sql`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
    },
    body: JSON.stringify({ query }),
  });
  const json = await resp.json();
  if (!Array.isArray(json)) throw new Error(`raw_sql failed: ${JSON.stringify(json)} for ${query}`);
  return json;
}

// ---- ground-truth helpers ---------------------------------------------------

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
async function count(where: string): Promise<number> {
  const r = await sql(`SELECT COUNT(*) AS n FROM frames WHERE ${where} LIMIT 1`);
  return Number(r[0]?.n ?? 0);
}
async function topHost(where: string): Promise<string> {
  const rows = await sql(
    `SELECT browser_url, COUNT(*) AS n FROM frames WHERE ${where} AND browser_url IS NOT NULL AND browser_url != '' ` +
      `GROUP BY browser_url ORDER BY n DESC LIMIT 200`,
  );
  const byHost = new Map<string, number>();
  for (const r of rows) {
    const h = hostOf(String(r.browser_url));
    if (h) byHost.set(h, (byHost.get(h) ?? 0) + Number(r.n));
  }
  return [...byHost.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}
async function topApp(where: string): Promise<string> {
  const r = await sql(
    `SELECT app_name, COUNT(*) AS n FROM frames WHERE ${where} AND app_name != '' GROUP BY app_name ORDER BY n DESC LIMIT 1`,
  );
  return String(r[0]?.app_name ?? "");
}
function appLabel(app: string): string {
  return app.replace(/\.exe$/i, "").toLowerCase();
}

// ---- answer predicates ------------------------------------------------------

const firstLine = (a: string) => a.split("\n")[0];
const isYes = (a: string) => /^yes\b/i.test(firstLine(a).trim());
const isNo = (a: string) => /^(no|not really)\b/i.test(firstLine(a).trim());
const has = (a: string, s: string) => a.toLowerCase().includes(s.toLowerCase());
const saysNothing = (a: string) =>
  /(don't have any|no captured|no screen activity|nothing captured|don't see any)/i.test(firstLine(a));
/** "Dec 9" / "9 Dec" / "December 9" */
function mentionsDay(a: string, d: Date): boolean {
  const mon = d.toLocaleString("en-US", { month: "short" });
  const monLong = d.toLocaleString("en-US", { month: "long" });
  const day = d.getDate();
  return new RegExp(`\\b(${mon}|${monLong})\\.? ${day}\\b|\\b${day} (${mon}|${monLong})\\b`, "i").test(a);
}
function parseDurationMinutes(a: string): number | null {
  const m = a.match(/(\d+)h(?:\s*(\d+)m)?|(\d+)\s*min|(\d+)s\b/);
  if (!m) return null;
  if (m[1]) return Number(m[1]) * 60 + Number(m[2] ?? 0);
  if (m[3]) return Number(m[3]);
  return Number(m[4]) / 60;
}

// ---- cases ------------------------------------------------------------------

interface Verdict {
  pass: boolean;
  why: string;
}
interface Case {
  id: string;
  type: string;
  q: string;
  check: (answer: string) => Promise<Verdict>;
}

const ok = (why = "") => ({ pass: true, why });
const fail = (why: string) => ({ pass: false, why });
const expectYes = async (a: string, extra?: string): Promise<Verdict> =>
  !isYes(a) ? fail("expected a Yes answer") : extra && !has(a, extra) ? fail(`expected mention of "${extra}"`) : ok();
const expectNo = async (a: string): Promise<Verdict> => (isNo(a) ? ok() : fail("expected a No answer"));

const now = new Date();
const today0 = startOfDay(now);
const yest0 = new Date(today0.getTime() - 86400000);
const week0 = new Date(now.getTime() - 7 * 86400000);
// frames.timestamp is stored as UTC text (raw_sql only displays it as local
// time), so range bounds must be UTC "YYYY-MM-DDTHH:MM:SS" strings.
const utc = (d: Date) => d.toISOString().slice(0, 19);
const inRange = (a: Date, b: Date) => `timestamp >= '${utc(a)}' AND timestamp < '${utc(b)}'`;
const dec9 = new Date(2026, 11, 9);
const aug22 = new Date(2026, 7, 22);

const CASES: Case[] = [
  { id: "yn-pos", type: "yes/no", q: "did I use whatsapp?", check: (a) => expectYes(a, "whatsapp") },
  { id: "yn-neg", type: "yes/no", q: "did I visit netflix?", check: expectNo },
  { id: "yn-neg2", type: "yes/no", q: "did I use spotify?", check: expectNo },
  { id: "yn-rare", type: "yes/no", q: "have I ever opened pgAdmin?", check: (a) => expectYes(a, "pgadmin") },
  { id: "alias-vscode", type: "alias", q: "did I use vscode?", check: (a) => expectYes(a) },
  { id: "alias-twitter", type: "alias", q: "did I check twitter?", check: (a) => expectYes(a, "x.com") },
  { id: "alias-edge", type: "alias", q: "did I use microsoft edge?", check: (a) => expectYes(a) },
  { id: "alias-terminal", type: "alias", q: "did I open the terminal?", check: (a) => expectYes(a) },
  {
    id: "list-youtube",
    type: "list",
    q: "what youtube videos did I watch?",
    check: async (a) => {
      const rows = await sql(
        `SELECT window_name, COUNT(*) AS n FROM frames WHERE window_name LIKE '% - YouTube - %' GROUP BY window_name ORDER BY n DESC LIMIT 3`,
      );
      const titles = rows.map((r) => String(r.window_name).split(" - YouTube")[0].slice(0, 25));
      const hits = titles.filter((t) => has(a, t)).length;
      return hits >= 2 ? ok(`${hits}/3 top titles listed`) : fail(`only ${hits}/3 top video titles listed (${titles.join(" | ")})`);
    },
  },
  { id: "topic-mh370", type: "topic", q: "did I watch anything about MH370?", check: (a) => expectYes(a, "MH370") },
  {
    id: "topic-stem",
    type: "topic",
    q: "did I watch videos about plane crashes?",
    check: async (a) => (isYes(a) && /crash|disaster/i.test(a) ? ok() : fail("expected Yes citing a crash/disaster video title")),
  },
  { id: "topic-pdf", type: "topic", q: "what pdf was I reading?", check: async (a) => (has(a, "ML.pdf") ? ok() : fail('expected "ML.pdf"')) },
  { id: "topic-repo", type: "topic", q: "did I look at the memora github repo?", check: (a) => expectYes(a, "github") },
  {
    id: "top-app",
    type: "superlative",
    q: "which app did I use the most?",
    check: async (a) => {
      const app = appLabel(await topApp("1=1"));
      return has(firstLine(a), app) && !/appears on screen|only appeared/i.test(a) ? ok() : fail(`expected "${app}" as the top app`);
    },
  },
  {
    id: "top-site-week",
    type: "superlative",
    q: "what site did I spend the most time on this week?",
    check: async (a) => {
      const h = await topHost(inRange(week0, now));
      return h && has(firstLine(a), h) ? ok() : fail(`expected "${h}"`);
    },
  },
  {
    id: "date-dec9",
    type: "date",
    q: "what was I doing on December 9?",
    check: async (a) => {
      const h = await topHost(inRange(dec9, new Date(2026, 11, 10)));
      const leak = await count(`${inRange(dec9, new Date(2026, 11, 10))} AND browser_url LIKE '%instagram%'`);
      if (!has(a, h)) return fail(`expected top Dec 9 site "${h}"`);
      if (leak === 0 && has(a, "instagram")) return fail("mentions instagram, which has no Dec 9 frames");
      return ok();
    },
  },
  {
    id: "date-aug22",
    type: "date",
    q: "what did I do on August 22?",
    check: async (a) => {
      const h = await topHost(inRange(aug22, new Date(2026, 7, 23)));
      return has(a, h) && mentionsDay(a, aug22) ? ok() : fail(`expected top Aug 22 site "${h}" and the date`);
    },
  },
  {
    id: "month-pos",
    type: "date",
    q: "was I on instagram in august?",
    check: (a) => expectYes(a, "instagram"),
  },
  { id: "month-neg", type: "date", q: "did I use whatsapp in november?", check: expectNo },
  {
    id: "yesterday",
    type: "relative-day",
    q: "what was I doing yesterday?",
    check: async (a) => {
      const n = await count(inRange(yest0, today0));
      if (n === 0) return saysNothing(a) ? ok("no frames yesterday") : fail("yesterday has 0 frames but answer reports activity");
      const h = await topHost(inRange(yest0, today0));
      return has(a, h) ? ok() : fail(`expected "${h}"`);
    },
  },
  {
    id: "today",
    type: "relative-day",
    q: "what did I do today?",
    check: async (a) => {
      const n = await count(inRange(today0, now));
      if (n === 0) return saysNothing(a) ? ok() : fail("no frames today but answer reports activity");
      const app = appLabel(await topApp(inRange(today0, now)));
      if (!has(firstLine(a), app)) return fail(`expected today's top app "${app}"`);
      const wa = await count(`${inRange(today0, now)} AND browser_url LIKE '%whatsapp%'`);
      if (wa === 0 && has(a, "whatsapp")) return fail("mentions whatsapp, which has no frames today");
      return ok();
    },
  },
  {
    id: "week",
    type: "relative-day",
    q: "summarize my week",
    check: async (a) => {
      const ig = await count(`${inRange(week0, now)} AND browser_url LIKE '%instagram%'`);
      if (ig === 0 && has(a, "instagram")) return fail("mentions instagram, which has no frames this week");
      const h = await topHost(inRange(week0, now));
      return has(a, h) ? ok() : fail(`expected this week's top site "${h}"`);
    },
  },
  {
    id: "last-vscode",
    type: "last-seen",
    q: "when did I last use VS Code?",
    check: async (a) => {
      const r = await sql(`SELECT MAX(timestamp) AS t FROM frames WHERE app_name = 'Code.exe' LIMIT 1`);
      const t = new Date(String(r[0].t));
      const hhmm = t.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s?[AP]M/i, "");
      const hh24 = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
      const isToday = t.getTime() >= today0.getTime();
      const isYest = !isToday && t.getTime() >= yest0.getTime();
      const dayOk = isToday ? has(firstLine(a), "today") : isYest ? has(firstLine(a), "yesterday") : mentionsDay(firstLine(a), t);
      return dayOk && (has(firstLine(a), hhmm) || has(firstLine(a), hh24))
        ? ok()
        : fail(`expected last use ${t.toString().slice(4, 21)} in the first line`);
    },
  },
  {
    id: "last-thing",
    type: "last-seen",
    q: "what was the last thing I did before this?",
    check: async (a) => {
      // The most recent surface that isn't the Memora UI itself or a Windows shell surface.
      const r = await sql(
        `SELECT app_name, browser_url FROM frames WHERE IFNULL(browser_url,'') NOT LIKE '%127.0.0.1:1420%' ` +
          `AND app_name NOT IN ('', 'ShellHost.exe', 'StartMenuExperienceHost.exe', 'SearchHost.exe', 'LockApp.exe', 'ShellExperienceHost.exe', 'TextInputHost.exe') ` +
          `ORDER BY timestamp DESC LIMIT 1`,
      );
      const h = hostOf(String(r[0]?.browser_url ?? ""));
      const target = h || appLabel(String(r[0]?.app_name ?? ""));
      return has(firstLine(a), target) ? ok() : fail(`expected most recent surface "${target}" in the first line`);
    },
  },
  {
    id: "duration-ig",
    type: "duration",
    q: "how much time did I spend on instagram?",
    check: async (a) => {
      // Ground truth: per-frame dwell = gap to the next frame (any app), capped at 2 min.
      const r = await sql(
        `WITH f AS (SELECT browser_url, MIN(120, IFNULL((julianday(LEAD(timestamp) OVER (ORDER BY timestamp)) - julianday(timestamp)) * 86400, 5)) AS dwell FROM frames) ` +
          `SELECT SUM(dwell) / 60.0 AS mins FROM f WHERE browser_url LIKE '%instagram%' LIMIT 1`,
      );
      const truth = Number(r[0].mins);
      const got = parseDurationMinutes(firstLine(a));
      if (!has(firstLine(a), "instagram") || got === null) return fail("expected a duration for instagram in the first line");
      const ratio = got / truth;
      return ratio > 0.67 && ratio < 1.5
        ? ok(`${got.toFixed(0)} min vs truth ${truth.toFixed(0)} min`)
        : fail(`said ${got.toFixed(0)} min, ground truth ~${truth.toFixed(0)} min`);
    },
  },
  {
    id: "duration-date",
    type: "duration",
    q: "how long was I on whatsapp on August 15?",
    check: async (a) => {
      const d0 = new Date(2026, 7, 15);
      const d1 = new Date(2026, 7, 16);
      const r = await sql(
        `WITH f AS (SELECT browser_url, timestamp, MIN(120, IFNULL((julianday(LEAD(timestamp) OVER (ORDER BY timestamp)) - julianday(timestamp)) * 86400, 5)) AS dwell FROM frames) ` +
          `SELECT SUM(dwell) / 60.0 AS mins FROM f WHERE browser_url LIKE '%whatsapp%' AND ${inRange(d0, d1)} LIMIT 1`,
      );
      const truth = Number(r[0].mins);
      const got = parseDurationMinutes(firstLine(a));
      if (got === null) return fail("expected a duration in the first line");
      const ratio = got / truth;
      return ratio > 0.67 && ratio < 1.5
        ? ok(`${got.toFixed(0)} vs ${truth.toFixed(0)} min`)
        : fail(`said ${got.toFixed(0)} min, ground truth ~${truth.toFixed(0)} min`);
    },
  },
  {
    id: "count-ig",
    type: "count",
    q: "how many times did I open instagram?",
    check: async (a) => {
      // Ground truth: visits = runs of instagram frames separated by > 5 min.
      const rows = await sql(`SELECT timestamp FROM frames WHERE browser_url LIKE '%instagram%' ORDER BY timestamp LIMIT 10000`);
      let visits = 0;
      let prev = 0;
      for (const r of rows) {
        const t = new Date(String(r.timestamp)).getTime();
        if (!prev || t - prev > 5 * 60000) visits++;
        prev = t;
      }
      const m = firstLine(a).match(/\b(\d+)\s+(separate\s+)?(visits?|sessions?|times)\b/i);
      if (!m) return fail(`expected a visit count (truth ${visits})`);
      return Math.abs(Number(m[1]) - visits) <= Math.max(1, visits * 0.2)
        ? ok(`${m[1]} vs ${visits}`)
        : fail(`said ${m[1]}, truth ${visits}`);
    },
  },
  {
    id: "time-of-day",
    type: "time-of-day",
    q: "what was I doing around 3pm on December 9?",
    check: async (a) => {
      const h = await topHost(inRange(new Date(2026, 11, 9, 14, 30), new Date(2026, 11, 9, 15, 30)));
      const app = appLabel(await topApp(inRange(new Date(2026, 11, 9, 14, 30), new Date(2026, 11, 9, 15, 30))));
      return has(firstLine(a), h) || has(firstLine(a), app) ? ok() : fail(`expected "${h}" or "${app}" (2:30–3:30 PM Dec 9)`);
    },
  },
];

// ---- runner -----------------------------------------------------------------

const results: Array<{ c: Case; v: Verdict; answer: string; ms: number }> = [];
for (const c of CASES) {
  if (ONLY && !ONLY.has(c.id)) continue;
  const t0 = performance.now();
  let answer = "";
  let v: Verdict;
  try {
    answer = await answerScreenQuestion(c.q, { engineOrigin: ORIGIN, engineApiKey: API_KEY });
    v = await c.check(answer);
  } catch (e) {
    v = fail(`threw: ${(e as Error).message}`);
  }
  const ms = Math.round(performance.now() - t0);
  results.push({ c, v, answer, ms });
  const mark = v.pass ? "PASS" : "FAIL";
  console.log(`${mark}  [${c.type}] ${c.id}: "${c.q}" (${ms} ms)${v.why ? ` — ${v.why}` : ""}`);
  if (VERBOSE || !v.pass) {
    console.log(
      answer
        .split("\n")
        .slice(0, VERBOSE ? 40 : 4)
        .map((l) => `      | ${l}`)
        .join("\n"),
    );
  }
}

const passed = results.filter((r) => r.v.pass).length;
const byType = new Map<string, { p: number; n: number }>();
for (const r of results) {
  const t = byType.get(r.c.type) ?? { p: 0, n: 0 };
  t.n++;
  if (r.v.pass) t.p++;
  byType.set(r.c.type, t);
}
console.log(`\n${passed}/${results.length} passed (${Math.round((100 * passed) / Math.max(1, results.length))}%)`);
for (const [t, s] of byType) console.log(`  ${t.padEnd(14)} ${s.p}/${s.n}`);
process.exit(passed === results.length ? 0 : 1);
