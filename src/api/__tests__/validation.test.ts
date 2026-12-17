/**
 * Tests for the strict-ingest mode + warning helpers added in v0.7.2.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  validateCaptureInput,
  validateBatchInput,
  CaptureValidationError,
  formatWarnings,
  logWarnings,
  isStrictIngestEnabled,
} from "../validation.js";

// S615: every capture now also reports its lesson (Option A). The older tests below are
// about OTHER warnings, so they count only those; the lesson warnings have their own suite.
const nl = <T extends { field: string }>(ws: T[]): T[] => ws.filter((w) => w.field !== "lesson");

describe("validation: strict ingest mode", () => {
  const opts = { defaultSource: "test" };

  it("accepts unknown fields with a warning when strict is off", () => {
    const result = validateCaptureInput(
      { content: "hello", source: "test", _v: 1, totally_bogus: "x" },
      { ...opts, strict: false },
    );
    expect(nl(result.warnings)).toHaveLength(2);
    expect(nl(result.warnings)[0]!.reason).toBe("unknown_field");
    expect(nl(result.warnings)[1]!.reason).toBe("unknown_field");
  });

  it("throws on unknown fields when strict is on", () => {
    expect(() =>
      validateCaptureInput({ content: "hello", _v: 1 }, { ...opts, strict: true }),
    ).toThrow(CaptureValidationError);
  });

  it("throws on deprecated top-level fields when strict is on", () => {
    expect(() =>
      validateCaptureInput(
        { content: "hello", type: "decision" },
        { ...opts, strict: true },
      ),
    ).toThrow(/deprecated/);
  });

  it("throws on bad metadata type when strict is on", () => {
    expect(() =>
      validateCaptureInput(
        { content: "hello", metadata: "not-an-object" },
        { ...opts, strict: true },
      ),
    ).toThrow(/metadata/);
  });

  it("escalates batch envelope warnings when strict is on", () => {
    expect(() =>
      validateBatchInput(
        { thoughts: [{ content: "x" }], bogus_envelope_key: true },
        { ...opts, strict: true },
      ),
    ).toThrow(/bogus_envelope_key/);
  });

  it("escalates per-item warnings when strict is on", () => {
    expect(() =>
      validateBatchInput(
        { thoughts: [{ content: "ok" }, { content: "bad", _v: 1 }] },
        { ...opts, strict: true },
      ),
    ).toThrow(CaptureValidationError);
  });

  it("respects OPENBRAIN_STRICT_INGEST env var when option omitted", () => {
    const old = process.env.OPENBRAIN_STRICT_INGEST;
    try {
      process.env.OPENBRAIN_STRICT_INGEST = "true";
      expect(isStrictIngestEnabled()).toBe(true);
      expect(() =>
        validateCaptureInput({ content: "hello", _v: 1 }, opts),
      ).toThrow(CaptureValidationError);

      process.env.OPENBRAIN_STRICT_INGEST = "false";
      expect(isStrictIngestEnabled()).toBe(false);
      const result = validateCaptureInput({ content: "hello", source: "test", _v: 1 }, opts);
      expect(nl(result.warnings)).toHaveLength(1);

      delete process.env.OPENBRAIN_STRICT_INGEST;
      expect(isStrictIngestEnabled()).toBe(false);
    } finally {
      if (old === undefined) delete process.env.OPENBRAIN_STRICT_INGEST;
      else process.env.OPENBRAIN_STRICT_INGEST = old;
    }
  });

  it("explicit strict:false overrides env strict:true", () => {
    const old = process.env.OPENBRAIN_STRICT_INGEST;
    try {
      process.env.OPENBRAIN_STRICT_INGEST = "true";
      const result = validateCaptureInput(
        { content: "hello", source: "test", _v: 1 },
        { ...opts, strict: false },
      );
      expect(nl(result.warnings)).toHaveLength(1);
    } finally {
      if (old === undefined) delete process.env.OPENBRAIN_STRICT_INGEST;
      else process.env.OPENBRAIN_STRICT_INGEST = old;
    }
  });
});

describe("validation: formatWarnings", () => {
  it("returns empty string for no warnings", () => {
    expect(formatWarnings([])).toBe("");
  });

  it("renders one warning with reason, field, message, suggestion", () => {
    const out = formatWarnings([
      {
        field: "_v",
        reason: "unknown_field",
        message: "'_v' was ignored.",
        suggestion: "Nest it under metadata.",
      },
    ]);
    expect(out).toContain("1 issue");
    expect(out).toContain("[unknown_field]");
    expect(out).toContain("'_v'");
    expect(out).toContain("Nest it under metadata.");
  });

  it("pluralises and lists multiple warnings", () => {
    const out = formatWarnings([
      { field: "a", reason: "unknown_field", message: "x" },
      { field: "b", reason: "deprecated_top_level", message: "y" },
    ]);
    expect(out).toContain("2 issues");
    expect(out).toContain("'a'");
    expect(out).toContain("'b'");
  });
});

describe("validation: logWarnings", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it("emits one [ingest-warning] line per warning with caller context", () => {
    logWarnings(
      [
        { field: "_v", reason: "unknown_field", message: "ignored" },
        { field: "type", reason: "deprecated_top_level", message: "moved" },
      ],
      { transport: "mcp", source: "plan-forge", project: "pf", created_by: "scott" },
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const first = warnSpy.mock.calls[0][0] as string;
    expect(first).toMatch(/^\[ingest-warning\] /);
    const payload = JSON.parse(first.replace(/^\[ingest-warning\] /, ""));
    expect(payload).toMatchObject({
      transport: "mcp",
      source: "plan-forge",
      project: "pf",
      created_by: "scott",
      field: "_v",
      reason: "unknown_field",
    });
  });

  it("emits nothing when warnings array is empty", () => {
    logWarnings([], { transport: "rest", source: "api" });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("validation: embedding truncation warning", () => {
  const opts = { defaultSource: "test", strict: false };
  const SAFE = 6000;

  beforeEach(() => {
    delete process.env.OPENBRAIN_EMBED_SAFE_BYTES;
  });

  it("does not warn when content is at or below the safe ceiling", () => {
    const result = validateCaptureInput({ content: "x".repeat(SAFE), source: "test" }, opts);
    expect(nl(result.warnings)).toHaveLength(0);
    expect(result.metadata.embedding_truncated).toBeUndefined();
    expect(result.metadata.embedding_indexed_bytes).toBeUndefined();
  });

  it("warns and tags metadata when content exceeds the safe ceiling", () => {
    const big = "x".repeat(SAFE + 500);
    const result = validateCaptureInput({ content: big, source: "test" }, opts);
    expect(nl(result.warnings)).toHaveLength(1);
    expect(nl(result.warnings)[0]!.reason).toBe("embedding_truncated");
    expect(nl(result.warnings)[0]!.field).toBe("content");
    expect(nl(result.warnings)[0]!.message).toMatch(/6500 bytes/);
    expect(result.metadata.embedding_truncated).toBe(true);
    expect(result.metadata.embedding_indexed_bytes).toBe(SAFE);
    expect(result.metadata.content_bytes).toBe(SAFE + 500);
  });

  it("never escalates the truncation warning under strict mode", () => {
    const big = "x".repeat(SAFE + 1);
    const result = validateCaptureInput({ content: big, source: "test" }, { defaultSource: "test", strict: true });
    expect(nl(result.warnings)).toHaveLength(1);
    expect(nl(result.warnings)[0]!.reason).toBe("embedding_truncated");
  });

  it("honours OPENBRAIN_EMBED_SAFE_BYTES override", () => {
    process.env.OPENBRAIN_EMBED_SAFE_BYTES = "100";
    const result = validateCaptureInput({ content: "x".repeat(200), source: "test" }, opts);
    expect(nl(result.warnings)).toHaveLength(1);
    expect(result.metadata.embedding_indexed_bytes).toBe(100);
    expect(result.metadata.content_bytes).toBe(200);
  });
});

describe("validation: default-source warning (S291)", () => {
  const opts = { defaultSource: "mcp" };
  const dsw = (ws: { reason: string }[]) =>
    ws.filter((w) => w.reason === "default_source_used");

  it("warns when the caller omits source", () => {
    const r = validateCaptureInput({ content: "hello" }, opts);
    expect(dsw(r.warnings)).toHaveLength(1);
    expect(nl(r.warnings)[0]!.field).toBe("source");
    expect(nl(r.warnings)[0]!.message).toContain("mcp");
    expect(r.source).toBe("mcp");
  });

  it("stays silent when the caller supplies a source", () => {
    const r = validateCaptureInput(
      { content: "hello", source: "session-291-clawdferret" },
      opts,
    );
    expect(dsw(r.warnings)).toHaveLength(0);
    expect(r.source).toBe("session-291-clawdferret");
  });

  // *** THE BRANCH THAT WOULD HAVE SILENTLY STAYED BROKEN. ***
  // validateBatchInput always writes a resolved `source` into the object it
  // hands to validateCaptureInput, so a naive `body.source === undefined`
  // check is ALWAYS false here. Without the sourceWasDefaulted flag the fix
  // would cover single captures only -- i.e. miss the bulk path a close-out
  // uses -- while every single-capture test above still passed.
  it("warns on EVERY batch item when no source is stated anywhere", () => {
    const b = validateBatchInput(
      { thoughts: [{ content: "a" }, { content: "b" }, { content: "c" }] },
      opts,
    );
    expect(b.items).toHaveLength(3);
    for (const item of b.items) {
      expect(dsw(item.warnings)).toHaveLength(1);
      expect(item.source).toBe("mcp");
    }
  });

  it("stays silent on batch items when the ENVELOPE supplies a source", () => {
    const b = validateBatchInput(
      { source: "session-291-clawdferret", thoughts: [{ content: "a" }, { content: "b" }] },
      opts,
    );
    for (const item of b.items) {
      expect(dsw(item.warnings)).toHaveLength(0);
      expect(item.source).toBe("session-291-clawdferret");
    }
  });

  it("judges each batch item separately when only SOME state a source", () => {
    const b = validateBatchInput(
      { thoughts: [{ content: "a" }, { content: "b", source: "session-291-clawdferret" }] },
      opts,
    );
    expect(dsw(b.items[0]!.warnings)).toHaveLength(1);   // inherited the default
    expect(dsw(b.items[1]!.warnings)).toHaveLength(0);   // stated its own
    expect(b.items[1]!.source).toBe("session-291-clawdferret");
  });

  // Deliberate: `source` is OPTIONAL with a documented default, so escalating
  // would redefine it as MANDATORY under strict ingest -- an API contract
  // change, not a warning. Same treatment as embedding_truncated.
  it("never escalates under strict mode", () => {
    const r = validateCaptureInput({ content: "hello" }, { ...opts, strict: true });
    expect(dsw(r.warnings)).toHaveLength(1);
  });
});

// ─── S615 Option B: typed tag fields + the lesson report ─────────────────────
import {
  applyTagFields, readTagFields, lessonWarnings, storedColumns, localDate, sessionStampFor,
} from "../validation.js";
import { parseTagLine, resolveSession } from "../../db/tagline.js";

// ─── S617: typed-field captures carry `S<N> (date)` on line 1 ────────────────
/**
 * The close-out's ob1_tagged test, VERBATIM from claude-workshop Tools/closeout/run.py
 * (_ob1_window_counts): `\b(?:S0*%d|session:0*%d)\b` against line 1. Pinned here so this
 * suite fails if the render stops satisfying the reader that actually judges it.
 */
const runPyTagged = (content: string, n: number): boolean =>
  new RegExp(`\\b(?:S0*${n}|session:0*${n})\\b`).test(content.split("\n")[0] ?? "");

describe("S617 session stamp on typed-field captures", () => {
  const opts = { defaultSource: "mcp", strict: false };

  it("stamps S<N> (date) before the headline, and the close-out reader counts it", () => {
    const r = validateCaptureInput(
      { content: "HEADLINE\n\nbody", source: "session-617-clawdferret", class: "x", lesson: "open" },
      opts,
    );
    expect(r.content).toBe(`class:x lesson:open S617 (${localDate()}) — HEADLINE\n\nbody`);
    expect(runPyTagged(r.content, 617)).toBe(true);
  });

  it("line 1 and the session COLUMN agree: resolveSession reads the same N", () => {
    for (const source of ["session-617-clawdferret", "clawdferret-S617", "cowork-s617"]) {
      const r = validateCaptureInput({ content: "H", source, lesson: "n/a" }, opts);
      expect(resolveSession(source, r.content)).toBe(617);
      expect(parseTagLine(r.content).session).toBe(617);
      expect(parseTagLine(r.content).lesson).toBe("n/a");
    }
  });

  it("stamps NOTHING when source names no session -- never a guess", () => {
    const r = validateCaptureInput({ content: "H", lesson: "open" }, opts); // source defaults to 'mcp'
    expect(r.content).toBe("lesson:open — H");
    expect(parseTagLine(r.content).session).toBeNull();
  });

  it("never overwrites or doubles a session the author already wrote", () => {
    const stamp = { session: 617, date: "2026-12-16" };
    expect(applyTagFields("lesson:open S616 — H", { class: "a" }, stamp)).toBe("class:a lesson:open S616 — H");
    expect(applyTagFields("lesson:open session:S616 — H", { class: "a" }, stamp))
      .toBe("class:a lesson:open session:S616 — H");
  });

  it("stamps an existing tag line that states no session, before its separator", () => {
    const stamp = { session: 617, date: "2026-12-16" };
    expect(applyTagFields("lesson:open — H\nbody", { class: "a" }, stamp))
      .toBe("class:a lesson:open S617 (2026-12-16) — H\nbody");
  });

  it("leaves content untouched when no typed field is passed (hand-written lines are the author's)", () => {
    expect(applyTagFields("H", {}, { session: 617, date: "2026-12-16" })).toBe("H");
  });

  it("dates in the estate's local zone, not UTC: 02:30Z on the 17th is still the 16th in New York", () => {
    expect(localDate(new Date("2026-12-17T02:30:00Z"), "America/New_York")).toBe("2026-12-16");
    expect(sessionStampFor("session-617-x", new Date("2026-12-17T02:30:00Z")).session).toBe(617);
  });

  it("batch items are stamped too (the close-out path)", () => {
    const r = validateBatchInput(
      { source: "session-617-clawdferret", thoughts: [{ content: "A", class: "c", lesson: "open" }] },
      opts,
    );
    expect(runPyTagged(r.items[0]!.content, 617)).toBe(true);
  });
});

describe("S615 typed tag fields", () => {
  const opts = { defaultSource: "test", strict: false };

  it("renders typed fields into line 1 of a prose capture, and the parser reads them back", () => {
    const r = validateCaptureInput(
      { content: "A HEADLINE\n\nbody", source: "session-615-x", class: "seam-integrity", lesson: "open" },
      opts,
    );
    // S617: the render now carries `S<N> (date)` too (see the S617 block below).
    expect(r.content).toBe(`class:seam-integrity lesson:open S615 (${localDate()}) — A HEADLINE\n\nbody`);
    const t = parseTagLine(r.content);
    expect(t.class).toBe("seam-integrity");
    expect(t.lesson).toBe("open");
    expect(r.warnings.filter((w) => w.field === "lesson")).toHaveLength(0);
  });

  it("round-trips every field through the real parser", () => {
    const c = applyTagFields("HEADLINE", {
      class: "x-y", lesson: "incorporated", incorporated_into: "Conventions/a.md#b", duplicate_of: "44ee5faf",
    });
    const t = parseTagLine(c);
    expect([t.class, t.lesson, t.incorporated_into, t.duplicate_of_ref])
      .toEqual(["x-y", "incorporated", "Conventions/a.md#b", "44ee5faf"]);
  });

  it("leaves content byte-identical when no typed field is given", () => {
    expect(applyTagFields("class:a lesson:open — H\nb", {})).toBe("class:a lesson:open — H\nb");
  });

  it("accepts a field that AGREES with the tag line without duplicating it", () => {
    const c = "class:a lesson:open S1 — H";
    expect(applyTagFields(c, { lesson: "open", class: "a" })).toBe(c);
  });

  it("inserts a field the tag line does not state, class first", () => {
    const c = applyTagFields("lesson:open S1 — H", { class: "a" });
    expect(c).toBe("class:a lesson:open S1 — H");
    expect(parseTagLine(c).class).toBe("a");
  });

  it("REFUSES a field that conflicts with the tag line (two values for one fact)", () => {
    expect(() => applyTagFields("class:a lesson:open — H", { lesson: "retired" }))
      .toThrow(CaptureValidationError);
  });

  it("refuses a lesson outside the six, and names 'retired' for 'obsolete'", () => {
    expect(() => readTagFields({ lesson: "obsolete" })).toThrow(/use 'retired'/);
    expect(() => readTagFields({ lesson: "pending" })).toThrow(CaptureValidationError);
  });

  it("refuses a non-kebab class, a WHEN in incorporated_into, and a non-hex duplicate", () => {
    expect(() => readTagFields({ class: "Not Kebab" })).toThrow(CaptureValidationError);
    expect(() => readTagFields({ incorporated_into: "S275" })).toThrow(CaptureValidationError);
    expect(() => readTagFields({ duplicate_of: "zzzz" })).toThrow(CaptureValidationError);
  });

  it("shortens a full uuid duplicate_of to its 8-char prefix the parser resolves", () => {
    expect(readTagFields({ duplicate_of: "44EE5FAF-0000-4000-8000-000000000000" }).duplicate_of).toBe("44ee5faf");
  });

  it("typed fields are KNOWN keys: no unknown_field warning, and strict mode accepts them", () => {
    const r = validateCaptureInput({ content: "H", source: "s1", lesson: "n/a" }, { defaultSource: "t", strict: true });
    expect(r.warnings.filter((w) => w.reason === "unknown_field")).toHaveLength(0);
  });

  it("batch items carry their own typed fields", () => {
    const b = validateBatchInput(
      { source: "s1", thoughts: [{ content: "A", lesson: "n/a" }, { content: "B", class: "c", lesson: "open" }] },
      { defaultSource: "t" },
    );
    expect(b.items.map((i) => parseTagLine(i.content).lesson)).toEqual(["n/a", "open"]);
  });
});

describe("S615 lesson report (Option A)", () => {
  it("warns no_lesson when nothing states a lesson", () => {
    expect(lessonWarnings("just a note").map((w) => w.reason)).toEqual(["no_lesson"]);
  });
  it("warns unrecognised_lesson for a token outside the six, naming it", () => {
    const w = lessonWarnings("class:a lesson:pending-promotion — H");
    expect(w.map((x) => x.reason)).toEqual(["unrecognised_lesson"]);
    expect(w[0]!.message).toContain("pending-promotion");
  });
  it("is silent when the lesson parses, including the 'obsolete' alias", () => {
    expect(lessonWarnings("class:a lesson:n/a — H")).toEqual([]);
    expect(lessonWarnings("class:a lesson:obsolete — H")).toEqual([]);
  });
  it("is never escalated by strict mode (an optional field is not made mandatory)", () => {
    const r = validateCaptureInput({ content: "H", source: "s1" }, { defaultSource: "t", strict: true });
    expect(r.warnings.map((w) => w.reason)).toContain("no_lesson");
  });
  it("storedColumns always carries all five keys", () => {
    expect(storedColumns({ class: "a" })).toEqual({
      class: "a", lesson: null, session: null, incorporated_into: null, duplicate_of: null,
    });
  });
});
