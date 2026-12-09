import { WebSocketManager } from "../webSocketManager";
import { ModuleLogger } from "../../utils/logger";
import { resolveUser } from "../../utils/permissions";
import {
    DocumentWriteSpec,
    assertValidWriteSpec,
    runDocumentWriteGuard
} from "./documentWriteGuard";


export interface HandlerContext {
    socketManager: WebSocketManager
}


export interface RouteI {
    actionType: string
    handler: (data: any, context: HandlerContext | undefined) => void
    /** Result envelope type. Defaults to `${actionType}-result`. */
    resultType?: string
    /**
     * Set it when the caller names the document to write. `reflect` then runs
     * the document-class rule before the handler. See documentWriteGuard.ts.
     */
    writesDocuments?: DocumentWriteSpec
}

export interface HandledContext {
    socketManager: WebSocketManager | undefined
    /** The user named by `data.userId`, or null when the request claims none. */
    user: User | null
}

export interface HandledRouteI {
    actionType: string
    /** Result envelope type. Defaults to `${actionType}-result`. */
    resultType?: string
    /** See RouteI.writesDocuments. */
    writesDocuments?: DocumentWriteSpec
    /**
     * Returns the success payload. The wrapper stamps `type` and `requestId`
     * over it and turns a throw into `{ type, requestId, error }`.
     */
    handler: (data: any, context: HandledContext) => Promise<Record<string, any>> | Record<string, any>
}

interface RouterI {
    title: string,
    routes: RouteI[]
}

/** One wrapper per route, so a second `reflect` call registers the same function. */
const guardedHandlers = new WeakMap<RouteI, RouteI["handler"]>();

/**
 * The document-class rule runs here, before the handler, and the handler never
 * runs when it throws. The handler is not asked to call the rule, thus it
 * cannot skip it.
 */
function guardedHandler(route: RouteI): RouteI["handler"] {
    const spec = route.writesDocuments;
    if (!spec) return route.handler;

    const cached = guardedHandlers.get(route);
    if (cached) return cached;

    const resultType = route.resultType ?? `${route.actionType}-result`;
    const wrapped = async (data: any, context: HandlerContext | undefined) => {
        try {
            await runDocumentWriteGuard(data, spec);
        } catch (error) {
            ModuleLogger.error(`Refused ${route.actionType}:`, error);
            context?.socketManager?.send({
                type: resultType,
                requestId: data?.requestId,
                error: (error as Error)?.message ?? String(error)
            });
            return;
        }
        return route.handler(data, context);
    };

    guardedHandlers.set(route, wrapped);
    return wrapped;
}

export class Router implements RouterI {
    title: string
    routes: RouteI[]

    constructor(title: string, routes: RouteI[] = []) {
        this.title = title;
        this.routes = routes;
    }

    addRoute(route: RouteI) {
        if (route.writesDocuments) {
            assertValidWriteSpec(route.actionType, route.writesDocuments);
        }
        this.routes.push(
            route
        )
    }

    /**
     * Register a route through the shared wrapper, which owns the try/catch,
     * the `userId` resolution, and the response envelope. An unknown `userId`
     * fails the same way as a thrown error.
     */
    addHandledRoute(route: HandledRouteI) {
        const resultType = route.resultType ?? `${route.actionType}-result`;
        this.addRoute({
            actionType: route.actionType,
            resultType,
            writesDocuments: route.writesDocuments,
            handler: async (data: any, context: HandlerContext | undefined) => {
                const socketManager = context?.socketManager;
                try {
                    let user: User | null = null;
                    if (data?.userId) {
                        user = resolveUser(data.userId);
                        if (!user) throw new Error(`User not found: ${data.userId}`);
                    }
                    const payload = await route.handler(data, { socketManager, user });
                    socketManager?.send({
                        ...payload,
                        type: resultType,
                        requestId: data?.requestId
                    });
                } catch (error) {
                    ModuleLogger.error(`Error in ${route.actionType}:`, error);
                    // A throw is not always an Error. An undefined `message`
                    // drops the key, and the relay reads that as a success.
                    socketManager?.send({
                        type: resultType,
                        requestId: data?.requestId,
                        error: (error as Error)?.message ?? String(error)
                    });
                }
            }
        });
    }

    /** The one chokepoint for both addRoute and addHandledRoute. */
    reflect(socketManager: WebSocketManager) {
        this.routes.forEach(
            (route: RouteI) => socketManager.reserveMessageType(route.actionType, guardedHandler(route))
        )
    }
}
