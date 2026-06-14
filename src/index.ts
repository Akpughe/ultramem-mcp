#!/usr/bin/env node
/**
 * UltraMem MCP server.
 *
 * Exposes an UltraMem deployment's memory layer to any MCP client (Claude
 * Desktop/Code, Cursor, …) over stdio, so an agent gains durable, cross-session
 * memory by adding one server. This is a THIN client: every tool is a call to
 * the UltraMem HTTP API (see ultramem `docs/API.md`), keeping one source of
 * truth.
 *
 * Tools:
 *   • recall_search   — semantic search → relevant documents + distilled facts
 *   • recall_timeline — newest-first enumeration over a recent window
 *   • add_memory      — write episodic memory back (flows through the lifecycle)
 *   • get_profile     — the standing static + dynamic profile to inject as context
 *
 * Config (environment):
 *   ULTRAMEM_API_URL        base URL of ultramem-server (default http://localhost:8080)
 *   ULTRAMEM_API_KEY        Bearer key; sent as `Authorization: Bearer <key>`
 *   ULTRAMEM_CONTAINER_TAG  default namespace; a tool's container_tag argument overrides it
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const API_URL = (process.env.ULTRAMEM_API_URL ?? "http://localhost:8080").replace(/\/+$/, "");
const API_KEY = process.env.ULTRAMEM_API_KEY ?? "";
const DEFAULT_TAG = process.env.ULTRAMEM_CONTAINER_TAG ?? "";

/** Resolve the namespace: explicit arg, else the configured default, else undefined (server's own default). */
function resolveTag(arg?: string): string | undefined {
  const t = (arg ?? "").trim() || DEFAULT_TAG.trim();
  return t.length > 0 ? t : undefined;
}

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (API_KEY) headers["authorization"] = `Bearer ${API_KEY}`;
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`cannot reach UltraMem at ${API_URL} (${(e as Error).message}). Is ultramem-server running?`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try {
      detail = JSON.parse(text).error ?? text;
    } catch {
      /* keep raw text */
    }
    if (res.status === 401) throw new Error("unauthorized — check ULTRAMEM_API_KEY");
    throw new Error(`UltraMem API ${res.status}: ${detail}`);
  }
  return text ? JSON.parse(text) : {};
}

// ——— formatting (mirrors recally_mcp's human-readable output) ———

interface SearchDoc {
  documentId?: string;
  title?: string;
  metadata?: { source?: string; reference?: string; capturedAt?: number };
  chunks?: { content: string }[];
}

function fmtDate(unix?: number): string {
  if (!unix) return "";
  return new Date(unix * 1000).toISOString().slice(0, 10);
}

function formatSearch(query: string, docs: SearchDoc[], memories: string[]): string {
  if (docs.length === 0 && memories.length === 0) {
    return `No memories matched "${query}". It may not be indexed yet.`;
  }
  let out = `${docs.length} document(s) matched "${query}":\n\n`;
  docs.forEach((d, i) => {
    const m = d.metadata ?? {};
    const source = m.source ?? "memory";
    const when = fmtDate(m.capturedAt);
    const title = d.title || "Memory";
    out += `[${i + 1}] ${title} (${source}${when ? `, ${when}` : ""})\n`;
    if (m.reference) out += `    ${m.reference}\n`;
    const snippet = (d.chunks ?? [])
      .map((c) => c.content)
      .join(" ")
      .split(/\s+/)
      .join(" ")
      .slice(0, 320);
    if (snippet) out += `    ${snippet}\n`;
    out += "\n";
  });
  if (memories.length > 0) {
    out += "Known facts about the user (cite as [n]):\n";
    for (const f of memories.slice(0, 12)) out += `- ${f}\n`;
  }
  return out;
}

// ——— server ———

const server = new McpServer({ name: "ultramem-memory", version: "0.1.0" });

server.registerTool(
  "recall_search",
  {
    title: "Recall search",
    description:
      "Search the user's memory in natural language. Returns the most relevant documents plus standalone facts distilled from their history. Use this first to ground any answer or action in what the user actually knows.",
    inputSchema: {
      query: z.string().describe("What to look for, in natural language."),
      limit: z.number().int().min(1).max(30).optional().describe("Maximum documents to return (default 8)."),
      container_tag: z
        .string()
        .optional()
        .describe("Namespace to search — one per user/agent. Omit to use the configured default."),
    },
  },
  async ({ query, limit, container_tag }) => {
    try {
      const data = await api("POST", "/v1/search", {
        query,
        limit: limit ?? 8,
        container_tag: resolveTag(container_tag),
      });
      return { content: [{ type: "text", text: formatSearch(query, data.documents ?? [], data.memories ?? []) }] };
    } catch (e) {
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  },
);

server.registerTool(
  "recall_timeline",
  {
    title: "Recall timeline",
    description:
      "List the user's memory items within a recent time window, newest-first — a COMPLETE enumeration (not a relevance ranking). Use it for 'what did I do/save in the last N days' questions. Optionally restrict to one source.",
    inputSchema: {
      source: z
        .enum(["clipboard", "browser", "file", "meeting", "api"])
        .optional()
        .describe("Restrict to one source."),
      days: z.number().int().min(1).max(3650).optional().describe("How many days back from now to include (default 7)."),
      limit: z.number().int().min(1).max(500).optional().describe("Maximum items to list (default 60)."),
      container_tag: z.string().optional().describe("Namespace — omit to use the configured default."),
    },
  },
  async ({ source, days, limit, container_tag }) => {
    try {
      const dayWindow = days ?? 7;
      const cap = limit ?? 60;
      const cutoff = Math.floor(Date.now() / 1000) - dayWindow * 86400;
      const tag = resolveTag(container_tag);
      const qs = new URLSearchParams();
      if (tag) qs.set("container_tag", tag);
      // The HTTP API has no day/source filter, so over-fetch newest-first and
      // filter client-side to the requested window + source.
      qs.set("limit", String(Math.max(cap * 4, 200)));
      const data = await api("GET", `/v1/timeline?${qs.toString()}`);
      const items: any[] = (data.items ?? []).filter(
        (it: any) => (it.captured_at ?? 0) >= cutoff && (!source || it.source === source),
      );
      const scope = source ? ` ${source}` : "";
      if (items.length === 0) {
        return { content: [{ type: "text", text: `No${scope} memories in the last ${dayWindow} day(s).` }] };
      }
      const shown = items.slice(0, cap);
      let out = `${items.length}${scope} memor${items.length === 1 ? "y" : "ies"} in the last ${dayWindow} day(s)${
        shown.length < items.length ? ` (showing the ${shown.length} most recent)` : ""
      }:\n\n`;
      for (const it of shown) {
        out += `• ${it.title || "Memory"} (${it.source || "memory"}, ${fmtDate(it.captured_at)})`;
        if (it.reference) out += ` — ${it.reference}`;
        out += "\n";
      }
      return { content: [{ type: "text", text: out }] };
    } catch (e) {
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  },
);

server.registerTool(
  "add_memory",
  {
    title: "Add memory",
    description:
      "Write a memory back to the user's store — a task outcome, a decision, or something the user just told you. It flows through the same distillation + reconciliation lifecycle as any ingested document.",
    inputSchema: {
      content: z.string().describe("The text to remember."),
      title: z.string().optional().describe("Optional short title."),
      container_tag: z.string().optional().describe("Namespace to write to — omit to use the configured default."),
    },
  },
  async ({ content, title, container_tag }) => {
    try {
      const data = await api("POST", "/v1/memories", {
        content,
        title,
        source: "api",
        container_tag: resolveTag(container_tag),
      });
      return {
        content: [{ type: "text", text: `Saved memory ${data.document_id ?? ""} (${data.status ?? "done"}).` }],
      };
    } catch (e) {
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  },
);

server.registerTool(
  "get_profile",
  {
    title: "Get profile",
    description:
      "Fetch the standing profile for the namespace — durable facts (static) plus what the user has been doing recently (dynamic). Inject this into your system prompt to start a session already knowing the user.",
    inputSchema: {
      container_tag: z.string().optional().describe("Namespace — omit to use the configured default."),
    },
  },
  async ({ container_tag }) => {
    try {
      const tag = resolveTag(container_tag);
      const qs = tag ? `?container_tag=${encodeURIComponent(tag)}` : "";
      const data = await api("GET", `/v1/profile${qs}`);
      const staticText = (data.static ?? "").trim();
      const dynamicText = (data.dynamic ?? "").trim();
      if (!staticText && !dynamicText) {
        return { content: [{ type: "text", text: "No profile yet — nothing durable has been remembered for this namespace." }] };
      }
      let out = "";
      if (staticText) out += `What is always true about the user:\n${staticText}\n`;
      if (dynamicText) out += `${out ? "\n" : ""}Recently:\n${dynamicText}\n`;
      return { content: [{ type: "text", text: out }] };
    } catch (e) {
      return { content: [{ type: "text", text: (e as Error).message }], isError: true };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[ultramem-mcp] ready → ${API_URL}${API_KEY ? "" : " (no API key set)"}`);
}

main().catch((e) => {
  console.error("[ultramem-mcp] fatal:", e);
  process.exit(1);
});
