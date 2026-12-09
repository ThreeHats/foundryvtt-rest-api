import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { deepSerializeEntity } from "../../utils/serialization";
import { resolveRequestUser, serializeWithPermission, assertWritePermission, assertGM, assertScriptBehaviorWriteAllowed } from "../../utils/permissions";
import { getFoundryVersionMajor } from "../../utils/version";
import { resolveScene, ResolveSceneOptions } from "../../utils/scenes";
import { COLLECTION_MAP, canUserSeeCanvasDocument, lineOfSightFilter, tokenDataFor } from "./canvas";

export const router = new Router("sceneRouter");

const SCENE_LOOKUP: ResolveSceneOptions = { byName: true, flags: ["active", "viewed"], fallback: [] };

/** The embedded collection fields of a scene: the canvas types, plus each one of the Foundry version. */
function embeddedFields(scene: any): string[] {
    const embedded = scene?.constructor?.metadata?.embedded ?? {};
    const own = Object.values(embedded).filter((f): f is string => typeof f === "string");
    return [...new Set([...Object.keys(COLLECTION_MAP), ...own])];
}

/** Scene data for a claimed user. A player gets each embedded collection through the get-canvas-documents rule. */
export function serializeSceneFor(scene: any, user: User): any {
    const result: any = serializeWithPermission(scene, user);
    if (!result || user.isGM) return result;
    for (const field of embeddedFields(scene)) {
        if (!Array.isArray(result[field])) continue;
        const collection = scene[field];
        const inSight = field === "tokens" ? lineOfSightFilter(scene, user) : null;
        const live = (entry: any) => typeof collection?.get === "function" ? collection.get(entry?._id) : null;
        // An entry with no live document cannot pass the rule, thus it is removed.
        result[field] = result[field].filter((entry: any) => {
            const doc = live(entry);
            return !!doc && canUserSeeCanvasDocument(doc, field, user) && (!inSight || inSight(doc));
        });
        if (field === "tokens") {
            result[field] = result[field].map((entry: any) => tokenDataFor(live(entry), entry, user));
        }
    }
    return result;
}

function sourceText(scene: any): string {
    return JSON.stringify(scene._source ?? scene.toObject());
}

function isValidationError(error: unknown): boolean {
    const cls = (foundry as any).data?.validation?.DataModelValidationError;
    return typeof cls === "function" && error instanceof cls;
}

router.addRoute({
    actionType: "get-scene",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received get-scene request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-scene-result");
            if (shouldReturn) return;

            let result: any;

            if (data.all) {
                const scenes = game.scenes?.contents || [];
                if (user) {
                    result = scenes.map(s => serializeSceneFor(s, user)).filter(Boolean);
                } else {
                    result = scenes.map(s => deepSerializeEntity(s));
                }
            } else {
                const scene = resolveScene(data, SCENE_LOOKUP);
                if (!scene) {
                    socketManager?.send({
                        type: "get-scene-result",
                        requestId: data.requestId,
                        error: "Scene not found",
                        data: null
                    });
                    return;
                }

                if (user) {
                    result = serializeSceneFor(scene, user);
                    if (!result) {
                        socketManager?.send({
                            type: "get-scene-result",
                            requestId: data.requestId,
                            error: `User '${user.name}' does not have permission to view this scene`,
                            data: null
                        });
                        return;
                    }
                } else {
                    result = deepSerializeEntity(scene);
                }
            }

            socketManager?.send({
                type: "get-scene-result",
                requestId: data.requestId,
                data: result
            });
        } catch (error) {
            ModuleLogger.error(`Error getting scene:`, error);
            socketManager?.send({
                type: "get-scene-result",
                requestId: data.requestId,
                error: (error as Error).message,
                data: null
            });
        }
    }
});

router.addRoute({
    actionType: "create-scene",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received create-scene request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "create-scene-result");
            if (shouldReturn) return;

            if (user) {
                if (!(user as any).can("SCENE_CREATE") && !user.isGM) {
                    throw new Error(`User '${user.name}' does not have permission to create scenes`);
                }
            }

            assertScriptBehaviorWriteAllowed({ documentName: "Scene" }, data.data, data);

            const scene = await (Scene as any).create(data.data);
            if (!scene) {
                throw new Error("Failed to create scene");
            }

            socketManager?.send({
                type: "create-scene-result",
                requestId: data.requestId,
                data: scene.toObject()
            });
        } catch (error) {
            ModuleLogger.error(`Error creating scene:`, error);
            socketManager?.send({
                type: "create-scene-result",
                requestId: data.requestId,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "update-scene",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received update-scene request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "update-scene-result");
            if (shouldReturn) return;

            const scene = resolveScene(data, SCENE_LOOKUP);
            if (!scene) {
                throw new Error("Scene not found");
            }

            if (user) {
                assertWritePermission(scene, user, "update");
            }

            assertScriptBehaviorWriteAllowed(scene, data.data, data);

            let sceneData = { ...data.data };

            // v14 moved background and foreground from Scene to Level documents.
            // Translate the legacy keys into an embedded Level update.
            if (getFoundryVersionMajor() >= 14 && ('background' in sceneData || 'foreground' in sceneData)) {
                const levelUpdate: Record<string, any> = {};
                if ('background' in sceneData) { levelUpdate.background = sceneData.background; delete sceneData.background; }
                if ('foreground' in sceneData) { levelUpdate.foreground = { src: sceneData.foreground }; delete sceneData.foreground; }
                const firstLevel = (scene as any).firstLevel;
                if (firstLevel) {
                    await scene.updateEmbeddedDocuments('Level', [{ _id: firstLevel.id, ...levelUpdate }]);
                }
            }

            const before = sourceText(scene);
            try {
                await scene.update(sceneData);
            } catch (renderErr) {
                // scene.update() can throw a PixiJS render error after the server stored
                // the data. Only a change of the scene source proves that the write landed.
                const stored = game.scenes?.get(scene.id);
                if (!stored || isValidationError(renderErr) || sourceText(stored) === before) throw renderErr;
                ModuleLogger.warn(`Scene update had a rendering error, but Foundry saved the data:`, renderErr);
            }

            const updated = game.scenes?.get(scene.id);

            socketManager?.send({
                type: "update-scene-result",
                requestId: data.requestId,
                data: updated ? updated.toObject() : scene.toObject()
            });
        } catch (error) {
            ModuleLogger.error(`Error updating scene:`, error);
            socketManager?.send({
                type: "update-scene-result",
                requestId: data.requestId,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "delete-scene",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received delete-scene request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "delete-scene-result");
            if (shouldReturn) return;

            const scene = resolveScene(data, SCENE_LOOKUP);
            if (!scene) {
                throw new Error("Scene not found");
            }

            if (user) {
                assertWritePermission(scene, user, "delete");
            }

            await scene.delete();

            socketManager?.send({
                type: "delete-scene-result",
                requestId: data.requestId,
                success: true
            });
        } catch (error) {
            ModuleLogger.error(`Error deleting scene:`, error);
            socketManager?.send({
                type: "delete-scene-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});

router.addRoute({
    actionType: "switch-scene",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received switch-scene request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "switch-scene-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "switch scenes");
            }

            const scene = resolveScene(data, SCENE_LOOKUP);
            if (!scene) {
                throw new Error("Scene not found");
            }

            await scene.activate();

            socketManager?.send({
                type: "switch-scene-result",
                requestId: data.requestId,
                success: true,
                data: scene.toObject()
            });
        } catch (error) {
            ModuleLogger.error(`Error switching scene:`, error);
            socketManager?.send({
                type: "switch-scene-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message
            });
        }
    }
});
