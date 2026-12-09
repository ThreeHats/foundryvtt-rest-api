import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, serializeWithPermission, assertWritePermission } from "../../utils/permissions";


export const router = new Router("effectsRouter");

// CONFIG.statusEffects is an Array on v12, v13 and v14. The Object branch is a guard only.
function statusEffectList(): any[] {
    const effects: any = CONFIG.statusEffects;
    return Array.isArray(effects) ? effects : Object.values(effects ?? {});
}

function effectsWithStatus(actor: any, statusId: string): any[] {
    return (actor.effects?.contents ?? Array.from(actor.effects ?? []))
        .filter((e: any) => e.statuses?.has(statusId));
}

// Registered outside init: CONFIG is only read at call time.
router.addRoute({
    actionType: "get-status-effects",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received get-status-effects request`);

        try {
            const effects = statusEffectList().map((s: any) => ({
                id: s.id,
                name: s.name || s.label || s.id,
                icon: s.icon || s.img || null,
            }));

            socketManager?.send({
                type: "get-status-effects-result",
                requestId: data.requestId,
                data: { effects },
            });
        } catch (error) {
            ModuleLogger.error(`Error in get-status-effects:`, error);
            socketManager?.send({
                type: "get-status-effects-result",
                requestId: data.requestId,
                error: (error as Error).message,
            });
        }
    }
});

Hooks.once('init', () => {

    router.addRoute({
        actionType: "get-effects",
        handler: async (data, context) => {
            const socketManager = context?.socketManager;
            ModuleLogger.info(`Received get-effects request:`, data);

            try {
                const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-effects-result");
                if (shouldReturn) return;

                const { uuid } = data;
                if (!uuid) throw new Error("uuid is required");

                const document: any = await fromUuid(uuid);
                if (!document) throw new Error(`Document not found with UUID: ${uuid}`);

                const actor = document.actor || document;

                if (user) {
                    const serialized = serializeWithPermission(actor, user);
                    if (!serialized) {
                        throw new Error(`User '${user.name}' does not have permission to view '${actor.name}'`);
                    }
                }

                const effects = actor.effects?.map((e: any) => ({
                    id: e.id,
                    uuid: e.uuid,
                    name: e.name || e.label,
                    // icon is a deprecated getter from v12 on.
                    icon: e.img ?? e.icon,
                    disabled: e.disabled,
                    duration: e.duration,
                    statuses: Array.from(e.statuses || []),
                    // v14 moved the changes into system.
                    changes: e.system?.changes ?? e.changes ?? [],
                    origin: e.origin,
                })) || [];

                socketManager?.send({
                    type: "get-effects-result",
                    requestId: data.requestId,
                    data: {
                        uuid: actor.uuid,
                        effects,
                    },
                });

            } catch (error) {
                ModuleLogger.error(`Error in get-effects:`, error);
                socketManager?.send({
                    type: "get-effects-result",
                    requestId: data.requestId,
                    error: (error as Error).message,
                });
            }
        }
    });

    router.addRoute({
        actionType: "add-effect",
        handler: async (data, context) => {
            const socketManager = context?.socketManager;
            ModuleLogger.info(`Received add-effect request:`, data);

            try {
                const { user, shouldReturn } = resolveRequestUser(data, socketManager, "add-effect-result");
                if (shouldReturn) return;

                const { uuid, statusId, effectData } = data;
                if (!uuid) throw new Error("uuid is required");
                if (!statusId && !effectData) throw new Error("Either statusId or effectData is required");

                const document: any = await fromUuid(uuid);
                if (!document) throw new Error(`Document not found with UUID: ${uuid}`);

                const actor = document.actor || document;

                if (user) {
                    assertWritePermission(actor, user, "add effects to");
                }

                let createdEffect: any;

                if (statusId) {
                    const statusEffect = statusEffectList().find((s: any) => s.id === statusId);
                    if (!statusEffect) {
                        throw new Error(`Unknown status effect: '${statusId}'. Available: ${statusEffectList().map((s: any) => s.id).join(', ')}`);
                    }

                    const existing = actor.effects?.find((e: any) => e.statuses?.has(statusId));
                    if (existing) {
                        throw new Error(`Actor '${actor.name}' already has status '${statusId}'`);
                    }

                    // toggleStatusEffect creates the effect with the static id of
                    // the status (dnd5e: "dnd5eblinded0000"). A plain create gives
                    // a second effect for the same status in dnd5e on v13.
                    await actor.toggleStatusEffect(statusId, { active: true });
                    // No effect is no error: a system can keep a status outside ActiveEffect.
                    createdEffect = actor.effects?.find((e: any) => e.statuses?.has(statusId));
                } else if (effectData) {
                    const created = await actor.createEmbeddedDocuments("ActiveEffect", [effectData]);
                    createdEffect = created?.[0];
                    if (!createdEffect) {
                        throw new Error(`Could not create the effect on actor '${actor.name}'`);
                    }
                }

                socketManager?.send({
                    type: "add-effect-result",
                    requestId: data.requestId,
                    data: {
                        uuid: actor.uuid,
                        effect: createdEffect ? {
                            id: createdEffect.id,
                            uuid: createdEffect.uuid,
                            name: createdEffect.name || createdEffect.label,
                            icon: createdEffect.img ?? createdEffect.icon,
                            statuses: Array.from(createdEffect.statuses || []),
                        } : null,
                    },
                });

            } catch (error) {
                ModuleLogger.error(`Error in add-effect:`, error);
                socketManager?.send({
                    type: "add-effect-result",
                    requestId: data.requestId,
                    error: (error as Error).message,
                });
            }
        }
    });

    router.addRoute({
        actionType: "remove-effect",
        handler: async (data, context) => {
            const socketManager = context?.socketManager;
            ModuleLogger.info(`Received remove-effect request:`, data);

            try {
                const { user, shouldReturn } = resolveRequestUser(data, socketManager, "remove-effect-result");
                if (shouldReturn) return;

                const { uuid, effectId, statusId } = data;
                if (!uuid) throw new Error("uuid is required");
                if (!effectId && !statusId) throw new Error("Either effectId or statusId is required");

                const document: any = await fromUuid(uuid);
                if (!document) throw new Error(`Document not found with UUID: ${uuid}`);

                const actor = document.actor || document;

                if (user) {
                    assertWritePermission(actor, user, "remove effects from");
                }

                let removedIds: string[] = [];

                if (statusId) {
                    const effects = effectsWithStatus(actor, statusId);
                    if (!effects.length) {
                        throw new Error(`Status '${statusId}' not found on actor '${actor.name}'`);
                    }
                    removedIds = effects.map((e: any) => e.id);

                    // The toggle throws for a status that CONFIG does not have.
                    const statusEffect = statusEffectList().find((s: any) => s.id === statusId);
                    if (statusEffect) {
                        await actor.toggleStatusEffect(statusId, { active: false });
                    }
                    // The toggle can keep an effect: one with a second status, or one
                    // without the static id. Delete each of them, so the status goes.
                    const remaining = effectsWithStatus(actor, statusId).map((e: any) => e.id);
                    if (remaining.length) {
                        await actor.deleteEmbeddedDocuments("ActiveEffect", remaining);
                    }
                } else if (effectId) {
                    const effect = actor.effects?.get(effectId);
                    if (!effect) {
                        throw new Error(`Effect with ID '${effectId}' not found on actor '${actor.name}'`);
                    }
                    await actor.deleteEmbeddedDocuments("ActiveEffect", [effectId]);
                    removedIds = [effectId];
                }

                socketManager?.send({
                    type: "remove-effect-result",
                    requestId: data.requestId,
                    data: {
                        uuid: actor.uuid,
                        removedEffectId: removedIds[0] ?? null,
                        removedEffectIds: removedIds,
                    },
                });

            } catch (error) {
                ModuleLogger.error(`Error in remove-effect:`, error);
                socketManager?.send({
                    type: "remove-effect-result",
                    requestId: data.requestId,
                    error: (error as Error).message,
                });
            }
        }
    });

});
