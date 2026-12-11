// memora — AI that knows everything you've seen, said, or heard
// https://github.com/shrirampai3000/memora

/**
 * Evidence-grounded question answering over the local `frames` table.
 *
 * Used by the browser-dev chat (browser-tauri-mock.ts) and by
 * scripts/eval-chat-accuracy.ts. Every sentence it produces is built
 * deterministically from SQL results — no LLM is involved here.
 *
 * Pipeline: parse intent (kind + time range + keyword groups) → retrieve
 * (metadata match on app / URL / window title, OCR full-text fallback) →
 * aggregate (dwell time from inter-frame gaps, visits from 5-min gaps) →
 * render a one-line answer plus an evidence block.
 */

// ---------------------------------------------------------------------------
// Types

export type QueryKind =
  | "recap" // "what did I do today?"
  | "search" // "did I use whatsapp?", "what youtube videos did I watch?"
  | "top" // "which app did I use the most?"
  | "last" // "when did I last use VS Code?"
  | "lastThing" // "what was the last thing I did?"
  | "duration" // "how much time did I spend on instagram?"
  | "count"; // "how many times did I open instagram?"

export interface TimeRange {
  /** null = unbounded (all of screen memory). */
  start: Date | null;
  end: Date | null;
  /** Human phrase that reads after a verb: "today", "on Dec 9", "in August". */
  label: string;
  /** True when the user named a time; false when we chose a default. */
  explicit: boolean;
}

export interface KeywordGroup {
  /** The word as the user typed it (after alias phrase folding). */
  word: string;
  /** Lower-case substrings matched against app name, URL and window title. */
  terms: string[];
  /** True when the word names an app or site (alias), not a topic. */
  isAlias: boolean;
}

export interface QueryIntent {
  kind: QueryKind;
  range: TimeRange;
  groups: KeywordGroup[];
  isYesNo: boolean;
  /** For "top": rank apps, sites, or app+site surfaces. */
  topScope: "app" | "site" | "surface";
}

export interface Surface {
  app: string;
  host: string;
  label: string;
  frames: number;
  seconds: number;
  visits: number;
  firstTs: string;
  lastTs: string;
  /** Distinct cleaned window titles, highest dwell first. */
  titles: string[];
}

export interface ScreenAnswer {
  intent: QueryIntent;
  summary: string;
  evidenceBlock: string;
  surfaces: Surface[];
  /** Tokens the optional LLM sentence may use (see containsHallucination). */
  allowedTokens: Set<string>;
}

export interface QaDeps {
  engineOrigin: string;
  engineApiKey: string;
  /** Injected for tests; defaults to the current time. */
  now?: Date;
}

type Row = Record<string, any>;

// ---------------------------------------------------------------------------
// Small helpers

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A frame's dwell is the gap to the next frame, capped — longer gaps are idle. */
const MAX_DWELL_SECS = 120;
/** Frames of the same surface more than this far apart start a new visit. */
const VISIT_GAP_MS = 5 * MINUTE;
/** Memora's own UI — excluded from "last thing I did" answers. */
const SELF_URL_PATTERNS = ["127.0.0.1:1420", "localhost:1420"];
/** Shell surfaces that aren't meaningful "activity" on their own. */
const SYSTEM_APPS = new Set([
  "",
  "shellhost.exe",
  "startmenuexperiencehost.exe",
  "searchhost.exe",
  "lockapp.exe",
  "shellexperiencehost.exe",
  "textinputhost.exe",
]);

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * SQL literal for comparing against frames.timestamp.
 *
 * frames.timestamp is STORED as UTC text ("2026-12-11T15:57:10.44+00:00");
 * /raw_sql only converts it to local time in the JSON it returns. So range
 * bounds must be UTC, and must use the same "YYYY-MM-DDTHH:MM:SS" shape for
 * string comparison to be correct (SQLite's datetime() uses a space instead
 * of "T", which sorts before it and silently widens any same-day window).
 */
export function sqlTs(d: Date): string {
  return `'${d.toISOString().slice(0, 19)}'`;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function fmtDay(d: Date): string {
  return d.toLocaleString("en-US", { month: "short", day: "numeric" });
}

function fmtTime(d: Date): string {
  return d.toLocaleString("en-US", { hour: "numeric", minute: "2-digit" });
}

function fmtWhen(ts: string, now: Date): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return ts;
  const day0 = startOfDay(now).getTime();
  const t = d.getTime();
  if (t >= day0) return `today at ${fmtTime(d)}`;
  if (t >= day0 - DAY) return `yesterday at ${fmtTime(d)}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  return `${fmtDay(d)}${sameYear ? "" : `, ${d.getFullYear()}`} at ${fmtTime(d)}`;
}

export function fmtDuration(secs: number): string {
  if (secs < 60) return `${Math.max(1, Math.round(secs))}s`;
  const mins = secs / 60;
  if (mins < 60) return `${Math.round(mins)} min`;
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function extractHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const APP_NAMES: Record<string, string> = {
  "chrome.exe": "Chrome",
  "msedge.exe": "Edge",
  "firefox.exe": "Firefox",
  "opera.exe": "Opera",
  "brave.exe": "Brave",
  "code.exe": "VS Code",
  "claude.exe": "Claude",
  "explorer.exe": "File Explorer",
  "windowsterminal.exe": "Terminal",
  "notepad.exe": "Notepad",
  "winword.exe": "Word",
  "excel.exe": "Excel",
  "powerpnt.exe": "PowerPoint",
  "ollama app.exe": "Ollama",
  "pgadmin4.exe": "pgAdmin",
};

export function niceAppName(app: string): string {
  return APP_NAMES[app.toLowerCase()] ?? app.replace(/\.exe$/i, "").replace(/[-_]/g, " ").trim();
}

/**
 * Site identity for grouping: the hostname, except that loopback addresses
 * keep their port — 127.0.0.1:1420 (Memora) and 127.0.0.1:5050 (pgAdmin)
 * are different apps.
 */
function siteOf(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    return (host === "127.0.0.1" || host === "localhost") && u.port ? `${host}:${u.port}` : host;
  } catch {
    return "";
  }
}

function hostLabel(site: string): string {
  return SELF_URL_PATTERNS.includes(site) ? "Memora (this app)" : site;
}

/** Strip browser/editor suffixes and unread-count prefixes from a window title. */
export function cleanTitle(win: string): string {
  return win
    .replace(/[​-‍﻿]/g, "")
    .replace(/^\(\d+\)\s*/, "")
    .replace(/\s+-\s+(Google Chrome|Microsoft Edge|Mozilla Firefox|Opera|Brave)$/i, "")
    .replace(/\s+-\s+Personal$/i, "")
    .replace(/\s+-\s+Visual Studio Code$/i, "")
    .replace(/\s+-\s+YouTube$/i, "")
    .trim();
}

function sqlLit(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function likeEscape(s: string): string {
  // We never use ESCAPE, so just drop LIKE wildcards from user input.
  return s.replace(/[%_]/g, "");
}

// ---------------------------------------------------------------------------
// Intent parsing

/** Phrase → canonical token, folded before tokenising so aliases stay whole. */
const ALIAS_PHRASES: Array<[RegExp, string]> = [
  [/\bvisual studio code\b|\bvs ?code\b/g, "vscode"],
  [/\bmicrosoft edge\b|\bms ?edge\b/g, "edge"],
  [/\bgoogle chrome\b/g, "chrome"],
  [/\bfile explorer\b|\bwindows explorer\b/g, "explorer"],
  [/\bwindows terminal\b|\bcommand prompt\b/g, "terminal"],
  [/\bgoogle docs\b/g, "gdocs"],
  [/\bgoogle meet\b/g, "gmeet"],
  [/\bsocial media\b|\bsocial networks?\b|\bsocials\b/g, "socialmedia"],
  // A bare "x" only means Twitter/X in context ("on x", "x.com").
  [/\b(on|in|at|use|used|check|checked|open|opened|visit|visited) x\b|\bx\.com\b/g, "$1 twitter"],
];

/** Alias token → substrings to match in app name / URL / window title. */
const ALIASES: Record<string, string[]> = {
  vscode: ["code.exe", "visual studio code"],
  edge: ["msedge"],
  chrome: ["chrome.exe"],
  firefox: ["firefox"],
  explorer: ["explorer.exe"],
  terminal: ["windowsterminal", "powershell", "cmd.exe"],
  powershell: ["powershell", "windowsterminal"],
  twitter: ["x.com", "twitter.com"],
  tweets: ["x.com", "twitter.com"],
  youtube: ["youtube.com", "youtu.be", "- youtube"],
  insta: ["instagram"],
  instagram: ["instagram"],
  whatsapp: ["whatsapp"],
  github: ["github.com"],
  repo: ["github.com", "gitlab.com"],
  gmail: ["mail.google.com", "gmail"],
  email: ["mail.google.com", "outlook", "gmail"],
  gdocs: ["docs.google.com"],
  gmeet: ["meet.google.com"],
  claude: ["claude"],
  chatgpt: ["chatgpt.com", "chat.openai.com"],
  pdf: [".pdf"],
  word: ["winword"],
  excel: ["excel"],
  powerpoint: ["powerpnt"],
  linkedin: ["linkedin.com"],
  reddit: ["reddit.com"],
  netflix: ["netflix.com", "netflix"],
  spotify: ["spotify"],
  discord: ["discord"],
  slack: ["slack"],
  teams: ["teams"],
  zoom: ["zoom"],
  socialmedia: [
    "instagram.com", "x.com", "twitter.com", "facebook.com", "reddit.com",
    "linkedin.com", "tiktok.com", "snapchat.com", "threads.net", "pinterest.com",
  ],
};

/** How alias tokens are written back in answers. */
const ALIAS_DISPLAY: Record<string, string> = {
  vscode: "VS Code", edge: "Edge", chrome: "Chrome", firefox: "Firefox", explorer: "File Explorer",
  terminal: "the terminal", powershell: "PowerShell", twitter: "Twitter/X", tweets: "Twitter/X",
  youtube: "YouTube", insta: "Instagram", instagram: "Instagram", whatsapp: "WhatsApp",
  github: "GitHub", repo: "repo", gmail: "Gmail", email: "email", gdocs: "Google Docs",
  gmeet: "Google Meet", claude: "Claude", chatgpt: "ChatGPT", pdf: "PDF", word: "Word",
  excel: "Excel", powerpoint: "PowerPoint", linkedin: "LinkedIn", reddit: "Reddit",
  netflix: "Netflix", spotify: "Spotify", discord: "Discord", slack: "Slack", teams: "Teams", zoom: "Zoom",
  socialmedia: "social media",
};

function displayWords(groups: KeywordGroup[]): string {
  return groups.map((g) => (g.isAlias ? (ALIAS_DISPLAY[g.word] ?? g.word) : g.word)).join(" ");
}

const STOPWORDS = new Set([
  // function words
  "did", "do", "does", "have", "has", "had", "is", "are", "was", "were", "am", "be",
  "can", "could", "would", "should", "may", "might", "shall", "will",
  "the", "a", "an", "of", "in", "on", "at", "for", "to", "with", "by", "into",
  "and", "or", "but", "if", "then", "than", "so", "as", "from", "about", "around",
  "between", "during", "within", "over", "since", "until", "till", "through",
  "i", "me", "my", "mine", "myself", "we", "our", "you", "your", "yours",
  "he", "she", "it", "they", "them", "their", "his", "her", "its",
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "there", "here", "this", "that", "these", "those", "all", "any", "some",
  "anything", "something", "everything", "nothing", "thing", "things", "stuff",
  "ever", "never", "again", "still", "yet", "also", "too", "very", "really",
  "just", "now", "before", "after", "earlier", "later", "recent", "recently",
  "last", "first", "previous", "previously", "latest", "most", "least", "top",
  "more", "less", "much", "many", "often", "frequently", "times", "time",
  "long", "while", "lot", "lots", "bit",
  // time words (the time parser handles the meaning)
  "today", "yesterday", "tonight", "morning", "afternoon", "evening", "night",
  "hour", "hours", "minute", "minutes", "day", "days", "week", "weeks",
  "month", "months", "year", "years", "ago", "past", "pm", "am",
  // generic surface nouns
  "screen", "computer", "laptop", "pc", "activity", "activities", "memory",
  "browser", "page", "pages", "site", "sites", "website", "websites", "web",
  "app", "apps", "application", "applications", "program", "programs", "tab", "tabs",
  "video", "videos", "vids", "clip", "clips",
  // activity verbs
  "look", "looked", "looking", "see", "saw", "seen", "check", "checked", "checking",
  "doing", "done", "working", "work", "worked", "go", "went", "going", "get", "got",
  "use", "using", "used", "visit", "visited", "visiting", "open", "opened", "opening",
  "spend", "spent", "spending", "read", "reading", "watch", "watching", "watched",
  "browse", "browsed", "browsing", "type", "typed", "typing", "click", "clicked",
  "launch", "launched", "start", "started", "run", "ran", "play", "played", "playing",
  "busy", "happen", "happened", "happening", "up", "back",
  "waste", "wasted", "wasting", "listen", "listened", "listening", "hear", "heard",
  // recap verbs
  "summarize", "summarise", "summary", "recap", "overview", "catch", "tell", "give",
  "show", "list", "remind", "know",
]);

const MONTHS: Array<[RegExp, number]> = [
  [/^jan(uary)?$/, 0], [/^feb(ruary)?$/, 1], [/^mar(ch)?$/, 2], [/^apr(il)?$/, 3],
  [/^may$/, 4], [/^june?$/, 5], [/^july?$/, 6], [/^aug(ust)?$/, 7],
  [/^sep(t(ember)?)?$/, 8], [/^oct(ober)?$/, 9], [/^nov(ember)?$/, 10], [/^dec(ember)?$/, 11],
];
const MONTH_RE =
  "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function monthIndex(word: string): number {
  for (const [re, i] of MONTHS) if (re.test(word)) return i;
  return -1;
}

/** Most recent occurrence of month/day that isn't in the future. */
function resolveDate(month: number, day: number | null, year: number | null, now: Date): Date {
  if (year !== null) return new Date(year, month, day ?? 1);
  let d = new Date(now.getFullYear(), month, day ?? 1);
  if (d.getTime() > now.getTime()) d = new Date(now.getFullYear() - 1, month, day ?? 1);
  return d;
}

interface ParsedTime {
  range: TimeRange | null;
  /** Query with the time phrase removed so it doesn't become a keyword. */
  rest: string;
}

export function parseTimeRange(q: string, now: Date): ParsedTime {
  let rest = q;
  const cut = (re: RegExp) => {
    rest = rest.replace(re, " ");
  };
  const today0 = startOfDay(now);
  let day: Date | null = null; // a specific calendar day, if named
  let range: TimeRange | null = null;

  // --- calendar day / month -------------------------------------------------
  let m: RegExpMatchArray | null;
  if ((m = rest.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) {
    day = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    cut(new RegExp(m[0], "g"));
  } else if ((m = rest.match(new RegExp(`\\b${MONTH_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?\\b`)))) {
    day = resolveDate(monthIndex(m[1]), Number(m[2]), m[3] ? Number(m[3]) : null, now);
    cut(new RegExp(m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"));
  } else if ((m = rest.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}(?:,?\\s+(\\d{4}))?\\b`)))) {
    day = resolveDate(monthIndex(m[2]), Number(m[1]), m[3] ? Number(m[3]) : null, now);
    cut(new RegExp(m[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"));
  } else if ((m = rest.match(new RegExp(`\\b(?:in|during|throughout|for)\\s+${MONTH_RE}(?:\\s+(\\d{4}))?\\b`))) ||
             (m = rest.match(/\b(january|february|march|april|june|july|august|september|october|november|december)(?:\s+(\d{4}))?\b/))) {
    const mi = monthIndex(m[1]);
    const start = resolveDate(mi, null, m[2] ? Number(m[2]) : null, now);
    const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
    range = {
      start, end, explicit: true,
      label: `in ${start.toLocaleString("en-US", { month: "long" })}${start.getFullYear() === now.getFullYear() ? "" : ` ${start.getFullYear()}`}`,
    };
    cut(new RegExp(m[0], "g"));
  } else if (/\byesterday\b/.test(rest)) {
    day = new Date(today0.getTime() - DAY);
    cut(/\byesterday\b/g);
  } else if (/\b(today|tonight|this (morning|afternoon|evening)|so far today|earlier today|my day|the day|day so far)\b/.test(rest)) {
    day = today0;
    cut(/\b(so far today|earlier today|today|tonight|this (morning|afternoon|evening)|my day|the day|day so far)\b/g);
  } else if ((m = rest.match(/\b(?:on|last)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/))) {
    const target = WEEKDAYS.indexOf(m[1]);
    let diff = (now.getDay() - target + 7) % 7;
    if (diff === 0) diff = 7;
    day = new Date(today0.getTime() - diff * DAY);
    cut(new RegExp(m[0], "g"));
  }

  // --- time of day ("around 3pm", "at 15:30") -------------------------------
  const tod =
    rest.match(/\b(?:at|around|about|near|by)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/) ??
    rest.match(/\b(?:at|around|about)\s+(\d{1,2}):(\d{2})\b/);
  if (tod && !range) {
    let h = Number(tod[1]) % 12;
    if (tod[3] === "pm") h += 12;
    if (!tod[3]) h = Number(tod[1]);
    const base = day ?? today0;
    const center = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h, Number(tod[2] ?? 0));
    const dayPart = day ? (day.getTime() === today0.getTime() ? " today" : ` on ${fmtDay(day)}`) : " today";
    range = {
      start: new Date(center.getTime() - 30 * MINUTE),
      end: new Date(center.getTime() + 30 * MINUTE),
      label: `around ${fmtTime(center)}${dayPart}`,
      explicit: true,
    };
    cut(new RegExp(tod[0].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"));
  }

  if (!range && day) {
    const label =
      day.getTime() === today0.getTime()
        ? "today"
        : day.getTime() === today0.getTime() - DAY
          ? "yesterday"
          : `on ${fmtDay(day)}${day.getFullYear() === now.getFullYear() ? "" : `, ${day.getFullYear()}`}`;
    range = { start: day, end: new Date(day.getTime() + DAY), label, explicit: true };
  }

  // --- relative windows -----------------------------------------------------
  if (!range) {
    if ((m = rest.match(/\b(?:last|past|previous)\s+(\d+|few|couple of)\s+(minute|hour|day|week)s?\b/))) {
      const n = /^\d+$/.test(m[1]) ? Number(m[1]) : m[1] === "few" ? 3 : 2;
      const unit = { minute: MINUTE, hour: HOUR, day: DAY, week: 7 * DAY }[m[2] as "minute"];
      range = { start: new Date(now.getTime() - n * unit), end: now, label: `in the last ${n} ${m[2]}${n === 1 ? "" : "s"}`, explicit: true };
      cut(new RegExp(m[0], "g"));
    } else if (/\b(last|past) hour\b/.test(rest)) {
      range = { start: new Date(now.getTime() - HOUR), end: now, label: "in the last hour", explicit: true };
      cut(/\b(last|past) hour\b/g);
    } else if (/\bjust now\b/.test(rest)) {
      range = { start: new Date(now.getTime() - 30 * MINUTE), end: now, label: "in the last 30 minutes", explicit: true };
      cut(/\bjust now\b/g);
    } else if (/\b(this|past|last|my|the) week\b|\blast (7|seven) days\b|\bweek so far\b/.test(rest)) {
      range = { start: new Date(now.getTime() - 7 * DAY), end: now, label: "in the last 7 days", explicit: true };
      cut(/\b(this|past|last|my|the) week\b|\blast (7|seven) days\b|\bweek so far\b/g);
    } else if (/\bthis month\b/.test(rest)) {
      range = { start: new Date(now.getFullYear(), now.getMonth(), 1), end: now, label: "this month", explicit: true };
      cut(/\bthis month\b/g);
    } else if (/\blast month\b/.test(rest)) {
      const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      range = { start, end: new Date(now.getFullYear(), now.getMonth(), 1), label: `in ${start.toLocaleString("en-US", { month: "long" })}`, explicit: true };
      cut(/\blast month\b/g);
    } else if (/\b(ever|all time|of all time|all-time)\b/.test(rest)) {
      range = { start: null, end: null, label: "in your screen memory", explicit: true };
    }
  }

  return { range, rest };
}

function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && /(ches|shes|sses|xes)$/.test(w)) return w.slice(0, -2);
  if (w.length > 4 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  if (w.length > 6 && w.endsWith("ing")) return w.slice(0, -3);
  return w;
}

export function parseQueryIntent(raw: string, now: Date = new Date()): QueryIntent {
  let q = raw.toLowerCase().replace(/[’']/g, "'").trim();
  const isYesNo = /^(did|do|does|have|has|had|is|are|was|were|am|can|could|would|should|will|shall)\b/.test(q);

  // Kind is decided on the full sentence, before words are stripped.
  let kind: QueryKind = "search";
  if (/\b(how many times|how often|how many visits|number of times)\b/.test(q)) kind = "count";
  else if (/\b(most|top|least|favou?rite|mostly)\b/.test(q) && !isYesNo) kind = "top";
  else if (/\b(how (much time|long)|time (did i )?spen[dt]|amount of time)\b/.test(q)) kind = "duration";
  else if (/^(when (did|was|have)|what time did)\b|\blast time i\b|\bwhen i last\b/.test(q)) kind = "last";

  const topScope: QueryIntent["topScope"] = /\b(site|sites|website|websites|page|pages|domain)\b/.test(q)
    ? "site"
    : /\b(app|apps|application|applications|program|programs|software)\b/.test(q)
      ? "app"
      : "surface";

  const { range: parsedRange, rest } = parseTimeRange(q, now);
  q = rest;
  for (const [re, token] of ALIAS_PHRASES) q = q.replace(re, token);

  const tokens = q.replace(/[^a-z0-9\s.\-]/g, " ").split(/\s+/).map((t) => t.replace(/^[.\-]+|[.\-]+$/g, "")).filter(Boolean);
  const groups: KeywordGroup[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    if (t.length < 2 || STOPWORDS.has(t) || /^\d+$/.test(t) || seen.has(t)) continue;
    if (t.length < 3 && !ALIASES[t]) continue;
    seen.add(t);
    const alias = ALIASES[t];
    if (alias) {
      groups.push({ word: t, terms: alias, isAlias: true });
    } else {
      const s = stem(t);
      groups.push({ word: t, terms: s !== t ? [t, s] : [t], isAlias: false });
    }
  }

  if (kind === "search" && groups.length === 0) {
    const lastThing =
      /\b(last thing|most recent|latest|previous(ly)?|before this|just (now|before)|a moment ago)\b/.test(raw.toLowerCase()) &&
      !parsedRange;
    kind = lastThing ? "lastThing" : "recap";
  }
  if ((kind === "last" || kind === "duration" || kind === "count") && groups.length === 0) {
    kind = kind === "last" ? "lastThing" : "recap";
  }

  let range: TimeRange;
  if (parsedRange) range = parsedRange;
  else if (kind === "recap") range = { start: new Date(now.getTime() - 2 * HOUR), end: now, label: "in the last 2 hours", explicit: false };
  else range = { start: null, end: null, label: "in your screen memory", explicit: false };

  return { kind, range, groups, isYesNo, topScope };
}

// ---------------------------------------------------------------------------
// Engine access

async function runRawSql(deps: QaDeps, query: string): Promise<Row[]> {
  try {
    const resp = await fetch(`${deps.engineOrigin}/raw_sql`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(deps.engineApiKey ? { Authorization: `Bearer ${deps.engineApiKey}` } : {}),
      },
      body: JSON.stringify({ query }),
    });
    if (!resp.ok) return [];
    const json = await resp.json();
    return Array.isArray(json) ? (json as Row[]) : [];
  } catch {
    return [];
  }
}

interface OcrHit {
  app: string;
  url: string;
  win: string;
  ts: string;
  text: string;
}

async function searchOcr(deps: QaDeps, q: string, range: TimeRange): Promise<OcrHit[]> {
  const params = new URLSearchParams({ q, content_type: "ocr", limit: "50" });
  if (range.start) params.set("start_time", range.start.toISOString());
  if (range.end) params.set("end_time", range.end.toISOString());
  try {
    const resp = await fetch(`${deps.engineOrigin}/search?${params}`, {
      headers: deps.engineApiKey ? { Authorization: `Bearer ${deps.engineApiKey}` } : {},
    });
    if (!resp.ok) return [];
    const json = (await resp.json()) as { data?: Row[] };
    return (json.data ?? []).map((r) => {
      const c = r.content ?? {};
      return {
        app: String(c.app_name ?? ""),
        url: String(c.browser_url ?? ""),
        win: String(c.window_name ?? ""),
        ts: String(c.timestamp ?? ""),
        text: String(c.text ?? ""),
      };
    });
  } catch {
    return [];
  }
}

function rangeWhere(range: TimeRange): string {
  const parts: string[] = [];
  if (range.start) parts.push(`timestamp >= ${sqlTs(range.start)}`);
  if (range.end) parts.push(`timestamp < ${sqlTs(range.end)}`);
  return parts.length ? parts.join(" AND ") : "1=1";
}

/** Frames in range with per-frame dwell (gap to the next frame, capped). */
function dwellCte(range: TimeRange): string {
  return (
    `WITH f AS (SELECT app_name, IFNULL(browser_url, '') AS url, IFNULL(window_name, '') AS win, timestamp, ` +
    `MIN(${MAX_DWELL_SECS}, IFNULL((julianday(LEAD(timestamp) OVER (ORDER BY timestamp)) - julianday(timestamp)) * 86400, 5)) AS dwell ` +
    `FROM frames WHERE ${rangeWhere(range)})`
  );
}

function groupMatchSql(g: KeywordGroup): string {
  return g.terms
    .map((t) => {
      const lit = sqlLit(`%${likeEscape(t)}%`);
      return `LOWER(app_name) LIKE ${lit} OR LOWER(url) LIKE ${lit} OR LOWER(win) LIKE ${lit}`;
    })
    .join(" OR ");
}

function rowMatchesGroup(row: { app: string; url: string; win: string }, g: KeywordGroup): boolean {
  const hay = `${row.app}\n${row.url}\n${row.win}`.toLowerCase();
  return g.terms.some((t) => hay.includes(t));
}

// ---------------------------------------------------------------------------
// Aggregation

interface FrameRow {
  app: string;
  url: string;
  win: string;
  ts: string;
  dwell: number;
}

/** Collapse frame rows into app+host surfaces with dwell, visits and titles. */
function aggregateSurfaces(rows: FrameRow[], scope: "app" | "site" | "surface"): Surface[] {
  const map = new Map<string, Surface & { _titleSecs: Map<string, number>; _times: number[] }>();
  for (const r of rows) {
    const host = r.url ? siteOf(r.url) : "";
    if (scope === "site" && !host) continue;
    const key = scope === "app" ? r.app.toLowerCase() : scope === "site" ? host : `${r.app.toLowerCase()}|${host}`;
    let s = map.get(key);
    if (!s) {
      const label =
        scope === "app"
          ? niceAppName(r.app)
          : scope === "site"
            ? hostLabel(host)
            : host
              ? `${hostLabel(host)} (${niceAppName(r.app)})`
              : niceAppName(r.app);
      s = {
        app: r.app, host, label, frames: 0, seconds: 0, visits: 0,
        firstTs: r.ts, lastTs: r.ts, titles: [], _titleSecs: new Map(), _times: [],
      };
      map.set(key, s);
    }
    s.frames++;
    s.seconds += r.dwell;
    if (r.ts < s.firstTs) s.firstTs = r.ts;
    if (r.ts > s.lastTs) s.lastTs = r.ts;
    s._times.push(new Date(r.ts).getTime());
    const title = cleanTitle(r.win);
    const tl = title.toLowerCase();
    // Skip titles that are just the app or site name ("YouTube" on youtube.com).
    if (title && tl !== niceAppName(r.app).toLowerCase() && !(host && !tl.includes(" ") && host.includes(tl))) {
      s._titleSecs.set(title, (s._titleSecs.get(title) ?? 0) + r.dwell);
    }
  }
  const out: Surface[] = [];
  for (const s of map.values()) {
    s._times.sort((a, b) => a - b);
    let visits = 0;
    let prev = 0;
    for (const t of s._times) {
      if (!prev || t - prev > VISIT_GAP_MS) visits++;
      prev = t;
    }
    out.push({
      app: s.app, host: s.host, label: s.label, frames: s.frames, seconds: s.seconds, visits,
      firstTs: s.firstTs, lastTs: s.lastTs,
      titles: [...s._titleSecs.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t),
    });
  }
  return out.sort((a, b) => b.seconds - a.seconds);
}

function countVisits(rows: FrameRow[]): number {
  const times = rows.map((r) => new Date(r.ts).getTime()).sort((a, b) => a - b);
  let visits = 0;
  let prev = 0;
  for (const t of times) {
    if (!prev || t - prev > VISIT_GAP_MS) visits++;
    prev = t;
  }
  return visits;
}

function toFrameRows(rows: Row[]): FrameRow[] {
  return rows.map((r) => ({
    app: String(r.app_name ?? ""),
    url: String(r.url ?? ""),
    win: String(r.win ?? ""),
    ts: String(r.timestamp ?? ""),
    dwell: Number(r.dwell ?? 0),
  }));
}

// ---------------------------------------------------------------------------
// Retrieval

interface Retrieval {
  rows: FrameRow[];
  /** Keyword groups that matched at least one returned frame. */
  matched: KeywordGroup[];
  unmatched: KeywordGroup[];
  /** "metadata" = app/URL/title match; "ocr" = only in on-screen text. */
  via: "metadata" | "ocr" | "none";
  truncated: boolean;
}

const FRAME_LIMIT = 10000;

async function retrieveMatches(deps: QaDeps, intent: QueryIntent): Promise<Retrieval> {
  const { groups, range } = intent;
  const score = groups.map((g) => `(CASE WHEN ${groupMatchSql(g)} THEN 1 ELSE 0 END)`).join(" + ");
  const sql =
    `${dwellCte(range)}, m AS (SELECT *, ${score} AS score FROM f) ` +
    `SELECT app_name, url, win, timestamp, dwell FROM m ` +
    `WHERE score > 0 AND score = (SELECT MAX(score) FROM m) ` +
    `ORDER BY timestamp DESC LIMIT ${FRAME_LIMIT}`;
  const rows = toFrameRows(await runRawSql(deps, sql));

  if (rows.length > 0) {
    const matched = groups.filter((g) => rows.some((r) => rowMatchesGroup(r, g)));
    const unmatched = groups.filter((g) => !matched.includes(g));
    return { rows, matched, unmatched, via: "metadata", truncated: rows.length >= FRAME_LIMIT };
  }

  // Fallback: the words only appear in on-screen (OCR) text.
  const contentWords = groups.filter((g) => !g.isAlias).map((g) => g.word);
  const words = contentWords.length ? contentWords : groups.map((g) => g.word);
  let hits = await searchOcr(deps, words.join(" "), range);
  if (hits.length === 0 && words.length > 1) {
    for (const w of words) {
      hits = hits.concat(await searchOcr(deps, w, range));
      if (hits.length >= 50) break;
    }
  }
  if (hits.length === 0) return { rows: [], matched: [], unmatched: groups, via: "none", truncated: false };
  // OCR hits have no dwell; credit each a nominal 5s so they aren't zero.
  const ocrRows = hits.map((h) => ({ app: h.app, url: h.url, win: h.win, ts: h.ts, dwell: 5 }));
  return { rows: ocrRows, matched: [], unmatched: groups, via: "ocr", truncated: false };
}

async function retrieveRange(deps: QaDeps, range: TimeRange): Promise<FrameRow[]> {
  const sql =
    `${dwellCte(range)} SELECT app_name, url, win, timestamp, dwell FROM f ` +
    `WHERE LOWER(app_name) NOT IN (${[...SYSTEM_APPS].map(sqlLit).join(", ")}) ` +
    `ORDER BY timestamp DESC LIMIT ${FRAME_LIMIT}`;
  return toFrameRows(await runRawSql(deps, sql));
}

async function mostRecentActiveDay(deps: QaDeps, before: Date | null): Promise<Date | null> {
  const where = before ? `WHERE timestamp < ${sqlTs(before)}` : "";
  const r = await runRawSql(deps, `SELECT MAX(timestamp) AS t FROM frames ${where} LIMIT 1`);
  const t = r[0]?.t ? new Date(String(r[0].t)) : null;
  return t && !Number.isNaN(t.getTime()) ? startOfDay(t) : null;
}

// ---------------------------------------------------------------------------
// Rendering

function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function quoteTitle(t: string, max = 70): string {
  return `"${t.length > max ? `${t.slice(0, max - 1)}…` : t}"`;
}

function renderEvidence(header: string, surfaces: Surface[], now: Date, titlesPer: number): string {
  if (surfaces.length === 0) return "";
  const lines = surfaces.slice(0, 8).map((s, i) => {
    const stats = `${fmtDuration(s.seconds)}, ${s.visits} visit${s.visits === 1 ? "" : "s"}, ${s.frames} frame${s.frames === 1 ? "" : "s"}`;
    const titles = s.titles.slice(0, titlesPer).map((t) => `\n     • ${quoteTitle(t, 90)}`).join("");
    const more = s.titles.length > titlesPer ? `\n     • …and ${s.titles.length - titlesPer} more` : "";
    return `  ${i + 1}. ${s.label} — ${stats}, last seen ${fmtWhen(s.lastTs, now)}${titles}${more}`;
  });
  return `${header}\n${lines.join("\n")}`;
}

function allowedFrom(surfaces: Surface[]): Set<string> {
  const allowed = new Set<string>();
  for (const s of surfaces) {
    allowed.add(s.app.toLowerCase());
    for (const w of niceAppName(s.app).toLowerCase().split(/\s+/)) allowed.add(w);
    if (s.host) allowed.add(s.host.toLowerCase());
    for (const t of s.titles.slice(0, 10)) {
      for (const w of t.toLowerCase().split(/[^a-z0-9.]+/)) if (w) allowed.add(w);
    }
  }
  return allowed;
}

function topSummary(surfaces: Surface[], n = 4): string {
  return joinList(surfaces.slice(0, n).map((s) => `${s.label} (${fmtDuration(s.seconds)})`));
}

function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

// ---------------------------------------------------------------------------
// Main entry points

export async function buildScreenAnswer(question: string, deps: QaDeps): Promise<ScreenAnswer> {
  const now = deps.now ?? new Date();
  const intent = parseQueryIntent(question, now);
  const { range } = intent;
  const finish = (summary: string, surfaces: Surface[], evidenceBlock: string): ScreenAnswer => ({
    intent, summary, evidenceBlock, surfaces, allowedTokens: allowedFrom(surfaces),
  });

  // ---- recap / top / lastThing: no keyword filter --------------------------
  if (intent.kind === "recap" || intent.kind === "top" || intent.kind === "lastThing") {
    if (intent.kind === "lastThing") {
      const rows = await runRawSql(
        deps,
        `SELECT app_name, IFNULL(browser_url, '') AS url, IFNULL(window_name, '') AS win, timestamp FROM frames ` +
          `WHERE LOWER(app_name) NOT IN (${[...SYSTEM_APPS].map(sqlLit).join(", ")}) ` +
          SELF_URL_PATTERNS.map((p) => `AND IFNULL(browser_url, '') NOT LIKE ${sqlLit(`%${p}%`)} `).join("") +
          `ORDER BY timestamp DESC LIMIT 1`,
      );
      if (rows.length === 0) return finish("I don't have any captured screen activity yet.", [], "");
      const r = toFrameRows(rows)[0];
      const host = hostLabel(siteOf(r.url));
      const where = host ? `${host} in ${niceAppName(r.app)}` : niceAppName(r.app);
      const title = cleanTitle(r.win);
      const s: Surface = {
        app: r.app, host, label: host ? `${host} (${niceAppName(r.app)})` : niceAppName(r.app),
        frames: 1, seconds: 0, visits: 1, firstTs: r.ts, lastTs: r.ts, titles: title ? [title] : [],
      };
      return finish(
        `The last thing you did before this was ${where}${title ? ` — ${quoteTitle(title)}` : ""}, ${fmtWhen(r.ts, now)}.`,
        [s],
        "",
      );
    }

    let effective = range;
    let rows = await retrieveRange(deps, effective);
    let fellBack = "";
    if (rows.length === 0 && !range.explicit) {
      // Default window was empty: answer for the most recent day with activity.
      const day = await mostRecentActiveDay(deps, null);
      if (day) {
        effective = { start: day, end: new Date(day.getTime() + DAY), label: `on ${fmtDay(day)}`, explicit: true };
        rows = await retrieveRange(deps, effective);
        fellBack = ` Nothing was captured in the last 2 hours, so this is your most recent day of activity.`;
      }
    }
    if (rows.length === 0) {
      const prev = range.start ? await mostRecentActiveDay(deps, range.start) : null;
      const hint = prev ? ` Your most recent activity before that was on ${fmtDay(prev)}.` : "";
      return finish(`I don't have any captured screen activity ${range.label}.${hint}`, [], "");
    }

    // "which websites did I visit…" lists sites only; "which apps…" apps only.
    const scope = intent.kind === "top" || intent.topScope !== "surface" ? intent.topScope : "surface";
    const surfaces = aggregateSurfaces(rows, scope);
    const total = surfaces.reduce((a, s) => a + s.seconds, 0);
    const evidence = renderEvidence(
      `Screen activity ${effective.label} (${fmtDuration(total)} active, ${rows.length} frames):`,
      surfaces, now, 3,
    );
    if (intent.kind === "top") {
      const noun = scope === "app" ? "app" : scope === "site" ? "site" : "";
      const lead = surfaces[0];
      const runnersUp = surfaces.slice(1, 3).map((s) => `${s.label} (${fmtDuration(s.seconds)})`);
      return finish(
        `Your most-used ${noun ? `${noun} ` : ""}${effective.label} was ${lead.label} at about ${fmtDuration(lead.seconds)}` +
          (runnersUp.length ? `, followed by ${joinList(runnersUp)}.` : "."),
        surfaces, evidence,
      );
    }
    return finish(
      `${capitalize(effective.label)} you spent about ${fmtDuration(total)} on screen, mostly in ${topSummary(surfaces)}.${fellBack}`,
      surfaces, evidence,
    );
  }

  // ---- keyword-driven kinds ------------------------------------------------
  const ret = await retrieveMatches(deps, intent);
  const allWords = displayWords(intent.groups);

  if (ret.via === "none") {
    const s = intent.isYesNo || intent.kind === "last"
      ? `No — I don't see "${allWords}" anywhere ${range.label}.`
      : `I don't see anything matching "${allWords}" ${range.label}.`;
    return finish(s, [], "");
  }

  if (ret.via === "ocr") {
    const surfaces = aggregateSurfaces(ret.rows, "surface");
    const where = joinList(surfaces.slice(0, 3).map((s) => s.label));
    const evidence = renderEvidence(`Frames where "${allWords}" appeared in on-screen text ${range.label}:`, surfaces, now, 2);
    const s = intent.isYesNo
      ? `Not really — no app, site, or window title matches "${allWords}" ${range.label}; the words only appeared on screen inside ${where}.`
      : `No app, site, or window title matches "${allWords}" ${range.label}, but the words appeared on screen inside ${where}.`;
    return finish(s, surfaces, evidence);
  }

  // Metadata match. If only app/site aliases matched and the topic words
  // didn't ("cooking videos on youtube"), don't claim a match.
  const topicMissed = ret.unmatched.filter((g) => !g.isAlias);
  const topicHit = ret.matched.some((g) => !g.isAlias);
  const surfaces = aggregateSurfaces(ret.rows, "surface");
  const totalSecs = surfaces.reduce((a, s) => a + s.seconds, 0);
  const visits = countVisits(ret.rows);
  const lastTs = ret.rows[0].ts; // rows are newest-first
  const matchedWords = displayWords(ret.matched);
  // "What/which …" questions are asking for the titles; yes/no ones aren't.
  const titlesPer = intent.isYesNo ? 3 : 10;
  const evidence = renderEvidence(
    `Matches for "${matchedWords}" ${range.label} (${fmtDuration(totalSecs)} total, ${ret.rows.length} frames${ret.truncated ? ", newest 10,000 only" : ""}):`,
    surfaces, now, titlesPer,
  );
  const where = topSummary(surfaces, 3);
  const missNote = topicMissed.length ? ` (nothing matched "${topicMissed.map((g) => g.word).join(" ")}")` : "";

  if (topicMissed.length > 0 && !topicHit) {
    const missing = topicMissed.map((g) => g.word).join(" ");
    return finish(
      `${intent.isYesNo ? "Not that I can see — " : ""}I found ${matchedWords} ${range.label}, but nothing matching "${missing}" in its pages or window titles.`,
      surfaces, evidence,
    );
  }

  const lead = surfaces[0];
  const leadTitle = topicHit && lead.titles[0] ? ` — e.g. ${quoteTitle(lead.titles[0])}` : "";

  switch (intent.kind) {
    case "last": {
      const r = ret.rows[0];
      const title = cleanTitle(r.win);
      const host = hostLabel(siteOf(r.url));
      return finish(
        `You last used ${matchedWords} ${fmtWhen(lastTs, now)}${host ? ` (${host} in ${niceAppName(r.app)})` : ` (${niceAppName(r.app)})`}` +
          `${title ? `, on ${quoteTitle(title)}` : ""}.`,
        surfaces, evidence,
      );
    }
    case "duration":
      return finish(
        `You spent about ${fmtDuration(totalSecs)} on ${matchedWords} ${range.label} across ${visits} visit${visits === 1 ? "" : "s"}, mostly ${where}${missNote}. Last seen ${fmtWhen(lastTs, now)}.`,
        surfaces, evidence,
      );
    case "count":
      return finish(
        `You opened ${matchedWords} ${visits} separate time${visits === 1 ? "" : "s"} ${range.label} (visits at least 5 minutes apart), about ${fmtDuration(totalSecs)} in total. Last seen ${fmtWhen(lastTs, now)}.`,
        surfaces, evidence,
      );
    default: {
      if (intent.isYesNo) {
        const body = `${range.label} you spent about ${fmtDuration(totalSecs)} on ${matchedWords} across ${visits} visit${visits === 1 ? "" : "s"}, in ${where}${leadTitle}${missNote}. Last seen ${fmtWhen(lastTs, now)}.`;
        return finish(`Yes — ${body}`, surfaces, evidence);
      }
      // Open "what …" question: lead with the titles, which are the answer.
      const top = lead.titles.slice(0, 3).map((t) => quoteTitle(t, 60));
      const titlesNote = top.length
        ? ` Top ${lead.host ? `pages on ${lead.label}` : `windows in ${lead.label}`}: ${joinList(top)}${lead.titles.length > 3 ? ` (+${lead.titles.length - 3} more below)` : ""}.`
        : "";
      return finish(
        `${capitalize(range.label)} you spent about ${fmtDuration(totalSecs)} on ${matchedWords} across ${visits} visit${visits === 1 ? "" : "s"}, mostly ${where}${missNote}.${titlesNote} Last seen ${fmtWhen(lastTs, now)}.`,
        surfaces, evidence,
      );
    }
  }
}

/** Summary + evidence block as one plain-text answer. */
export async function answerScreenQuestion(question: string, deps: QaDeps): Promise<string> {
  const a = await buildScreenAnswer(question, deps);
  return a.evidenceBlock ? `${a.summary}\n\n${a.evidenceBlock}` : a.summary;
}

// ---------------------------------------------------------------------------
// LLM output guard

const COMMON_ENGLISH = new Set([
  "you", "your", "were", "was", "have", "been", "the", "and", "with", "then",
  "while", "using", "on", "in", "at", "for", "to", "of", "a", "an", "or",
  "recently", "recent", "activity", "screen", "memory", "reading", "looking",
  "watching", "editing", "browsing", "working", "reviewing", "chatting",
  "just", "before", "after", "also", "some", "any", "content", "video", "videos",
  "page", "site", "app", "code", "docs", "documentation", "chat", "assistant",
  "tab", "window", "user", "asked", "question", "answer", "here", "there",
  "these", "those", "this", "that", "opened", "switched", "started", "finished",
  "spent", "time", "hour", "hours", "minute", "minutes", "moment", "moments",
  "briefly", "actively", "session", "sessions", "day", "days", "today", "yesterday",
  "now", "later", "earlier", "morning", "afternoon", "evening", "night", "am", "pm",
  "it", "is", "are", "be", "not", "no", "yes", "as", "by", "from", "most", "mostly",
  "conversation", "search", "results", "keywords", "matches", "web", "browser", "sites",
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "monday", "tuesday", "wednesday",
  "thursday", "friday", "saturday", "sunday", "memora",
]);

const SPECULATION_MARKERS = [
  /\blikely\b/i, /\bprobably\b/i, /\bmust have\b/i, /\bseems to have\b/i,
  /\bappears to have\b/i, /\bmay have\b/i, /\bmight have\b/i, /\bperhaps\b/i,
  /\bpresumably\b/i, /\bto send\b/i, /\bto message\b/i, /\bto talk\b/i,
  /\bto chat with\b/i, /\bconversation with (a|another|the) user\b/i,
];

/**
 * True when an LLM sentence speculates, or names an app/host/proper noun
 * that isn't in the evidence. The deterministic answer is already true;
 * this only gates the optional LLM addition.
 */
export function containsHallucination(text: string, allowed: Set<string>): boolean {
  for (const pattern of SPECULATION_MARKERS) if (pattern.test(text)) return true;
  const tokens = text.replace(/[^a-zA-Z0-9\s.]/g, " ").split(/\s+/).filter(Boolean);
  for (const raw of tokens) {
    const tok = raw.replace(/\.+$/, "");
    const lower = tok.toLowerCase();
    if (/\.[a-z]{2,}(\/|$)/i.test(tok)) {
      const host = tok.split("/")[0].toLowerCase().replace(/^www\./, "");
      if (!allowed.has(host)) return true;
    }
    if (/^[A-Z][a-zA-Z0-9]{2,}$/.test(tok) && !COMMON_ENGLISH.has(lower) && !allowed.has(lower)) return true;
  }
  return false;
}
