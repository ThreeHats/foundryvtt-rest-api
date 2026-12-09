import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { isPackVisible } from "../../utils/permissions";

export const router = new Router("compendiumRouter");

function serializePackMetadata(pack: any): object {
  const metadata = pack.metadata || {};
  return {
    id: pack.collection ?? metadata.id,
    label: metadata.label ?? pack.title ?? null,
    documentType: pack.documentName ?? metadata.type ?? null,
    package: metadata.packageName ?? metadata.package ?? null,
    packageType: metadata.packageType ?? null,
    system: metadata.system ?? null,
    path: metadata.path ?? null,
    size: pack.index?.size ?? null
  };
}

interface PackIndexEntry {
  _id: string;
  name?: string;
}

router.addHandledRoute({
  actionType: "list-compendiums",
  handler: async (_data, { user }) => {
    ModuleLogger.info(`Received list-compendiums request`);

    const packs = (game.packs?.contents || []).filter((pack: any) => isPackVisible(pack, user));
    return { compendiums: packs.map((pack: any) => serializePackMetadata(pack)) };
  }
});

router.addHandledRoute({
  actionType: "get-compendium-document",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received get-compendium-document request: ${data.pack} / ${data.id}`);

    if (!data.pack) {
      throw new Error("'pack' is required (e.g. dnd5e.monsters)");
    }
    if (!data.id) {
      throw new Error("'id' is required (document ID or exact name)");
    }

    const pack: any = game.packs?.get(data.pack);
    if (!pack) {
      throw new Error(`Compendium pack not found: ${data.pack}`);
    }

    if (!isPackVisible(pack, user)) {
      throw new Error(`User '${user!.name}' does not have permission to view pack '${data.pack}'`);
    }

    let doc: any = await pack.getDocument(data.id);

    if (!doc && pack.index) {
      const wanted = String(data.id).toLowerCase();
      const entry = pack.index.find((e: PackIndexEntry) => e.name?.toLowerCase() === wanted);
      if (entry) {
        doc = await pack.getDocument(entry._id);
      }
    }

    if (!doc) {
      throw new Error(`Document not found in pack ${data.pack}: ${data.id}`);
    }

    return {
      pack: pack.collection ?? data.pack,
      document: {
        uuid: doc.uuid ?? null,
        id: doc.id ?? null,
        name: doc.name ?? null,
        documentType: doc.documentName ?? null,
        img: doc.img ?? null,
        data: typeof doc.toObject === "function" ? doc.toObject() : doc
      }
    };
  }
});
