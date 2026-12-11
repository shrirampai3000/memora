// memora — AI that knows everything you've seen, said, or heard
// https://github.com/shrirampai3000/memora

import { describe, expect, it } from "vitest";
import { cleanTitle, containsHallucination, parseQueryIntent, sqlTs } from "./screen-memory-qa";

// Fixed clock: Fri Dec 11 2026, 21:30 local time.
const NOW = new Date(2026, 11, 11, 21, 30);

const words = (q: string) => parseQueryIntent(q, NOW).groups.map((g) => g.word);

describe("parseQueryIntent — kind", () => {
  it.each([
    ["did I use whatsapp?", "search"],
    ["what youtube videos did I watch?", "search"],
    ["which app did I use the most?", "top"],
    ["what were the top 3 sites I used in august?", "top"],
    ["when did I last use VS Code?", "last"],
    ["what time did I open pgadmin?", "last"],
    ["what was the last thing I did before this?", "lastThing"],
    ["how much time did I spend on instagram?", "duration"],
    ["how long was I on whatsapp on August 15?", "duration"],
    ["how many times did I open instagram?", "count"],
    ["how often do I check whatsapp?", "count"],
    ["what did I do today?", "recap"],
    ["summarize my week", "recap"],
  ])("%s → %s", (q, kind) => {
    expect(parseQueryIntent(q, NOW).kind).toBe(kind);
  });
});

describe("parseQueryIntent — keywords", () => {
  it("drops question filler so it isn't searched for", () => {
    expect(words("have I ever opened pgAdmin?")).toEqual(["pgadmin"]);
    expect(words("did I watch anything about MH370?")).toEqual(["mh370"]);
    expect(words("which app did I use the most?")).toEqual([]);
  });

  it("does not turn dates into keywords", () => {
    expect(words("what was I doing on December 9?")).toEqual([]);
    expect(words("did I use whatsapp in november?")).toEqual(["whatsapp"]);
  });

  it("maps friendly names to app/site aliases", () => {
    const g = parseQueryIntent("did I use vs code?", NOW).groups;
    expect(g).toHaveLength(1);
    expect(g[0].isAlias).toBe(true);
    expect(g[0].terms).toContain("code.exe");
    expect(parseQueryIntent("did I check twitter?", NOW).groups[0].terms).toContain("x.com");
    expect(parseQueryIntent("what did I search for on X?", NOW).groups.map((x) => x.word)).toContain("twitter");
    expect(parseQueryIntent("time on social media", NOW).groups[0].terms).toContain("instagram.com");
  });

  it("stems plurals so 'crashes' matches 'Crash'", () => {
    const g = parseQueryIntent("did I watch videos about plane crashes?", NOW).groups;
    expect(g.find((x) => x.word === "crashes")?.terms).toContain("crash");
  });
});

describe("parseQueryIntent — time range", () => {
  const range = (q: string) => parseQueryIntent(q, NOW).range;

  it("uses calendar days for today / yesterday", () => {
    expect(range("what did I do today?")).toMatchObject({ start: new Date(2026, 11, 11), label: "today" });
    expect(range("what was I doing yesterday?")).toMatchObject({
      start: new Date(2026, 11, 10),
      end: new Date(2026, 11, 11),
      label: "yesterday",
    });
  });

  it("parses month-day in either order, with ordinals", () => {
    expect(range("what was I doing on December 9?").start).toEqual(new Date(2026, 11, 9));
    expect(range("was I on youtube on august 16th?").start).toEqual(new Date(2026, 7, 16));
    expect(range("what happened on 22nd of august").start).toEqual(new Date(2026, 7, 22));
  });

  it("resolves a future month-day to last year", () => {
    expect(range("what did I do on dec 25?").start).toEqual(new Date(2025, 11, 25));
  });

  it("parses whole months", () => {
    expect(range("was I on instagram in august?")).toMatchObject({
      start: new Date(2026, 7, 1),
      end: new Date(2026, 8, 1),
      label: "in August",
    });
  });

  it("parses a time of day as a one-hour window", () => {
    const r = range("what was I doing around 3pm on December 9?");
    expect(r.start).toEqual(new Date(2026, 11, 9, 14, 30));
    expect(r.end).toEqual(new Date(2026, 11, 9, 15, 30));
  });

  it("parses relative windows and weekdays", () => {
    expect(range("show me the past 3 hours").start).toEqual(new Date(NOW.getTime() - 3 * 3600_000));
    expect(range("what was I doing on monday?").start).toEqual(new Date(2026, 11, 7));
  });

  it("searches all of memory when no time is named", () => {
    expect(range("did I use whatsapp?")).toMatchObject({ start: null, end: null, explicit: false });
  });

  it("defaults a recap to the last 2 hours", () => {
    expect(range("what was I doing?")).toMatchObject({ explicit: false, label: "in the last 2 hours" });
  });
});

describe("sqlTs", () => {
  it("emits UTC in the stored 'YYYY-MM-DDTHH:MM:SS' shape", () => {
    const d = new Date(Date.UTC(2026, 11, 11, 15, 57, 10));
    expect(sqlTs(d)).toBe("'2026-12-11T15:57:10'");
  });
});

describe("cleanTitle", () => {
  it("strips browser suffixes and unread counts", () => {
    expect(cleanTitle("(1) WhatsApp - Google Chrome")).toBe("WhatsApp");
    expect(cleanTitle("MH370: SEARCH RENEWED - YouTube - Google Chrome")).toBe("MH370: SEARCH RENEWED");
    expect(cleanTitle("*ML.pdf - Personal - Microsoft​ Edge")).toBe("*ML.pdf");
  });
});

describe("containsHallucination", () => {
  const allowed = new Set(["chrome", "youtube.com", "tenerife"]);
  it("accepts sentences grounded in the evidence", () => {
    expect(containsHallucination("You watched a Tenerife video on youtube.com in Chrome.", allowed)).toBe(false);
  });
  it("rejects unknown hosts, proper nouns and speculation", () => {
    expect(containsHallucination("You were on netflix.com.", allowed)).toBe(true);
    expect(containsHallucination("You were chatting on Slack.", allowed)).toBe(true);
    expect(containsHallucination("You were probably working.", allowed)).toBe(true);
  });
});
