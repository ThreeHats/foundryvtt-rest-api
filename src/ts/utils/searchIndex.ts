import { ModuleLogger } from "./logger";
import { SearchEntry, matchesAllFilters } from "./search";
import { escapeHtml } from "./html";

export interface SearchResult {
  entry: SearchEntry;
  score: number;
  formattedMatch: string;
}

export interface SearchOptions {
  limit?: number;
  excludeCompendiums?: boolean;
  filters?: Record<string, string>;
  /** Drops an entry before the cut at `limit`. It must give the same answer for the same entry. */
  exclude?: (entry: SearchEntry) => boolean;
}

const TAGLINE_LABELS: Record<string, string> = {
  "Actor": "Actors Directory",
  "Item": "Items Directory",
  "Scene": "Scenes Directory",
  "JournalEntry": "Journal Directory",
  "RollTable": "Roll Tables Directory",
  "Cards": "Cards Directory",
  "Macro": "Macros Directory",
  "Playlist": "Playlists Directory"
};

const INDEXED_TYPES = ["Actor", "Item", "Scene", "JournalEntry", "RollTable", "Cards", "Macro", "Playlist"];

class NativeSearchIndex {
  private worldEntries: Map<string, SearchEntry> = new Map();
  private compendiumEntries: Map<string, SearchEntry> = new Map();
  private compendiumsIndexed: boolean = false;
  private compendiumsBuildPromise: Promise<void> | null = null;
  isReady: boolean = false;

  private getTagline(documentType: string, packageName: string | null): string {
    if (packageName) return packageName;
    return TAGLINE_LABELS[documentType] ?? `${documentType}s Directory`;
  }

  build(): void {
    this.worldEntries.clear();
    const typeCollectionMap: Record<string, any> = {
      "Actor": (game as any).actors,
      "Item": (game as any).items,
      "Scene": (game as any).scenes,
      "JournalEntry": (game as any).journal,
      "RollTable": (game as any).tables,
      "Cards": (game as any).cards,
      "Macro": (game as any).macros,
      "Playlist": (game as any).playlists
    };
    let count = 0;
    for (const [docType, collection] of Object.entries(typeCollectionMap)) {
      for (const entity of collection?.contents ?? []) {
        this.addWorldEntry(entity, docType);
        count++;
      }
    }
    this.isReady = true;
    ModuleLogger.info(`Search index built: ${count} world entities indexed`);
  }

  addWorldEntry(entity: any, documentType?: string): void {
    const docType = documentType ?? entity.documentName;
    if (!docType || !entity.uuid || !entity.name) return;
    this.worldEntries.set(entity.uuid, {
      documentType: docType,
      id: entity.id,
      name: entity.name,
      uuid: entity.uuid,
      folder: entity.folder?.id ?? null,
      pack: null,
      packageName: null,
      subType: entity.type || "",
      icon: entity.img || entity.thumbnail || "",
      tagline: this.getTagline(docType, null),
      resultType: "WorldEntity"
    });
  }

  /** Alias used by Foundry create/update hooks. */
  updateFromDocument(entity: any): void {
    this.addWorldEntry(entity);
  }

  removeWorldEntry(uuid: string): void {
    this.worldEntries.delete(uuid);
  }

  // Concurrent callers share one in-flight build.
  private async buildCompendiums(): Promise<void> {
    if (this.compendiumsIndexed) return;
    if (this.compendiumsBuildPromise) {
      await this.compendiumsBuildPromise;
      return;
    }
    this.compendiumsBuildPromise = this._doBuildCompendiums();
    await this.compendiumsBuildPromise;
  }

  private async _doBuildCompendiums(): Promise<void> {
    this.compendiumEntries.clear();
    let count = 0;
    for (const pack of (game as any).packs.contents) {
      try {
        const index = await pack.getIndex();
        for (const entry of (index as any).contents) {
          const uuid = entry.uuid ?? `${pack.collection}.${entry._id}`;
          this.compendiumEntries.set(uuid, {
            documentType: pack.documentName,
            id: entry._id,
            name: entry.name,
            uuid,
            folder: null,
            pack: pack.collection,
            packageName: pack.title,
            subType: entry.type || "",
            icon: entry.img || "",
            tagline: pack.title,
            resultType: "CompendiumEntity"
          });
          count++;
        }
      } catch (err) {
        ModuleLogger.warn(`Search index: failed to index compendium ${pack.collection}:`, err);
      }
    }
    this.compendiumsIndexed = true;
    ModuleLogger.info(`Search index: ${count} compendium entries indexed`);
  }

  /**
   * Score tiers: 100 exact, 80 prefix, 60 substring, 40 word prefix,
   * 20 subsequence. Null when nothing matches.
   */
  private scoreMatch(name: string, query: string): { score: number; formattedMatch: string } | null {
    if (!name || !query) return null;
    const nameLower = name.toLowerCase();
    const queryLower = query.toLowerCase();

    // formattedMatch is HTML, and a player can set a document name.
    const esc = escapeHtml;

    if (nameLower === queryLower) {
      return { score: 100, formattedMatch: `<strong>${esc(name)}</strong>` };
    }

    if (nameLower.startsWith(queryLower)) {
      return {
        score: 80,
        formattedMatch: `<strong>${esc(name.slice(0, query.length))}</strong>${esc(name.slice(query.length))}`
      };
    }

    const idx = nameLower.indexOf(queryLower);
    if (idx !== -1) {
      const end = idx + query.length;
      return {
        score: 60,
        formattedMatch: `${esc(name.slice(0, idx))}<strong>${esc(name.slice(idx, end))}</strong>${esc(name.slice(end))}`
      };
    }

    const words = name.split(/\s+/);
    for (const word of words) {
      if (word.toLowerCase().startsWith(queryLower)) {
        return { score: 40, formattedMatch: esc(name) };
      }
    }

    // Subsequence: every query char appears in order.
    let qi = 0;
    for (let ni = 0; ni < nameLower.length && qi < queryLower.length; ni++) {
      if (nameLower[ni] === queryLower[qi]) qi++;
    }
    if (qi === queryLower.length) {
      return { score: 20, formattedMatch: esc(name) };
    }

    return null;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const { limit = 200, excludeCompendiums = false, filters, exclude } = options;

    if (!this.isReady) {
      this.build();
    }

    const entries: SearchEntry[] = [...this.worldEntries.values()];

    if (!excludeCompendiums) {
      await this.buildCompendiums();
      for (const entry of this.compendiumEntries.values()) {
        entries.push(entry);
      }
    }

    const matches: SearchResult[] = [];
    for (const entry of entries) {
      if (filters && !matchesAllFilters(entry, filters)) continue;
      if (query) {
        const match = this.scoreMatch(entry.name, query);
        if (!match) continue;
        matches.push({ entry, score: match.score, formattedMatch: match.formattedMatch });
      } else {
        matches.push({ entry, score: 0, formattedMatch: escapeHtml(entry.name) });
      }
    }

    matches.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
    if (!exclude) return matches.slice(0, limit);

    // `exclude` runs in rank order and stops at the limit. An entry that it
    // drops gets no place in the limit, and it runs for few entries.
    const results: SearchResult[] = [];
    for (const match of matches) {
      if (results.length >= limit) break;
      if (!exclude(match.entry)) results.push(match);
    }
    return results;
  }
}

export const searchIndex = new NativeSearchIndex();
export { INDEXED_TYPES };
