import {
    WriteOperation,
    WRITE_OPERATION_NAMES,
    assertDocumentWriteAllowed,
    assertAttributeWriteAllowed,
    assertScriptBehaviorWriteAllowed
} from "../../utils/permissions";

/**
 * A route declares this when the caller names the document to write, and thus
 * picks the document class. `Router.reflect` runs the class rule from the
 * declaration before it calls the handler, so a handler that forgets the rule
 * cannot let the write through.
 */
export interface DocumentWriteSpec {
    /** The verb given to assertDocumentWriteAllowed. */
    operation: WriteOperation
    /** Request fields that hold a uuid, or an array of uuids. */
    uuidFields?: string[]
    /** Request field that holds a document class name, for a create with no uuid yet. */
    documentTypeField?: string
    /** The document class the route always writes, when the caller cannot pick it. */
    documentType?: string
    /** Request field that holds a caller-named attribute path. */
    attributeField?: string
    /** True when `data.selected` can stand in for a uuid. */
    allowsSelected?: boolean
    /** Request field that holds the data that the route writes to the document. */
    dataField?: string
}

/**
 * Runs at import time, because routers declare their routes at import time.
 * A bad declaration must break the build and the tests, never a live world.
 */
export function assertValidWriteSpec(actionType: string, spec: DocumentWriteSpec): void {
    if (!WRITE_OPERATION_NAMES.includes(spec.operation)) {
        throw new Error(
            `Route '${actionType}' declares the unknown write operation '${spec.operation}'. ` +
            `Use one of: ${WRITE_OPERATION_NAMES.join(", ")}`
        );
    }
    if (spec.uuidFields?.some(field => typeof field !== "string" || !field)) {
        throw new Error(`Route '${actionType}' declares an empty uuid field name`);
    }
    const namesATarget = (spec.uuidFields?.length ?? 0) > 0 || !!spec.documentTypeField || !!spec.documentType;
    if (!namesATarget) {
        throw new Error(
            `Route '${actionType}' declares writesDocuments but names no target. ` +
            `Give it uuidFields, documentTypeField, documentType, or a mix`
        );
    }
}

/** Every document the request names through the declared fields. */
async function resolveDeclaredTargets(data: any, spec: DocumentWriteSpec): Promise<any[]> {
    const targets: any[] = [];

    for (const field of spec.uuidFields ?? []) {
        const value = data?.[field];
        for (const uuid of Array.isArray(value) ? value : [value]) {
            if (typeof uuid !== "string" || !uuid) continue;
            try {
                const document = await fromUuid(uuid as any);
                if (document) targets.push(document);
            } catch {
                // The handler reports an unresolvable uuid. A write cannot follow one.
            }
        }
    }

    // Push both: the routes differ on which one they write.
    if (spec.allowsSelected && data?.selected) {
        for (const token of (canvas as any)?.tokens?.controlled ?? []) {
            if (token?.document) targets.push(token.document);
            if (token?.actor) targets.push(token.actor);
        }
    }

    return targets;
}

/**
 * The class rule for every document the request names. A request that names
 * none cannot write, so it passes here and fails in the handler.
 */
export async function runDocumentWriteGuard(data: any, spec: DocumentWriteSpec): Promise<void> {
    const assertClassRule = (document: any) => {
        assertDocumentWriteAllowed(document, data, spec.operation);
        if (spec.dataField) {
            assertScriptBehaviorWriteAllowed(document, data?.[spec.dataField], data);
        }
    };

    if (spec.documentType) {
        assertClassRule({ documentName: spec.documentType });
    }

    if (spec.documentTypeField) {
        assertClassRule({ documentName: data?.[spec.documentTypeField] });
    }

    for (const document of await resolveDeclaredTargets(data, spec)) {
        assertClassRule(document);
        if (spec.attributeField) {
            assertAttributeWriteAllowed(document, data?.[spec.attributeField], spec.operation);
        }
    }
}
