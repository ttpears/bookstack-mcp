import axios, { AxiosInstance, AxiosAdapter } from 'axios';
import https from 'https';
import { Semaphore } from './util/semaphore.js';
import { countWords, stripHtml } from './util/word-count.js';
import { BookStackRateLimitError, rateLimitedAdapter } from './util/rate-limit.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { MAX_IMAGE_BYTES, readImageSource } from './image-source.js';
import { PublicError, logSafeError, safeError } from './util/safe-errors.js';

// BookStack resolves {created_by:X}/{updated_by:X}/{owned_by:X} by user SLUG, with 'me'
// as a shortcut for the token's own user, and silently SKIPS the filter when X matches no
// user's slug — the query falls back to unfiltered results, which is a confusing footgun
// (SearchRunner::filterCreatedBy et al. look users up by slug only). A numeric user ID is
// the classic way to hit it, so reject that form up front and point the caller at
// find_users for the slug.
function validateUserIdFilters(query: string): void {
  const re = /\{(!?)(created_by|updated_by|owned_by):([^}\s]+)\}/g;
  for (const match of query.matchAll(re)) {
    const [, neg, field, value] = match;
    if (/^\d+$/.test(value)) {
      throw new PublicError(
        `Search filter {${neg}${field}:${value}} takes a user slug or 'me', not a numeric user ID — ` +
        `BookStack resolves these filters by slug and silently returns unfiltered results for ` +
        `unmatched values. Use the find_users tool to look up a user's slug by name or email.`
      );
    }
  }
}

// Writes to one page through this process run one at a time: replace_in_page,
// update_page and delete_page share this lock, so a replacement cannot read a page,
// let another write from this server land, and then save over it. Other BookStack
// clients are not covered; see BookStackClient.replaceInPage.
const REPLACE_429_ATTEMPTS = 3;

/** A replace_in_page save got HTTP 429, so BookStack did not apply it. */
class SaveRateLimited extends Error {
  constructor(readonly retryAfterMs: number) {
    super('BookStack rate limited the save');
  }
}
const pageEditLocks = new Map<string, Promise<unknown>>();

async function withPageEditLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = pageEditLocks.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.then(() => undefined, () => undefined);
  pageEditLocks.set(key, settled);
  try {
    return await run;
  } finally {
    if (pageEditLocks.get(key) === settled) pageEditLocks.delete(key);
  }
}

/** The stored source an edit must be applied to, and the update field it saves through. */
function readEditableSource(page: any): { field: 'markdown' | 'html'; content: string } {
  // Stored Markdown is the source whenever it is present: BookStack clears it on any
  // HTML save, so non-empty markdown means the last save was Markdown. The editor
  // column alone is not enough. A page created through the API with markdown by an
  // account without the "change editor" permission keeps editor "wysiwyg" while
  // its source is Markdown, and saving html there would discard that source.
  const isMarkdown = page?.editor === 'markdown' || (typeof page?.markdown === 'string' && page.markdown !== '');
  if (isMarkdown) {
    return { field: 'markdown', content: typeof page.markdown === 'string' ? page.markdown : '' };
  }
  if (typeof page?.raw_html !== 'string') {
    // Rendered html has includes resolved and content filtering applied; saving it
    // back would bake those into the page.
    throw new PublicError('BookStack did not return the stored page HTML (raw_html), so the page cannot be edited safely in place. Use update_page instead.');
  }
  return { field: 'html', content: page.raw_html };
}

const DEFAULT_CONTENT_LIMIT = 50000;

/** Character-range slicing so very large page content can be paginated. */
function sliceContent(content: string, options?: { offset?: number; limit?: number }) {
  const offset = Math.max(0, options?.offset ?? 0);
  const limit = Math.max(1, options?.limit ?? DEFAULT_CONTENT_LIMIT);
  const slice = content.substring(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const truncated = nextOffset < content.length;
  return {
    content_total_chars: content.length,
    content_offset: offset,
    content_returned_chars: slice.length,
    content_truncated: truncated,
    content_next_offset: truncated ? nextOffset : null,
    content: slice
  };
}

const MAX_EDITS = 50;

export interface PageEdit {
  old_text: string;
  new_text: string;
}

/** One edit as old_text/new_text, or a list as edits; never both. */
function normalizeEdits(data: { old_text?: string; new_text?: string; edits?: PageEdit[] }): PageEdit[] {
  if (data.edits !== undefined) {
    if (data.old_text !== undefined || data.new_text !== undefined) {
      throw new PublicError('Pass either old_text and new_text, or edits, not both.');
    }
    if (!Array.isArray(data.edits) || data.edits.length === 0 || data.edits.length > MAX_EDITS) {
      throw new PublicError(`edits must list 1 to ${MAX_EDITS} edits.`);
    }
    data.edits.forEach((edit, i) => validateEdit(edit, `edits[${i}].`));
    return data.edits;
  }
  const edit = { old_text: data.old_text as string, new_text: data.new_text as string };
  validateEdit(edit, '');
  return [edit];
}

function validateEdit(edit: PageEdit, prefix: string): void {
  if (typeof edit?.old_text !== 'string' || edit.old_text.length === 0) {
    throw new PublicError(`${prefix}old_text must not be empty.`);
  }
  if (typeof edit.new_text !== 'string') {
    throw new PublicError(`${prefix}new_text must be a string (use an empty string to delete old_text).`);
  }
}

/** Positions of every edit in the original source; refuses missing, repeated or overlapping matches. */
function locateEdits(source: string, edits: PageEdit[]): Array<PageEdit & { index: number; n: number }> {
  const located = edits.map((edit, i) => {
    try {
      return { ...edit, index: findSingleOccurrence(source, edit.old_text), n: i + 1 };
    } catch (error) {
      if (edits.length > 1 && error instanceof PublicError) {
        throw new PublicError(`Edit ${i + 1} of ${edits.length}: ${error.message}`);
      }
      throw error;
    }
  });
  const ordered = [...located].sort((a, b) => a.index - b.index);
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i - 1];
    if (before.index + before.old_text.length > ordered[i].index) {
      const [first, second] = [before.n, ordered[i].n].sort((a, b) => a - b);
      throw new PublicError(`Edits ${first} and ${second} overlap in the page source. Nothing was saved; combine them into one edit.`);
    }
  }
  return located;
}

/** Index of the only occurrence of needle, counting overlapping matches. */
function findSingleOccurrence(haystack: string, needle: string): number {
  const first = haystack.indexOf(needle);
  if (first === -1) {
    let hint = '';
    if (haystack.includes('\r\n') && needle.includes('\n') && !needle.includes('\r\n')) {
      hint = ' The stored source uses CRLF line endings; old_text must match them exactly.';
    }
    throw new PublicError(`old_text was not found in the page source. Nothing was saved. Matching is exact and case-sensitive against the stored source (get_page format "markdown" for Markdown pages, "raw" for HTML pages).${hint}`);
  }
  let count = 1;
  for (let at = haystack.indexOf(needle, first + 1); at !== -1; at = haystack.indexOf(needle, at + 1)) count++;
  if (count > 1) {
    throw new PublicError(`old_text matches ${count} times in the page source. Nothing was saved. Include more surrounding text so it matches exactly once.`);
  }
  return first;
}

export interface BookStackConfig {
  baseUrl: string;
  tokenId: string;
  tokenSecret: string;
  enableWrite?: boolean;
  insecureSkipTlsVerify?: boolean;
  /** Per-request HTTP timeout in ms. Bounds a slow/hung BookStack response so a
   *  call fails cleanly instead of hanging until the MCP client gives up. */
  timeoutMs?: number;
  /** Total budget per API request, including queueing and 429 retries. Default 60s. */
  retryTimeoutMs?: number;
  /** Isolate permission-dependent slug lookups for request-supplied identities. */
  privateSlugCache?: boolean;
  allowLocalImageFiles?: boolean;
  imageAllowedHosts?: string[];
  /** Max concurrent in-flight HTTP requests to BookStack, process-wide per base
   *  URL. Bounds concurrent requests to smooth out parallel bursts (the pattern
   *  that triggers 429 storms). This complements, does not replace, the 429
   *  backoff/retry; it does not itself cap the request rate. Default 4. */
  maxConcurrency?: number;
}

const DEFAULT_TIMEOUT_MS = 30000;

export interface Book {
  id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export interface Page {
  id: number;
  book_id: number;
  chapter_id?: number;
  name: string;
  slug: string;
  html: string;
  /** Stored editor HTML, before BookStack's render step (includes, content filtering). */
  raw_html?: string;
  markdown: string;
  text: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export type PageContentFormat = 'markdown' | 'html' | 'text' | 'raw';
export type RevisionContentFormat = 'raw' | 'html' | 'markdown';

export interface Chapter {
  id: number;
  book_id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
}

export interface Shelf {
  id: number;
  name: string;
  slug: string;
  description: string;
  created_at: string;
  updated_at: string;
  owned_by: number;
  books: Book[];
  tags: Tag[];
}

export interface Tag {
  name: string;
  value: string;
}

export interface Attachment {
  id: number;
  name: string;
  extension: string;
  uploaded_to: number;
  external: boolean;
  order: number;
  created_at: string;
  updated_at: string;
  created_by: number;
  updated_by: number;
  links?: {
    html: string;
    markdown: string;
  };
}

export interface User {
  id: number;
  name: string;
  slug: string;
  email?: string;
  external_auth_id?: string;
  created_at?: string;
  updated_at?: string;
  last_activity_at?: string;
  profile_url?: string;
  edit_url?: string;
  avatar_url?: string;
}

export interface SearchResult {
  type: string;
  id: number;
  name: string;
  slug: string;
  book_id?: number;
  chapter_id?: number;
  created_at?: string;
  updated_at?: string;
  preview_content?: {
    name: string;
    content: string;
  };
}

export interface ListResponse<T> {
  data: T[];
  total: number;
}

// How long a completed bulk warm stays fresh before the next lookup re-sweeps
// `/books` (books get created/renamed). Gaps within the window are handled by
// the lazy per-id fetch in getBookSlug.
const SLUG_CACHE_TTL_MS = 10 * 60 * 1000;

interface SlugCacheEntry {
  cache: Map<number, string>;
  // In-flight single-book lookups, keyed by id, so concurrent callers for the
  // same book share one request instead of stampeding BookStack.
  inflight: Map<number, Promise<string>>;
  // The in-progress bulk warm (present only while one is running), so concurrent
  // callers await one warm instead of each sweeping /books.
  warm?: Promise<void>;
  // When the last warm completed (ms); undefined until the first warm finishes.
  warmedAt?: number;
}

// Process-wide slug caches keyed by BookStack base URL. The book-id -> slug
// mapping is identical for every caller of the same BookStack instance
// regardless of which API token is used, so sharing it across the per-session
// BookStackClient instances (index.ts builds one per MCP session) turns a
// per-session bulk warm into one warm per process per TTL — far fewer /books
// calls against the single, rate-limited (180/min) shared service token.
const slugCaches: Map<string, SlugCacheEntry> = new Map();

function getSlugCacheEntry(baseUrl: string): SlugCacheEntry {
  let entry = slugCaches.get(baseUrl);
  if (!entry) {
    entry = { cache: new Map(), inflight: new Map() };
    slugCaches.set(baseUrl, entry);
  }
  return entry;
}

const DEFAULT_MAX_CONCURRENCY = 4;

// Process-wide concurrency limiters, one per BookStack base URL — shared across
// all sessions/clients so they cannot collectively exceed the per-token rate
// limit. Mirrors the slugCaches sharing model.
const concurrencyLimiters: Map<string, Semaphore> = new Map();

function getConcurrencyLimiter(baseUrl: string, max: number): Semaphore {
  let limiter = concurrencyLimiters.get(baseUrl);
  if (!limiter) {
    limiter = new Semaphore(max);
    concurrencyLimiters.set(baseUrl, limiter);
  }
  return limiter;
}

export class BookStackClient {
  private client: AxiosInstance;
  private enableWrite: boolean;
  private baseUrl: string;
  private slugCache: SlugCacheEntry;
  private imageSourcePolicy: Pick<BookStackConfig, 'allowLocalImageFiles' | 'imageAllowedHosts'>;

  constructor(config: BookStackConfig) {
    this.enableWrite = config.enableWrite || false;
    this.baseUrl = config.baseUrl;
    this.imageSourcePolicy = config;
    this.slugCache = config.privateSlugCache
      ? { cache: new Map(), inflight: new Map() }
      : getSlugCacheEntry(config.baseUrl);
    const limiter = getConcurrencyLimiter(
      config.baseUrl,
      config.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY
    );
    const baseAdapter: AxiosAdapter = axios.getAdapter(axios.defaults.adapter);

    this.client = axios.create({
      baseURL: `${config.baseUrl}/api`,
      timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      headers: {
        'Authorization': `Token ${config.tokenId}:${config.tokenSecret}`,
        'Content-Type': 'application/json'
      },
      httpsAgent: config.insecureSkipTlsVerify
        ? new https.Agent({ rejectUnauthorized: false })
        : undefined,
      adapter: rateLimitedAdapter(baseAdapter, limiter, config.retryTimeoutMs ?? 60000),
    });
    // Do not let SDK error conversion or callers expose Axios config/bodies.
    this.client.interceptors.response.use(undefined, error => {
      throw safeError(error, 'BookStack request failed');
    });
  }

  private applyFilters(params: Record<string, any>, filter?: Record<string, any>): void {
    if (!filter) return;
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined || value === null) continue;
      params[`filter[${key}]`] = value;
    }
  }

  /**
   * Populate the process-wide book-slug cache from a single bulk `/books`
   * listing. Enhancing a result set resolves a slug per item; without a warm
   * cache a search whose results span (or even share) many books fires a
   * concurrent `GET /books/{id}` per item — a cache stampede that BookStack
   * rate-limits (429), and the retrying requests pile up in memory until the
   * process OOMs. The warm is shared across all client instances for this base
   * URL (see slugCaches) and re-runs at most once per SLUG_CACHE_TTL_MS, so
   * many MCP sessions cost one sweep, not one each. Concurrent callers await the
   * single in-flight warm. Failure is non-fatal: getBookSlug lazily fills gaps.
   */
  private async warmBookSlugCache(): Promise<void> {
    const entry = this.slugCache;

    // A completed warm is still fresh → nothing to do (lazy fetch covers gaps).
    if (entry.warmedAt !== undefined && Date.now() - entry.warmedAt < SLUG_CACHE_TTL_MS) {
      return;
    }
    // A warm is already running → join it instead of starting another sweep.
    if (entry.warm) return entry.warm;

    entry.warm = (async () => {
      const pageSize = 500;
      const maxPages = 20; // safety cap (10k books) — huge wikis fall back to lazy fills
      try {
        for (let page = 0; page < maxPages; page++) {
          const response = await this.client.get('/books', {
            params: { count: pageSize, offset: page * pageSize }
          });
          const books: Book[] = response.data?.data ?? [];
          for (const book of books) {
            if (book?.id != null) entry.cache.set(book.id, book.slug || String(book.id));
          }
          if (books.length < pageSize) break;
        }
      } catch {
        // Non-fatal: leave the cache partially warm; getBookSlug lazily fills gaps.
      } finally {
        // Stamp on completion (success or caught failure) so a broken BookStack
        // can't trigger a warm-storm; clear the in-flight promise so the next
        // lookup after the TTL can re-sweep.
        entry.warmedAt = Date.now();
        entry.warm = undefined;
      }
    })();
    return entry.warm;
  }

  private async getBookSlug(bookId: number): Promise<string> {
    // A single bulk warm turns the per-result N+1 into +1; after it, every book
    // that existed at warm time is a cache hit — shared across all sessions.
    await this.warmBookSlugCache();

    const entry = this.slugCache;
    const cached = entry.cache.get(bookId);
    if (cached !== undefined) return cached;

    // Gap (book created after warm, or beyond the warm cap): lazily fetch it, but
    // share one in-flight request across concurrent callers so a batch of results
    // referencing the same new book can't stampede.
    const inflight = entry.inflight.get(bookId);
    if (inflight) return inflight;

    const request = (async () => {
      try {
        const response = await this.client.get(`/books/${bookId}`);
        const slug = response.data.slug || String(bookId);
        entry.cache.set(bookId, slug);
        return slug;
      } catch (error) {
        // Fallback to ID if book fetch fails
        return String(bookId);
      } finally {
        entry.inflight.delete(bookId);
      }
    })();
    entry.inflight.set(bookId, request);
    return request;
  }

  // URL generation utilities
  private generateBookUrl(book: Book): string {
    return `${this.baseUrl}/books/${book.slug || book.id}`;
  }

  private async generatePageUrl(page: Page): Promise<string> {
    const bookSlug = await this.getBookSlug(page.book_id);
    return `${this.baseUrl}/books/${bookSlug}/page/${page.slug || page.id}`;
  }

  private async generateChapterUrl(chapter: Chapter): Promise<string> {
    const bookSlug = await this.getBookSlug(chapter.book_id);
    return `${this.baseUrl}/books/${bookSlug}/chapter/${chapter.slug || chapter.id}`;
  }

  private generateShelfUrl(shelf: Shelf): string {
    return `${this.baseUrl}/shelves/${shelf.slug || shelf.id}`;
  }

  private generateSearchUrl(query: string): string {
    const encodedQuery = encodeURIComponent(query);
    return `${this.baseUrl}/search?term=${encodedQuery}`;
  }

  // Enhanced response helpers. Each one adds only `url` on top of the raw
  // BookStack record — narrated/duplicate fields (direct_link, *_friendly,
  // content_info, summary, location, etc.) were removed to shrink the MCP
  // payload; the LLM can derive them from the raw fields when needed.
  private enhanceBookResponse(book: Book): any {
    return {
      ...book,
      url: this.generateBookUrl(book)
    };
  }

  private async enhancePageResponse(page: Page, options?: {
    format?: PageContentFormat;
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const url = await this.generatePageUrl(page);

    // Pick a single content format to return to avoid 3x duplication (html + markdown + text).
    // 'raw' is the stored editor HTML; unlike 'html' it has not been through BookStack's
    // render step, so it is the safe base for HTML written back with update_page.
    // Markdown-authored pages should be edited through 'markdown' instead.
    const format = options?.format ?? 'markdown';
    const fullContent: string =
      (format === 'html' ? page.html
        : format === 'raw' ? page.raw_html
        : format === 'text' ? page.text
        : page.markdown) || '';

    // Strip duplicate large fields from the base page object. raw_html is the
    // unprocessed editor source BookStack returns alongside html/markdown/text;
    // leaving it in would bypass the limit/offset pagination and can blow past
    // MCP token caps for large pages.
    const { html: _h, markdown: _m, text: _t, raw_html: _r, ...pageMeta } = page as any;

    return {
      ...pageMeta,
      url,
      word_count: countWords(page),
      content_format: format,
      ...sliceContent(fullContent, options)
    };
  }

  /**
   * What create_page and update_page return with include_content: false: enough to confirm the
   * save and find the page, without echoing its content. On large pages the echo
   * cost as much as reading the page again, on every write.
   */
  private async pageWriteReceipt(page: any): Promise<any> {
    return {
      id: page.id,
      name: page.name,
      slug: page.slug,
      book_id: page.book_id,
      chapter_id: page.chapter_id,
      priority: page.priority,
      draft: page.draft,
      editor: page.editor,
      revision_count: page.revision_count,
      updated_at: page.updated_at,
      tags: page.tags,
      word_count: countWords(page),
      url: await this.generatePageUrl(page),
    };
  }

  private async enhanceChapterResponse(chapter: Chapter): Promise<any> {
    const url = await this.generateChapterUrl(chapter);
    return { ...chapter, url };
  }

  private enhanceShelfResponse(shelf: Shelf): any {
    return {
      ...shelf,
      url: this.generateShelfUrl(shelf),
      books: shelf.books?.map(book => this.enhanceBookResponse(book))
    };
  }

  private async enhanceSearchResults(results: SearchResult[], originalQuery: string): Promise<any> {
    const enhancedResults = await Promise.all(
      results.map(async (result) => {
        const url = await this.generateContentUrl(result);
        const preview = result.preview_content?.content;
        const out: any = { ...result, url };
        if (preview) {
          out.content_preview = preview.length > 150 ? `${preview.substring(0, 150)}...` : preview;
        }
        return out;
      })
    );

    return {
      search_query: originalQuery,
      search_url: this.generateSearchUrl(originalQuery),
      total: results.length,
      results: enhancedResults
    };
  }

  private async generateContentUrl(result: SearchResult): Promise<string> {
    switch (result.type) {
      case 'page':
        if (result.book_id) {
          const bookSlug = await this.getBookSlug(result.book_id);
          return `${this.baseUrl}/books/${bookSlug}/page/${result.slug || result.id}`;
        }
        return `${this.baseUrl}/link/${result.id}`;
      case 'chapter':
        if (result.book_id) {
          const bookSlug = await this.getBookSlug(result.book_id);
          return `${this.baseUrl}/books/${bookSlug}/chapter/${result.slug || result.id}`;
        }
        return `${this.baseUrl}/link/${result.id}`;
      case 'book':
        return `${this.baseUrl}/books/${result.slug || result.id}`;
      case 'bookshelf':
      case 'shelf':
        return `${this.baseUrl}/shelves/${result.slug || result.id}`;
      default:
        return `${this.baseUrl}/link/${result.id}`;
    }
  }

  async searchContent(query: string, options?: {
    type?: 'book' | 'page' | 'chapter' | 'bookshelf';
    count?: number;
    offset?: number;
  }): Promise<any> {
    validateUserIdFilters(query);
    let searchQuery = query;

    // Use advanced search syntax for type filtering
    if (options?.type) {
      searchQuery = `{type:${options.type}} ${query}`.trim();
    }

    const params: any = { query: searchQuery };
    if (options?.count) params.count = Math.min(options.count, 500); // BookStack max
    if (options?.offset) params.offset = options.offset;

    const response = await this.client.get('/search', { params });
    const results = response.data.data || response.data;

    return await this.enhanceSearchResults(results, query);
  }

  async searchPages(query: string, options?: {
    bookId?: number;
    count?: number;
    offset?: number;
  }): Promise<any> {
    validateUserIdFilters(query);
    const searchQuery = `{type:page} ${query}`.trim();
    const bookId = options?.bookId;
    const wanted = options?.count ? Math.min(options.count, 500) : undefined;

    // BookStack search has NO book-scoping filter token — `{book_id:X}` is
    // silently ignored (it returned the whole wiki), so scoping was a no-op that
    // leaked other books' pages. Instead over-fetch and filter client-side on
    // book_id. Best-effort: matches ranked beyond the 500-result ceiling can be
    // missed, but every returned result genuinely belongs to the requested book.
    const params: any = { query: searchQuery };
    params.count = bookId ? 500 : wanted;
    if (params.count === undefined) delete params.count;
    if (options?.offset) params.offset = options.offset;

    const response = await this.client.get('/search', { params });
    let results: SearchResult[] = response.data.data || response.data;

    if (bookId) {
      results = results.filter((r) => r.book_id === bookId);
      if (wanted) results = results.slice(0, wanted);
    }

    return await this.enhanceSearchResults(results, query);
  }

  async getBooks(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Book>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/books', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((book: Book) => this.enhanceBookResponse(book))
    };
  }

  async getBook(id: number): Promise<any> {
    const response = await this.client.get(`/books/${id}`);
    return this.enhanceBookResponse(response.data);
  }

  async getPages(options?: {
    bookId?: number;
    chapterId?: number;
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Page>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };

    const filter: Record<string, any> = { ...options?.filter };
    if (options?.bookId) filter.book_id = options.bookId;
    if (options?.chapterId) filter.chapter_id = options.chapterId;
    this.applyFilters(params, filter);

    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/pages', { params });
    const data = response.data;

    return {
      ...data,
      data: await Promise.all(data.data.map((page: Page) => this.enhancePageListItem(page)))
    };
  }

  private async enhancePageListItem(page: Page): Promise<any> {
    const url = await this.generatePageUrl(page);

    // List responses from BookStack don't include html/markdown/text/raw_html, but strip
    // defensively and never embed full content here — use get_page for that.
    const { html: _h, markdown: _m, text: _t, raw_html: _r, ...pageMeta } = page as any;

    const out: any = { ...pageMeta, url };
    if (page.text) {
      out.content_preview = page.text.length > 200 ? `${page.text.substring(0, 200)}...` : page.text;
    }
    return out;
  }

  async getPage(id: number, options?: {
    format?: PageContentFormat;
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const response = await this.client.get(`/pages/${id}`);
    const pageData = response.data;

    // BookStack stores either markdown or html depending on the editor used to
    // author the page. If markdown was requested but the page was authored in
    // the WYSIWYG editor, page.markdown comes back empty. Fall back to the
    // server-side HTML→markdown export so the caller still gets usable content.
    const requestedFormat = options?.format ?? 'markdown';
    if (requestedFormat === 'markdown' && !pageData.markdown) {
      try {
        const exportResponse = await this.client.get(`/pages/${id}/export/markdown`);
        if (exportResponse.data) {
          pageData.markdown = exportResponse.data;
        }
      } catch (error) {
        logSafeError(`Markdown export fallback failed for page ${id}`, error);
      }
    }

    // BookStack's page read never includes the plain-text body (Page hides `text`
    // and forJsonDisplay only reveals html and markdown), so format "text" came
    // back empty. Use BookStack's own plain-text export, which starts with the
    // page name; if that fails, strip tags from the rendered HTML.
    if (requestedFormat === 'text' && typeof pageData.text !== 'string') {
      try {
        const exportResponse = await this.client.get(`/pages/${id}/export/plaintext`, { responseType: 'text' });
        if (typeof exportResponse.data === 'string') pageData.text = exportResponse.data;
      } catch (error) {
        logSafeError(`Plain-text export failed for page ${id}`, error);
      }
      if (typeof pageData.text !== 'string') {
        const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
        pageData.text = stripHtml(pageData.html || '')
          .replace(/&(?:amp|lt|gt|quot|#39);/g, entity => entities[entity])
          .replace(/[ \t]+/g, ' ')
          .trim();
      }
    }

    return await this.enhancePageResponse(pageData, options);
  }

  async getChapters(bookId?: number, offset = 0, count = 50): Promise<any> {
    const params: any = { offset, count };
    if (bookId) params['filter[book_id]'] = bookId;

    const response = await this.client.get('/chapters', { params });
    const data = response.data;

    return {
      ...data,
      data: await Promise.all(data.data.map((chapter: Chapter) => this.enhanceChapterResponse(chapter)))
    };
  }

  async getChapter(id: number): Promise<any> {
    const response = await this.client.get(`/chapters/${id}`);
    return await this.enhanceChapterResponse(response.data);
  }

  async listImages(options: { uploaded_to?: number; offset?: number; count?: number; sort?: string } = {}): Promise<any> {
    const params: any = { offset: options.offset ?? 0, count: Math.min(options.count ?? 50, 500) };
    if (options.sort) params.sort = options.sort;
    if (options.uploaded_to !== undefined) params['filter[uploaded_to]'] = options.uploaded_to;
    return (await this.client.get('/image-gallery', { params })).data;
  }

  async createImage(data: { file_path?: string; url?: string; name?: string; uploaded_to: number }): Promise<any> {
    if (!this.enableWrite) throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    if (!Number.isInteger(data.uploaded_to) || data.uploaded_to < 1) throw new PublicError('uploaded_to must be a positive page ID.');
    const source = await readImageSource({ ...data,
      allowLocalFiles: this.imageSourcePolicy.allowLocalImageFiles,
      allowedHosts: this.imageSourcePolicy.imageAllowedHosts
    });
    const form = new FormData();
    form.set('type', 'gallery');
    form.set('uploaded_to', String(data.uploaded_to));
    if (data.name !== undefined) form.set('name', data.name);
    form.set('image', new Blob([new Uint8Array(source.bytes)], { type: source.type }), source.filename);
    try {
      // Removing the JSON default lets Axios set the multipart boundary. Using
      // the existing client preserves token auth, TLS settings and retry limits.
      return (await this.client.post('/image-gallery', form, {
        headers: { 'Content-Type': undefined }, maxBodyLength: MAX_IMAGE_BYTES + 1024 * 1024
      })).data;
    } catch (error) {
      throw safeError(error, 'BookStack image upload failed');
    }
  }

  async deleteImage(id: number): Promise<any> {
    if (!this.enableWrite) throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    await this.client.delete(`/image-gallery/${id}`);
    return { deleted: true, id };
  }

  async createBook(data: {
    name: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/books', data);
    return this.enhanceBookResponse(response.data);
  }

  async createChapter(data: {
    book_id: number;
    name: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/chapters', data);
    return await this.enhanceChapterResponse(response.data);
  }

  async updateBook(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/books/${id}`, data);
    return this.enhanceBookResponse(response.data);
  }

  async updateChapter(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    book_id?: number;
    priority?: number;
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/chapters/${id}`, data);
    return await this.enhanceChapterResponse(response.data);
  }

  async createPage(data: {
    name: string;
    html?: string;
    markdown?: string;
    book_id: number;
    chapter_id?: number;
    changelog?: string;
    tags?: Tag[];
  }, options?: { includeContent?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/pages', data);
    return options?.includeContent !== false
      ? await this.enhancePageResponse(response.data)
      : await this.pageWriteReceipt(response.data);
  }

  async deleteBook(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/books/${id}`);
    return response.data;
  }

  async deleteChapter(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/chapters/${id}`);
    return response.data;
  }

  async deletePage(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await withPageEditLock(`${this.baseUrl}#${id}`, () => this.client.delete(`/pages/${id}`));
    return response.data;
  }

  async updatePage(id: number, data: {
    name?: string;
    html?: string;
    markdown?: string;
    book_id?: number;
    chapter_id?: number;
    priority?: number;
    changelog?: string;
    tags?: Tag[];
  }, options?: { includeContent?: boolean }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await withPageEditLock(`${this.baseUrl}#${id}`, () => this.client.put(`/pages/${id}`, data));
    return options?.includeContent !== false
      ? await this.enhancePageResponse(response.data)
      : await this.pageWriteReceipt(response.data);
  }

  /**
   * Replace exactly one literal occurrence of oldText in a page's stored source.
   *
   * Reads /pages/{id} directly rather than through getPage(), which can substitute
   * an HTML-to-Markdown export and paginates. Markdown pages are edited and saved as
   * markdown; HTML-editor pages as their stored raw_html, never the rendered html.
   * Only the source and an optional changelog are sent, so name, tags, template
   * status and location are untouched.
   *
   * BookStack's API has no conditional update, so the page is read again just
   * before saving and the save is refused if revision_count or updated_at moved.
   * This narrows the window for a concurrent edit to be overwritten; it does not
   * close it. Writes to the same page through this process (replace_in_page,
   * update_page, delete_page) are serialized.
   *
   * The save is never resent as-is. A 429 on it means BookStack did not apply it,
   * so the whole read, check and recompute sequence runs again after the server's
   * Retry-After delay, at most REPLACE_429_ATTEMPTS times; an edit made by another
   * client during the wait is read and kept. Any other failure of the save (a
   * timeout, a 5xx) may or may not have been applied, so it is reported, not retried.
   */
  async replaceInPage(id: number, data: {
    old_text?: string;
    new_text?: string;
    edits?: PageEdit[];
    changelog?: string;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const edits = normalizeEdits(data);
    return await withPageEditLock(`${this.baseUrl}#${id}`, async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.replaceInPageOnce(id, edits, data.changelog, data.edits !== undefined);
        } catch (error) {
          if (!(error instanceof SaveRateLimited)) throw error;
          if (attempt >= REPLACE_429_ATTEMPTS) {
            throw new PublicError(
              `BookStack rate limited the save (HTTP 429) ${attempt} times. Nothing was saved; try again later.`
            );
          }
          console.error(`replace_in_page: save rate limited (429); re-reading the page in ${error.retryAfterMs}ms (attempt ${attempt + 1}/${REPLACE_429_ATTEMPTS})`);
          await sleep(error.retryAfterMs);
        }
      }
    });
  }

  /** One read, check, recompute and save. Throws SaveRateLimited if the save got a 429. */
  private async replaceInPageOnce(id: number, edits: PageEdit[], changelog: string | undefined, batch: boolean): Promise<any> {
    const page = (await this.client.get(`/pages/${id}`)).data;
    const source = readEditableSource(page);
    // Every edit is located in the source as read, before any is applied, so one
    // edit can't create or destroy another's match. All must match exactly once and
    // none may overlap, or nothing is saved.
    const located = locateEdits(source.content, edits);
    const changes = located.filter(edit => edit.old_text !== edit.new_text);
    const base = {
      id: page.id,
      name: page.name,
      format: source.field,
      revision_count: page.revision_count,
      ...(batch ? { edits: changes.length } : {}),
    };
    if (changes.length === 0) {
      return { ...base, replaced: false, updated_at: page.updated_at, url: await this.generatePageUrl(page) };
    }
    // String concatenation, not String.replace: '$&', '$1' and friends in
    // new_text are literal text, not replacement patterns. Applied from the end of
    // the source backwards, so earlier positions stay valid.
    let updated = source.content;
    for (const edit of [...changes].sort((a, b) => b.index - a.index)) {
      updated = updated.slice(0, edit.index) + edit.new_text + updated.slice(edit.index + edit.old_text.length);
    }
    // PHP's empty('0') is true, so BookStack would store "0" as an empty page.
    if (updated === '0') {
      throw new PublicError('The edit would leave the page source as "0", which BookStack stores as an empty page. Refusing.');
    }

    const current = (await this.client.get(`/pages/${id}`)).data;
    if (current.revision_count !== page.revision_count || current.updated_at !== page.updated_at) {
      throw new PublicError(
        'The page changed while the edit was being prepared (revision ' +
        `${page.revision_count} -> ${current.revision_count}). Nothing was saved; read the page and retry.`
      );
    }

    const body: Record<string, string> = { [source.field]: updated };
    if (changelog) body.changelog = changelog;
    let saved: any;
    try {
      // retryOn429: false so the adapter never resends this body after a delay in
      // which the page may have changed; replaceInPage re-reads instead.
      saved = (await this.client.put(`/pages/${id}`, body, { retryOn429: false })).data;
    } catch (error) {
      if (error instanceof BookStackRateLimitError) throw new SaveRateLimited(error.retryAfterMs);
      throw error;
    }
    const result: Record<string, unknown> = {
      ...base,
      replaced: true,
      revision_count: saved.revision_count,
      updated_at: saved.updated_at,
      url: await this.generatePageUrl(saved),
    };
    // BookStack increments revision_count once per update. A larger jump means
    // another save landed between the check above and this one.
    if (typeof page.revision_count === 'number' && saved.revision_count !== page.revision_count + 1) {
      result.warning = `revision_count moved from ${page.revision_count} to ${saved.revision_count}; ` +
        'another edit may have been saved concurrently. Check the page revisions.';
    }
    return result;
  }

  async exportPage(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    try {
      // For binary formats (PDF, ZIP), return BookStack web URL using slugs
      if (format === 'pdf' || format === 'zip') {
        // First fetch the page data to get slugs
        const page = await this.getPage(id);
        const book = await this.getBook(page.book_id);
        
        // Construct the correct web URL with slugs
        const directUrl = `${this.baseUrl}/books/${book.slug}/page/${page.slug}/export/${format}`;
        const filename = `${page.slug}.${format}`;
        const contentType = format === 'pdf' ? 'application/pdf' : 'application/zip';
        
        return {
          format: format,
          filename: filename,
          download_url: directUrl,
          content_type: contentType,
          export_success: true,
          page_id: id,
          page_name: page.name,
          book_name: book.name,
          direct_download: true,
          note: "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it."
        };
      } else {
        // For text formats, fetch the content via API
        console.error(`Exporting page ${id} as ${format}...`);
        const response = await this.client.get(`/pages/${id}/export/${format}`);
        console.error(`Export response status: ${response.status}`);
        
        // For text formats, validate and return as string
        if (!response.data) {
          throw new PublicError(`Empty ${format} content returned from BookStack API`);
        }
        
        console.error(`Text export length: ${response.data.length} characters`);
        return response.data;
      }
    } catch (error) {
      logSafeError(`Export error for page ${id}`, error);
      throw safeError(error, `Failed to export page ${id} as ${format}`);
    }
  }

  async exportBook(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    // For binary formats (PDF, ZIP), return BookStack web URL using slug
    if (format === 'pdf' || format === 'zip') {
      // First fetch the book data to get slug
      const book = await this.getBook(id);
      
      // Construct the correct web URL with slug
      const directUrl = `${this.baseUrl}/books/${book.slug}/export/${format}`;
      const filename = `${book.slug}.${format}`;
      const contentType = format === 'pdf' ? 'application/pdf' : 'application/zip';
      
      return {
        format: format,
        filename: filename,
        download_url: directUrl,
        content_type: contentType,
        export_success: true,
        book_id: id,
        book_name: book.name,
        direct_download: true,
        note: "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it."
      };
    }
    
    // For text formats, fetch the content via API
    const response = await this.client.get(`/books/${id}/export/${format}`);
    return response.data;
  }

  async exportChapter(id: number, format: 'html' | 'pdf' | 'markdown' | 'plaintext' | 'zip'): Promise<any> {
    // For binary formats (PDF, ZIP), return BookStack web URL using slugs
    if (format === 'pdf' || format === 'zip') {
      // First fetch the chapter data to get slugs
      const chapter = await this.getChapter(id);
      const book = await this.getBook(chapter.book_id);
      
      // Construct the correct web URL with both book and chapter slugs
      const directUrl = `${this.baseUrl}/books/${book.slug}/chapter/${chapter.slug}/export/${format}`;
      const filename = `${chapter.slug}.${format}`;
      const contentType = format === 'pdf' ? 'application/pdf' : 'application/zip';
      
      return {
        format: format,
        filename: filename,
        download_url: directUrl,
        content_type: contentType,
        export_success: true,
        chapter_id: id,
        chapter_name: chapter.name,
        book_name: book.name,
        direct_download: true,
        note: "This is a direct link to BookStack's web export. You may need to be logged in to BookStack to access it."
      };
    }
    
    // For text formats, fetch the content via API
    const response = await this.client.get(`/chapters/${id}/export/${format}`);
    return response.data;
  }

  async getRecentChanges(options?: {
    type?: 'all' | 'page' | 'book' | 'chapter';
    limit?: number;
    days?: number;
  }): Promise<any> {
    const limit = Math.min(options?.limit || 20, 100);
    const days = options?.days || 30;
    const type = options?.type || 'all';
    
    // Calculate date threshold
    const dateThreshold = new Date();
    dateThreshold.setDate(dateThreshold.getDate() - days);
    const dateFilter = dateThreshold.toISOString().split('T')[0]; // YYYY-MM-DD format
    
    // Build search query for recent changes. BookStack's search syntax uses
    // `{updated_after:YYYY-MM-DD}` — NOT `{updated_at:>=...}` (that token does
    // not exist, and BookStack silently ignores unknown `{...}` filters and
    // returns the entire wiki). `/search` also does not honor a `sort` query
    // param (sorting is `{sort_by:...}` in the query), so we sort client-side.
    let searchQuery = `{updated_after:${dateFilter}}`;
    if (type !== 'all') {
      searchQuery = `{type:${type}} ${searchQuery}`;
    }

    const params = {
      query: searchQuery,
      count: limit
    };

    const response = await this.client.get('/search', { params });
    const results = response.data.data || response.data;

    // Use the search response data as-is — callers fetch full details via
    // get_page/get_book/get_chapter if needed. URL enhancement resolves a book
    // slug per item, but getBookSlug bulk-warms its cache once, so this is +1
    // request, not the per-item N+1 it would otherwise be.
    const enhancedResults = await Promise.all(
      results.map(async (result: SearchResult) => {
        const url = await this.generateContentUrl(result);
        const preview = result.preview_content?.content;
        const out: any = { ...result, url };
        if (preview) {
          out.content_preview = preview.length > 200 ? `${preview.substring(0, 200)}...` : preview;
        }
        return out;
      })
    );

    // `/search` orders by relevance, not recency, so sort newest-first here.
    enhancedResults.sort((a, b) =>
      String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));

    return {
      date_threshold: dateFilter,
      type,
      // The true match count for the window (results is only the current page).
      total: response.data.total ?? results.length,
      returned: enhancedResults.length,
      results: enhancedResults
    };
  }

  // Shelves (Book Collections) Management
  async getShelves(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Shelf>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/shelves', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((shelf: Shelf) => this.enhanceShelfResponse(shelf))
    };
  }

  async getShelf(id: number): Promise<any> {
    const response = await this.client.get(`/shelves/${id}`);
    return this.enhanceShelfResponse(response.data);
  }

  async createShelf(data: {
    name: string;
    description?: string;
    description_html?: string;
    books?: number[];
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/shelves', data);
    return this.enhanceShelfResponse(response.data);
  }

  async updateShelf(id: number, data: {
    name?: string;
    description?: string;
    description_html?: string;
    books?: number[];
    tags?: Tag[];
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/shelves/${id}`, data);
    return this.enhanceShelfResponse(response.data);
  }

  async deleteShelf(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/shelves/${id}`);
    return response.data;
  }

  // Attachments Management
  async getAttachments(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<Attachment>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/attachments', { params });
    const data = response.data;
    
    return {
      ...data,
      data: data.data.map((attachment: Attachment) => ({
        ...attachment,
        download_url: `${this.baseUrl}/attachments/${attachment.id}`
      }))
    };
  }

  async getAttachment(id: number): Promise<any> {
    const response = await this.client.get(`/attachments/${id}`);
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  async createAttachment(data: {
    uploaded_to: number;
    name: string;
    link?: string;
    // Note: File uploads would require multipart/form-data which is complex via this interface
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.post('/attachments', data);
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  /**
   * Upload a file attachment (multipart). The POST is never resent automatically:
   * a 429 is reported to the caller instead, which keeps the upload slot and can
   * try again, so a retry can never create a second copy of the attachment.
   */
  async createFileAttachment(data: {
    uploaded_to: number;
    name: string;
    file: { bytes: Buffer; fileName: string };
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const form = new FormData();
    form.set('name', data.name);
    form.set('uploaded_to', String(data.uploaded_to));
    form.set('file', new Blob([new Uint8Array(data.file.bytes)]), data.file.fileName);
    const response = await this.client.post('/attachments', form, {
      headers: { 'Content-Type': undefined },
      maxBodyLength: data.file.bytes.length + 1024 * 1024,
      retryOn429: false
    });
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  async updateAttachment(id: number, data: {
    name?: string;
    link?: string;
    uploaded_to?: number;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/attachments/${id}`, data);
    const attachment = response.data;
    return {
      ...attachment,
      download_url: `${this.baseUrl}/attachments/${attachment.id}`
    };
  }

  async deleteAttachment(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/attachments/${id}`);
    return response.data;
  }

  // Page revisions (BookStack v26.12+)
  async getRevisions(options?: {
    pageId?: number;
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.pageId) params['filter[page_id]'] = options.pageId;
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/revisions', { params });
    return response.data;
  }

  async getRevision(id: number, options?: {
    format?: RevisionContentFormat;
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const response = await this.client.get(`/revisions/${id}`);
    const { html, raw_html, markdown, text: _t, ...meta } = response.data;
    // Markdown is stored only when the revision was saved from Markdown, so the
    // raw source is the default that always has content.
    const format = options?.format ?? 'raw';
    const contentByFormat = { raw: raw_html, html, markdown };
    return {
      ...meta,
      content_format: format,
      ...sliceContent(contentByFormat[format] || '', options)
    };
  }

  async getRevisionChanges(id: number, options?: {
    offset?: number;
    limit?: number;
  }): Promise<any> {
    const response = await this.client.get(`/revisions/${id}/changes`);
    const { html_diff, ...meta } = response.data;
    return { id, ...meta, content_format: 'html_diff', ...sliceContent(html_diff || '', options) };
  }

  async restoreRevision(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    // The page lock is keyed by page, so look the page up before restoring.
    const revision = await this.client.get(`/revisions/${id}`);
    const pageId = revision.data.page_id;
    return await withPageEditLock(`${this.baseUrl}#${pageId}`, async () => {
      await this.client.put(`/revisions/${id}`);
      return { restored: true, revision_id: id, page_id: pageId };
    });
  }

  // Comments (BookStack v25.11+)
  async getComments(options?: {
    pageId?: number;
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.pageId) params['filter[commentable_id]'] = options.pageId;
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/comments', { params });
    return response.data;
  }

  async getComment(id: number): Promise<any> {
    const response = await this.client.get(`/comments/${id}`);
    return response.data;
  }

  async createComment(data: {
    page_id: number;
    html: string;
    parent_id?: number;
    content_ref?: string;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    // The API takes the parent comment as reply_to and ignores unknown fields.
    const { parent_id, ...comment } = data;
    const response = await this.client.post('/comments', { ...comment, reply_to: parent_id });
    return response.data;
  }

  async updateComment(id: number, data: {
    html?: string;
    archived?: boolean;
  }): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/comments/${id}`, data);
    return response.data;
  }

  async deleteComment(id: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/comments/${id}`);
    return response.data;
  }

  // Recycle Bin
  async getRecycleBin(options?: {
    offset?: number;
    count?: number;
    sort?: string;
  }): Promise<any> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.sort) params.sort = options.sort;

    const response = await this.client.get('/recycle-bin', { params });
    return response.data;
  }

  async restoreFromRecycleBin(deletionId: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.put(`/recycle-bin/${deletionId}`);
    return response.data;
  }

  async destroyFromRecycleBin(deletionId: number): Promise<any> {
    if (!this.enableWrite) {
      throw new PublicError('Write operations are disabled. Set BOOKSTACK_ENABLE_WRITE=true to enable.');
    }
    const response = await this.client.delete(`/recycle-bin/${deletionId}`);
    return response.data;
  }

  // Users
  async getUsers(options?: {
    offset?: number;
    count?: number;
    sort?: string;
    filter?: Record<string, any>;
  }): Promise<ListResponse<User>> {
    const params: any = {
      offset: options?.offset || 0,
      count: Math.min(options?.count || 50, 500)
    };
    if (options?.sort) params.sort = options.sort;
    this.applyFilters(params, options?.filter);

    const response = await this.client.get('/users', { params });
    return response.data;
  }
}
