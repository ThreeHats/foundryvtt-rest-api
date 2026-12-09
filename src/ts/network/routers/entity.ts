import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { deepSerializeEntity } from "../../utils/serialization";
import { resolveRequestUser, serializeWithPermission, filterByPermission, hasPermission, assertWritePermission, assertDocumentWriteAllowed, assertAttributeWriteAllowed, assertNoGMOnlyTopLevelKeys, assertScriptBehaviorWriteAllowed, assertUserCreateAllowed, isGMOnlyKeyPath } from "../../utils/permissions";
import { getSystemAdapter, itemQuantityPath } from "../../systems/adapter";
import { parseFields, pickFields } from "../../utils/fields";
import { resolveSourceItem } from "./items";
import { serializeSceneFor } from "./scene";
import { canUserSeeCanvasDocument, lineOfSightFilter } from "./canvas";
import { canUserReadPage } from "./journal";

/**
 * Read from the document's own metadata, because the same field name maps to
 * different types per document (Scene.sounds is AmbientSound, Playlist.sounds is
 * PlaylistSound).
 */
function embeddedFieldMap(entity: any): Record<string, string> {
  const embedded = (entity?.constructor as any)?.metadata?.embedded ?? {};
  const map: Record<string, string> = {};
  for (const [docType, fieldName] of Object.entries(embedded)) {
    if (typeof fieldName === "string") map[fieldName] = docType;
  }
  return map;
}

// Re-derived each cycle (e.g. transferred ActiveEffects), so their absence from a
// source payload is expected and must not trigger a delete.
function isDerivedEmbedded(doc: any): boolean {
  return !!doc?.transfer || (!!doc?.origin && doc?.origin !== doc?.parent?.uuid);
}

function snapshotEmbeddedIds(entity: any): Record<string, Set<string>> {
  const snap: Record<string, Set<string>> = {};
  for (const field of Object.keys(embeddedFieldMap(entity))) {
    const collection = entity[field];
    if (typeof collection?.keys === "function") snap[field] = new Set<string>(collection.keys());
  }
  return snap;
}

// Document.update() upserts embedded docs by _id but never deletes ones absent from
// the incoming array, so a fullSync needs to reconcile removals explicitly.
// Deletes only what the source really removed: skips fields whose update() threw,
// id-less arrays (untrustworthy), and derived documents.
async function reconcileEmbeddedDocs(
  entity: any,
  incomingData: any,
  opts: any,
  priorIds: Record<string, Set<string>>,
  failedFields: Set<string>,
): Promise<void> {
  for (const [field, docType] of Object.entries(embeddedFieldMap(entity))) {
    const before = priorIds[field];
    const incoming = incomingData[field];
    if (failedFields.has(field) || !before?.size || !Array.isArray(incoming)) continue;
    const incomingIds = new Set(incoming.map((e: any) => e._id ?? e.id).filter(Boolean));
    if (incoming.length > 0 && incomingIds.size === 0) continue;
    const toDelete = [...before].filter((id: string) => {
      const doc = entity[field]?.get(id);
      return doc && !incomingIds.has(id) && !isDerivedEmbedded(doc);
    });
    if (!toDelete.length) continue;
    try {
      await entity.deleteEmbeddedDocuments(docType, toDelete, opts);
    } catch {
      // A concurrent removal must not stop the other deletes.
      for (const id of toDelete) {
        if (entity[field]?.get(id)) {
          try { await entity.deleteEmbeddedDocuments(docType, [id], opts); } catch { /* ignore */ }
        }
      }
    }
  }
}

/** A throw is not always an Error. An undefined `error` drops the key, and the relay reads that as a success. */
function errorText(error: unknown): string {
  return (error as Error)?.message ?? String(error);
}

/**
 * The get-canvas-documents rule for a document on a scene, or below one (the
 * actor of a token). False when the rule hides it from the user.
 */
function canUserSeeOnCanvas(entity: any, user: User): boolean {
  if (user.isGM) return true;
  for (let doc = entity, depth = 0; doc && depth < 10; doc = doc.parent, depth++) {
    const scene = doc.parent;
    if (scene?.documentName !== "Scene") continue;
    const field = scene.constructor?.metadata?.embedded?.[doc.documentName] ?? doc.collectionName;
    if (typeof field !== "string") return false;
    if (!canUserSeeCanvasDocument(doc, field, user)) return false;
    const inSight = field === "tokens" ? lineOfSightFilter(scene, user) : null;
    return !inSight || inSight(doc);
  }
  return true;
}

/** The data of a JournalEntry for a claimed user, without the pages that Foundry hides from that user. */
export function journalDataFor(entry: any, data: any, user: User): any {
  if (user.isGM || entry?.documentName !== "JournalEntry" || !Array.isArray(data?.pages)) return data;
  const pages = data.pages.filter((page: any) => {
    const doc = entry.pages?.get?.(page?._id);
    return !!doc && canUserReadPage(doc, user);
  });
  return { ...data, pages };
}

/** The data of the `entity` read for a claimed user. Null when the user has no permission on the document. */
function serializeEntityFor(entity: any, user: User): any {
  if (entity.documentName === "Scene") return serializeSceneFor(entity, user);
  return journalDataFor(entity, serializeWithPermission(entity, user), user);
}

/** False when the `entity` read gives the user no data of the document. */
export function canUserReadEntity(entity: any, user: User): boolean {
  return canUserSeeOnCanvas(entity, user) && hasPermission(entity, user, "LIMITED");
}

/**
 * The document in the reply of a write, for a claimed user who is not a GM: the
 * data of the `entity` read. Foundry permits some writes to a user who cannot
 * read the document (the door state of a wall), thus null is a possible result.
 */
export function readEntityFor(entity: any, user: User): any {
  return entity && canUserReadEntity(entity, user) ? serializeEntityFor(entity, user) : null;
}

/** The classes whose Foundry create permission is not `<CLASS>_CREATE`. */
const CREATE_PERMISSION_NAMES: Record<string, string | undefined> = {
  JournalEntry: "JOURNAL_CREATE",
  MeasuredTemplate: "TEMPLATE_CREATE"
};

/** The ID of a folder value. A folder UUID (`Folder.<id>`) gives its ID. */
function folderIdOf(value: string): string {
  return value.replace(/^Folder\./, "");
}

/** True when `folder` is the folder with the ID `id`, or is below it. */
function isFolderOrBelow(folder: any, id: unknown): boolean {
  if (typeof id !== "string" || !id) return false;
  for (let current = folder, depth = 0; current && depth < 20; current = current.folder, depth++) {
    if (current.id === id) return true;
  }
  return false;
}

/**
 * The folder of a `create` request.
 *
 * The `folder` parameter wins. With no `folder` parameter, the `folder` of
 * `data` applies, but only when it is the ID or the UUID of a world folder for
 * this document class. A document from a different world has a folder ID that
 * this world does not have. Such a document goes to the root, and the reply has
 * a warning.
 *
 * For a Folder document, the `folder` of `data` is the parent folder. It must
 * have the `type` of the new folder. With `override`, it cannot be the stored
 * folder itself or a folder below it.
 *
 * `named` is false when the request names no folder at all. The override path
 * then does not write `folder`.
 */
function resolveCreateFolder(data: any): { folder: string | null; named: boolean; warning?: string } {
  if (typeof data.folder === "string" && data.folder) {
    return { folder: folderIdOf(data.folder), named: true };
  }
  const source = data.data;
  if (!source || typeof source !== "object" || !Object.prototype.hasOwnProperty.call(source, "folder")) {
    return { folder: null, named: false };
  }
  const raw = source.folder;
  // A null `folder` in `data` names the root.
  if (raw === null || raw === undefined || raw === "") return { folder: null, named: true };
  const id = typeof raw === "string" ? folderIdOf(raw) : null;
  const found = id ? (game as any).folders?.get(id) : null;
  const shown = (typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 100);
  if (data.entityType === "Folder") {
    if (found && isFolderOrBelow(found, source._id)) {
      // Only an override can name such a parent. The stored folder stays where it is.
      return {
        folder: null,
        named: false,
        warning: `The folder '${shown}' of 'data' is this folder or is below it. This folder stays where it is.`
      };
    }
    if (found && typeof source.type === "string" && found.type === source.type) return { folder: id, named: true };
    return {
      folder: null,
      named: true,
      warning: `The folder '${shown}' of 'data' is not a folder of this world with the type of the new folder. The new folder has no parent folder.`
    };
  }
  if (found && found.type === data.entityType) return { folder: id, named: true };
  return {
    folder: null,
    named: true,
    warning: `The folder '${shown}' of 'data' is not in this world. The document has no folder.`
  };
}

export const router = new Router("entityRouter");

router.addRoute({
  actionType: "entity",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received entity request:`, data);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "entity-result");
      if (shouldReturn) return;

      // This line reads only the request. A bad `fields` value stops the read.
      const fieldPaths = parseFields(data.fields);

      let entity;
      let entityData: any = [];
      let entityUUID = data.uuid;
      if (data.selected) {
        const controlledTokens = canvas?.tokens?.controlled;
        if (controlledTokens) {
          const rawEntities = [];
          for (let token of controlledTokens) {
            if (data.actor) {
              entity = token.actor;
            } else {
              entity = token.document;
            }
            if (entity && (!user || canUserSeeOnCanvas(entity, user))) {
              entityUUID = entity.uuid;
              rawEntities.push(entity);
            }
          }

          if (user) {
            entityData = filterByPermission(rawEntities, user);
          } else {
            entityData = rawEntities.map(e => deepSerializeEntity(e));
          }
        }
      } else {
        entity = await fromUuid(data.uuid);
        if (entity && user && !canUserSeeOnCanvas(entity, user)) {
          // The 'not found' reply, so the caller does not learn that the document exists.
          entityData = null;
        } else if (entity) {
          if (user) {
            entityData = serializeEntityFor(entity, user);
            if (!entityData) {
              socketManager?.send({
                type: "entity-result",
                requestId: data.requestId,
                uuid: data.uuid,
                error: `User '${user.name}' does not have permission to view this entity`,
                data: null,
              });
              return;
            }
          } else {
            entityData = deepSerializeEntity(entity);
          }
        } else {
          entityData = null;
        }
      }

      if (!entityData || (Array.isArray(entityData) && entityData.length === 0 && data.selected)) {
        ModuleLogger.error(`Entity not found: ${data.uuid}`);
        socketManager?.send({
          type: "entity-result",
          requestId: data.requestId,
          uuid: data.uuid,
          error: "Entity not found",
          data: null,
        });
        return;
      }

      // `fields` is the last step. `entityData` is the output of the permission
      // step, and it is the only input of the selection. The selection only removes
      // keys, thus a user gets a part of the data that the user gets with no `fields`.
      const replyData = fieldPaths ? pickFields(entityData, fieldPaths) : entityData;

      ModuleLogger.info(`Sending entity data for: ${data.uuid}`, replyData);

      socketManager?.send({
        type: "entity-result",
        requestId: data.requestId,
        uuid: entityUUID,
        data: replyData,
      });
    } catch (error) {
      ModuleLogger.error(`Error getting entity:`, error);
      socketManager?.send({
        type: "entity-result",
        requestId: data.requestId,
        uuid: data.uuid,
        error: errorText(error),
        data: null,
      });
    }
  },
});

router.addRoute({
  actionType: "create",
  // The caller names the document class, thus the class rule runs in reflect().
  writesDocuments: { operation: "create", documentTypeField: "entityType", dataField: "data" },
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received create entity request for type: ${data.entityType}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "create-result");
      if (shouldReturn) return;

      if (user) {
        const createPermission = CREATE_PERMISSION_NAMES[data.entityType] ?? `${data.entityType.toUpperCase()}_CREATE`;
        if (!(user as any).can(createPermission) && !user.isGM) {
          throw new Error(`User '${user.name}' does not have permission to create ${data.entityType} documents`);
        }
      }

      assertDocumentWriteAllowed({ documentName: data.entityType }, data, "create");
      assertScriptBehaviorWriteAllowed({ documentName: data.entityType }, data.data, data);

      const DocumentClass = getDocumentClass(data.entityType);
      if (!DocumentClass) {
        throw new Error(`Invalid entity type: ${data.entityType}`);
      }

      const { folder, named: folderNamed, warning } = resolveCreateFolder(data);
      const createData = { ...data.data, folder };

      const createOptions: any = {};
      if (data.fullSync) createOptions.fullSync = true;
      if (data.keepId && createData._id) createOptions.keepId = true;

      // An existing id is updated, not re-created: create({keepId}) throws on a used
      // id, and without keepId it duplicates.
      if (createData._id) {
        const collection = game.collections.get(data.entityType);
        // Only world collections support duplicate detection. Elsewhere `existing`
        // resolves to undefined and create({keepId}) throws opaquely. Fail early.
        if (!collection) {
          socketManager?.send({
            type: "create-result",
            requestId: data.requestId,
            error: `Cannot create a ${data.entityType} with an explicit _id: ${data.entityType} is not a world collection, so duplicate-id detection and override/update-in-place are not supported for this type. Omit _id (and override/keepId) to create a new document.`,
            message: "Failed to create entity"
          });
          return;
        }
        const existing = collection.get(createData._id);
        if (existing && !data.override) {
          socketManager?.send({
            type: "create-result",
            requestId: data.requestId,
            error: `Entity with ID '${createData._id}' already exists. Set override=true to replace it.`,
            message: "Failed to create entity"
          });
          return;
        }
        if (existing && data.override) {
          // This path updates and deletes embedded docs, so it needs modify rights.
          if (user && !user.isGM && !(existing as any).canUserModify?.(user, "update")) {
            socketManager?.send({
              type: "create-result",
              requestId: data.requestId,
              error: `User '${user.name}' does not have permission to modify ${data.entityType} '${createData._id}'`,
              message: "Failed to create entity"
            });
            return;
          }

          const updateData: any = { ...createData };
          delete updateData._id;
          // The request names no folder, thus the document stays where it is.
          if (!folderNamed) delete updateData.folder;
          // Only the stored document tells which behavior a write changes.
          assertScriptBehaviorWriteAllowed(existing, updateData, data);
          if (user) {
            assertWritePermission(existing, user, "override", { action: "update", data: updateData });
          }
          if (user && !user.isGM) {
            assertNoGMOnlyTopLevelKeys(updateData, user, "override", existing);
          }
          const updateOpts: any = {};
          if (data.fullSync) updateOpts.fullSync = true;

          const embeddedFields = new Set(Object.keys(embeddedFieldMap(existing)));
          const priorIds = data.fullSync ? snapshotEmbeddedIds(existing) : {};

          const coreData: any = {};
          const embeddedData: any = {};
          for (const [k, v] of Object.entries(updateData)) {
            if (Array.isArray(v) && embeddedFields.has(k)) embeddedData[k] = v;
            else coreData[k] = v;
          }

          // The reconcile skips these, so it cannot delete what was never replaced.
          const failedFields = new Set<string>();

          // One write, one hook cycle, one re-render instead of N+1. A failure applies
          // nothing, and the split path below isolates a bad embedded array.
          let batched = false;
          if (Object.keys(embeddedData).length > 0) {
            try {
              await (existing as any).update({ ...coreData, ...embeddedData }, updateOpts);
              batched = true;
            } catch (e) {
              ModuleLogger.debug(`combined update failed for ${createData._id}. Retrying per collection: ${(e as Error).message}`);
            }
          }
          if (!batched) {
            await (existing as any).update(coreData, updateOpts);
            for (const [field, arr] of Object.entries(embeddedData)) {
              try {
                await (existing as any).update({ [field]: arr }, updateOpts);
              } catch (e) {
                failedFields.add(field);
                ModuleLogger.debug(`embedded "${field}" apply failed for ${createData._id}: ${(e as Error).message}`);
              }
            }
          }
          if (data.fullSync) await reconcileEmbeddedDocs(existing as any, updateData, updateOpts, priorIds, failedFields);
          socketManager?.send({
            type: "create-result",
            requestId: data.requestId,
            uuid: (existing as any).uuid,
            // A player gets the data of the entity read, as from `update`.
            entity: user && !user.isGM ? readEntityFor(existing, user) : (existing as any).toObject(),
            ...(warning ? { warning } : {})
          });
          return;
        }
      }

      if (user && data.entityType === "User") {
        assertUserCreateAllowed(DocumentClass, createData, user);
      }

      const entity = await DocumentClass.create(createData, createOptions);

      if (!entity) {
        throw new Error("Could not create the entity");
      }

      socketManager?.send({
        type: "create-result",
        requestId: data.requestId,
        uuid: entity.uuid,
        entity: entity.toObject(),
        ...(warning ? { warning } : {})
      });
    } catch (error) {
      ModuleLogger.error(`Error creating entity:`, error);
      socketManager?.send({
        type: "create-result",
        requestId: data.requestId,
        error: errorText(error),
        message: "Failed to create entity"
      });
    }
  }
});

// decrease and increase are one handler with the sign of the change.
for (const [actionType, sign] of [["decrease", -1], ["increase", 1]] as const) {
  const resultType = `${actionType}-result`;
  router.addRoute({
    actionType,
    writesDocuments: {
      operation: actionType,
      uuidFields: ["uuid"],
      attributeField: "attribute",
      allowsSelected: true
    },
    handler: async (data, context) => {
      const socketManager = context?.socketManager;
      ModuleLogger.info(`Received ${actionType} attribute request for attribute: ${data.attribute}, amount: ${data.amount}`);

      try {
        const { user, shouldReturn } = resolveRequestUser(data, socketManager, resultType);
        if (shouldReturn) return;

        if (!data.uuid && !data.selected) {
          throw new Error("UUID or selected is required");
        }
        if (!data.attribute) throw new Error("Attribute path is required");
        if (typeof data.amount !== 'number') throw new Error("Amount must be a number");

        const entities = [];
        if (data.selected) {
          const controlledTokens = canvas?.tokens?.controlled || [];
          for (const token of controlledTokens) {
            if (token.actor) {
              entities.push(token.actor);
            }
          }
        } else if (data.uuid) {
          const entity = await fromUuid(data.uuid);
          if (entity) {
            entities.push(entity);
          }
        }

        if (entities.length === 0) {
          throw new Error("No entities found to modify");
        }

        for (const entity of entities) {
          assertDocumentWriteAllowed(entity, data, actionType);
          assertAttributeWriteAllowed(entity, data.attribute, actionType);
        }

        if (user) {
          for (const entity of entities) {
            assertWritePermission(entity, user, `${actionType} attribute on`);
            // The same keys that update refuses for a player.
            if (!user.isGM && isGMOnlyKeyPath(String(data.attribute).split("."), entity)) {
              throw new Error(`User '${user.name}' must be a GM to ${actionType} the attribute path '${data.attribute}'`);
            }
          }
        }

        const results = [];
        for (const entity of entities) {
          const currentValue = foundry.utils.getProperty(entity, data.attribute);
          if (typeof currentValue !== 'number') {
            throw new Error(`Attribute ${data.attribute} is not a number, found: ${typeof currentValue}`);
          }

          const newValue = currentValue + sign * data.amount;
          await entity.update({ [data.attribute]: newValue });

          results.push({
            uuid: (entity as any).uuid,
            attribute: data.attribute,
            oldValue: currentValue,
            newValue: newValue
          });
        }

        socketManager?.send({
          type: resultType,
          requestId: data.requestId,
          results,
          success: true
        });
      } catch (error) {
        ModuleLogger.error(`Error in ${actionType} attribute:`, error);
        socketManager?.send({
          type: resultType,
          requestId: data.requestId,
          success: false,
          error: errorText(error)
        });
      }
    }
  });
}

router.addRoute({
  actionType: "update",
  writesDocuments: { operation: "update", uuidFields: ["uuid"], allowsSelected: true, dataField: "data" },
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received update entity request for UUID: ${data.uuid}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "update-result");
      if (shouldReturn) return;

      let entities = [];
      if (data.uuid) {
        const entity = await fromUuid(data.uuid);
        if (entity) entities.push(entity);
      } else if (data.selected) {
        const controlledTokens = canvas?.tokens?.controlled;
        if (controlledTokens) {
          for (let token of controlledTokens) {
            // A token can have no actor.
            const entity = data.actor ? token.actor : token.document;
            if (entity) entities.push(entity);
          }
        }
      }

      if (entities.length === 0) {
        throw new Error(data.uuid ? `Entity not found: ${data.uuid}` : "No selected token found");
      }

      for (const entity of entities) {
        assertDocumentWriteAllowed(entity, data, "update");
        assertScriptBehaviorWriteAllowed(entity, data.data, data);
      }

      if (user) {
        for (const entity of entities) {
          assertWritePermission(entity, user, "update", { action: "update", data: data.data });
        }
        if (!user.isGM) {
          for (const entity of entities) {
            assertNoGMOnlyTopLevelKeys(data.data, user, "update", entity);
          }
        }
      }

      for (let entity of entities) {
        await entity?.update(data.data);
      }

      let updatedEntities = [];
      for (let entity of entities) {
        updatedEntities.push(await fromUuid((entity as any).uuid));
      }

      socketManager?.send({
        type: "update-result",
        requestId: data.requestId,
        uuid: data.uuid,
        entity: updatedEntities.map(e => user && !user.isGM ? readEntityFor(e, user) : e?.toObject())
      });
    } catch (error) {
      ModuleLogger.error(`Error updating entity:`, error);
      socketManager?.send({
        type: "update-result",
        requestId: data.requestId,
        uuid: data.uuid,
        error: errorText(error),
        message: "Failed to update entity"
      });
    }
  }
});

router.addRoute({
  actionType: "delete",
  writesDocuments: { operation: "delete", uuidFields: ["uuid"], allowsSelected: true },
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received delete entity request for UUID: ${data.uuid}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "delete-result");
      if (shouldReturn) return;

      let entities = [];
      if (data.uuid) {
        const entity = await fromUuid(data.uuid);
        if (entity) entities.push(entity);
      } else if (data.selected) {
        const controlledTokens = canvas?.tokens?.controlled;
        if (controlledTokens) {
          for (let token of controlledTokens) {
            // A token can have no actor.
            const entity = data.actor ? token.actor : token.document;
            if (entity) entities.push(entity);
          }
        }
      }

      if (entities.length === 0) {
        throw new Error(data.uuid ? `Entity not found: ${data.uuid}` : "No selected token found");
      }

      for (const entity of entities) {
        assertDocumentWriteAllowed(entity, data, "delete");
      }

      if (user) {
        for (const entity of entities) {
          assertWritePermission(entity, user, "delete", { action: "delete" });
        }
      }

      for (let entity of entities) {
        await entity?.delete();
      }

      socketManager?.send({
        type: "delete-result",
        requestId: data.requestId,
        uuid: data.uuid,
        success: true
      });
    } catch (error) {
      ModuleLogger.error(`Error deleting entity:`, error);
      socketManager?.send({
        type: "delete-result",
        requestId: data.requestId,
        uuid: data.uuid,
        error: errorText(error),
        message: "Failed to delete entity"
      });
    }
  }
});

// v14 removed TokenDocument#toggleActiveEffect, so the token path is a fallback.
async function applyDeadEffect(actor: any, token: any, deadEffect: any): Promise<boolean> {
  try {
    if (typeof actor?.toggleStatusEffect === "function") {
      await actor.toggleStatusEffect(deadEffect.id, { active: true, overlay: true });
      return true;
    }
    if (typeof token?.toggleActiveEffect === "function") {
      await token.toggleActiveEffect(deadEffect);
      return true;
    }
  } catch (err) {
    ModuleLogger.warn(`Could not apply status effect: ${err}`);
  }
  return false;
}

// The adapter names the hp location. The rest are fallbacks for systems without one.
async function zeroActorHp(actor: any): Promise<void> {
  const adapterPath = getSystemAdapter()?.ACTOR_HP_ATTRIBUTE ?? "system.attributes.hp";
  const candidates = [adapterPath, "system.attributes.hp", "system.health", "system.hp", "data.attributes.hp"];
  for (const path of candidates) {
    if (foundry.utils.hasProperty(actor, path)) {
      await actor.update({ [`${path}.value`]: 0 });
      return;
    }
  }
}

router.addRoute({
  actionType: "kill",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received kill request for UUID: ${data.uuid}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "kill-result");
      if (shouldReturn) return;

      const entities = [];

      if (data.uuid) {
        const entity = await fromUuid(data.uuid);
        if (entity) {
          entities.push(entity);
        } else {
          throw new Error(`Entity not found: ${data.uuid}`);
        }
      } else if (data.selected) {
        const controlledTokens = canvas?.tokens?.controlled || [];
        for (const token of controlledTokens) {
          if (token.document) {
            entities.push(token.document);
          }
        }
      }

      if (entities.length === 0) {
        throw new Error("No entities found to mark as defeated");
      }

      if (user) {
        for (const entity of entities) {
          assertWritePermission(entity, user, "kill");
        }
      }

      const results = [];

      for (const entity of entities) {
        let success = false;
        let message = "";

        if (entity.documentName === "Token") {
          const token = entity;
          const actor = (token as any).actor;

          if (!actor) {
            throw new Error("Token has no associated actor");
          }

          const combat = game.combat;
          if (combat) {
            const combatant = combat.combatants.find(c =>
              c.token?.id === token.id && c.token?.parent?.id === token.parent?.id
            );

            if (combatant) {
              await combatant.update({ defeated: true });
              ModuleLogger.info(`Marked token as defeated in combat`);
            }
          }

          try {
            await zeroActorHp(actor);
            ModuleLogger.info(`Set actor HP to 0`);
          } catch (err) {
            ModuleLogger.warn(`Could not set HP to 0: ${err}`);
          }

          const effects = CONFIG.statusEffects;
          // v14 changed CONFIG.statusEffects from Array to Object keyed by id.
          const effectList: any[] = Array.isArray(effects) ? effects : Object.values(effects ?? {});
          const deadEffect = effectList.find(e =>
            e.id === "dead" || e.id === "unconscious" || e.id === "defeated"
          );

          let effectApplied = false;
          if (deadEffect) {
            effectApplied = await applyDeadEffect(actor, token, deadEffect);
            if (effectApplied) ModuleLogger.info(`Added ${deadEffect.id} status effect to token`);
          } else {
            ModuleLogger.warn(`No dead status effect found`);
          }

          success = true;
          message = effectApplied
            ? "Token marked as defeated, HP set to 0, and dead effect applied"
            : "Token marked as defeated and HP set to 0";
        } else if (entity.documentName === "Actor") {
          const actor = entity;
          let tokensUpdated = 0;

          const scenes = game.scenes;
          if (scenes?.viewed) {
            const tokens = scenes.viewed.tokens.filter(t => t.actor?.id === actor.id);
            const effects = CONFIG.statusEffects;
            const effectList: any[] = Array.isArray(effects) ? effects : Object.values(effects ?? {});
            const deadEffect = effectList.find(e =>
              e.id === "dead" || e.id === "unconscious" || e.id === "defeated"
            );

            if (deadEffect) {
              for (const token of tokens) {
                if (await applyDeadEffect((token as any).actor ?? actor, token, deadEffect)) {
                  tokensUpdated++;
                }
              }
            }
          }

          const combat = game.combat;
          if (combat) {
            const combatants = combat.combatants.filter(c => c.actor?.id === actor.id);

            if (combatants.length > 0) {
              await Promise.all(combatants.map(c => c.update({ defeated: true })));
              ModuleLogger.info(`Marked ${combatants.length} combatants as defeated`);
            }
          }

          try {
            await zeroActorHp(actor);
            ModuleLogger.info(`Set actor HP to 0`);
          } catch (err) {
            ModuleLogger.warn(`Could not set HP to 0: ${err}`);
          }

          success = true;
          message = `Actor marked as defeated, HP set to 0, and dead effect applied to ${tokensUpdated} tokens`;
        } else {
          throw new Error(`Cannot mark entity type ${entity.documentName} as defeated`);
        }

        results.push({
          uuid: (entity as any).uuid,
          success,
          message
        });
      }

      socketManager?.send({
        type: "kill-result",
        requestId: data.requestId,
        results
      });
    } catch (error) {
      ModuleLogger.error(`Error marking entities as defeated:`, error);
      socketManager?.send({
        type: "kill-result",
        requestId: data.requestId,
        success: false,
        error: errorText(error)
      });
    }
  }
});

router.addRoute({
  actionType: "give",
  handler: async (data, context) => {
    const socketManager = context?.socketManager;
    ModuleLogger.info(`Received give item request from ${data.fromUuid} to ${data.toUuid}`);

    try {
      const { user, shouldReturn } = resolveRequestUser(data, socketManager, "give-result");
      if (shouldReturn) return;

      if (!data.toUuid && !data.selected) {
        throw new Error("Target UUID or selected is required");
      }
      if (!data.itemUuid && !data.itemName) {
        throw new Error("Item UUID or Item Name is required");
      }
      const amountToGive = data.quantity ?? 1;
      if (!Number.isInteger(amountToGive) || amountToGive < 1) {
        throw new Error("quantity must be a positive whole number");
      }

      let fromEntity: any | null = null;
      if (data.fromUuid) {
        fromEntity = await fromUuid(data.fromUuid);
        if (fromEntity?.documentName !== "Actor") {
          throw new Error(`Source entity must be an Actor, got ${fromEntity?.documentName}`);
        }
        if (user) {
          assertWritePermission(fromEntity, user, "give items from");
        }
      }

      if (data.selected) {
        data.toUuid = canvas?.tokens?.controlled[0]?.actor?.uuid;
      }
      const toEntity = await fromUuid(data.toUuid);
      if (!toEntity) throw new Error(`Target entity not found: ${data.toUuid}`);
      if (toEntity.documentName !== "Actor") {
        throw new Error(`Target entity must be an Actor, got ${toEntity.documentName}`);
      }

      if (user) {
        assertWritePermission(toEntity, user, "give items to");
      }

      let itemEntity: any | null = null;
      let itemData: any | null = null;

      if (!fromEntity) {
        itemEntity = await resolveSourceItem(data, user);
      } else if (data.itemUuid) {
        itemEntity = await fromUuid(data.itemUuid);
      } else {
        itemEntity = fromEntity.items.find((i: any) => i.name.toLowerCase() === data.itemName.toLowerCase());
      }
      if (itemEntity) itemData = itemEntity.toObject();

      if (!itemData) throw new Error(`Item not found: ${data.itemUuid || data.itemName}`);

      if (itemEntity && itemEntity.documentName !== "Item") {
        throw new Error(`Entity must be an Item, got ${itemEntity.documentName}`);
      }

      // The uuid, not the id: an unlinked token actor has the id of its base actor.
      if (itemEntity && fromEntity && itemEntity.parent?.uuid !== fromEntity.uuid) {
        throw new Error(`Item ${data.itemUuid || data.itemName} does not belong to source actor ${data.fromUuid}`);
      }

      // A null path means the type never stacks (spell, feature), so each give
      // creates a new copy.
      const quantityPath = itemQuantityPath(itemData);

      const moveFromSource = Boolean(itemEntity && fromEntity);
      const sourceValue = moveFromSource && quantityPath
        ? foundry.utils.getProperty(itemEntity, quantityPath)
        : null;
      const sourceQuantity = typeof sourceValue === 'number' ? sourceValue : null;
      if (sourceQuantity !== null && amountToGive > sourceQuantity) {
        throw new Error(`quantity ${amountToGive} is more than the source has (${sourceQuantity})`);
      }

      // The source item itself never counts as the target stack, so a give to the
      // same actor cannot add to the stack that it then deletes.
      const existingItem = quantityPath
        ? (toEntity as any).items.find((i: any) =>
            i.name === itemData.name && i.type === itemData.type && i.uuid !== itemEntity?.uuid)
        : null;

      let newItemId;
      let finalQuantity;
      let undoTarget: () => Promise<unknown>;
      if (existingItem && quantityPath) {
        const current = foundry.utils.getProperty(existingItem, quantityPath);
        const newQuantity = (typeof current === 'number' ? current : 1) + amountToGive;
        await existingItem.update({ [quantityPath]: newQuantity });
        newItemId = existingItem.id;
        finalQuantity = newQuantity;
        undoTarget = () => existingItem.update({ [quantityPath]: current });
      } else {
        delete itemData._id;
        if (quantityPath) foundry.utils.setProperty(itemData, quantityPath, amountToGive);
        finalQuantity = quantityPath ? amountToGive : 1;

        const newItems = await (toEntity as any).createEmbeddedDocuments("Item", [itemData]);
        const createdId = newItems[0].id;
        newItemId = createdId;
        undoTarget = () => (toEntity as any).deleteEmbeddedDocuments("Item", [createdId]);
      }

      if (moveFromSource) {
        try {
          if (quantityPath && sourceQuantity !== null && amountToGive < sourceQuantity) {
            await itemEntity.update({ [quantityPath]: sourceQuantity - amountToGive });
          } else {
            // The whole stack, or a type that never stacks.
            await itemEntity.delete();
          }
        } catch (sourceError) {
          try {
            await undoTarget();
          } catch (undoError) {
            ModuleLogger.error(`Could not undo the give on the target:`, undoError);
          }
          throw sourceError;
        }
      }

      socketManager?.send({
        type: "give-result",
        requestId: data.requestId,
        fromUuid: data.fromUuid,
        selected: data.selected,
        toUuid: data.toUuid,
        quantity: finalQuantity,
        itemUuid: data.itemUuid,
        newItemId: newItemId,
        success: true
      });
    } catch (error) {
      ModuleLogger.error(`Error giving item:`, error);
      socketManager?.send({
        type: "give-result",
        requestId: data.requestId,
        selected: data.selected,
        fromUuid: data.fromUuid || "",
        toUuid: data.toUuid || "",
        quantity: data.quantity,
        itemUuid: data.itemUuid || "",
        success: false,
        error: errorText(error)
      });
    }
  }
});

router.addRoute({
    actionType: "remove",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received remove item request from actor: ${data.actorUuid}`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "remove-result");
            if (shouldReturn) return;

            if (!data.actorUuid && !data.selected) {
                throw new Error("Target actor UUID or selected is required");
            }
            if (!data.itemUuid && !data.itemName) {
                throw new Error("Item UUID or Item Name is required");
            }
            // No quantity, or 0, removes the whole stack.
            const amountToRemove = data.quantity ?? null;
            if (amountToRemove !== null && (!Number.isInteger(amountToRemove) || amountToRemove < 0)) {
                throw new Error("quantity must be a whole number that is not negative. 0 removes the whole stack.");
            }

            if (data.selected) {
                data.actorUuid = canvas?.tokens?.controlled[0]?.actor?.uuid;
            }
            const actor = await fromUuid(data.actorUuid);
            if (!actor) throw new Error(`Target actor not found: ${data.actorUuid}`);
            if ((actor as any).documentName !== "Actor") {
                throw new Error(`Target entity must be an Actor, got ${(actor as any).documentName}`);
            }

            if (user) {
                assertWritePermission(actor, user, "remove items from");
            }

            let itemEntity: any | null = null;
            if (data.itemUuid) {
                // Resolve within the authorized actor, so a caller cannot delete an
                // item off an actor it has no permission for. A uuid must be the uuid of
                // an item on this actor: two actors can hold items with the same id.
                itemEntity = String(data.itemUuid).includes('.')
                    ? (actor as any).items.find((i: any) => i.uuid === data.itemUuid)
                    : (actor as any).items.get(data.itemUuid);
            } else if (data.itemName) {
                itemEntity = (actor as any).items.find((i: any) => i.name.toLowerCase() === data.itemName.toLowerCase());
            }

            if (!itemEntity) throw new Error(`Item not found: ${data.itemUuid || data.itemName}`);

            // A null path means the type never stacks: delete the whole item.
            const quantityPath = itemQuantityPath(itemEntity.toObject());
            const currentQuantity = quantityPath
                ? foundry.utils.getProperty(itemEntity, quantityPath)
                : null;
            let finalQuantity = 0;

            if (quantityPath && amountToRemove && typeof currentQuantity === 'number' && currentQuantity > amountToRemove) {
                finalQuantity = currentQuantity - amountToRemove;
                await itemEntity.update({ [quantityPath]: finalQuantity });
            } else {
                await itemEntity.delete();
            }

            socketManager?.send({
                type: "remove-result",
                requestId: data.requestId,
                actorUuid: data.actorUuid,
                itemUuid: itemEntity.uuid,
                quantity: finalQuantity,
                success: true
            });
        } catch (error) {
            ModuleLogger.error(`Error removing item:`, error);
            socketManager?.send({
                type: "remove-result",
                requestId: data.requestId,
                success: false,
                error: errorText(error)
            });
        }
    }
});
