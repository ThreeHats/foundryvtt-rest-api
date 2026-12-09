/** One entry in the native search index: a world entity or a compendium entity. */
export interface SearchEntry {
  documentType: string;      // "Actor", "Item", "Scene", ...
  id: string;
  name: string;
  uuid: string;
  folder: string | null;     // null at root and for compendium entries
  pack: string | null;       // compendium collection id, null for world entities
  packageName: string | null; // compendium title
  subType: string;           // entity.type: "npc", "weapon", "spell", ...
  icon: string;              // entity.img
  tagline: string;           // "Actors Directory", pack title, ...
  resultType: string;        // "WorldEntity" | "CompendiumEntity"
}

export function parseFilterString(filterStr: string): Record<string, string> {
    if (!filterStr.includes(':')) {
      return { documentType: filterStr };
    }

    const filters: Record<string, string> = {};
    const parts = filterStr.split(',');

    for (const part of parts) {
      if (part.includes(':')) {
        const [key, value] = part.split(':');
        if (key && value) {
          filters[key.trim()] = value.trim();
        }
      }
    }

    return filters;
}

/** Filter keys: resultType, package, folder, or any flat SearchEntry property. */
export function matchesAllFilters(entry: SearchEntry, filters: Record<string, string>): boolean {
    for (const [key, value] of Object.entries(filters)) {
      if (!value) continue;

      if (key === "resultType") {
        if (!entry.resultType || entry.resultType.toLowerCase() !== value.toLowerCase()) {
          return false;
        }
        continue;
      }

      if (key === "package") {
        const packValue = entry.pack;
        if (!packValue) return false;
        if (packValue.toLowerCase() !== value.toLowerCase() &&
            `Compendium.${packValue}`.toLowerCase() !== value.toLowerCase()) {
          return false;
        }
        continue;
      }

      if (key === "folder") {
        const folderValue = entry.folder;
        if (!folderValue) return false;
        if (value === folderValue ||
            value === `Folder.${folderValue}` ||
            `Folder.${value}` === folderValue) {
          continue;
        }
        return false;
      }

      const propertyValue = (entry as any)[key];
      if (propertyValue === undefined ||
          (typeof propertyValue === 'string' &&
           propertyValue.toLowerCase() !== value.toLowerCase())) {
        return false;
      }
    }

    return true;
}

/** The three player filters of the `search` action. They combine with AND. */
export interface PlayerFilters {
  hasPlayerOwner: boolean;
  ownerActive: boolean;
  assignedCharacter: boolean;
}

/** The fields of a Foundry user that the player filters read. */
export interface PlayerFilterUser {
  id: string;
  isGM: boolean;
  active: boolean;
  characterId: string | null;
}

/** `ownerIds` holds the ID of each user with OWNER permission on the document. */
export interface PlayerFilterTarget {
  documentType: string;
  id: string;
  isCompendium: boolean;
  ownerIds: string[];
}

function isTrue(value: unknown): boolean {
  return value === true || value === "true";
}

export function readPlayerFilters(data: any): PlayerFilters {
  return {
    hasPlayerOwner: isTrue(data?.hasPlayerOwner),
    ownerActive: isTrue(data?.ownerActive),
    assignedCharacter: isTrue(data?.assignedCharacter)
  };
}

export function hasPlayerFilter(filters: PlayerFilters): boolean {
  return filters.hasPlayerOwner || filters.ownerActive || filters.assignedCharacter;
}

/**
 * True when the document passes each filter that is on. A GM user never counts
 * as an owner or as the user of a character. A compendium entry never passes.
 */
export function passesPlayerFilters(
  target: PlayerFilterTarget,
  users: PlayerFilterUser[],
  filters: PlayerFilters
): boolean {
  return passesPlayerFiltersWith(target, users, filters, user => target.ownerIds.includes(user.id));
}

/**
 * The rule of `passesPlayerFilters`, with a function that tells if a user owns
 * the document. The character test is first, because it needs no permission
 * call. The owner test stops at the first owner that is sufficient.
 */
export function passesPlayerFiltersWith(
  target: Omit<PlayerFilterTarget, "ownerIds">,
  users: PlayerFilterUser[],
  filters: PlayerFilters,
  isOwner: (user: PlayerFilterUser) => boolean
): boolean {
  if (!hasPlayerFilter(filters)) return true;
  if (target.isCompendium) return false;

  const isPlayer = (user: PlayerFilterUser) => !user.isGM;
  if (filters.assignedCharacter) {
    if (target.documentType !== "Actor") return false;
    if (!users.some(user => isPlayer(user) && user.characterId === target.id)) return false;
  }
  // An active owner is also an owner, thus one test answers the two filters.
  if (filters.ownerActive) return users.some(user => isPlayer(user) && user.active === true && isOwner(user));
  if (filters.hasPlayerOwner) return users.some(user => isPlayer(user) && isOwner(user));
  return true;
}
