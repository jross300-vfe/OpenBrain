/**
 * Capture-input validation with structured warnings.
 *
 * Goal: never silently drop a client's data. If a field is unknown or in the
 * wrong place, the response tells the client about it. Existing well-behaved
 * clients see `warnings: []` and nothing changes; legacy clients sending extra
 * fields keep working but learn what's being ignored / re-routed.
 *
 * This is shared by both the REST routes and the MCP tool handlers so they
 * give the same answer for the same input.
 */

import {
  LESSON_VALUES,
  isLocationLike,
  isTagLine,
  parseSourceSession,
  parseTagLine,
  taglineSessionTiers,
  type LessonValue,
} from "../db/tagline.js";

export interface CaptureWarning {
  field: string;
  reason:
    | "unknown_field"
    | "deprecated_top_level"
    | "wrong_type"
    | "embedding_truncated"
    | "default_source_used"
    | "no_lesson"
    | "unrecognised_lesson";
  message: string;
  suggestion?: string;
}

/**
 * Approximate byte ceiling for the embedder's context window. Content above
 * this threshold is stored intact but only the first ~N bytes are reflected
 * in the embedding (semantic search will not match passages past the cutoff).
 *
 * Default tuned for Ollama `nomic-embed-text` (2048-token context, ~3 chars/
 * token for code-heavy markdown). Override via `OPENBRAIN_EMBED_SAFE_BYTES`.
 */
export function getEmbedSafeBytes(): number {
  const raw = process.env.OPENBRAIN_EMBED_SAFE_BYTES;
  if (raw) {
    const n = parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 6000;
}

export interface ValidatedCapture {
  content: string;
  source: string;
  project?: string;
  created_by?: string;
  supersedes?: string;
  /**
   * Optional client-supplied idempotency key. Exact dedup semantics regardless of the
   * server's time window -- for callers that can reliably REUSE the key across a retry.
   * The server's content-hash dedup is the load-bearing mechanism; this is additive.
   */
  idempotency_key?: string;
  /** Caller-provided metadata to merge on top of auto-extracted metadata. */
  metadata: Record<string, unknown>;
  warnings: CaptureWarning[];
}

/** Top-level keys the capture API recognises. */
const KNOWN_TOP_LEVEL = new Set([
  "content",
  "source",
  "project",
  "created_by",
  "supersedes",
  "idempotency_key",
  "metadata",
  // S615 (Option B): the tag columns as TYPED capture fields. See applyTagFields.
  "class",
  "lesson",
  "incorporated_into",
  "duplicate_of",
]);

/** The typed tag fields a capture may carry (S615). Session is NOT one: it is derived from `source` (S281). */
export interface TagFields {
  class?: string;
  lesson?: LessonValue;
  incorporated_into?: string;
  duplicate_of?: string;
}

const RX_CLASS_VALUE = /^[a-z0-9-]+$/;
const RX_DUP_VALUE = /^[0-9a-f]{4,36}$/;
const RX_UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validate the typed tag fields. Throws CaptureValidationError (= 400 / MCP isError) on a
 * bad value: unlike an unknown key, a typed field the caller clearly MEANT and the server
 * cannot store is a caller bug, and storing NULL in its place is the silent loss Option B
 * exists to end.
 */
export function readTagFields(body: Record<string, unknown>): TagFields {
  const out: TagFields = {};
  const str = (k: string): string | undefined => {
    const v = body[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string" || v.trim().length === 0) {
      throw new CaptureValidationError(`${k} must be a non-empty string`);
    }
    return v.trim();
  };
  const cls = str("class");
  if (cls !== undefined) {
    if (!RX_CLASS_VALUE.test(cls)) {
      throw new CaptureValidationError(`class must be kebab-case ([a-z0-9-]+), got '${cls}'`);
    }
    out.class = cls;
  }
  const lesson = str("lesson");
  if (lesson !== undefined) {
    if (!(LESSON_VALUES as readonly string[]).includes(lesson)) {
      throw new CaptureValidationError(
        `lesson must be one of ${LESSON_VALUES.join(", ")}; got '${lesson}'` +
          (lesson === "obsolete" ? " (use 'retired')" : ""),
      );
    }
    out.lesson = lesson as LessonValue;
  }
  const inc = str("incorporated_into");
  if (inc !== undefined) {
    if (/\s/.test(inc) || !isLocationLike(inc)) {
      throw new CaptureValidationError(
        `incorporated_into must be a location (a path, file or #anchor, no spaces), got '${inc}'`,
      );
    }
    out.incorporated_into = inc;
  }
  const dup = str("duplicate_of");
  if (dup !== undefined) {
    const lower = dup.toLowerCase();
    if (RX_UUID_VALUE.test(lower)) out.duplicate_of = lower.slice(0, 8);
    else if (RX_DUP_VALUE.test(lower)) out.duplicate_of = lower;
    else {
      throw new CaptureValidationError(
        `duplicate_of must be a thought id or its hex prefix (4+ chars), got '${dup}'`,
      );
    }
  }
  return out;
}

/**
 * Render typed tag fields INTO line 1 (S615, Option B; the tag line as a rendered
 * projection, ruled C1 at S278). The stored tag line stays the one input every reader
 * and the write-path parser already use, so nothing downstream changes -- the caller
 * just stops hand-formatting it.
 *
 * - No typed fields: content is returned untouched.
 * - Line 1 is NOT a tag line: the rendered tokens are prepended to it,
 *   `class:x lesson:y — <original line 1>` (the S204 standard shape).
 * - Line 1 IS a tag line: a field the line already states must AGREE, or the capture is
 *   refused (two values for one fact is exactly what "one truth, one display" forbids).
 *   A field the line does not state is inserted at the front, class first, so it is the
 *   first `class:` token the miners see.
 */
export function applyTagFields(content: string, f: TagFields, stamp?: SessionStamp): string {
  const keys = Object.keys(f) as (keyof TagFields)[];
  if (keys.length === 0) return content;
  return stampSession(renderTagFields(content, f, keys), stamp);
}

/**
 * The capture session + its local date, for the `S<N> (<YYYY-MM-DD>)` element of the
 * S204 tag line. `session` is null when `source` names none -- then nothing is stamped.
 */
export interface SessionStamp {
  session: number | null;
  date: string;
}

/**
 * The estate's working timezone. The server runs in a UTC container, and an evening
 * capture dated by UTC would carry TOMORROW's date (the S144 UTC-Friday trap).
 */
export const TAGLINE_TZ = process.env.OPENBRAIN_TAGLINE_TZ || "America/New_York";

/** `YYYY-MM-DD` of `now` in `tz`. en-CA formats ISO-style. */
export function localDate(now: Date = new Date(), tz: string = TAGLINE_TZ): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}

/** The stamp for a capture: session from `source` ONLY (S281 tier 1), never guessed. */
export function sessionStampFor(source: string, now: Date = new Date()): SessionStamp {
  return { session: parseSourceSession(source), date: localDate(now) };
}

/**
 * *** S617 (workshop task_1797470250516): THE TYPED-FIELD RENDER DROPPED `S<N> (date)`. ***
 * S615 rendered `class:x lesson:y — H`: the session COLUMN was right (derived from source)
 * but line 1 carried no session, so every typed-field capture failed close_completeness's
 * ob1_tagged check (1 of 6 at the S616 close) until rewritten by hand.
 *
 * Only stamps when line 1 states NO session token (explicit or bare): an author's own
 * token is never overwritten or doubled. Only stamps a session `source` vouches for --
 * the same value resolveSession puts in the column, so line 1 and the column agree by
 * construction. A source naming no session (`mcp`) gets no stamp, not a guess.
 * Placed immediately before the ` — ` headline separator, the S204 position.
 */
function stampSession(content: string, stamp?: SessionStamp): string {
  if (!stamp || stamp.session === null) return content;
  const nl = content.indexOf("\n");
  const line1 = nl === -1 ? content : content.slice(0, nl);
  const rest = nl === -1 ? "" : content.slice(nl);
  const tiers = taglineSessionTiers(line1);
  if (tiers.explicit !== null || tiers.bare !== null) return content;
  const token = `S${stamp.session} (${stamp.date})`;
  const sep = line1.indexOf(" — ");
  const out = sep === -1 ? `${line1} ${token}` : `${line1.slice(0, sep)} ${token}${line1.slice(sep)}`;
  return out + rest;
}

function renderTagFields(content: string, f: TagFields, keys: (keyof TagFields)[]): string {
  const nl = content.indexOf("\n");
  const line1 = nl === -1 ? content : content.slice(0, nl);
  const rest = nl === -1 ? "" : content.slice(nl);

  const tokens = (missing: TagFields): string[] => {
    const t: string[] = [];
    if (missing.class) t.push(`class:${missing.class}`);
    if (missing.lesson) t.push(`lesson:${missing.lesson}`);
    if (missing.incorporated_into) t.push(`incorporated:${missing.incorporated_into}`);
    if (missing.duplicate_of) t.push(`duplicate-of:${missing.duplicate_of}`);
    return t;
  };

  if (!isTagLine(line1)) {
    return `${tokens(f).join(" ")} — ${line1}${rest}`;
  }

  const parsed = parseTagLine(line1);
  const stated: Record<keyof TagFields, string | null> = {
    class: parsed.class,
    lesson: parsed.lesson,
    incorporated_into: parsed.incorporated_into,
    duplicate_of: parsed.duplicate_of_ref,
  };
  const missing: TagFields = {};
  for (const k of keys) {
    const want = f[k] as string;
    const have = stated[k];
    if (have === null) {
      (missing as Record<string, string>)[k] = want;
      continue;
    }
    const agrees = k === "duplicate_of"
      ? have.startsWith(want) || want.startsWith(have)
      : have === want;
    if (!agrees) {
      throw new CaptureValidationError(
        `${k} '${want}' conflicts with the tag line, which says '${have}'. ` +
          `Pass the field OR write it in line 1, not two different values.`,
      );
    }
  }
  const add = tokens(missing);
  return add.length === 0 ? content : `${add.join(" ")} ${line1}${rest}`;
}

/**
 * Option A of S615: tell the writer what the lesson column will hold, every capture.
 * A missing or unrecognised lesson used to become a silent NULL -- 4 of 240 captures in
 * the 30 days before S615. Informational, NOT escalated in strict mode (as for
 * `default_source_used`): making `lesson` mandatory would be an API contract change.
 */
export function lessonWarnings(content: string): CaptureWarning[] {
  const line1 = content.split("\n", 1)[0] ?? "";
  const parsed = parseTagLine(content);
  if (parsed.lesson !== null) return [];
  const raw = /\blesson:([^\s,;|\]]+)/.exec(line1);
  if (raw) {
    return [{
      field: "lesson",
      reason: "unrecognised_lesson",
      message: `'lesson:${raw[1]}' is not one of the six values, so the lesson column was stored as NULL.`,
      suggestion: `Use one of ${LESSON_VALUES.join(", ")} (pass 'lesson' as a field, or fix line 1).`,
    }];
  }
  return [{
    field: "lesson",
    reason: "no_lesson",
    message: "No lesson was given, so the lesson column is NULL and the reflection loop cannot route this row.",
    suggestion: `Pass 'lesson' (one of ${LESSON_VALUES.join(", ")}); use 'n/a' when the thought is not a lesson.`,
  }];
}

/**
 * Top-level keys that *used* to be accepted as bare fields by older clients
 * (Plan-Forge, hallmark-stamped writers, etc.). We still accept them, but
 * route them into `metadata` and warn so callers can migrate to the nested
 * shape.
 */
const PROMOTABLE_TO_METADATA = new Set([
  "type",
  "topics",
  "people",
  "tags",
  "action_items",
  "captured_at",
  "expiresAt",
  "provenance",
  "hallmark",
]);

export interface ValidationOptions {
  /** Default value for `source` if the caller omits it. */
  defaultSource: string;
  /**
   * Set by `validateBatchInput` when NEITHER the batch envelope NOR the item
   * supplied a `source`, so the item is running on `defaultSource`.
   *
   * *** THIS EXISTS BECAUSE THE BATCH PATH CANNOT BE DETECTED FROM INSIDE. ***
   * `validateBatchInput` always writes a resolved `source` into the object it
   * hands down, so `body.source === undefined` is ALWAYS false for a batch
   * item. Without this flag the default-source warning below would fire only
   * on single captures and stay silent on `capture_thoughts` -- i.e. silent on
   * exactly the bulk path a close-out uses, while looking fixed.
   */
  sourceWasDefaulted?: boolean;
  /**
   * If true, `unknown_field` / `deprecated_top_level` / `wrong_type` warnings
   * become hard CaptureValidationError throws (= HTTP 400 / MCP isError) so
   * misbehaving clients see a real failure instead of a silently-dropped value.
   *
   * Defaults to the `OPENBRAIN_STRICT_INGEST` env var (`true` / `1` enable it).
   * Explicit option always wins over env.
   */
  strict?: boolean;
}

/** True when OPENBRAIN_STRICT_INGEST is set to "true" or "1". */
export function isStrictIngestEnabled(): boolean {
  const v = process.env.OPENBRAIN_STRICT_INGEST;
  return v === "true" || v === "1";
}

/** Render a list of warnings into a human-readable summary block. */
export function formatWarnings(warnings: CaptureWarning[]): string {
  if (warnings.length === 0) return "";
  const lines = warnings.map((w) => {
    const tail = w.suggestion ? ` ${w.suggestion}` : "";
    return `  \u2022 [${w.reason}] '${w.field}': ${w.message}${tail}`;
  });
  return `\u26a0\ufe0f Open Brain accepted this capture but flagged ${warnings.length} issue${warnings.length === 1 ? "" : "s"}:\n${lines.join("\n")}`;
}

/**
 * Emit one structured warning line per warning, tagged with caller context, so
 * an operator can see which clients are still sending malformed shapes.
 */
export function logWarnings(
  warnings: CaptureWarning[],
  ctx: { transport: "rest" | "mcp"; source: string; project?: string; created_by?: string },
): void {
  for (const w of warnings) {
    console.warn(
      `[ingest-warning] ${JSON.stringify({
        transport: ctx.transport,
        source: ctx.source,
        project: ctx.project ?? null,
        created_by: ctx.created_by ?? null,
        field: w.field,
        reason: w.reason,
        message: w.message,
      })}`,
    );
  }
}

/**
 * Validate a capture body. Always returns a ValidatedCapture — never throws
 * for shape issues. Throws only when `content` is missing or empty, which is
 * a hard 400.
 */
export function validateCaptureInput(
  raw: unknown,
  opts: ValidationOptions,
): ValidatedCapture {
  if (raw === null || typeof raw !== "object") {
    throw new CaptureValidationError("body must be a JSON object");
  }

  const strict = opts.strict ?? isStrictIngestEnabled();
  const body = raw as Record<string, unknown>;
  const warnings: CaptureWarning[] = [];

  const escalate = (w: CaptureWarning): void => {
    if (strict) {
      const tail = w.suggestion ? ` ${w.suggestion}` : "";
      throw new CaptureValidationError(`${w.message}${tail} (strict ingest mode)`);
    }
    warnings.push(w);
  };

  const rawContent = body.content;
  if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
    throw new CaptureValidationError("content is required and must be a non-empty string");
  }
  // Resolved BEFORE the render (S617): the `S<N> (date)` stamp takes N from it.
  const source =
    body.source === undefined
      ? opts.defaultSource
      : typeof body.source === "string" && body.source.trim().length > 0
        ? body.source
        : (() => {
            throw new CaptureValidationError("source must be a non-empty string when provided");
          })();

  // S615 Option B: typed tag fields are rendered into line 1 BEFORE anything else reads
  // the content, so the embedding, the dedup hash and the column parse all see one text.
  const content = applyTagFields(rawContent, readTagFields(body), sessionStampFor(source));
  warnings.push(...lessonWarnings(content));

  // *** PROVENANCE IS LOST SILENTLY WITHOUT THIS. ***
  // `defaultSource` is a TRANSPORT name ("mcp", "api"), never a provenance
  // value. A row that takes it cannot be attributed to a session by any
  // counterparty, and the capture otherwise succeeds and looks entirely
  // normal -- so nothing tells the caller until a census counts the damage
  // sessions later. Measured S291: 44 of 50 permanently unadjudicable rows in
  // the corpus took this default, arriving in per-session batches because a
  // session that omits `source` omits it on EVERY capture it makes.
  //
  // Informational only, and NOT escalated in strict mode -- deliberately, for
  // the reason `embedding_truncated` is not either. `source` is an OPTIONAL
  // field with a documented default; escalating would silently redefine it as
  // MANDATORY whenever strict ingest is on, which is an API contract change,
  // not a warning. The warning surfaces in the capture response, which is the
  // surface the omitting caller actually reads.
  if (body.source === undefined || opts.sourceWasDefaulted === true) {
    warnings.push({
      field: "source",
      reason: "default_source_used",
      message:
        `'source' was not supplied, so it defaulted to '${opts.defaultSource}' — ` +
        `a transport name, not a provenance value. This row cannot be attributed ` +
        `to a session and is permanently unadjudicable.`,
      suggestion: `Pass 'source' explicitly, e.g. 'session-<N>-clawdferret'.`,
    });
  }

  const project = strictOptionalString(body, "project");
  const created_by = strictOptionalString(body, "created_by");

  let supersedes: string | undefined;
  if (body.supersedes !== undefined) {
    if (typeof body.supersedes !== "string" || !UUID_RE.test(body.supersedes)) {
      throw new CaptureValidationError("supersedes must be a valid UUID");
    }
    supersedes = body.supersedes;
  }

  const metadata: Record<string, unknown> = {};
  if (body.metadata !== undefined) {
    if (body.metadata === null || typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
      escalate({
        field: "metadata",
        reason: "wrong_type",
        message: "metadata was ignored because it must be a JSON object",
      });
    } else {
      Object.assign(metadata, body.metadata as Record<string, unknown>);
    }
  }

  for (const key of Object.keys(body)) {
    if (KNOWN_TOP_LEVEL.has(key)) continue;

    if (PROMOTABLE_TO_METADATA.has(key)) {
      // Don't clobber a value the caller already put under metadata.
      if (!(key in metadata)) {
        metadata[key] = body[key];
      }
      escalate({
        field: key,
        reason: "deprecated_top_level",
        message: `'${key}' was accepted but is deprecated at the top level — it has been moved into metadata.`,
        suggestion: `Send '${key}' inside the 'metadata' object instead.`,
      });
      continue;
    }

    escalate({
      field: key,
      reason: "unknown_field",
      message: `'${key}' was ignored because the capture API does not recognise it.`,
      suggestion: `Nest it under 'metadata' if you want it preserved, or remove it.`,
    });
  }

  // Embedding-context check. Informational only — not escalated in strict mode
  // because oversized content is a data property, not a shape bug. The full
  // content still gets stored; only the embedding is truncated by the model.
  const contentBytes = Buffer.byteLength(content, "utf8");
  const safeBytes = getEmbedSafeBytes();
  if (contentBytes > safeBytes) {
    metadata.embedding_truncated = true;
    metadata.embedding_indexed_bytes = safeBytes;
    metadata.content_bytes = contentBytes;
    warnings.push({
      field: "content",
      reason: "embedding_truncated",
      message: `Content is ${contentBytes} bytes; embedder will index only the first ~${safeBytes} bytes. Full content is stored, but semantic search may not match passages past byte ${safeBytes}.`,
      suggestion: `Split this into smaller captures (e.g. one per H3 section) if you need search coverage of the tail.`,
    });
  }

  return {
    content,
    source,
    project,
    created_by,
    supersedes,
    idempotency_key:
      typeof body.idempotency_key === "string" && body.idempotency_key.trim().length > 0
        ? body.idempotency_key
        : undefined,
    metadata,
    warnings,
  };
}

/**
 * Validate a batch body: { thoughts: [...], project?, source?, created_by?, metadata? }.
 * Top-level fields apply as defaults to every item. Each item gets its own
 * validation pass with its own warnings.
 */
export interface ValidatedBatch {
  items: ValidatedCapture[];
  /** Warnings about the batch envelope itself (not per item). */
  warnings: CaptureWarning[];
}

const BATCH_TOP_LEVEL = new Set([
  "thoughts",
  "project",
  "source",
  "created_by",
  "metadata",
]);

export function validateBatchInput(
  raw: unknown,
  opts: ValidationOptions,
): ValidatedBatch {
  if (raw === null || typeof raw !== "object") {
    throw new CaptureValidationError("body must be a JSON object");
  }
  const body = raw as Record<string, unknown>;

  const thoughts = body.thoughts;
  if (!Array.isArray(thoughts) || thoughts.length === 0) {
    throw new CaptureValidationError("thoughts must be a non-empty array");
  }

  const strict = opts.strict ?? isStrictIngestEnabled();
  const envelopeWarnings: CaptureWarning[] = [];
  for (const key of Object.keys(body)) {
    if (BATCH_TOP_LEVEL.has(key)) continue;
    const w: CaptureWarning = {
      field: key,
      reason: "unknown_field",
      message: `'${key}' on the batch envelope was ignored.`,
    };
    if (strict) {
      throw new CaptureValidationError(`${w.message} (strict ingest mode)`);
    }
    envelopeWarnings.push(w);
  }

  const inheritedProject = strictOptionalString(body, "project");
  const inheritedCreatedBy = strictOptionalString(body, "created_by");
  const envelopeSuppliedSource =
    typeof body.source === "string" && body.source.length > 0;
  const inheritedSource = envelopeSuppliedSource
    ? (body.source as string)
    : opts.defaultSource;
  const inheritedMetadata =
    body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? (body.metadata as Record<string, unknown>)
      : {};

  const items: ValidatedCapture[] = thoughts.map((t, i) => {
    if (t === null || typeof t !== "object") {
      throw new CaptureValidationError(`thoughts[${i}] must be a JSON object`);
    }
    const merged = {
      // batch-level defaults first, then per-item overrides
      project: inheritedProject,
      created_by: inheritedCreatedBy,
      source: inheritedSource,
      metadata: { ...inheritedMetadata },
      ...(t as Record<string, unknown>),
    };
    // An item may supply its own `source` and override a defaulted envelope,
    // so the question is per-item: did EITHER level state one?
    const itemSuppliedSource =
      typeof (t as Record<string, unknown>).source === "string" &&
      ((t as Record<string, unknown>).source as string).trim().length > 0;
    return validateCaptureInput(merged, {
      defaultSource: inheritedSource,
      strict,
      sourceWasDefaulted: !envelopeSuppliedSource && !itemSuppliedSource,
    });
  });

  return { items, warnings: envelopeWarnings };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CaptureValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureValidationError";
  }
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  warnings: CaptureWarning[],
): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim().length === 0) {
    warnings.push({
      field: key,
      reason: "wrong_type",
      message: `'${key}' was ignored because it must be a non-empty string.`,
    });
    return undefined;
  }
  return v;
}

/**
 * Stricter form: throws CaptureValidationError (= HTTP 400) if the field is
 * present but not a non-empty string. Use for known fields where a malformed
 * value is almost certainly a caller bug we want to surface loudly.
 */
function strictOptionalString(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v.trim().length === 0) {
    throw new CaptureValidationError(`${key} must be a non-empty string`);
  }
  return v;
}

/**
 * S615: what the row ACTUALLY holds, echoed on every capture response, so a writer sees
 * the stored columns instead of trusting that its tag line parsed. Keys always present.
 */
export function storedColumns(r: {
  class?: string | null;
  lesson?: string | null;
  session?: number | null;
  incorporated_into?: string | null;
  duplicate_of?: string | null;
}): Record<string, string | number | null> {
  return {
    class: r.class ?? null,
    lesson: r.lesson ?? null,
    session: r.session ?? null,
    incorporated_into: r.incorporated_into ?? null,
    duplicate_of: r.duplicate_of ?? null,
  };
}
