#!/usr/bin/env node

import { createServer as createHttpServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BookStackClient, BookStackConfig } from "./bookstack-client.js";
import { registerPrompts } from "./prompts.js";
import {
  loadOAuthConfig,
  initOAuthStore,
  handleOAuthRoutes,
  validateBearer,
  sendUnauthorized,
  OAuthConfig
} from "./oauth/entra-proxy.js";
import { loadUserMap, resolveUser, UserMap } from "./oauth/user-map.js";
import { loadTeamMap, resolveTeam, TeamMap } from "./oauth/team-map.js";
import { SessionAuthBinding, SessionRegistry } from "./session-registry.js";
import { effectiveIdentity, parseRequestCredentials, requestScopedClient, withRequestCredentials } from "./request-credentials.js";
import { UploadError, UploadOwner, UploadStore, shortSlotId } from "./upload-store.js";
import { PublicError, logSafeError, safeError, safeUrlOrigin } from "./util/safe-errors.js";
import { HttpBodyError, readRequestBody } from "./util/http-body.js";

/** Opt-in file uploads for HTTP writer sessions (MCP_UPLOAD_BASE_URL). */
interface UploadContext {
  store: UploadStore;
  /** Public URL prefix the sandbox PUTs files to, e.g. https://wiki.example.com/mcp-upload */
  publicUrl: string;
}

interface AppConfig {
  common: Omit<BookStackConfig, "tokenId" | "tokenSecret" | "enableWrite">;
  teams?: TeamMap;
  users?: UserMap;
  read: BookStackConfig | null;
  write: BookStackConfig | null;
  oauth: OAuthConfig | null;
}

const PKG_VERSION: string = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf8")).version as string;
  } catch {
    return "0.0.0";
  }
})();

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  openWorldHint: true
} as const;

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
} as const;

function getRequiredEnvVar(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Error: ${name} environment variable is required`);
    process.exit(1);
  }
  return value;
}

function buildServer(config: BookStackConfig, uploads?: UploadContext): McpServer {
  const client = requestScopedClient(config);
  const server = new McpServer({
    name: "bookstack-mcp",
    version: PKG_VERSION
  });

  registerTools(server, client, config, uploads);
  registerResources(server, client);
  registerPrompts(server);
  return server;
}

function registerResources(server: McpServer, client: BookStackClient): void {
  // bookstack://book/{id} — every book as a discoverable, addressable resource
  server.registerResource(
    "book",
    new ResourceTemplate("bookstack://book/{id}", {
      list: async () => {
        const books = await client.getBooks({ count: 500 });
        return {
          resources: (books.data ?? []).map((b: any) => ({
            uri: `bookstack://book/${b.id}`,
            name: b.name,
            description: b.description ?? undefined,
            mimeType: "application/json"
          }))
        };
      },
      complete: {
        id: async (value: string) => {
          if (!value) return [];
          const results = await client.searchContent(value, { type: "book", count: 20 });
          return (results.results ?? []).map((r: any) => String(r.id));
        }
      }
    }),
    {
      description: "A BookStack book exposed as an MCP resource",
      mimeType: "application/json"
    },
    async (uri: URL, variables) => {
      const id = Number(variables.id);
      if (!Number.isFinite(id) || id < 1) {
        throw new PublicError(`Invalid book id: ${variables.id}`);
      }
      const book = await client.getBook(id);
      return {
        contents: [{
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(book)
        }]
      };
    }
  );

  // bookstack://page/{id} — pages as resources, content returned as markdown
  server.registerResource(
    "page",
    new ResourceTemplate("bookstack://page/{id}", {
      list: async () => {
        const pages = await client.getPages({ count: 500 });
        return {
          resources: (pages.data ?? []).map((p: any) => ({
            uri: `bookstack://page/${p.id}`,
            name: p.name,
            description: p.content_preview ?? undefined,
            mimeType: "text/markdown"
          }))
        };
      },
      complete: {
        id: async (value: string) => {
          if (!value) return [];
          const results = await client.searchContent(value, { type: "page", count: 20 });
          return (results.results ?? []).map((r: any) => String(r.id));
        }
      }
    }),
    {
      description: "A BookStack page exposed as an MCP resource (markdown content)",
      mimeType: "text/markdown"
    },
    async (uri: URL, variables) => {
      const id = Number(variables.id);
      if (!Number.isFinite(id) || id < 1) {
        throw new PublicError(`Invalid page id: ${variables.id}`);
      }
      const page = await client.getPage(id, { format: "markdown" });
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/markdown",
          text: page.content ?? ""
        }, {
          uri: `${uri.href}#metadata`,
          mimeType: "application/json",
          text: JSON.stringify({
            id: page.id,
            name: page.name,
            book_id: page.book_id,
            chapter_id: page.chapter_id,
            url: page.url,
            word_count: page.word_count,
            updated_at: page.updated_at,
            content_truncated: page.content_truncated,
            content_total_chars: page.content_total_chars
          })
        }]
      };
    }
  );
}

function registerTools(server: McpServer, client: BookStackClient, config: BookStackConfig, uploads?: UploadContext): void {
  const safeHandler = (handler: (...args: any[]) => any) => async (...args: any[]) => {
    try {
      return await handler(...args);
    } catch (error) {
      throw safeError(error);
    }
  };
  // Helpers wrap registerTool and inject MCP tool annotations so clients can
  // distinguish read-only from destructive operations. Typed loosely to defer
  // to the SDK's generic overloads at the call sites.
  const readTool: typeof server.registerTool = ((name: string, cfg: any, handler: any) =>
    server.registerTool(name, { ...cfg, annotations: { ...READ_ONLY_ANNOTATIONS, ...(cfg.annotations ?? {}) } }, safeHandler(handler))) as any;
  const writeTool: typeof server.registerTool = ((name: string, cfg: any, handler: any) =>
    server.registerTool(name, { ...cfg, annotations: { ...WRITE_ANNOTATIONS, ...(cfg.annotations ?? {}) } }, safeHandler(handler))) as any;

  // Register read-only tools.
  // Common params (offset/count/sort/filter/id) are self-describing and intentionally
  // bare so tool definitions stay compact in the MCP tools/list payload.
  readTool(
    "search_content",
    {
      description: "Search BookStack content. Supports advanced syntax like {type:page} or {book_id:5}. {created_by:X}/{updated_by:X}/{owned_by:X} take a user slug or 'me' — use find_users to resolve names to slugs.",
      inputSchema: {
        query: z.string(),
        type: z.enum(["book", "page", "chapter", "bookshelf"]).optional(),
        count: z.coerce.number().max(500).optional(),
        offset: z.coerce.number().optional()
      }
    },
    async (args) => {
      const results = await client.searchContent(args.query, {
        type: args.type,
        count: args.count,
        offset: args.offset
      });
      return { content: [{ type: "text", text: JSON.stringify(results) }] };
    }
  );

  readTool(
    "search_pages",
    {
      description: "Search BookStack pages, optionally within a book. Same user-ID caveat as search_content.",
      inputSchema: {
        query: z.string(),
        book_id: z.coerce.number().optional(),
        count: z.coerce.number().max(500).optional(),
        offset: z.coerce.number().optional()
      }
    },
    async (args) => {
      const results = await client.searchPages(args.query, {
        bookId: args.book_id,
        count: args.count,
        offset: args.offset
      });
      return { content: [{ type: "text", text: JSON.stringify(results) }] };
    }
  );

  readTool(
    "get_books",
    {
      description: "List books with optional filter/sort.",
      inputSchema: {
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional(),
        filter: z.record(z.string(), z.any()).optional()
      }
    },
    async (args) => {
      const books = await client.getBooks({
        offset: args.offset,
        count: args.count,
        sort: args.sort,
        filter: args.filter
      });
      return {
        content: [{ type: "text", text: JSON.stringify(books) }]
      };
    }
  );

  readTool(
    "get_book",
    {
      description: "Get a book.",
      inputSchema: {
        id: z.coerce.number().min(1)
      }
    },
    async (args) => {
      const book = await client.getBook(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(book) }]
      };
    }
  );

  readTool(
    "get_pages",
    {
      description: "List pages with previews.",
      inputSchema: {
        book_id: z.coerce.number().optional(),
        chapter_id: z.coerce.number().optional(),
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional(),
        filter: z.record(z.string(), z.any()).optional()
      }
    },
    async (args) => {
      const pages = await client.getPages({
        bookId: args.book_id,
        chapterId: args.chapter_id,
        offset: args.offset,
        count: args.count,
        sort: args.sort,
        filter: args.filter
      });
      return {
        content: [{ type: "text", text: JSON.stringify(pages) }]
      };
    }
  );

  readTool(
    "get_page",
    {
      description: "Get a page. Returns one format (default markdown); use offset/limit + content_next_offset to paginate large pages.",
      inputSchema: {
        id: z.coerce.number().min(1),
        format: z.enum(["markdown", "html", "text", "raw"]).optional().describe("Which content format to return. Defaults to markdown. 'html' is the rendered page as readers see it (includes resolved, content filtering applied); 'raw' is the stored editor HTML. 'text' is BookStack's plain-text export, starting with the page name. To edit a page, check its 'editor' field: for HTML (WYSIWYG) pages read 'raw' and send it back as update_page.html; for Markdown pages read 'markdown' and send it back as update_page.markdown, because saving html clears the stored Markdown source."),
        offset: z.coerce.number().min(0).optional().describe("Character offset into the content to start from (default 0)"),
        limit: z.coerce.number().min(1).max(200000).optional().describe("Max characters of content to return (default 50000)")
      }
    },
    async (args) => {
      const page = await client.getPage(args.id, {
        format: args.format,
        offset: args.offset,
        limit: args.limit
      });
      return {
        content: [{ type: "text", text: JSON.stringify(page) }]
      };
    }
  );

  readTool(
    "get_chapters",
    {
      description: "List chapters; optional book_id.",
      inputSchema: {
        book_id: z.coerce.number().optional(),
        offset: z.coerce.number().default(0),
        count: z.coerce.number().default(50)
      }
    },
    async (args) => {
      const chapters = await client.getChapters(args.book_id, args.offset, args.count);
      return {
        content: [{ type: "text", text: JSON.stringify(chapters) }]
      };
    }
  );

  readTool(
    "get_chapter",
    {
      description: "Get a chapter.",
      inputSchema: {
        id: z.coerce.number().min(1)
      }
    },
    async (args) => {
      const chapter = await client.getChapter(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(chapter) }]
      };
    }
  );

  readTool(
    "export_page",
    {
      description: "Export a page (PDF/ZIP return download URL).",
      inputSchema: {
        id: z.coerce.number().min(1),
        format: z.enum(["html", "pdf", "markdown", "plaintext", "zip"])
      }
    },
    async (args) => {
      const content = await client.exportPage(args.id, args.format);

      if (typeof content === 'object' && content.download_url) {
        return { content: [{ type: "text", text: JSON.stringify(content) }] };
      }

      const text = typeof content === 'string' ? content : JSON.stringify(content);
      return {
        content: [{ type: "text", text }]
      };
    }
  );

  readTool(
    "export_book",
    {
      description: "Export a book.",
      inputSchema: {
        id: z.coerce.number().min(1),
        format: z.enum(["html", "pdf", "markdown", "plaintext", "zip"])
      }
    },
    async (args) => {
      const content = await client.exportBook(args.id, args.format);

      if (typeof content === 'object' && content.download_url) {
        return { content: [{ type: "text", text: JSON.stringify(content) }] };
      }

      const text = typeof content === 'string' ? content : JSON.stringify(content);
      return {
        content: [{ type: "text", text }]
      };
    }
  );

  readTool(
    "export_chapter",
    {
      description: "Export a chapter.",
      inputSchema: {
        id: z.coerce.number().min(1),
        format: z.enum(["html", "pdf", "markdown", "plaintext", "zip"])
      }
    },
    async (args) => {
      const content = await client.exportChapter(args.id, args.format);

      if (typeof content === 'object' && content.download_url) {
        return { content: [{ type: "text", text: JSON.stringify(content) }] };
      }

      const text = typeof content === 'string' ? content : JSON.stringify(content);
      return {
        content: [{ type: "text", text }]
      };
    }
  );

  readTool(
    "get_recent_changes",
    {
      description: "List content updated in the last N days.",
      inputSchema: {
        type: z.enum(["all", "page", "book", "chapter"]).default("all"),
        limit: z.coerce.number().max(100).default(20),
        days: z.coerce.number().default(30)
      }
    },
    async (args) => {
      const changes = await client.getRecentChanges({
        type: args.type,
        limit: args.limit,
        days: args.days
      });
      return {
        content: [{ type: "text", text: JSON.stringify(changes) }]
      };
    }
  );

  readTool(
    "get_shelves",
    {
      description: "List shelves (book collections).",
      inputSchema: {
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional(),
        filter: z.record(z.string(), z.any()).optional()
      }
    },
    async (args) => {
      const shelves = await client.getShelves({
        offset: args.offset,
        count: args.count,
        sort: args.sort,
        filter: args.filter
      });
      return {
        content: [{ type: "text", text: JSON.stringify(shelves) }]
      };
    }
  );

  readTool(
    "get_shelf",
    {
      description: "Get a shelf including its books.",
      inputSchema: {
        id: z.coerce.number().min(1)
      }
    },
    async (args) => {
      const shelf = await client.getShelf(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(shelf) }]
      };
    }
  );

  readTool(
    "get_attachments",
    {
      description: "List attachments (files and links).",
      inputSchema: {
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional(),
        filter: z.record(z.string(), z.any()).optional()
      }
    },
    async (args) => {
      const attachments = await client.getAttachments({
        offset: args.offset,
        count: args.count,
        sort: args.sort,
        filter: args.filter
      });
      return {
        content: [{ type: "text", text: JSON.stringify(attachments) }]
      };
    }
  );

  readTool(
    "get_attachment",
    {
      description: "Get an attachment with download_url.",
      inputSchema: {
        id: z.coerce.number().min(1)
      }
    },
    async (args) => {
      const attachment = await client.getAttachment(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(attachment) }]
      };
    }
  );

  readTool(
    "get_comments",
    {
      description: "List comments (optional page_id). BookStack v25.11+.",
      inputSchema: {
        page_id: z.coerce.number().optional(),
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional()
      }
    },
    async (args) => {
      const comments = await client.getComments({
        pageId: args.page_id,
        offset: args.offset,
        count: args.count,
        sort: args.sort
      });
      return {
        content: [{ type: "text", text: JSON.stringify(comments) }]
      };
    }
  );

  readTool(
    "get_comment",
    {
      description: "Get a comment. BookStack v25.11+.",
      inputSchema: {
        id: z.coerce.number().min(1)
      }
    },
    async (args) => {
      const comment = await client.getComment(args.id);
      return {
        content: [{ type: "text", text: JSON.stringify(comment) }]
      };
    }
  );

  readTool(
    "get_revisions",
    {
      description: "List saved page revisions (optional page_id), without their content. Use sort '-id' for newest first. BookStack v26.12+.",
      inputSchema: {
        page_id: z.coerce.number().int().min(1).optional(),
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional()
      }
    },
    async (args) => {
      const revisions = await client.getRevisions({
        pageId: args.page_id,
        offset: args.offset,
        count: args.count,
        sort: args.sort
      });
      return {
        content: [{ type: "text", text: JSON.stringify(revisions) }]
      };
    }
  );

  readTool(
    "get_revision",
    {
      description: "Get a page as it was at one revision. Takes the revision ID from get_revisions, not the page ID or revision_number. Use offset/limit + content_next_offset to paginate. BookStack v26.12+.",
      inputSchema: {
        id: z.coerce.number().int().min(1).describe("Revision ID from get_revisions"),
        format: z.enum(["raw", "html", "markdown"]).optional().describe("Which content format to return. Defaults to 'raw', the stored HTML. 'html' is the rendered revision; 'markdown' is empty unless the revision was saved from Markdown."),
        offset: z.coerce.number().min(0).optional().describe("Character offset into the content to start from (default 0)"),
        limit: z.coerce.number().min(1).max(200000).optional().describe("Max characters of content to return (default 50000)")
      }
    },
    async (args) => {
      const revision = await client.getRevision(args.id, {
        format: args.format,
        offset: args.offset,
        limit: args.limit
      });
      return {
        content: [{ type: "text", text: JSON.stringify(revision) }]
      };
    }
  );

  readTool(
    "get_revision_changes",
    {
      description: "Get an HTML diff of what a revision changed from the one before it. previous_revision_id is null for the oldest revision. Use offset/limit + content_next_offset to paginate. BookStack v26.12+.",
      inputSchema: {
        id: z.coerce.number().int().min(1).describe("Revision ID from get_revisions"),
        offset: z.coerce.number().min(0).optional().describe("Character offset into the diff to start from (default 0)"),
        limit: z.coerce.number().min(1).max(200000).optional().describe("Max characters of the diff to return (default 50000)")
      }
    },
    async (args) => {
      const changes = await client.getRevisionChanges(args.id, { offset: args.offset, limit: args.limit });
      return {
        content: [{ type: "text", text: JSON.stringify(changes) }]
      };
    }
  );

  readTool(
    "find_users",
    {
      description: "List users; filter by name/email/slug (partial match). Resolves names to user slugs for {created_by:X}/{updated_by:X}/{owned_by:X} search filters. Requires admin token.",
      inputSchema: {
        name: z.string().optional(),
        email: z.string().optional(),
        slug: z.string().optional(),
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional()
      }
    },
    async (args) => {
      const filter: Record<string, any> = {};
      if (args.name) filter.name = args.name;
      if (args.email) filter.email = args.email;
      if (args.slug) filter.slug = args.slug;
      const users = await client.getUsers({
        offset: args.offset,
        count: args.count,
        sort: args.sort,
        filter: Object.keys(filter).length ? filter : undefined
      });
      return {
        content: [{ type: "text", text: JSON.stringify(users) }]
      };
    }
  );

  readTool(
    "get_recycle_bin",
    {
      description: "List recycle-bin items. Admin token required.",
      inputSchema: {
        offset: z.coerce.number().default(0),
        count: z.coerce.number().max(500).default(50),
        sort: z.string().optional()
      }
    },
    async (args) => {
      const items = await client.getRecycleBin({
        offset: args.offset,
        count: args.count,
        sort: args.sort
      });
      return {
        content: [{ type: "text", text: JSON.stringify(items) }]
      };
    }
  );

  readTool(
    "list_images",
    {
      description: "List gallery images, optionally filtered by their page ID.",
      inputSchema: {
        uploaded_to: z.coerce.number().int().min(1).optional(),
        offset: z.coerce.number().int().min(0).optional(),
        count: z.coerce.number().int().min(1).max(500).optional(),
        sort: z.string().optional()
      }
    },
    async args => ({ content: [{ type: "text", text: JSON.stringify(await client.listImages(args)) }] })
  );

  // Register write tools if enabled
  if (config.enableWrite) {
    // Plain descriptions drop links, so link lists in a description need the HTML field.
    const descriptionHtmlSchema = z.string().max(2000).optional().describe("Optional: Description as HTML, up to 2000 characters. Use it to set or keep links. BookStack keeps only p, a, ol, ul, li, strong, span, em, br and code, and needs a top-level element such as <p>. Replaces the whole description and wins over description when both are sent.");

    writeTool(
      "create_image",
      {
        description: "Upload a gallery image from exactly one absolute file_path or HTTP(S) url. Server source policy applies. Returns hosted URL, thumbnails and HTML/Markdown content.",
        inputSchema: {
          file_path: z.string().min(1).optional(),
          url: z.string().url().optional(),
          name: z.string().min(1).max(180).optional(),
          uploaded_to: z.coerce.number().int().min(1).describe("Existing page ID")
        }
      },
      async args => ({ content: [{ type: "text", text: JSON.stringify(await client.createImage(args as any)) }] })
    );
    writeTool(
      "delete_image",
      {
        description: "Delete a gallery image and its thumbnails. Existing page references may break.",
        inputSchema: { id: z.coerce.number().int().min(1) }
      },
      async args => ({ content: [{ type: "text", text: JSON.stringify(await client.deleteImage(args.id)) }] })
    );

    writeTool(
      "create_book",
      {
        description: "Create a new book in BookStack",
        inputSchema: {
          name: z.string().describe("Book name"),
          description: z.string().optional().describe("Optional: Book description"),
          description_html: descriptionHtmlSchema,
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the book")
        }
      },
      async (args) => {
        const book = await client.createBook({
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(book) }]
        };
      }
    );

    writeTool(
      "create_chapter",
      {
        description: "Create a new chapter within a book",
        inputSchema: {
          book_id: z.coerce.number().min(1).describe("Book ID where the chapter will be created"),
          name: z.string().describe("Chapter name"),
          description: z.string().optional().describe("Optional: Chapter description"),
          description_html: descriptionHtmlSchema,
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the chapter")
        }
      },
      async (args) => {
        const chapter = await client.createChapter({
          book_id: args.book_id,
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(chapter) }]
        };
      }
    );

    writeTool(
      "update_book",
      {
        description: "Update an existing book",
        inputSchema: {
          id: z.coerce.number().min(1),
          name: z.string().optional().describe("New book name"),
          description: z.string().optional().describe("New book description"),
          description_html: descriptionHtmlSchema,
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Replace all book tags. Omit to preserve tags; [] removes all. Read get_book first and include any tags to keep. Use an empty value for a name-only tag.")
        }
      },
      async (args) => {
        const book = await client.updateBook(args.id, {
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(book) }]
        };
      }
    );

    writeTool(
      "update_chapter",
      {
        description: "Update an existing chapter. Pass book_id to move the chapter to a different book, or priority to reorder it within its book.",
        inputSchema: {
          id: z.coerce.number().min(1),
          name: z.string().optional().describe("New chapter name"),
          description: z.string().optional().describe("New chapter description"),
          description_html: descriptionHtmlSchema,
          book_id: z.coerce.number().min(1).optional().describe("Optional: Move chapter to this book"),
          priority: z.coerce.number().int().min(0).optional().describe("Optional: Reorder chapter within its book (non-negative integer, lower sorts first)"),
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the chapter")
        }
      },
      async (args) => {
        const chapter = await client.updateChapter(args.id, {
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          book_id: args.book_id,
          priority: args.priority,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(chapter) }]
        };
      }
    );

    writeTool(
      "create_page",
      {
        description: "Create a new page in BookStack. Pass include_content: false for a short receipt (id, revision_count, url and similar) when you do not need the saved content returned.",
        inputSchema: {
          name: z.string().describe("Page name"),
          book_id: z.coerce.number().min(1).describe("Book ID where the page will be created"),
          chapter_id: z.coerce.number().optional().describe("Optional: Chapter ID if page should be in a chapter"),
          html: z.string().optional().describe("Optional: HTML content"),
          markdown: z.string().optional().describe("Optional: Markdown content"),
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the new page; use an empty value for a name-only tag"),
          include_content: z.boolean().optional().describe("Defaults to true. Set false for a short receipt without the saved page content (id, name, editor, revision_count, updated_at, tags, word_count, url)."),
          changelog: z.string().min(1).max(180).optional().describe("Optional: Revision changelog message shown in the page history (BookStack v26.09+; older servers ignore it)")
        }
      },
      async (args) => {
        const page = await client.createPage({
          name: args.name,
          book_id: args.book_id,
          chapter_id: args.chapter_id,
          html: args.html,
          markdown: args.markdown,
          changelog: args.changelog,
          tags: args.tags
        }, { includeContent: args.include_content });
        return {
          content: [{ type: "text", text: JSON.stringify(page) }]
        };
      }
    );

    writeTool(
      "update_page",
      {
        description: "Update an existing page. Pass book_id (and optionally chapter_id) to move the page to a different location, or priority to reorder it. To change one passage of a page, replace_in_page avoids resending the whole source. Pass include_content: false for a short receipt when you do not need the saved content returned.",
        inputSchema: {
          id: z.coerce.number().min(1),
          name: z.string().optional().describe("Optional: New page name"),
          html: z.string().optional().describe("Optional: New HTML content"),
          markdown: z.string().optional().describe("Optional: New Markdown content"),
          book_id: z.coerce.number().min(1).optional().describe("Optional: Move page to this book"),
          chapter_id: z.coerce.number().optional().describe("Optional: Move page into this chapter (must belong to the target book; pass 0 to move out of any chapter)"),
          priority: z.coerce.number().int().min(0).optional().describe("Optional: Sort order (non-negative integer, lower sorts first)"),
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Replace all page tags. Omit to preserve tags; [] removes all. Read get_page first and include any tags to keep. Use an empty value for a name-only tag. Can be updated without sending page content."),
          include_content: z.boolean().optional().describe("Defaults to true. Set false for a short receipt without the saved page content (id, name, editor, revision_count, updated_at, tags, word_count, url)."),
          changelog: z.string().min(1).max(180).optional().describe("Optional: Revision changelog message shown in the page history (BookStack v26.09+; older servers ignore it)")
        }
      },
      async (args) => {
        const page = await client.updatePage(args.id, {
          name: args.name,
          html: args.html,
          markdown: args.markdown,
          book_id: args.book_id,
          chapter_id: args.chapter_id,
          priority: args.priority,
          changelog: args.changelog,
          tags: args.tags
        }, { includeContent: args.include_content });
        return {
          content: [{ type: "text", text: JSON.stringify(page) }]
        };
      }
    );

    writeTool(
      "replace_in_page",
      {
        description: "Edit part of a page without resending it: replaces the one exact occurrence of old_text in the page's stored source (its Markdown when the page has Markdown source, otherwise its stored HTML) and saves in the same format. For several changes, pass edits instead: all are matched against the page as it is now and saved together in one revision, or none are. Fails without saving if any old_text matches zero or several times, or two edits overlap. Name, tags and location are unchanged. On HTML pages BookStack adds id attributes to new elements when it saves, so match text inside an element rather than its opening tag.",
        inputSchema: {
          id: z.coerce.number().int().min(1),
          old_text: z.string().min(1).optional().describe("Literal text to find, exactly as stored (whitespace, line endings and case included). Must occur exactly once. Use with new_text, or use edits."),
          new_text: z.string().optional().describe("Literal replacement. Empty string deletes old_text."),
          edits: z.array(z.object({
            old_text: z.string().min(1),
            new_text: z.string()
          }).strict()).min(1).max(50).optional().describe("Several replacements applied together, instead of old_text/new_text. Each old_text must occur exactly once in the current source, and no two may overlap."),
          changelog: z.string().min(1).max(180).optional().describe("Optional: Revision changelog message (BookStack v26.09+; older servers ignore it)")
        }
      },
      async (args) => {
        const result = await client.replaceInPage(args.id, {
          old_text: args.old_text,
          new_text: args.new_text,
          edits: args.edits,
          changelog: args.changelog
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "create_shelf",
      {
        description: "Create a new book shelf (collection)",
        inputSchema: {
          name: z.string().describe("Shelf name"),
          description: z.string().optional().describe("Shelf description"),
          description_html: descriptionHtmlSchema,
          books: z.array(z.coerce.number()).optional().describe("Array of book IDs to add to the shelf"),
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the shelf")
        }
      },
      async (args) => {
        const shelf = await client.createShelf({
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          books: args.books,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(shelf) }]
        };
      }
    );

    writeTool(
      "update_shelf",
      {
        description: "Update an existing book shelf",
        inputSchema: {
          id: z.coerce.number().min(1),
          name: z.string().optional().describe("New shelf name"),
          description: z.string().optional().describe("New shelf description"),
          description_html: descriptionHtmlSchema,
          books: z.array(z.coerce.number()).optional().describe("Array of book IDs"),
          tags: z.array(z.object({
            name: z.string(),
            value: z.string()
          }).strict()).optional().describe("Tags for the shelf")
        }
      },
      async (args) => {
        const shelf = await client.updateShelf(args.id, {
          name: args.name,
          description: args.description,
          description_html: args.description_html,
          books: args.books,
          tags: args.tags as any
        });
        return {
          content: [{ type: "text", text: JSON.stringify(shelf) }]
        };
      }
    );

    writeTool(
      "delete_shelf",
      {
        description: "Delete a book shelf (collection)",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deleteShelf(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "create_attachment",
      {
        description: "Create a new link attachment to a page",
        inputSchema: {
          name: z.string().describe("Attachment name"),
          uploaded_to: z.coerce.number().min(1).describe("Page ID where attachment will be attached"),
          link: z.string().describe("URL for link attachment")
        }
      },
      async (args) => {
        const attachment = await client.createAttachment({
          name: args.name,
          uploaded_to: args.uploaded_to,
          link: args.link
        });
        return {
          content: [{ type: "text", text: JSON.stringify(attachment) }]
        };
      }
    );

    writeTool(
      "update_attachment",
      {
        description: "Update an existing attachment",
        inputSchema: {
          id: z.coerce.number().min(1),
          name: z.string().optional().describe("New attachment name"),
          link: z.string().optional().describe("New URL for link attachment"),
          uploaded_to: z.coerce.number().optional().describe("Move attachment to different page")
        }
      },
      async (args) => {
        const attachment = await client.updateAttachment(args.id, {
          name: args.name,
          link: args.link,
          uploaded_to: args.uploaded_to
        });
        return {
          content: [{ type: "text", text: JSON.stringify(attachment) }]
        };
      }
    );

    writeTool(
      "delete_attachment",
      {
        description: "Delete an attachment",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deleteAttachment(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "delete_book",
      {
        description: "Delete a book. Goes to the recycle bin and can be restored from there.",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deleteBook(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "delete_chapter",
      {
        description: "Delete a chapter. Goes to the recycle bin and can be restored from there.",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deleteChapter(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "delete_page",
      {
        description: "Delete a page. Goes to the recycle bin and can be restored from there.",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deletePage(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "create_comment",
      {
        description: "Add a comment to a page. Pass the parent comment's local_id as parent_id to reply to it. Requires BookStack v25.11+.",
        inputSchema: {
          page_id: z.coerce.number().min(1).describe("Page ID to comment on"),
          html: z.string().describe("Comment HTML body"),
          parent_id: z.coerce.number().optional().describe("Optional: the parent comment's local_id (not its id) for threaded replies"),
          content_ref: z.string().optional().describe("Optional: anchor/selection reference within the page")
        }
      },
      async (args) => {
        const comment = await client.createComment({
          page_id: args.page_id,
          html: args.html,
          parent_id: args.parent_id,
          content_ref: args.content_ref
        });
        return {
          content: [{ type: "text", text: JSON.stringify(comment) }]
        };
      }
    );

    writeTool(
      "update_comment",
      {
        description: "Edit a comment's body or archive/unarchive it. Requires BookStack v25.11+.",
        inputSchema: {
          id: z.coerce.number().min(1),
          html: z.string().optional().describe("Optional: new HTML body"),
          archived: z.boolean().optional().describe("Optional: archive (true) or unarchive (false) the comment")
        }
      },
      async (args) => {
        const comment = await client.updateComment(args.id, {
          html: args.html,
          archived: args.archived
        });
        return {
          content: [{ type: "text", text: JSON.stringify(comment) }]
        };
      }
    );

    writeTool(
      "delete_comment",
      {
        description: "Delete a comment. Requires BookStack v25.11+.",
        inputSchema: {
          id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.deleteComment(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "restore_revision",
      {
        description: "Restore a page to an earlier revision, replacing its current name and content. Takes the revision ID from get_revisions. Requires permission to update the page. BookStack v26.12+.",
        inputSchema: {
          id: z.coerce.number().int().min(1).describe("Revision ID from get_revisions")
        }
      },
      async (args) => {
        const result = await client.restoreRevision(args.id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "restore_deleted",
      {
        description: "Restore a deleted item from the recycle bin. Use the deletion ID from get_recycle_bin (not the original entity ID). Requires admin permissions.",
        inputSchema: {
          deletion_id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.restoreFromRecycleBin(args.deletion_id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    writeTool(
      "permanently_delete",
      {
        description: "PERMANENTLY destroys a deleted item — this cannot be undone. Use the deletion ID from get_recycle_bin. Requires admin permissions.",
        inputSchema: {
          deletion_id: z.coerce.number().min(1)
        }
      },
      async (args) => {
        const result = await client.destroyFromRecycleBin(args.deletion_id);
        return {
          content: [{ type: "text", text: JSON.stringify(result) }]
        };
      }
    );

    if (uploads) registerUploadTools(writeTool, client, config, uploads);
  }

}

/**
 * create_upload_slot and create_file_attachment, registered only for writer sessions
 * of an HTTP server with MCP_UPLOAD_BASE_URL set. A slot belongs to the MCP session
 * that created it and to the BookStack credentials in effect at that moment, including
 * a per-request override; attaching from another session or with other credentials
 * is refused.
 */
function registerUploadTools(
  writeTool: McpServer["registerTool"],
  client: BookStackClient,
  config: BookStackConfig,
  uploads: UploadContext
): void {
  const ownerOf = (extra: { sessionId?: string }): UploadOwner => {
    if (!extra?.sessionId) throw new PublicError("File uploads need an HTTP MCP session.");
    return { sessionId: extra.sessionId, identity: effectiveIdentity(config) };
  };
  const { maxBytes, ttlMs } = uploads.store.options;

  writeTool(
    "create_upload_slot",
    {
      description: `Get a one-time URL for sending a file from your code sandbox, then attach it with create_file_attachment. PUT the raw bytes (curl -sS --fail -T file URL) within ${Math.round(ttlMs / 60000)} minutes. Max ${Math.floor(maxBytes / 1048576)} MiB. Only this session can attach it.`,
      inputSchema: {
        file_name: z.string().min(1).max(255).describe("File name with extension, e.g. network-diagram.pdf")
      }
    },
    (async (args: { file_name: string }, extra: { sessionId?: string }) => {
      const slot = await uploads.store.create(ownerOf(extra), args.file_name);
      const uploadUrl = `${uploads.publicUrl}/${slot.id}`;
      return {
        content: [{ type: "text", text: JSON.stringify({
          upload_id: slot.id,
          upload_url: uploadUrl,
          method: "PUT",
          max_bytes: maxBytes,
          expires_at: slot.expiresAt.toISOString(),
          next: `curl -sS --fail -T '<local file>' '${uploadUrl}', then create_file_attachment with this upload_id.`
        }) }]
      };
    }) as any
  );

  writeTool(
    "create_file_attachment",
    {
      description: "Attach a file sent to an upload slot (see create_upload_slot) to a page. Each slot attaches once. If BookStack refuses the file, the slot stays usable until it expires.",
      inputSchema: {
        uploaded_to: z.coerce.number().int().min(1).describe("Page ID to attach the file to"),
        upload_id: z.string().min(1).describe("From create_upload_slot, after the file was PUT to upload_url"),
        name: z.string().min(1).max(255).optional().describe("Attachment name; defaults to the file name")
      }
    },
    (async (args: { uploaded_to: number; upload_id: string; name?: string }, extra: { sessionId?: string }) => {
      const attachment = await uploads.store.finalize(
        args.upload_id,
        ownerOf(extra),
        file => client.createFileAttachment({
          uploaded_to: args.uploaded_to,
          name: args.name ?? file.fileName,
          file
        }),
        // A 4xx (429 included) is BookStack refusing the request: nothing was created.
        // No response, or a 5xx, may have created the attachment.
        error => {
          const status = (error as { status?: unknown })?.status;
          return typeof status === "number" && status >= 400 && status < 500;
        }
      );
      return { content: [{ type: "text", text: JSON.stringify(attachment) }] };
    }) as any
  );
}

async function startStdio(config: AppConfig): Promise<void> {
  if (!config.read) throw new PublicError("Account mapping requires HTTP.");
  const server = buildServer(config.read);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("BookStack MCP server running on stdio");
}

async function startHttp(config: AppConfig): Promise<void> {
  const requestCredentialsEnabled = process.env.BOOKSTACK_ALLOW_REQUEST_CREDENTIALS?.toLowerCase() === "true";
  const port = parseInt(process.env.MCP_HTTP_PORT ?? "8080", 10);
  const host = process.env.MCP_HTTP_HOST ?? "127.0.0.1";
  const mcpPath = process.env.MCP_HTTP_PATH ?? "/mcp";

  // DNS rebinding protection: validate the Host header against an allowlist.
  // Loopback binds default to localhost-only; other binds require an explicit
  // MCP_HTTP_ALLOWED_HOSTS allowlist (comma-separated hostnames, no port).
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const allowedHostsEnv = process.env.MCP_HTTP_ALLOWED_HOSTS;
  const allowedHosts: string[] | null = allowedHostsEnv
    ? allowedHostsEnv.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)
    : isLoopback
      ? ["localhost", "127.0.0.1", "[::1]"]
      : null;

  const validateHost = (req: IncomingMessage): string | null => {
    if (!allowedHosts) return null; // user opted out by binding non-loopback without allowlist
    const hostHeader = (req.headers.host ?? "").toLowerCase();
    if (!hostHeader) return "Missing Host header";
    const hostname = hostHeader.startsWith("[")
      ? hostHeader.slice(0, hostHeader.indexOf("]") + 1)
      : hostHeader.split(":")[0];
    return allowedHosts.includes(hostname) ? null : `Host '${hostname}' not allowed`;
  };

  const idleTtlRaw = process.env.BOOKSTACK_SESSION_IDLE_TTL_MS;
  const idleTtlParsed = idleTtlRaw ? parseInt(idleTtlRaw, 10) : NaN;
  const idleTtlMs = Number.isFinite(idleTtlParsed) && idleTtlParsed > 0 ? idleTtlParsed : undefined;

  const maxSessionsRaw = process.env.BOOKSTACK_MAX_SESSIONS;
  const maxSessionsParsed = maxSessionsRaw ? parseInt(maxSessionsRaw, 10) : NaN;
  const maxSessions = Number.isFinite(maxSessionsParsed) && maxSessionsParsed > 0 ? maxSessionsParsed : undefined;

  const sessions = new SessionRegistry({ idleTtlMs, maxSessions });

  const maxBodyRaw = process.env.MCP_HTTP_MAX_BODY_BYTES;
  const maxBodyBytes = maxBodyRaw === undefined ? 10 * 1024 * 1024 : Number(maxBodyRaw);
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new PublicError('MCP_HTTP_MAX_BODY_BYTES must be a positive integer');
  }

  const uploads = await loadUploads(config);

  const readJsonBody = async (req: IncomingMessage): Promise<unknown> => {
    const raw = await readRequestBody(req, { maxBytes: maxBodyBytes });
    if (!raw) return undefined;
    try { return JSON.parse(raw); }
    catch { throw new HttpBodyError(400, 'Invalid JSON'); }
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };

  // A session id is bearer-equivalent: anyone holding it can drive the session. Log only
  // a prefix — enough to correlate a session's life across lines, not enough to replay.
  const shortSid = (sid: string): string => `${sid.slice(0, 8)}...`;

  const httpServer = createHttpServer(async (req, res) => {
    try {
      const hostError = validateHost(req);
      if (hostError) {
        sendJson(res, 421, { error: "Misdirected Request", message: hostError });
        return;
      }

      // OAuth proxy surface (discovery metadata, DCR, authorize/callback/token).
      if (config.oauth && (await handleOAuthRoutes(req, res, config.oauth))) {
        return;
      }

      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = url.pathname;

      // File uploads: the slot id in the path is the only credential, because Claude's
      // code sandbox sends the file without the MCP session's headers. Attaching the
      // file is a separate tool call, checked against the slot's owner.
      if (uploads && pathname.startsWith(`${uploads.path}/`)) {
        await handleUpload(req, res, uploads.context.store, pathname.slice(uploads.path.length + 1));
        return;
      }

      // Streamable HTTP endpoint (recommended)
      if (pathname === mcpPath) {
        // Enforce the bearer and resolve the caller's authorization when OAuth is enabled.
        const sessionId = req.headers["mcp-session-id"] as string | undefined;
        let auth: SessionAuthBinding | null = null;
        let profile: ReturnType<typeof resolveTeam | typeof resolveUser>;
        if (config.oauth) {
          const result = await validateBearer(req, config.oauth);
          if (!result.ok || !result.sub) {
            sendUnauthorized(res, config.oauth);
            return;
          }
          if (config.users || config.teams) {
            profile = config.users
              ? resolveUser(config.users, result)
              : resolveTeam(config.teams!, result.roles, result.service);
            if (!profile) {
              // Evict a previously mapped session only for its authenticated owner.
              if (sessionId) sessions.revokeIfOwner(sessionId, result.sub);
              const error = config.users ? "No personal account assigned" : "No unique team assignment";
              sendJson(res, 403, { error });
              return;
            }
            if ("x-bookstack-token-id" in req.headers || "x-bookstack-token-secret" in req.headers) {
              sendJson(res, 403, { error: "Credential overrides are disabled for account mapping" });
              return;
            }
            auth = {
              sub: result.sub,
              isWriter: profile.enableWrite,
              ...('principal' in profile ? { principal: profile.principal } : { team: profile.team }),
            };
          } else {
            auth = { sub: result.sub, isWriter: !!result.isWriter };
          }
        }

        let requestCredentials: ReturnType<typeof parseRequestCredentials>;
        try {
          requestCredentials = parseRequestCredentials(req.headers, requestCredentialsEnabled);
        } catch (error) {
          sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32602, message: (error as Error).message }, id: null });
          return;
        }
        let transport: StreamableHTTPServerTransport | undefined;
        let parsedBody: unknown;

        if (req.method === "POST") {
          parsedBody = await readJsonBody(req);
        }

        if (sessionId && sessions.has(sessionId)) {
          const authorization = config.oauth ? sessions.validateAuth(sessionId, auth) : 'ok';
          if (authorization !== 'ok') {
            const changed = authorization === 'permissions_changed';
            sendJson(res, changed ? 404 : 403, {
              jsonrpc: "2.0",
              error: { code: changed ? -32001 : -32003, message: changed
                ? "Session permissions changed; reinitialize the session"
                : "Forbidden: token does not match session" },
              id: null
            });
            return;
          }
          transport = sessions.get(sessionId);
        } else if (sessionId) {
          // The session was terminated (idle sweep, or a restart — sessions are held in
          // process memory only). MCP's Streamable HTTP spec, Session Management §3:
          // the server "MUST respond to requests containing that session ID with HTTP
          // 404 Not Found", and §4 makes 404 the one signal that tells a client to
          // re-initialize. Answering 400 here leaves the client no defined recovery, so
          // the connector stays down until a human reconnects it.
          console.error(
            `[mcp] ${req.method} session ${shortSid(sessionId)} not found -> 404 (client should re-initialize); live=${sessions.size()}`
          );
          sendJson(res, 404, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "Session not found" },
            id: null
          });
          return;
        } else if (req.method === "POST" && isInitializeRequest(parsedBody)) {
          if (sessions.atCapacity()) {
            sendJson(res, 503, {
              jsonrpc: "2.0",
              error: { code: -32000, message: "Server busy: maximum concurrent sessions reached" },
              id: null
            });
            return;
          }

          const sessionConfig = profile
            ? { ...config.common, tokenId: profile.tokenId, tokenSecret: profile.tokenSecret,
                enableWrite: profile.enableWrite, privateSlugCache: true }
            : (auth?.isWriter && config.write) || config.read;
          if (!sessionConfig) throw new PublicError("No session credential configured.");

          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid) => {
              sessions.register(sid, transport!, config.oauth && auth ? auth : undefined);
              console.error(`[mcp] session ${shortSid(sid)} initialized; live=${sessions.size()}`);
            }
          });
          transport.onclose = () => {
            const sid = transport!.sessionId;
            if (sid) {
              sessions.delete(sid);
              console.error(`[mcp] session ${shortSid(sid)} closed; live=${sessions.size()}`);
            }
          };
          const server = buildServer(sessionConfig, uploads?.context);
          await server.connect(transport);
        } else {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: No valid session ID provided" },
            id: null
          });
          return;
        }

        await withRequestCredentials(requestCredentials, () => transport.handleRequest(req, res, parsedBody));
        return;
      }

      // Health check
      if (pathname === "/health" || pathname === "/") {
        sendJson(res, 200, {
          status: "ok",
          server: "bookstack-mcp",
          transport: "http",
          sessions: sessions.size(),
          memoryRssBytes: process.memoryUsage().rss
        });
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    } catch (err) {
      if (err instanceof HttpBodyError) {
        if (req.aborted || res.headersSent) return;
        res.setHeader('Connection', 'close');
        sendJson(res, err.status, {
          jsonrpc: '2.0', id: null,
          error: { code: err.status === 400 ? -32700 : -32600, message: err.message }
        });
        return;
      }
      logSafeError("HTTP handler error", err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null
        });
      }
    }
  });

  httpServer.listen(port, host, () => {
    console.error(`BookStack MCP server listening on http://${host}:${port}`);
    console.error(`  Streamable HTTP: ${mcpPath}`);
    console.error(
      allowedHosts
        ? `  Allowed Host headers: ${allowedHosts.join(", ")}`
        : `  Host header validation: DISABLED (set MCP_HTTP_ALLOWED_HOSTS to enable)`
    );
    console.error(
      `  Session limits: idle TTL ${Math.round(sessions.idleTtlMs / 60000)}m, max concurrent ${sessions.maxSessions}`
    );
    if (uploads) {
      const { maxBytes, ttlMs, maxSlots } = uploads.context.store.options;
      console.error(`  File upload slots: ${uploads.context.publicUrl}/ (max ${maxBytes} bytes, ${Math.round(ttlMs / 1000)}s, ${maxSlots} pending)`);
    }
  });

  const shutdown = async () => {
    console.error("Shutting down HTTP server...");
    for (const sid of sessions.sessionIds()) {
      try { await sessions.get(sid)?.close(); } catch {}
      sessions.delete(sid);
    }
    sessions.dispose();
    await uploads?.context.store.dispose();
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function positiveNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new PublicError(`${name} must be a positive number`);
  return value;
}

/** Upload slots are off unless MCP_UPLOAD_BASE_URL names the public origin the
 * sandbox can reach, and only writer sessions get the tools. */
async function loadUploads(config: AppConfig): Promise<{ context: UploadContext; path: string } | undefined> {
  const base = process.env.MCP_UPLOAD_BASE_URL?.trim();
  if (!base) return undefined;
  const profiles = config.users ?? config.teams;
  const mappedCanWrite = profiles && [...profiles.values()].some(p => p.enableWrite);
  if (!config.read?.enableWrite && !config.write && !mappedCanWrite) {
    console.error('MCP_UPLOAD_BASE_URL is set but no session can write; file upload slots stay off.');
    return undefined;
  }
  let origin: URL;
  try { origin = new URL(base); } catch { throw new PublicError('MCP_UPLOAD_BASE_URL must be an absolute http(s) URL'); }
  if (origin.protocol !== 'https:' && origin.protocol !== 'http:') {
    throw new PublicError('MCP_UPLOAD_BASE_URL must be an absolute http(s) URL');
  }
  const path = `/${(process.env.MCP_UPLOAD_PATH ?? '/mcp-upload').replace(/^\/+|\/+$/g, '')}`;
  if (path === '/' || path === `/${(process.env.MCP_HTTP_PATH ?? '/mcp').replace(/^\/+|\/+$/g, '')}`) {
    throw new PublicError('MCP_UPLOAD_PATH must be its own path, not / or the MCP endpoint');
  }
  const ttlMs = positiveNumberEnv('BOOKSTACK_UPLOAD_TTL_SECONDS', 900) * 1000;
  const store = new UploadStore({
    dir: process.env.BOOKSTACK_UPLOAD_DIR || join(tmpdir(), 'bookstack-mcp-uploads'),
    maxBytes: Math.floor(positiveNumberEnv('BOOKSTACK_UPLOAD_MAX_BYTES', 50 * 1024 * 1024)),
    ttlMs,
    maxSlots: Math.floor(positiveNumberEnv('BOOKSTACK_UPLOAD_MAX_SLOTS', 20)),
    uploadTimeoutMs: positiveNumberEnv('BOOKSTACK_UPLOAD_TIMEOUT_SECONDS', 300) * 1000
  });
  await store.init();
  const publicUrl = `${origin.origin}${origin.pathname.replace(/\/+$/, '')}${path}`;
  return { context: { store, publicUrl }, path };
}

async function handleUpload(req: IncomingMessage, res: ServerResponse, store: UploadStore, id: string): Promise<void> {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    if (res.headersSent) return;
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  if (req.method !== "PUT") {
    req.resume();
    reply(405, { error: "Send the file with PUT." }, { Allow: "PUT" });
    return;
  }
  if (/^multipart\//i.test(req.headers["content-type"] ?? "")) {
    req.resume();
    reply(415, { error: "Send the raw file bytes (curl -T), not a multipart form." });
    return;
  }
  try {
    const result = await store.receive(id, req);
    console.error(`[uploads] slot ${shortSlotId(id)} received ${result.size} bytes`);
    reply(201, { upload_id: id, bytes: result.size, sha256: result.sha256 });
  } catch (error) {
    if (!(error instanceof UploadError)) throw error;
    console.error(`[uploads] slot ${shortSlotId(id)} upload refused: HTTP ${error.httpStatus}`);
    // The request body may be unread or half-read; don't reuse the connection.
    reply(error.httpStatus, { error: error.message }, { Connection: "close" });
  }
}

async function main() {
  const baseUrl = getRequiredEnvVar('BOOKSTACK_BASE_URL');
  const transportMode = (process.env.MCP_TRANSPORT ?? 'stdio').toLowerCase();
  const isHttpTransport = transportMode === 'http' || transportMode === 'sse';
  const insecureSkipTlsVerify = process.env.BOOKSTACK_INSECURE_SKIP_TLS_VERIFY?.toLowerCase() === 'true';
  const envEnableWrite = process.env.BOOKSTACK_ENABLE_WRITE?.toLowerCase() === 'true';
  const timeoutRaw = process.env.BOOKSTACK_TIMEOUT_MS;
  const timeoutParsed = timeoutRaw ? parseInt(timeoutRaw, 10) : NaN;
  const timeoutMs = Number.isFinite(timeoutParsed) && timeoutParsed > 0 ? timeoutParsed : undefined;

  const retryTimeoutParsed = Number(process.env.BOOKSTACK_RETRY_TIMEOUT_MS);
  const retryTimeoutMs = Number.isFinite(retryTimeoutParsed) && retryTimeoutParsed > 0
    ? retryTimeoutParsed : undefined;

  const concurrencyRaw = process.env.BOOKSTACK_MAX_CONCURRENCY;
  const concurrencyParsed = concurrencyRaw ? parseInt(concurrencyRaw, 10) : NaN;
  const maxConcurrency = Number.isFinite(concurrencyParsed) && concurrencyParsed > 0
    ? concurrencyParsed
    : undefined;

  const oauth = loadOAuthConfig(process.env);
  const users = loadUserMap(process.env, isHttpTransport, oauth?.tenantId);
  const teams = loadTeamMap(process.env, isHttpTransport, !!oauth);
  // Initialize the OAuth broker-state store (Redis when REDIS_URL is set) before
  // the server handles any request, so DCR clients / pending flows / codes persist.
  if (oauth) {
    await initOAuthStore(process.env, oauth.serverUrl);
  }

  const common = {
    baseUrl,
    insecureSkipTlsVerify,
    timeoutMs,
    retryTimeoutMs,
    allowLocalImageFiles: !isHttpTransport || process.env.BOOKSTACK_ALLOW_LOCAL_IMAGE_FILES?.toLowerCase() === 'true',
    imageAllowedHosts: isHttpTransport
      ? (process.env.BOOKSTACK_IMAGE_ALLOWED_HOSTS ?? '').split(',').map(host => host.trim().toLowerCase()).filter(Boolean)
      : undefined,
    maxConcurrency
  };

  // In mapped mode there is deliberately no shared credential to fall back to.
  const read = (teams || users) ? null : {
    ...common,
    tokenId: getRequiredEnvVar('BOOKSTACK_TOKEN_ID'),
    tokenSecret: getRequiredEnvVar('BOOKSTACK_TOKEN_SECRET'),
    enableWrite: oauth ? false : envEnableWrite,
  };
  // The write credential is optional and only used by the OAuth proxy for sessions whose
  // token carries the configured app role.
  const writeTokenId = process.env.BOOKSTACK_WRITE_TOKEN_ID;
  const writeTokenSecret = process.env.BOOKSTACK_WRITE_TOKEN_SECRET;
  const write: BookStackConfig | null = (read && writeTokenId && writeTokenSecret)
    ? { ...read, tokenId: writeTokenId, tokenSecret: writeTokenSecret, enableWrite: true }
    : null;

  const config: AppConfig = { common, teams, users, read, write, oauth };

  console.error('Initializing BookStack MCP Server...');
  console.error(`BookStack origin: ${safeUrlOrigin(baseUrl)}`);
  if (oauth) {
    console.error(`Auth: Entra OAuth proxy ENABLED (tenant ${oauth.tenantId})`);
    console.error(`  Public origin: ${safeUrlOrigin(oauth.serverUrl)}`);
    if (users) console.error(`  Personal mapping enabled (${users.size} accounts), write role: ${oauth.writeRole}`);
    else if (teams) console.error(`  Team mapping enabled (${teams.size} profiles)`);
    else console.error(`  Write role: ${oauth.writeRole}`);
    if (!teams && !users && !write) {
      console.error('  WARNING: no BOOKSTACK_WRITE_TOKEN_ID/SECRET set — all sessions are read-only regardless of role.');
    }
  } else {
    console.error(`Auth: none (token-only mode); Write operations: ${read.enableWrite ? 'ENABLED' : 'DISABLED'}`);
  }
  if (insecureSkipTlsVerify) {
    console.error('WARNING: TLS certificate verification is DISABLED (BOOKSTACK_INSECURE_SKIP_TLS_VERIFY=true). Connections to BookStack are vulnerable to MITM attacks. Use only with trusted self-signed certs on a trusted network.');
  }

  if (isHttpTransport) {
    await startHttp(config);
  } else {
    await startStdio(config);
  }
}

main().catch((err) => {
  logSafeError('Server startup failed', err);
  process.exit(1);
});
