import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, hasPermission, assertGM, assertDocumentWriteAllowed, isPackVisible } from "../../utils/permissions";
import { serializeSceneFor } from "./scene";
import { journalDataFor } from "./entity";
import { hasMoreCodePoints } from "../../utils/values";

export const router = new Router("structureRouter");

router.addRoute({
  actionType: "structure",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received structure request with params:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "structure-result");
      if (shouldReturn) return;

      const includeEntityData = data.includeEntityData ?? false;
      const path = data.path || null;
      const recursive = data.recursive ?? false;
      const recursiveDepth = data.recursiveDepth ?? 5;
      const rawTypes = data.types || data.type;
      const types = rawTypes
        ? (Array.isArray(rawTypes) ? rawTypes : String(rawTypes).split(",").map(t => t.trim()).filter(Boolean))
        : ["Scene", "Actor", "Item", "JournalEntry", "RollTable", "Cards", "Macro", "Playlist"];

      const typeCollectionMap = {
        "Scene": game.scenes,
        "Actor": game.actors,
        "Item": game.items,
        "JournalEntry": game.journal,
        "RollTable": game.tables,
        "Cards": game.cards,
        "Macro": game.macros,
        "Playlist": game.playlists
      };

      const getEntityData = (entity: any) => {
        if (user) {
          if (hasPermission(entity, user, "OBSERVER")) {
            if (includeEntityData) {
              // A player gets the embedded documents of a scene through the get-scene rule.
              if (entity.documentName === "Scene" && !user.isGM) return serializeSceneFor(entity, user);
              // A player gets the pages of a journal through the journal-pages-get rule.
              return journalDataFor(entity, entity.toObject(false), user);
            } else {
              return {
                uuid: entity.uuid,
                name: entity.name,
                id: entity.id,
                type: entity.documentName
              };
            }
          } else if (hasPermission(entity, user, "LIMITED")) {
            return {
              uuid: entity.uuid,
              name: entity.name,
              id: entity.id,
              type: entity.documentName,
              img: entity.img || null
            };
          } else {
            return null;
          }
        }

        if (includeEntityData) {
          return entity.toObject(false);
        } else {
          return {
            uuid: entity.uuid,
            name: entity.name,
            id: entity.id,
            type: entity.documentName
          };
        }
      };

      const getFilteredEntities = (entities: any[]) => {
        return entities
          .filter((entity: any) => types.includes(entity.documentName))
          .map(getEntityData)
          .filter((e: any) => e !== null);
      };

      const buildFolderStructure = (parentFolder: any, currentDepth: number = 0): any => {
        if (!recursive || currentDepth >= recursiveDepth) {
          return {};
        }

        const structure: any = {};
        const allFolders = game.folders?.contents || [];

        const childFolders = allFolders.filter(f =>
          f.folder?.id === parentFolder?.id && types.includes(f.type)
        );

        for (const folder of childFolders) {
          const folderKey = folder.name || folder.id;
          structure[folderKey] = {
            id: folder.id,
            uuid: folder.uuid,
            type: folder.type,
            ...buildFolderStructure(folder, currentDepth + 1)
          };

          const folderEntities = getFilteredEntities(folder.contents);

          if (folderEntities.length > 0) {
            structure[folderKey].entities = folderEntities;
          }
        }

        return structure;
      };

      let result: any = {};

      if (path && path.startsWith("Compendium.")) {
        const pack = game.packs.get(path.replace("Compendium.", ""));
        // A hidden pack gives the same error as an absent pack.
        if (!pack || !isPackVisible(pack, user)) {
          throw new Error(`Compendium not found: ${path}`);
        }

        const index = await pack.getIndex();
        const entities = index.contents.map(entry => {
          if (includeEntityData) {
            return { ...entry };
          } else {
            return {
              uuid: (entry as any).uuid || `${pack.collection}.${entry._id}`,
              name: entry.name,
              id: entry._id,
              type: pack.documentName
            };
          }
        });

        result = {
          compendium: {
            name: pack.title,
            type: pack.documentName,
            entities
          }
        };
      } else if (path && path.startsWith("Folder.")) {
        const folderMatch = path.match(/Folder\.([a-zA-Z0-9]+)/);
        if (!folderMatch) {
          throw new Error(`Invalid folder path: ${path}`);
        }

        const folderId = folderMatch[1];
        const startFolder = game.folders?.get(folderId);

        if (!startFolder) {
          throw new Error(`Folder not found: ${path}`);
        }

        if (!types.includes(startFolder.type)) {
          throw new Error(`Folder type '${startFolder.type}' is not in the requested types`);
        }

        result.folders = buildFolderStructure(startFolder);

        const folderEntities = getFilteredEntities(startFolder.contents);

        if (folderEntities.length > 0) {
          result.entities = folderEntities;
        }
      } else {
        if (recursive) {
          result.folders = buildFolderStructure(null);
        } else {
          const folders = game.folders?.contents || [];
          result.folders = {};

          for (const type of types) {
            const typeFolders = folders.filter(f => f.type === type && !f.folder);
            for (const folder of typeFolders) {
              const folderKey = folder.name || folder.id;
              result.folders[folderKey] = {
                id: folder.id,
                uuid: folder.uuid,
                type: folder.type
              };

              // Folder entities always ride along, as in buildFolderStructure.
              // includeEntityData picks full data over the summary in getEntityData.
              const folderEntities = getFilteredEntities(folder.contents);

              if (folderEntities.length > 0) {
                result.folders[folderKey].entities = folderEntities;
              }
            }
          }
        }

        const rootEntities: any = {};
        for (const type of types) {
          const collection = typeCollectionMap[type as keyof typeof typeCollectionMap];
          if (collection) {
            const entities = (collection as any).filter((e: any) => !e.folder).map(getEntityData).filter((e: any) => e !== null);
            if (entities.length > 0) {
              rootEntities[type.toLowerCase() + 's'] = entities;
            }
          }
        }

        if (Object.keys(rootEntities).length > 0) {
          result.entities = rootEntities;
        }

        if (!path) { // Compendiums only at the root level.
          const compendiumPacks: any = {};

          for (const pack of game.packs.contents) {
            if (types.includes(pack.documentName) && isPackVisible(pack, user)) {
              const packKey = pack.title || pack.collection;

              compendiumPacks[packKey] = {
                id: pack.collection,
                name: pack.title,
                type: pack.documentName,
                uuid: `Compendium.${pack.collection}`
              };

              try {
                const index = await pack.getIndex();
                const entities = index.contents.map(entry => {
                  if (includeEntityData) {
                    return { ...entry };
                  } else {
                    return {
                      uuid: (entry as any).uuid || `${pack.collection}.${entry._id}`,
                      name: entry.name,
                      id: entry._id,
                      type: (entry as any).type || pack.documentName
                    };
                  }
                });

                if (entities.length > 0) {
                  compendiumPacks[packKey].entities = entities;
                }
              } catch (error) {
                ModuleLogger.warn(`Failed to load entities for compendium ${pack.collection}:`, error);
              }
            }
          }

          if (Object.keys(compendiumPacks).length > 0) {
            result.compendiumPacks = compendiumPacks;
          }
        }
      }

      socketManager?.send({
        type: "structure-result",
        requestId: data.requestId,
        data: result
      });
    } catch (error) {
      ModuleLogger.error(`Error getting structure:`, error);
      socketManager?.send({
        type: "structure-result",
        requestId: data.requestId,
        error: (error as Error).message,
        data: {}
      });
    }
  }
});

router.addRoute({
  actionType: "get-folder",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received get-folder request for name: ${data.name}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-folder-result");
      if (shouldReturn) return;

      const folders = game.folders?.contents || [];
      const folder = folders.find(f => f.name === data.name);

      if (!folder) {
        throw new Error(`Folder not found: ${data.name}`);
      }

      let contents = folder.contents.map(entity => ({
        uuid: entity.uuid,
        id: entity.id,
        name: entity.name,
        type: entity.documentName,
        img: 'img' in entity ? entity.img : null
      }));

      if (user) {
        contents = contents.filter(c => {
          const doc = folder.contents.find((e: any) => e.id === c.id);
          return doc && hasPermission(doc, user, "LIMITED");
        });
      }

      socketManager?.send({
        type: "get-folder-result",
        requestId: data.requestId,
        data: {
          id: folder.id,
          uuid: folder.uuid,
          name: folder.name,
          type: folder.type,
          parentFolder: folder.folder?.id || null,
          contents
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error getting folder:`, error);
      socketManager?.send({
        type: "get-folder-result",
        requestId: data.requestId,
        error: (error as Error).message,
        data: null
      });
    }
  }
});

const FOLDER_NAME_MAX_LENGTH = 255;
const FOLDER_DEPTH_FALLBACK = 4;

/** The fields of a folder that the path plan reads. */
export interface FolderRef {
  id: string;
  name: string;
  type: string;
  parentId: string | null;
}

/** One level of a folder path. `existingId` is null when the request must make the folder. */
export interface FolderPlanStep {
  name: string;
  existingId: string | null;
}

/**
 * Divides a folder path into names. The separator is `/` and there is no escape
 * character. Each name loses its outer spaces, as a folder name does in Foundry.
 */
export function parseFolderPath(path: unknown): string[] {
  if (typeof path !== "string") {
    throw new Error("'path' must be a string");
  }
  const segments = path.split("/").map(segment => segment.trim());
  for (const segment of segments) {
    if (segment === "") {
      throw new Error("'path' has an empty folder name. Put one '/' between two names, and none at the start or the end");
    }
    if (hasMoreCodePoints(segment, FOLDER_NAME_MAX_LENGTH)) {
      throw new Error(`A folder name in 'path' can hold ${FOLDER_NAME_MAX_LENGTH} characters at most`);
    }
  }
  return segments;
}

/**
 * Finds the folder to use for each name, from the start parent down. A match has
 * the same type, the same parent and the same name. The case of the name counts.
 */
export function buildFolderPlan(
  segments: string[],
  folders: FolderRef[],
  folderType: string,
  parentId: string | null,
  parentDepth: number,
  maxDepth: number
): FolderPlanStep[] {
  const finalDepth = parentDepth + segments.length;
  if (finalDepth > maxDepth) {
    throw new Error(`The path ends at folder depth ${finalDepth}. The maximum folder depth is ${maxDepth}`);
  }

  const steps: FolderPlanStep[] = [];
  let currentParent: string | null = parentId;
  let parentExists = true;
  for (const name of segments) {
    const match: FolderRef | undefined = parentExists
      ? folders.find(folder => folder.type === folderType && folder.parentId === currentParent && folder.name === name)
      : undefined;
    steps.push({ name, existingId: match ? match.id : null });
    parentExists = match !== undefined;
    currentParent = match ? match.id : null;
  }
  return steps;
}

function folderDepth(folder: any): number {
  let depth = 0;
  for (let current = folder; current; current = current.folder) depth++;
  return depth;
}

function folderReply(folder: any) {
  return {
    id: folder.id,
    uuid: folder.uuid,
    name: folder.name,
    type: folder.type,
    parentFolder: folder.folder?.id || null
  };
}

/** The end of an error text: the folders that the request made before the failure. */
function keptFoldersText(created: string[]): string {
  return created.length > 0
    ? ` This request made these folders before the failure, and they stay: ${created.join(", ")}`
    : " This request made no folder";
}

async function createFolderPath(data: any): Promise<object> {
  if (data.name !== undefined && data.name !== null && data.name !== "") {
    throw new Error("Give 'name' or 'path', not the two");
  }
  if (data.folderId) {
    throw new Error("'folderId' does not apply to a request with 'path'");
  }
  if (typeof data.folderType !== "string" || data.folderType === "") {
    throw new Error("'folderType' is required");
  }
  const segments = parseFolderPath(data.path);

  let parentFolder: any = null;
  if (data.parentFolderId) {
    parentFolder = game.folders?.get(data.parentFolderId);
    if (!parentFolder) throw new Error(`Parent folder not found: ${data.parentFolderId}`);
    if (parentFolder.type !== data.folderType) {
      throw new Error(`The parent folder has the type '${parentFolder.type}', not '${data.folderType}'`);
    }
  }

  const folders: FolderRef[] = ((game.folders as any)?.contents ?? []).map((folder: any) => ({
    id: folder.id,
    name: folder.name,
    type: folder.type,
    parentId: folder.folder?.id ?? null
  }));
  const maxDepth = Number((CONST as any).FOLDER_MAX_DEPTH) || FOLDER_DEPTH_FALLBACK;
  const plan = buildFolderPlan(
    segments, folders, data.folderType, parentFolder?.id ?? null, folderDepth(parentFolder), maxDepth
  );

  const created: string[] = [];
  let current: any = parentFolder;
  // A different request can delete a folder while this request waits for Foundry.
  const assertInWorld = (folder: any, name: string) => {
    if (folder && game.folders?.get(folder.id)) return;
    const kept = created.filter(id => game.folders?.get(id));
    throw new Error(`The folder '${name}' is no longer in the world. Send the request again.${keptFoldersText(kept)}`);
  };
  for (const step of plan) {
    if (step.existingId) {
      current = game.folders?.get(step.existingId);
      assertInWorld(current, step.name);
      continue;
    }
    if (current) assertInWorld(current, current.name);
    try {
      const folderData: any = { name: step.name, type: data.folderType };
      if (current) folderData.folder = current.id;
      const made: any = await Folder.create(folderData);
      if (!made) throw new Error("Foundry made no folder");
      current = made;
      created.push(made.id);
    } catch (error) {
      throw new Error(`Could not make the folder '${step.name}': ${(error as Error).message}.${keptFoldersText(created)}`);
    }
  }

  return { ...folderReply(current), path: segments.join("/"), created };
}

router.addRoute({
  actionType: "create-folder",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received create-folder request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "create-folder-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "create folders");
      }

      if (data.path !== undefined && data.path !== null) {
        socketManager?.send({
          type: "create-folder-result",
          requestId: data.requestId,
          data: await createFolderPath(data)
        });
        return;
      }

      // A request with the `folderId` of a folder that exists makes no folder, thus it needs no name.
      const hasName = data.name !== undefined && data.name !== null && data.name !== "";
      if (!hasName && !(data.folderId && game.folders?.get(data.folderId))) {
        throw new Error("'name' or 'path' is required");
      }

      const folderData: any = {
        name: data.name,
        type: data.folderType
      };

      if (data.parentFolderId) {
        const parentFolder = game.folders?.get(data.parentFolderId);
        if (!parentFolder) {
          throw new Error(`Parent folder not found: ${data.parentFolderId}`);
        }
        folderData.folder = data.parentFolderId;
      }

      const createOptions: any = {};
      // Reuse an existing folder with this id (create with keepId would throw on it).
      let folder: Folder | null | undefined = data.folderId ? game.folders?.get(data.folderId) : null;
      if (data.folderId && !folder) {
        folderData._id = data.folderId;
        createOptions.keepId = true;
      }
      if (!folder) {
        folder = await Folder.create(folderData, createOptions);
      }

      socketManager?.send({
        type: "create-folder-result",
        requestId: data.requestId,
        data: {
          id: folder!.id,
          uuid: folder!.uuid,
          name: folder!.name,
          type: folder!.type,
          parentFolder: folder!.folder?.id || null
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error creating folder:`, error);
      socketManager?.send({
        type: "create-folder-result",
        requestId: data.requestId,
        error: (error as Error).message,
        data: null
      });
    }
  }
});

router.addRoute({
  actionType: "delete-folder",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received delete-folder request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "delete-folder-result");
      if (shouldReturn) return;

      if (user) {
        assertGM(user, "delete folders");
      }

      const folder = game.folders?.get(data.folderId);
      if (!folder) {
        throw new Error(`Folder not found: ${data.folderId}`);
      }

      const deleteAll = data.deleteAll ?? false;
      let entitiesDeleted = 0;
      let foldersDeleted = 0;

      /**
       * Foundry lets a folder of one class hold a subfolder of another: the sidebar
       * refuses the drag, the document layer does not. Thus the whole tree is
       * collected, contents and all, and authorized before anything is deleted.
       */
      const collectSubtree = (root: any): { node: any, contents: any[] }[] => {
        const allFolders = game.folders?.contents || [];
        const ordered: { node: any, contents: any[] }[] = [];
        const seen = new Set<string>();
        const walk = (node: any) => {
          if (!node?.id || seen.has(node.id)) return; // a parent loop must not recurse forever
          seen.add(node.id);
          for (const child of allFolders.filter(f => f.folder?.id === node.id)) walk(child);
          ordered.push({ node, contents: [...(node.contents ?? [])] });
        };
        walk(root);
        return ordered;
      };

      if (deleteAll) {
        const subtree = collectSubtree(folder);

        for (const { node, contents } of subtree) {
          assertDocumentWriteAllowed({ documentName: node.type }, data, "delete");
          for (const entity of contents) {
            assertDocumentWriteAllowed(entity, data, "delete");
          }
        }

        // Children come before their parent, thus a folder goes only when it is empty.
        // A hook can refuse a delete: delete() then gives nothing and the document stays.
        const notEmpty = new Set<string>();
        let entitiesKept = 0;
        for (const { node, contents } of subtree) {
          let empty = !notEmpty.has(node.id);
          for (const entity of contents) {
            if (await entity.delete()) {
              entitiesDeleted += 1;
            } else {
              entitiesKept += 1;
              empty = false;
            }
          }
          if (empty && await node.delete()) {
            foldersDeleted += 1;
          } else if (node.folder?.id) {
            notEmpty.add(node.folder.id);
          }
        }

        if (foldersDeleted < subtree.length) {
          throw new Error(
            `Foundry refused a delete. ${entitiesDeleted} entities and ${foldersDeleted} folders are deleted. ` +
            `${entitiesKept} entities and ${subtree.length - foldersDeleted} folders stay.`
          );
        }
      } else {
        const allFolders = game.folders?.contents || [];
        const childFolders = allFolders.filter(f => f.folder?.id === folder.id);

        if (folder.contents.length > 0) {
          throw new Error(`Folder contains ${folder.contents.length} entities. Use deleteAll=true to delete them or move them first.`);
        }

        if (childFolders.length > 0) {
          throw new Error(`Folder contains ${childFolders.length} child folders. Use deleteAll=true to delete them or move them first.`);
        }

        if (!(await folder.delete())) {
          throw new Error("Foundry refused the delete of the folder");
        }
        foldersDeleted = 1;
      }

      socketManager?.send({
        type: "delete-folder-result",
        requestId: data.requestId,
        data: {
          deleted: true,
          folderId: data.folderId,
          entitiesDeleted,
          foldersDeleted
        }
      });
    } catch (error) {
      ModuleLogger.error(`Error deleting folder:`, error);
      socketManager?.send({
        type: "delete-folder-result",
        requestId: data.requestId,
        error: (error as Error).message,
        data: null
      });
    }
  }
});

router.addRoute({
  actionType: "contents",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received contents request for path: ${data.path}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "contents-result");
      if (shouldReturn) return;

      let contents = [];

      if (typeof data.path !== "string" || !data.path) {
        throw new Error("'path' is required (a 'Compendium.' or a 'Folder.' path)");
      }

      if (data.path.startsWith("Compendium.")) {
        const pack = game.packs.get(data.path.replace("Compendium.", ""));
        if (!pack || !isPackVisible(pack, user)) {
          throw new Error(`Compendium not found: ${data.path}`);
        }

        const index = await pack.getIndex();

        contents = index.contents.map(entry => {
          return {
            ...entry
          };
        });
      } else {
        const folderMatch = data.path.match(/Folder\.([a-zA-Z0-9]+)/);
        if (!folderMatch) {
          throw new Error(`Invalid folder path: ${data.path}`);
        }

        const folderId = folderMatch[1];
        const folder = game.folders?.get(folderId);

        if (!folder) {
          throw new Error(`Folder not found: ${data.path}`);
        }

        let folderEntities = folder.contents;

        if (user) {
          folderEntities = folderEntities.filter((entity: any) => hasPermission(entity, user, "LIMITED"));
        }

        contents = folderEntities.map(entity => {
          return {
            uuid: entity.uuid,
            id: entity.id,
            name: entity.name,
            img: 'img' in entity ? entity.img : null,
            type: entity.documentName
          };
        });
      }

      socketManager?.send({
        type: "contents-result",
        requestId: data.requestId,
        path: data.path,
        entities: contents
      });
    } catch (error) {
      ModuleLogger.error(`Error getting contents:`, error);
      socketManager?.send({
        type: "contents-result",
        requestId: data.requestId,
        path: data.path,
        error: (error as Error).message,
        entities: []
      });
    }
  }
});
