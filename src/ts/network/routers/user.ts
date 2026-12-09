import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { resolveRequestUser, assertGM, assertDocumentWriteAllowed } from "../../utils/permissions";

export const router = new Router("userRouter");

function resolveUserTarget(data: any): any | null {
    if (data.id) {
        return game.users?.get(data.id) ?? null;
    }
    if (data.name) {
        return game.users?.find(u => u.name?.toLowerCase() === data.name.toLowerCase()) ?? null;
    }
    return null;
}

const GAMEMASTER_ROLE = 4;

/** The top-level field of an update key such as `permissions.X` or `-=permissions`. */
function topLevelField(key: string): string {
    return key.replace(/^(-=|==)/, "").split(".")[0];
}

/** Foundry applies no limit in the GM browser, thus the role rule of BaseUser runs here. */
function assertRoleAllowed(user: any, role: unknown, operation: string): void {
    if (user.role >= GAMEMASTER_ROLE) return;
    if (!(Number(role) <= user.role)) {
        throw new Error(`User '${user.name}' has the role ${user.role} and cannot ${operation} a role above ${user.role}`);
    }
}

/** The update rules of BaseUser for a GM user below the Gamemaster role. */
function assertUserUpdateAllowed(user: any, target: any, changes: unknown): void {
    if (user.role >= GAMEMASTER_ROLE) return;
    if (changes === null || typeof changes !== "object") return;
    const entries = Object.entries(changes as Record<string, unknown>)
        .map(([key, value]) => [topLevelField(key), value] as const);

    const restricted = entries.find(([field]) => field === "permissions" || field === "passwordSalt");
    if (restricted) {
        throw new Error(
            `User '${user.name}' has the role ${user.role}. Only a Gamemaster (role 4) can change '${restricted[0]}'`
        );
    }
    if (target.role === GAMEMASTER_ROLE && entries.some(([field]) => field === "password")) {
        throw new Error(
            `User '${user.name}' has the role ${user.role}. Only a Gamemaster (role 4) can change the password of a Gamemaster`
        );
    }
    const role = entries.find(([field]) => field === "role");
    if (role) assertRoleAllowed(user, role[1], "set");
}

/** Safe fields only: no password, no salt. */
function serializeUser(u: any) {
    return {
        id: u.id,
        name: u.name,
        role: u.role,
        isGM: u.isGM,
        active: u.active,
        color: u.color ?? null,
        avatar: u.avatar ?? null,
        character: u.character ?? null,
    };
}

router.addRoute({
    actionType: "get-users",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received get-users request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-users-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "list users");
            }

            const users = game.users?.contents.map(serializeUser) || [];

            socketManager?.send({
                type: "get-users-result",
                requestId: data.requestId,
                data: users,
            });
        } catch (error) {
            ModuleLogger.error(`Error listing users:`, error);
            socketManager?.send({
                type: "get-users-result",
                requestId: data.requestId,
                error: (error as Error).message,
                data: null,
            });
        }
    }
});

router.addRoute({
    actionType: "get-user",
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received get-user request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "get-user-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "get user");
            }

            const target = resolveUserTarget(data);
            if (!target) {
                socketManager?.send({
                    type: "get-user-result",
                    requestId: data.requestId,
                    error: "User not found",
                    data: null,
                });
                return;
            }

            socketManager?.send({
                type: "get-user-result",
                requestId: data.requestId,
                data: serializeUser(target),
            });
        } catch (error) {
            ModuleLogger.error(`Error getting user:`, error);
            socketManager?.send({
                type: "get-user-result",
                requestId: data.requestId,
                error: (error as Error).message,
                data: null,
            });
        }
    }
});

router.addRoute({
    actionType: "create-user",
    // A User write needs user:write, the same as a User write through /create.
    writesDocuments: { operation: "create", documentType: "User" },
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received create-user request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "create-user-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "create users");
            }
            // reflect() runs the same rule from the declaration above. Called
            // here too, as apply-patch does, for a path that skips reflect.
            assertDocumentWriteAllowed({ documentName: "User" }, data, "create");

            if (!data.name) {
                throw new Error("User name is required");
            }

            const createData: any = {
                name: data.name,
                role: data.role ?? 1,
            };
            if (user) {
                assertRoleAllowed(user, createData.role, "create a user with");
            }
            if (data.password) {
                createData.password = data.password;
            }
            if (data.character) {
                // User#character needs a bare Actor _id, but callers pass a uuid.
                const raw = String(data.character);
                createData.character = raw.includes(".") ? raw.split(".").pop() : raw;
            }

            const created = await (User as any).create(createData);
            if (!created) {
                throw new Error("Failed to create user");
            }

            socketManager?.send({
                type: "create-user-result",
                requestId: data.requestId,
                data: serializeUser(created),
            });
        } catch (error) {
            ModuleLogger.error(`Error creating user:`, error);
            socketManager?.send({
                type: "create-user-result",
                requestId: data.requestId,
                error: (error as Error).message,
            });
        }
    }
});

router.addRoute({
    actionType: "update-user",
    writesDocuments: { operation: "update", documentType: "User" },
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received update-user request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "update-user-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "update users");
            }
            assertDocumentWriteAllowed({ documentName: "User" }, data, "update");

            const target = resolveUserTarget(data);
            if (!target) {
                throw new Error("User not found");
            }

            if (user) {
                assertUserUpdateAllowed(user, target, data.data);
            }

            if (data.data?.role !== undefined && data.data.role < 4 && target.role === 4) {
                const gmCount = game.users?.contents.filter(u => u.role === 4).length ?? 0;
                if (gmCount <= 1) {
                    throw new Error("Cannot demote the last GM user");
                }
            }

            await target.update(data.data);
            const updated = game.users?.get(target.id);

            socketManager?.send({
                type: "update-user-result",
                requestId: data.requestId,
                data: serializeUser(updated ?? target),
            });
        } catch (error) {
            ModuleLogger.error(`Error updating user:`, error);
            socketManager?.send({
                type: "update-user-result",
                requestId: data.requestId,
                error: (error as Error).message,
            });
        }
    }
});

router.addRoute({
    actionType: "delete-user",
    writesDocuments: { operation: "delete", documentType: "User" },
    handler: async (data, context) => {
        const socketManager = context?.socketManager;
        ModuleLogger.info(`Received delete-user request`);

        try {
            const { user, shouldReturn } = resolveRequestUser(data, socketManager, "delete-user-result");
            if (shouldReturn) return;

            if (user) {
                assertGM(user, "delete users");
            }
            assertDocumentWriteAllowed({ documentName: "User" }, data, "delete");

            const target = resolveUserTarget(data);
            if (!target) {
                throw new Error("User not found");
            }

            if (user) {
                assertRoleAllowed(user, target.role, "delete a user with");
            }

            if (target.id === game.user?.id) {
                throw new Error("Cannot delete the currently active GM user");
            }

            if (target.role === 4) {
                const gmCount = game.users?.contents.filter(u => u.role === 4).length ?? 0;
                if (gmCount <= 1) {
                    throw new Error("Cannot delete the last GM user");
                }
            }

            await target.delete();

            socketManager?.send({
                type: "delete-user-result",
                requestId: data.requestId,
                success: true,
            });
        } catch (error) {
            ModuleLogger.error(`Error deleting user:`, error);
            socketManager?.send({
                type: "delete-user-result",
                requestId: data.requestId,
                success: false,
                error: (error as Error).message,
            });
        }
    }
});
