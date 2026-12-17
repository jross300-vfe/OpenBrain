/**
 * Unit tests for src/api/routes.ts
 * Tests route registration, input validation, and parameter passing using Hono test client.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock dependencies before importing
vi.mock("../../db/connection.js", () => ({
  getPool: () => {
    const mockQuery = vi.fn();
    const mockConnect = vi.fn().mockResolvedValue({
      query: vi.fn(),
      release: vi.fn(),
    });
    return { query: mockQuery, connect: mockConnect };
  },
}));

const mockGenerateEmbedding = vi.fn().mockResolvedValue([0.1, 0.2, 0.3]);
const mockExtractMetadata = vi.fn().mockResolvedValue({
  type: "observation",
  topics: ["test"],
  people: [],
  action_items: [],
  dates: [],
});

vi.mock("../../embedder/index.js", () => ({
  getEmbedder: () => ({
    generateEmbedding: mockGenerateEmbedding,
    extractMetadata: mockExtractMetadata,
  }),
}));

// Mock query functions
const mockCaptureThought = vi.fn();
const mockSearchThoughts = vi.fn();
const mockListThoughts = vi.fn();
const mockGetThoughtStats = vi.fn();
const mockUpdateThought = vi.fn();
const mockDeleteThought = vi.fn();
const mockCaptureThoughts = vi.fn();
const mockCountThoughts = vi.fn();

vi.mock("../../db/queries.js", () => ({
  countThoughts: (...args: any[]) => mockCountThoughts(...args),
  captureThought: (...args: any[]) => mockCaptureThought(...args),
  searchThoughts: (...args: any[]) => mockSearchThoughts(...args),
  listThoughts: (...args: any[]) => mockListThoughts(...args),
  getThoughtStats: (...args: any[]) => mockGetThoughtStats(...args),
  updateThought: (...args: any[]) => mockUpdateThought(...args),
  deleteThought: (...args: any[]) => mockDeleteThought(...args),
  captureThoughts: (...args: any[]) => mockCaptureThoughts(...args),
}));

import { createApi } from "../routes.js";

describe("REST API Routes", () => {
  const app = createApi();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // ─── Health ────────────────────────────────────────────────────────

  it("GET /health returns healthy", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("healthy");
  });

  // ─── POST /memories/list ───────────────────────────────────────────
  // limit/offset were accepted and silently dropped, so every call returned the
  // default page of 50. These pin that they now reach the query, and that `total`
  // lets a caller tell a full page from a complete answer.

  const listRequest = (body: unknown) =>
    app.request("/memories/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("POST /memories/list passes limit and offset through to the query", async () => {
    mockListThoughts.mockResolvedValueOnce([]);
    mockCountThoughts.mockResolvedValueOnce(352);

    const res = await listRequest({ tags_contain: "class:x", limit: 200, offset: 50 });
    expect(res.status).toBe(200);

    const [, filters, limit, offset] = mockListThoughts.mock.calls[0]!;
    expect(limit).toBe(200);
    expect(offset).toBe(50);
    // paging params are NOT filters
    expect(filters).toEqual({ tags_contain: "class:x" });
    expect(mockCountThoughts.mock.calls[0]![1]).toEqual({ tags_contain: "class:x" });
  });

  it("POST /memories/list returns total, limit and offset beside count", async () => {
    mockListThoughts.mockResolvedValueOnce([
      { id: "a", content: "x", metadata: {}, created_at: new Date() },
    ]);
    mockCountThoughts.mockResolvedValueOnce(352);

    const body = (await (await listRequest({ limit: 1 })).json()) as Record<string, unknown>;
    expect(body.count).toBe(1);
    expect(body.total).toBe(352);
    expect(body.limit).toBe(1);
    expect(body.offset).toBe(0);
  });

  // S615 (workshop task_1788439467450): the tag columns reach the response, and the
  // keys are present even when NULL -- an absent key is how a caller recognises an
  // OLDER API and falls back to line 1.
  it("POST /memories/list returns project and the tag columns, NULL as null", async () => {
    mockListThoughts.mockResolvedValueOnce([
      {
        id: "a", content: "x", metadata: {}, project: "p", created_at: new Date(),
        class: "seam-integrity", lesson: "retired", session: 615,
        incorporated_into: "Conventions/x.md", duplicate_of: null,
      },
      { id: "b", content: "y", metadata: {}, created_at: new Date() },
    ]);
    mockCountThoughts.mockResolvedValueOnce(2);

    const body = (await (await listRequest({})).json()) as {
      results: Record<string, unknown>[];
    };
    const [a, b] = body.results;
    expect(a).toMatchObject({
      project: "p", class: "seam-integrity", lesson: "retired", session: 615,
      incorporated_into: "Conventions/x.md", duplicate_of: null,
    });
    for (const k of ["class", "lesson", "session", "incorporated_into", "duplicate_of"]) {
      expect(b).toHaveProperty(k, null);
    }
  });

  it("POST /memories/list passes class and lesson through as filters", async () => {
    mockListThoughts.mockResolvedValueOnce([]);
    mockCountThoughts.mockResolvedValueOnce(0);

    await listRequest({ class: "x", lesson: "open", limit: 10 });
    expect(mockListThoughts.mock.calls[0]![1]).toEqual({ class: "x", lesson: "open" });
  });

  it("POST /memories/list defaults to 50/0 and clamps bad or oversized values", async () => {
    mockListThoughts.mockResolvedValue([]);
    mockCountThoughts.mockResolvedValue(0);

    await listRequest({});
    expect(mockListThoughts.mock.calls[0]!.slice(2)).toEqual([50, 0]);

    await listRequest({ limit: "200", offset: -5 });
    expect(mockListThoughts.mock.calls[1]!.slice(2)).toEqual([50, 0]);

    await listRequest({ limit: 0 });
    expect(mockListThoughts.mock.calls[2]![2]).toBe(1);

    await listRequest({ limit: 1_000_000 });
    expect(mockListThoughts.mock.calls[3]![2]).toBe(1000);
  });

  // ─── POST /memories ────────────────────────────────────────────────

  it("POST /memories accepts project and supersedes", async () => {
    mockCaptureThought.mockResolvedValueOnce({
      row: {
        id: "abc-123",
        content: "test",
        metadata: { type: "decision" },
        project: "plan-forge",
        created_at: new Date(),
      },
      deduplicated: false,
    });

    const res = await app.request("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "We chose Redis for caching",
        project: "plan-forge",
        supersedes: "a1b2c3d4-1234-5678-9abc-def012345678",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { project: string };
    expect(body.project).toBe("plan-forge");
  });

  // S615 Option B: the typed fields reach the stored content, and the response echoes the
  // columns the row actually holds.
  it("POST /memories renders typed tag fields into line 1 and echoes the stored columns", async () => {
    mockCaptureThought.mockResolvedValueOnce({
      row: {
        id: "abc-124", content: "x", metadata: {}, project: null, created_at: new Date(),
        class: "seam-integrity", lesson: "open", session: 615, incorporated_into: null, duplicate_of: null,
      },
      deduplicated: false,
    });

    const res = await app.request("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "A HEADLINE\n\nbody", source: "session-615-x", class: "seam-integrity", lesson: "open",
      }),
    });

    expect(res.status).toBe(200);
    // S617: the REST path carries the `S<N> (date)` stamp too, from the same source.
    expect(mockCaptureThought.mock.calls.at(-1)![1]).toMatch(
      /^class:seam-integrity lesson:open S615 \(\d{4}-\d{2}-\d{2}\) — A HEADLINE\n\nbody$/,
    );
    const body = (await res.json()) as { columns: Record<string, unknown> };
    expect(body.columns).toEqual({
      class: "seam-integrity", lesson: "open", session: 615, incorporated_into: null, duplicate_of: null,
    });
  });

  it("POST /memories refuses a lesson outside the six with a 400", async () => {
    const res = await app.request("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "H", source: "s1", lesson: "pending" }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /memories returns 400 for invalid supersedes UUID", async () => {
    const res = await app.request("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: "Some valid content",
        supersedes: "not-a-uuid",
      }),
    });
    expect(res.status).toBe(400);
  });

  it("POST /memories returns 400 for empty content", async () => {
    const res = await app.request("/memories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "" }),
    });
    expect(res.status).toBe(400);
  });

  // ─── POST /memories/search ─────────────────────────────────────────

  it("POST /memories/search accepts filter params", async () => {
    mockSearchThoughts.mockResolvedValueOnce([]);

    const res = await app.request("/memories/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "caching decisions",
        project: "plan-forge",
        type: "decision",
        topic: "caching",
        include_archived: false,
      }),
    });

    expect(res.status).toBe(200);

    // Verify searchThoughts was called with project, include_archived, and created_by
    expect(mockSearchThoughts).toHaveBeenCalled();
    const callArgs = mockSearchThoughts.mock.calls[0]!;
    expect(callArgs[5]).toBe("plan-forge"); // project param
    expect(callArgs[6]).toBe(false);        // include_archived param
  });

  // ─── PUT /memories/:id ─────────────────────────────────────────────

  it("PUT /memories/:id returns updated thought", async () => {
    mockUpdateThought.mockResolvedValueOnce({
      id: "a1b2c3d4-1234-5678-9abc-def012345678",
      content: "updated content",
      metadata: { type: "decision" },
      created_at: new Date(),
    });

    const res = await app.request("/memories/a1b2c3d4-1234-5678-9abc-def012345678", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "updated content" }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; id: string };
    expect(body.status).toBe("updated");
    expect(body.id).toBe("a1b2c3d4-1234-5678-9abc-def012345678");
  });

  it("PUT /memories/:id returns 404 when not found", async () => {
    mockUpdateThought.mockRejectedValueOnce(new Error("Thought not found: 00000000-0000-0000-0000-000000000000"));

    const res = await app.request("/memories/00000000-0000-0000-0000-000000000000", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "anything" }),
    });

    expect(res.status).toBe(404);
  });

  it("PUT /memories/:id returns 400 for invalid UUID", async () => {
    const res = await app.request("/memories/not-a-uuid", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "anything" }),
    });
    expect(res.status).toBe(400);
  });

  it("PUT /memories/:id returns 400 for empty content", async () => {
    const res = await app.request("/memories/00000000-0000-0000-0000-000000000000", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "" }),
    });
    expect(res.status).toBe(400);
  });

  // ─── DELETE /memories/:id ──────────────────────────────────────────

  it("DELETE /memories/:id returns deletion status", async () => {
    mockDeleteThought.mockResolvedValueOnce({ deleted: true, id: "a1b2c3d4-1234-5678-9abc-def012345678" });

    const res = await app.request("/memories/a1b2c3d4-1234-5678-9abc-def012345678", {
      method: "DELETE",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string };
    expect(body.status).toBe("deleted");
  });

  it("DELETE /memories/:id returns 404 when not found", async () => {
    mockDeleteThought.mockResolvedValueOnce({ deleted: false, id: "00000000-0000-0000-0000-000000000000" });

    const res = await app.request("/memories/00000000-0000-0000-0000-000000000000", {
      method: "DELETE",
    });

    expect(res.status).toBe(404);
  });

  it("DELETE /memories/:id returns 400 for invalid UUID", async () => {
    const res = await app.request("/memories/not-a-uuid", {
      method: "DELETE",
    });
    expect(res.status).toBe(400);
  });

  // ─── POST /memories/batch ──────────────────────────────────────────

  it("POST /memories/batch returns array of results", async () => {
    mockCaptureThoughts.mockResolvedValueOnce([
      { row: { id: "id-1", content: "thought 1", metadata: {}, project: "proj", created_at: new Date() }, deduplicated: false },
      { row: { id: "id-2", content: "thought 2", metadata: {}, project: "proj", created_at: new Date() }, deduplicated: false },
    ]);

    const res = await app.request("/memories/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        thoughts: [{ content: "thought 1" }, { content: "thought 2" }],
        project: "proj",
        source: "plan-forge",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { count: number; results: unknown[] };
    expect(body.count).toBe(2);
    expect(body.results).toHaveLength(2);
  });

  it("POST /memories/batch returns 400 for empty array", async () => {
    const res = await app.request("/memories/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thoughts: [] }),
    });
    expect(res.status).toBe(400);
  });

  // ─── GET /stats ────────────────────────────────────────────────────

  it("GET /stats accepts project query param", async () => {
    mockGetThoughtStats.mockResolvedValueOnce({
      total_thoughts: 5,
      types: {},
      top_topics: [],
      top_people: [],
      date_range: { earliest: null, latest: null },
    });

    const res = await app.request("/stats?project=plan-forge");
    expect(res.status).toBe(200);

    // Verify getThoughtStats was called with project
    expect(mockGetThoughtStats).toHaveBeenCalled();
    const callArgs = mockGetThoughtStats.mock.calls[0]!;
    expect(callArgs[1]).toBe("plan-forge");
  });
});
