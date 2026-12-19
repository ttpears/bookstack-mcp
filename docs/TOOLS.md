# Tools and recipes

[Documentation index](README.md) · [Configuration](CONFIGURATION.md) · [Client setup](CLIENTS.md)

This is a task-oriented companion to MCP `tools/list`, which provides the exact schemas for your running version. Examples below are **tool argument objects**, not raw HTTP or JSON-RPC envelopes. Replace sample IDs with IDs returned by your wiki. Numeric parameters generally accept numbers or numeric strings.

## First search

Try this read-only request in your assistant. Substitute a topic you know is in your wiki.

> Find the onboarding checklist in BookStack. Read the page, summarize the first three steps, and link to the source. If several teams have checklists, show me the book names before choosing one.

To check the same workflow tool by tool, use the following sequence.

| Step | Tool and example arguments | What to check |
|---|---|---|
| Check access | `get_books` with `{"count":5}` | Confirm you can see a familiar book. If needed, [page through the list](#find-and-read-documentation). |
| Find a page | `search_pages` with `{"query":"onboarding","count":5}` | Pick the intended page ID from the results. A book ID identifies a different object. |
| Read the source | `get_page` with `{"id":42}` | Replace `42` with that page ID. Follow [content pagination](#read-a-large-page) if truncated and use the returned URL for the citation. |

If the search is empty, try a distinctive word from a visible title. For a permissions error, check the [effective BookStack account](CONFIGURATION.md#credentials-and-permissions) before changing roles.

## Read tools

These 24 tools are registered in read-only mode. BookStack permissions can still deny individual calls.

| Tool | Purpose / key arguments |
|---|---|
| `search_content` | Full-text search: `query`, optional `type`, `count`, `offset` |
| `search_pages` | Page search: `query`, optional `book_id`, `count`, `offset` |
| `get_books` / `get_book` | List books with pagination/filter/sort; read one by `id` |
| `get_pages` / `get_page` | List by book/chapter; read one in a selected format with content pagination |
| `get_chapters` / `get_chapter` | List chapters, optionally by `book_id`; read one by `id` |
| `get_shelves` / `get_shelf` | List shelves; read a shelf and its books |
| `get_attachments` / `get_attachment` | List files/links; get metadata and a `download_url` |
| `get_comments` / `get_comment` | List, optionally by `page_id`; read a comment (BookStack v25.11+) |
| `get_revisions` / `get_revision` | List page revisions, optionally by `page_id`; read one in a selected format (BookStack v26.12+) |
| `get_revision_changes` | HTML diff of a revision against the one before it (v26.12+) |
| `list_images` | List gallery images, optionally by `uploaded_to` page ID |
| `find_users` | Resolve partial name/email/slug to a user slug; requires administrative access |
| `get_recycle_bin` | List deletions; requires administrative access |
| `export_page` / `export_book` / `export_chapter` | Export by `id` and `format` |
| `get_recent_changes` | Recently updated content; `type`, `days`, `limit` |

Most list tools default to `offset: 0`, `count: 50`, with count capped at 500 where specified by the schema. `get_recent_changes` defaults to 30 days and 20 results, with a maximum limit of 100. `sort` and `filter` use the underlying BookStack API syntax; check your instance's `/api/docs` for supported fields.

## Write tools

These 24 tools appear only when [write-mode requirements](CONFIGURATION.md#credentials-and-permissions) are met. Two more, the upload tools in the table, also need [upload slots](CONFIGURATION.md#file-upload-slots) turned on. Tool visibility is not a grant of BookStack permission.

| Tool | Purpose / important behavior |
|---|---|
| `create_book` / `update_book` / `delete_book` | Manage books; deletion goes to the recycle bin |
| `create_chapter` / `update_chapter` / `delete_chapter` | Manage chapters, move via `book_id`, reorder via `priority` |
| `create_page` / `update_page` / `delete_page` | Manage page source, location, tags, and revision summary; create/update support optional short receipts (see below) |
| `replace_in_page` | Replace one exact occurrence of text in a page's stored source, without resending the page |
| `create_shelf` / `update_shelf` / `delete_shelf` | Manage shelf metadata and book membership |
| `create_attachment` / `update_attachment` / `delete_attachment` | Create **link** attachments, update metadata, or delete; file uploads use `create_file_attachment` |
| `create_image` / `delete_image` | Upload gallery image bytes from a file/URL, or delete an image and thumbnails |
| `create_upload_slot` / `create_file_attachment` | HTTP only, opt-in: get a one-time URL to send a file to, then attach it to a page ([details](#attach-a-file)) |
| `create_comment` / `update_comment` / `delete_comment` | Comment HTML, threaded replies, archive/unarchive (v25.11+) |
| `restore_revision` | Put a page back to an earlier revision (v26.12+) |
| `restore_deleted` / `permanently_delete` | Use a recycle-bin `deletion_id`; administrative permissions required |

### Links in descriptions

Books, chapters, and shelves have a plain `description` and a `description_html` (BookStack v23.12+, up to 2,000 characters). Writing `description` replaces the stored HTML with plain text, which removes any links. To set or keep links, pass `description_html` to the create or update tool:

```json
{"id": 12, "description_html": "<p><a href=\"https://example.com/docs\">Docs</a></p>"}
```

To change part of an existing description, read `description_html` with `get_book`, `get_chapter`, or `get_shelf` first and send the whole value back. BookStack keeps only simple elements (`p`, `a`, `ol`, `ul`, `li`, `strong`, `span`, `em`, `br`, `code`) and drops text outside a top-level element. If both fields are sent, `description_html` wins. Omit both to leave the description unchanged.

## Find and read documentation

Start with a targeted search, then fetch only the relevant pages:

```json
{"query": "onboarding {type:page}", "count": 10, "offset": 0}
```

Pass this to `search_content`. For pages in a known book, use `search_pages`:

```json
{"query": "deployment", "book_id": 12, "count": 10}
```

For author filters, BookStack expects a **user slug** or `me`, not a numeric user ID: `"{created_by:jane-doe}"`, `"{updated_by:me}"`, or `"{owned_by:jane-doe}"`. Use `find_users` if your account can access user lookup; otherwise obtain the slug from an administrator. Numeric author filters are rejected to avoid misleading results. `me` refers to the effective BookStack token account, which may be shared by many connector users.

List pagination and content pagination are separate. To continue a result list, advance `offset` by the number of returned entries until the list is exhausted. A search/list response is a preview, not the complete page body.

### Read a large page

Call `get_page`:

```json
{"id": 42, "format": "markdown", "offset": 0, "limit": 20000}
```

The response has `content`, `content_format`, `content_total_chars`, `content_offset`, `content_returned_chars`, `content_truncated`, and `content_next_offset`. If `content_next_offset` is not `null`, use it for the next call with the same format. Repeat until `null`. Offsets use JavaScript string positions, not byte counts or model tokens; use the returned offset rather than estimating it.

The default content limit is 50,000 characters, maximum 200,000. Supported formats are `markdown` (default), `html`, `text`, and `raw`. WYSIWYG pages use a Markdown export fallback when needed, requiring **Export Content** permission. `text` comes from BookStack's plain-text export, which starts with the page name; it needs the same permission, and without it the server strips tags from the rendered HTML instead.

## Edit without losing source or tags

Read the current page and inspect `editor` before editing. Fetch every content chunk, and check for concurrent changes before saving a replacement. Updates replace the supplied source; they are not patches or automatic merges.

| Page editor | Read with `get_page` | Write with `update_page` |
|---|---|---|
| HTML/WYSIWYG | `format: "raw"` | `html` containing the complete revised editor source |
| Markdown | `format: "markdown"` | `markdown` containing the complete revised Markdown |

`format: "html"` is the rendered reader view: includes may be expanded and editor attributes filtered out. Saving it can lose those original structures. For Markdown pages, saving any `html` clears the stored Markdown source. Send one source format appropriate to the editor.

For example, update a Markdown page after reading its complete source:

```json
{"id": 42, "markdown": "# Onboarding\n\nThe complete revised page content goes here.", "changelog": "Clarify the first-day checklist"}
```

`create_page` and `update_page` return the saved page by default, with the same paging fields as `get_page`. Pass `include_content: false` to receive a short receipt instead: `id`, `name`, `slug`, `book_id`, `chapter_id`, `priority`, `draft`, `editor`, `revision_count`, `updated_at`, `tags`, `word_count` and `url`. This avoids echoing content you just sent. Omitting the option or passing `true` preserves the existing response, for example to confirm how BookStack stored the source.

`changelog` is optional, 1–180 characters, on both `create_page` and `update_page`. BookStack v26.09+ saves it in page history; older versions ignore it.

### Edit part of a page

`replace_in_page` changes one passage without sending the whole page back, which matters on large pages:

```json
{"id": 42, "old_text": "Restart the service.", "new_text": "Restart the service, then check the health endpoint.", "changelog": "Add health check step"}
```

- `old_text` is literal and must occur exactly once in the stored source: the `markdown` format when the page holds Markdown source, otherwise `raw`. A page saved through the API as Markdown by an account that cannot change editors can report `editor: "wysiwyg"` while its source is still Markdown; `replace_in_page` edits the Markdown in that case, and the response's `format` says which source was edited. Whitespace, line endings and case must match. Zero or several matches fail and nothing is saved; add surrounding text to make the match unique.
- `new_text` is literal (`$&` and `$1` are not special). An empty string deletes `old_text`. Identical `old_text` and `new_text` save nothing.
- The server reads the full source itself and saves it back in the same editor format. Only the source and `changelog` are sent, so name, tags and location are unchanged.
- The response is compact: `id`, `name`, `format`, `revision_count`, `updated_at`, `url` and `replaced`.

For several changes to one page, pass `edits` instead of `old_text` and `new_text`:

```json
{"id": 42, "edits": [
  {"old_text": "| 2026-01 | pending |", "new_text": "| 2026-01 | done |"},
  {"old_text": "<!-- log end -->", "new_text": "| 2026-02 | pending |\n<!-- log end -->"}
], "changelog": "Close January"}
```

- Up to 50 edits. Each `old_text` is matched against the page as it is now, before any edit is applied, so one edit can't create or remove another's match, and two edits can swap text.
- All of them are saved in one revision, or none are. If any `old_text` is missing or repeated (the error names which edit), or two edits overlap, nothing is saved. Adjacent edits are fine.
- The response adds `edits`, the number that changed something.

**HTML pages and `id` attributes.** When BookStack saves HTML, it adds `id="bkmrk-..."` to new paragraphs, headings and other blocks. Text you've just inserted with an opening tag such as `<p>` won't match the same way on the next call. Match on text inside an element (`Restart the service.`) rather than on its tags, or read the page with `format: "raw"` before the next edit. Markdown pages aren't affected.

BookStack's API has no conditional update. The server reads the page again just before saving and refuses if `revision_count` or `updated_at` changed. Writes to the same page from this server (`replace_in_page`, `update_page` and `delete_page`) run one at a time. A later full-content `update_page` can still replace an earlier edit; callers must avoid submitting stale page snapshots.

The save is never resent as it was. If BookStack answers it with HTTP 429, nothing was saved, so the server waits for the `Retry-After` delay, reads the page again and recomputes the edit, up to three attempts in all; a save another client made during the wait is kept. A save that fails any other way (a timeout or a server error) may or may not have been applied, so it is reported rather than retried.

That narrows the window in which another client's save can be overwritten; it does not close it. A save by another BookStack client can still land between the final check and this server's save. If `revision_count` moved by more than one during the save, the response includes a `warning`; check the page's revisions.

### Update tags only

Read the existing tags, then send the complete desired list to `update_page` or `update_book`:

```json
{"id": 42, "tags": [{"name": "Environment", "value": "Production"}, {"name": "Reviewed", "value": ""}]}
```

Omitting `tags` preserves them; `tags: []` removes all. An empty `value` makes a name-only tag. Page tag-only updates need no `html` or `markdown` and preserve editor source. Book, chapter, page, and shelf create/update tools support tags; retain every tag you intend to keep when supplying a replacement.

### Create, move, or reorder

Create a Markdown page with `create_page`:

```json
{"name": "Deployment checklist", "book_id": 12, "chapter_id": 7, "markdown": "# Deployment checklist\n\n- Verify backups\n- Verify health"}
```

Move a page to a book's top level with `update_page`:

```json
{"id": 42, "book_id": 12, "chapter_id": 0, "priority": 10}
```

To move into a chapter, provide that chapter's ID and its book ID. `priority` is a non-negative integer; lower values sort first. `update_chapter` also supports `book_id` and `priority`.

## Upload a gallery image

Call `create_image` with an existing page ID and **exactly one** source:

```json
{"url": "https://images.example.com/architecture.png", "uploaded_to": 42, "name": "Architecture overview"}
```

For a local stdio client, the source can instead be `"file_path": "/absolute/path/architecture.png"`. Paths are resolved on the MCP server. Uploading to a remote server does not read the user's local filesystem.

PNG, JPEG, GIF, WebP, and SVG are supported up to 50 MiB. The response includes BookStack's hosted URL, thumbnails, and `content.html` / `content.markdown` snippets for insertion into the page. Uploading the image does not itself insert it into page source; perform a separate page update.

HTTP URL sources require `BOOKSTACK_IMAGE_ALLOWED_HOSTS=images.example.com` (including every redirect destination). HTTP local files require an explicit opt-in. Source downloads never receive the BookStack token. BookStack can impose smaller upload limits. `delete_image` deletes the image and its thumbnails and can break existing page references.

## Exports, attachments, comments, and recovery

- **Export:** pass `{"id": 42, "format": "pdf"}` to `export_page`, or use `html`, `markdown`, `plaintext`, or `zip`. Text formats return content; PDF/ZIP return BookStack web download URLs, which may require a separate browser login. A URL is not a downloaded local file.
- **Link attachment:** `create_attachment` takes `name`, `uploaded_to`, and `link`. File attachments already in BookStack can be listed/read, but this create tool adds URLs rather than uploading file bytes.
- **File attachment:** see [Attach a file](#attach-a-file).
- **Comment:** `create_comment` takes `page_id` and `html`; to reply, pass the parent comment's `local_id` (not its `id`) as `parent_id`. `update_comment` can change `html` or set `archived` to `true`/`false`. These endpoints require BookStack v25.11+.
- **Page history:** list revisions with `get_revisions` (`{"page_id": 42, "sort": "-id"}` for newest first), then pass a revision's `id`, not its `revision_number`, to `get_revision`, `get_revision_changes`, or `restore_revision`. Restoring replaces the page's current name and content. These endpoints require BookStack v26.12+ and permission to view revisions.
- **Recovery:** get the **deletion ID** from `get_recycle_bin`, then call `restore_deleted` with `{"deletion_id": 123}`. This is not the original page/book/chapter ID. `permanently_delete` uses the same deletion ID and is irreversible. Do not assume attachments, images, or comments have the same recovery path as pages.

## Attach a file

For clients that can't send file bytes in a tool call, such as Claude with its code sandbox, an HTTP server can offer upload slots ([configuration](CONFIGURATION.md#file-upload-slots)):

1. `create_upload_slot` with `file_name` returns `upload_id` and a one-time `upload_url`.
2. Send the raw bytes to it: `curl -sS --fail -T report.pdf '<upload_url>'`. The response gives the byte count and SHA-256.
3. `create_file_attachment` with `uploaded_to` (a page ID) and `upload_id`, and optionally `name`, attaches it.

- The URL takes one PUT of raw bytes. A multipart form gets 415, a second PUT 409, and a file over the limit 413. A refused, interrupted or timed-out upload discards the slot; create another.
- Only the MCP session that created the slot, acting with the same BookStack credentials, can attach the file, and only once. Another session, a changed per-request credential, an expired slot and an unknown id all get the same "not found" answer.
- If BookStack refuses the attachment (any 4xx, 429 included), nothing was created and the slot can be used again until it expires. If the request times out or BookStack returns a 5xx, it may have been created, so the slot is discarded and the error says to check the page's attachments before uploading again. Attachments are never retried automatically.
- The upload URL is the only credential on the PUT, because the sandbox sends the file without the MCP session's headers. It expires with the slot and works once.

## Resources and prompts

| Resource template | Content |
|---|---|
| `bookstack://book/{id}` | Book metadata as JSON |
| `bookstack://page/{id}` | Markdown and page metadata |

Both templates provide ID completion through search. They use the same BookStack access as tools.

| MCP prompt | Arguments | Workflow |
|---|---|---|
| `answer_from_wiki` | `question` | Search, read, answer with citations |
| `find_pages` | `topic` | Ranked search results with previews and URLs |
| `summarize_book` | `book` (name or ID) | Structured book summary with source links |
| `recent_changes` | Optional `days` (string, default `"30"`) | Summarize recent updates |

Prompts return instructions for the assistant; they do not independently fetch all the content or enable writes. Resource and prompt menus depend on the client.
