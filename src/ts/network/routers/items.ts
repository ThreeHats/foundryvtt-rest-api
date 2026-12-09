import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertWritePermission, hasPermission, isPackVisible } from "../../utils/permissions";
import { getSystemAdapter, itemQuantityPath } from "../../systems/adapter";
import { searchIndex } from "../../utils/searchIndex";
import { asNumber } from "../../utils/values";
import { resolveRequestActor, queueActorWrite } from "../../utils/actors";

export const router = new Router("itemsRouter");

/** True for `Actor.<id>.Item.<id>`, as opposed to a world or compendium item. */
function isEmbeddedOnActor(uuid: any): boolean {
  return typeof uuid === "string" && /(^|\.)Actor\.[^.]+\.Item\./.test(uuid);
}

function isPackIdVisible(packId: string, user: User): boolean {
  const pack = game.packs?.get(packId);
  return !!pack && isPackVisible(pack, user);
}

/** An embedded item has the rights of its actor. A compendium item needs a visible pack. */
function canSeeSourceItem(doc: any, user: User | null): boolean {
  if (!user || user.isGM) return true;
  const packId = doc.pack ?? doc.parent?.pack;
  if (packId) return isPackIdVisible(packId, user);
  const holder = doc.parent?.documentName === "Actor" ? doc.parent : doc;
  return hasPermission(holder, user, "OBSERVER");
}

async function isEntryVisible(entry: any, user: User | null): Promise<boolean> {
  if (!user || user.isGM) return true;
  if (entry?.pack) return isPackIdVisible(entry.pack, user);
  try {
    const doc = await fromUuid(entry?.uuid);
    return !!doc && canSeeSourceItem(doc, user);
  } catch {
    return false;
  }
}

export async function resolveSourceItem(data: any, user: User | null): Promise<any> {
  const { itemUuid, itemName } = data;
  if (!itemUuid && !itemName) throw new Error("itemUuid or itemName is required");

  if (itemUuid) {
    const item: any = await fromUuid(itemUuid);
    // A hidden item gives the same error as a missing one.
    if (!item || !canSeeSourceItem(item, user)) throw new Error(`Item not found: ${itemUuid}`);
    if (item.documentName !== "Item") throw new Error(`Entity must be an Item, got ${item.documentName}`);
    return item;
  }

  // The index is fuzzy: results[0] for "Potion of Healing" can be the Greater
  // variant. Require an exact name, and report ambiguity rather than guess.
  if (!searchIndex.isReady) searchIndex.build();
  const hits = await searchIndex.search(itemName, {
    limit: 20,
    filters: { documentType: "Item" },
    // An embedded item is a copy, not a source. The copies go before the cut,
    // or 20 of them hide the source.
    exclude: entry => isEmbeddedOnActor(entry.uuid),
  });
  const visible = await Promise.all(hits.map((r: any) => isEntryVisible(r.entry, user)));
  const results = hits.filter((_r: any, i: number) => visible[i]);
  const wanted = String(itemName).trim().toLowerCase();
  const exact = results.filter((r: any) => String(r.entry?.name ?? "").trim().toLowerCase() === wanted);

  if (exact.length === 0) {
    const near = results.slice(0, 5).map((r: any) => r.entry?.name).filter(Boolean);
    throw new Error(
      `No item named exactly '${itemName}'` +
      (near.length > 0 ? `. Closest matches: ${near.join(", ")}. Pass itemUuid instead` : "")
    );
  }
  if (exact.length > 1) {
    const uuids = exact.slice(0, 5).map((r: any) => r.entry.uuid);
    throw new Error(
      `'${itemName}' is ambiguous. ${exact.length} items share that name. ` +
      `Pass itemUuid instead (e.g. ${uuids.join(", ")})`
    );
  }

  const found: any = await fromUuid(exact[0].entry.uuid);
  if (!found) throw new Error(`Item not found: ${itemName}`);
  return found;
}

router.addHandledRoute({
  actionType: "add-item",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received add-item request:`, data);

    const actor = await resolveRequestActor(data, user);
    if (user) assertWritePermission(actor, user, "add items to");

    const source = await resolveSourceItem(data, user);
    const itemData = source.toObject();

    // An absent quantity is 1. A bad quantity is an error, not 1.
    const quantity = data.quantity === undefined || data.quantity === null ? 1 : asNumber(data.quantity);
    if (quantity === null || !Number.isInteger(quantity) || quantity < 1) {
      throw new Error("quantity must be a positive whole number");
    }

    const quantityPath = itemQuantityPath(itemData);

    // Two requests at the same time must not read the same item list.
    return queueActorWrite(actor, async () => {
      // An item with no quantityPath is unique, thus it never merges.
      const existing = quantityPath
        ? actor.items.find((i: any) => i.name?.toLowerCase() === itemData.name?.toLowerCase() && i.type === itemData.type)
        : null;

      let resultItem: any;
      let finalQuantity: number;
      let created: boolean;

      if (existing && quantityPath) {
        const current = asNumber(foundry.utils.getProperty(existing, quantityPath)) ?? 1;
        finalQuantity = current + quantity;
        await existing.update({ [quantityPath]: finalQuantity });
        resultItem = existing;
        created = false;
      } else {
        delete itemData._id;
        if (quantityPath) foundry.utils.setProperty(itemData, quantityPath, quantity);
        const docs = await actor.createEmbeddedDocuments("Item", [itemData]);
        resultItem = docs[0];
        finalQuantity = quantityPath ? quantity : 1;
        created = true;
      }

      return {
        actorUuid: actor.uuid,
        itemUuid: resultItem.uuid,
        itemName: resultItem.name,
        quantity: finalQuantity,
        created,
        success: true,
      };
    });
  },
});

router.addHandledRoute({
  actionType: "add-resource",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received add-resource request:`, data);

    const actor = await resolveRequestActor(data, user);
    if (user) assertWritePermission(actor, user, "modify resources on");

    const name = data.resourceName ?? data.name;
    if (!name || typeof name !== "string") throw new Error("resourceName is required");
    const amount = asNumber(data.amount);
    if (amount === null) throw new Error("amount is required and must be a number");

    const adapter = getSystemAdapter();
    if (!adapter?.addResourceOnActor) {
      throw new Error(`System '${game.system?.id}' does not support named resources on this endpoint`);
    }
    const resource = await adapter.addResourceOnActor(actor, name, amount);

    return {
      actorUuid: actor.uuid,
      resource,
      success: true,
    };
  },
});
