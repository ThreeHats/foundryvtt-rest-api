import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertWritePermission, hasPermission } from "../../utils/permissions";
import { htmlExcerpt } from "../../utils/html";

export const router = new Router("journalRouter");

// The generic entity router handles JournalEntry documents by uuid. This router
// handles their embedded JournalEntryPage documents, which it cannot reach.

/** Foundry's built-in page types. Anything else is refused before any write. */
const PAGE_TYPES = ["text", "image", "pdf", "video"] as const;
type PageType = typeof PAGE_TYPES[number];

/** Text page formats: 1 = HTML, 2 = Markdown (CONST.JOURNAL_ENTRY_PAGE_FORMATS). */
const PAGE_FORMATS: Record<string, number> = { html: 1, markdown: 2 };

const MARKDOWN_FORMAT = 2;

/** The gap that Foundry leaves between two sort values, so the UI can drop a page between them. */
function sortDensity(): number {
  return (CONST as any).SORT_INTEGER_DENSITY ?? 100000;
}

/** The converter that the Foundry page sheet uses. Foundry loads showdown as a global on each client. */
function markdownConverter(): any | null {
  const lib = (globalThis as any).showdown;
  if (typeof lib?.Converter !== "function") return null;
  return new lib.Converter({ ...((CONST as any).SHOWDOWN_OPTIONS ?? {}) });
}

/**
 * The text fields of a markdown page. Foundry keeps the source in `text.markdown`
 * and shows `text.content` as HTML. The Foundry server makes the HTML again from
 * the source on each write, thus a client with no converter sends the source only.
 */
function markdownTextFields(source: string): { markdown: string; content?: string } {
  const converter = markdownConverter();
  return converter ? { markdown: source, content: converter.makeHtml(source) } : { markdown: source };
}

/** The markdown source of a page. A page with HTML only gets a conversion, as in the Foundry editor. */
function markdownSourceOf(page: any): string {
  const stored = page.text?.markdown;
  if (typeof stored === "string" && stored.length > 0) return stored;
  const html = String(page.text?.content ?? "").trim();
  if (!html) return "";
  const converter = markdownConverter();
  if (!converter) {
    throw new Error(`Cannot append to '${page.name}': the page has no markdown source. Use mode replace.`);
  }
  return converter.makeMarkdown(html);
}

/** A player with no access to the entry gets the reply for an entry that does not exist. */
async function resolveJournalEntry(uuid: string, user: User | null): Promise<any> {
  if (typeof uuid !== "string" || !uuid) {
    throw new Error("'uuid' is required (a JournalEntry uuid)");
  }
  const entry: any = await fromUuid(uuid);
  if (!entry) throw new Error(`Journal entry not found: ${uuid}`);
  if (entry.documentName !== "JournalEntry") {
    throw new Error(`Not a journal entry: ${uuid} (got ${entry.documentName})`);
  }
  if (user && !user.isGM && !hasPermission(entry, user, "LIMITED")) {
    throw new Error(`Journal entry not found: ${uuid}`);
  }
  return entry;
}

/** A GM, or a request that claims no user, sees every page. */
export function canUserReadPage(page: any, user: User | null): boolean {
  return !user || user.isGM || hasPermission(page, user, "OBSERVER");
}

function resolvePage(entry: any, identifier: any, user: User | null = null): any {
  if (typeof identifier !== "string" || !identifier) {
    throw new Error("'pageId' is required (a page id or name)");
  }
  const byId = entry.pages?.get(identifier);
  if (byId && canUserReadPage(byId, user)) return byId;
  const wanted = identifier.toLowerCase();
  const byName = (entry.pages?.contents || [])
    .find((p: any) => p.name?.toLowerCase() === wanted && canUserReadPage(p, user));
  if (!byName) throw new Error(`Page not found: ${identifier}`);
  return byName;
}

function serializePage(page: any, includeContent = false): Record<string, any> {
  const serialized: Record<string, any> = {
    id: page.id,
    uuid: page.uuid,
    name: page.name,
    type: page.type,
    sort: page.sort ?? 0,
    src: page.src ?? null,
  };
  if (includeContent) {
    serialized.content = page.text?.content ?? "";
    serialized.format = page.text?.format ?? null;
    serialized.caption = page.image?.caption ?? null;
  } else {
    serialized.textPreview = htmlExcerpt(page.text?.content ?? "");
  }
  return serialized;
}

function resolvePageType(value: any): PageType {
  // `pageType`, not `type`: `type` is the WS message envelope's own field.
  const pageType = String(value ?? "text").toLowerCase();
  if (!PAGE_TYPES.includes(pageType as PageType)) {
    throw new Error(`Invalid pageType: '${value}'. Use ${PAGE_TYPES.join(", ")}`);
  }
  return pageType as PageType;
}

/**
 * Text pages carry `text.content`, and `text.markdown` for the markdown format. Image, pdf and video pages carry `src`. The
 * wrong field makes a page that exists but shows nothing, thus a media page with
 * no `src` is an error instead.
 */
function buildPageTypeData(pageType: PageType, data: any, requireSrc: boolean): Record<string, any> {
  const payload: Record<string, any> = {};

  if (pageType === "text") {
    if (typeof data.content === "string" || requireSrc) {
      const format = data.format === undefined
        ? PAGE_FORMATS.html
        : PAGE_FORMATS[String(data.format).toLowerCase()] ?? Number(data.format);
      if (format !== 1 && format !== 2) {
        throw new Error(`Invalid format: '${data.format}'. Use html or markdown`);
      }
      const content = typeof data.content === "string" ? data.content : "";
      payload.text = format === MARKDOWN_FORMAT
        ? { ...markdownTextFields(content), format }
        : { content, format };
    }
    return payload;
  }

  if (typeof data.src === "string" && data.src) {
    payload.src = data.src;
  } else if (requireSrc) {
    throw new Error(`A '${pageType}' page requires 'src' (a path or URL to the ${pageType})`);
  }

  if (pageType === "image" && typeof data.caption === "string") {
    payload.image = { caption: data.caption };
  }
  return payload;
}

router.addHandledRoute({
  actionType: "journal-pages-get",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-pages-get request for: ${data.uuid}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user && !user.isGM && !hasPermission(entry, user, "OBSERVER")) {
      throw new Error(`User '${user.name}' does not have permission to read '${entry.name}'`);
    }

    const pages = (entry.pages?.contents || [])
      .filter((p: any) => canUserReadPage(p, user))
      .sort((a: any, b: any) => (a.sort ?? 0) - (b.sort ?? 0))
      .map((p: any) => serializePage(p));

    return {
      uuid: entry.uuid,
      name: entry.name,
      pages
    };
  }
});

router.addHandledRoute({
  actionType: "journal-page-get",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-page-get request for: ${data.uuid} / ${data.pageId}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user && !user.isGM && !hasPermission(entry, user, "OBSERVER")) {
      throw new Error(`User '${user.name}' does not have permission to read '${entry.name}'`);
    }

    const page = resolvePage(entry, data.pageId, user);

    return {
      uuid: entry.uuid,
      page: serializePage(page, true)
    };
  }
});

router.addHandledRoute({
  actionType: "journal-page-create",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-page-create request for: ${data.uuid}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user) assertWritePermission(entry, user, "add pages to");

    if (!data.name || typeof data.name !== "string") {
      throw new Error("'name' is required");
    }

    const pageType = resolvePageType(data.pageType);
    const pageData: any = {
      name: data.name,
      type: pageType,
      ...buildPageTypeData(pageType, data, true)
    };
    if (typeof data.sort === "number") {
      pageData.sort = data.sort;
    } else {
      // The schema default is 0, which puts the page before each page that the UI made.
      const sorts = (entry.pages?.contents || []).map((p: any) => p.sort ?? 0);
      pageData.sort = (sorts.length ? Math.max(...sorts) : 0) + sortDensity();
    }

    const created = await entry.createEmbeddedDocuments("JournalEntryPage", [pageData]);
    const page = created?.[0];
    if (!page) throw new Error("Failed to create journal page");

    return {
      uuid: entry.uuid,
      pageId: page.id,
      page: serializePage(page, true)
    };
  }
});

router.addHandledRoute({
  actionType: "journal-page-update",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-page-update request for: ${data.uuid} / ${data.pageId}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user) assertWritePermission(entry, user, "update pages on");

    const page = resolvePage(entry, data.pageId, user);
    if (user && !user.isGM) assertWritePermission(page, user, "update");

    const mode = String(data.mode ?? "replace").toLowerCase();
    if (mode !== "replace" && mode !== "append") {
      throw new Error(`Invalid mode: '${data.mode}'. Use replace or append`);
    }

    const update: any = {};
    if (typeof data.name === "string") update.name = data.name;
    if (typeof data.sort === "number") update.sort = data.sort;

    if (typeof data.content === "string") {
      if (page.type !== "text") {
        throw new Error(`Cannot set 'content' on a '${page.type}' page. Use 'src' instead.`);
      }
      if (page.text?.format === MARKDOWN_FORMAT) {
        const source = mode === "append" ? markdownSourceOf(page) + data.content : data.content;
        const fields = markdownTextFields(source);
        update["text.markdown"] = fields.markdown;
        if (fields.content !== undefined) update["text.content"] = fields.content;
      } else {
        update["text.content"] = mode === "append"
          ? (page.text?.content ?? "") + data.content
          : data.content;
      }
    }
    if (typeof data.src === "string") {
      if (page.type === "text") {
        throw new Error("Cannot set 'src' on a text page. Use 'content' instead.");
      }
      update.src = data.src;
    }
    if (typeof data.caption === "string") update["image.caption"] = data.caption;

    if (Object.keys(update).length === 0) {
      throw new Error("Nothing to update. Supply 'name', 'content', 'src', 'caption', or 'sort'");
    }

    await page.update(update);

    return {
      uuid: entry.uuid,
      pageId: page.id,
      mode,
      page: serializePage(page, true)
    };
  }
});

router.addHandledRoute({
  actionType: "journal-page-delete",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-page-delete request for: ${data.uuid} / ${data.pageId}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user) assertWritePermission(entry, user, "delete pages from");

    const page = resolvePage(entry, data.pageId, user);
    if (user && !user.isGM) assertWritePermission(page, user, "delete");
    const deleted = { id: page.id, uuid: page.uuid, name: page.name, type: page.type };

    await entry.deleteEmbeddedDocuments("JournalEntryPage", [page.id]);

    return {
      uuid: entry.uuid,
      pageId: deleted.id,
      page: deleted,
      deleted: true
    };
  }
});

router.addHandledRoute({
  actionType: "journal-pages-reorder",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received journal-pages-reorder request for: ${data.uuid}`);

    const entry = await resolveJournalEntry(data.uuid, user);
    if (user) assertWritePermission(entry, user, "reorder pages on");

    if (!Array.isArray(data.pageIds) || data.pageIds.length === 0) {
      throw new Error("'pageIds' is required (an array of page ids or names, in the desired order)");
    }

    // Resolve everything first so a bad id cannot half-reorder the entry.
    const pages = data.pageIds.map((identifier: any) => resolvePage(entry, identifier, user));
    const seen = new Set<string>();
    for (const page of pages) {
      // The same rule as update and delete: OBSERVER on a page is not enough to write its sort.
      if (user && !user.isGM) assertWritePermission(page, user, "reorder");
      if (seen.has(page.id)) throw new Error(`Page listed more than once: ${page.name}`);
      seen.add(page.id);
    }

    // Pages not named in the request keep their sort, and stay after the listed ones:
    // the listed pages go below the lowest of them. This writes no page that the caller did not name.
    const density = sortDensity();
    const others = (entry.pages?.contents || []).filter((p: any) => !seen.has(p.id));
    const lowestOther = others.length ? Math.min(...others.map((p: any) => p.sort ?? 0)) : Infinity;
    const first = Math.min(density, lowestOther - pages.length * density);
    const updates = pages.map((page: any, index: number) => ({ _id: page.id, sort: first + index * density }));
    await entry.updateEmbeddedDocuments("JournalEntryPage", updates);

    const unlisted = others
      .filter((p: any) => canUserReadPage(p, user))
      .sort((a: any, b: any) => (a.sort ?? 0) - (b.sort ?? 0))
      .map((p: any) => ({ id: p.id, name: p.name }));

    return {
      uuid: entry.uuid,
      order: pages.map((p: any) => ({ id: p.id, name: p.name })),
      unchanged: unlisted,
      reordered: updates.length
    };
  }
});
