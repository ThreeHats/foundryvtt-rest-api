import { Router } from "./baseRouter";
import { ModuleLogger } from "../../utils/logger";
import { assertGM, assertWritePermission, hasPermission } from "../../utils/permissions";

export const router = new Router("tableRouter");

function findTable(identifier: string): any | null {
  if (!identifier) return null;

  const byId = game.tables?.get(identifier);
  if (byId) return byId;

  const byName = game.tables?.find((t: any) => t.name?.toLowerCase() === identifier.toLowerCase());
  return byName || null;
}

/**
 * A player with no access to a table gets the reply for a table that does not
 * exist, so the error does not confirm the table or give its name.
 */
function requireTable(identifier: string, user: User | null): any {
  const table = findTable(identifier);
  if (!table || (user && !user.isGM && !hasPermission(table, user, "LIMITED"))) {
    throw new Error(`Table not found: ${identifier}`);
  }
  return table;
}

function serializeTableSummary(table: any): object {
  return {
    id: table.id,
    uuid: table.uuid,
    name: table.name,
    img: table.img || null,
    description: table.description || "",
    formula: table.formula || "",
    replacement: !!table.replacement,
    displayRoll: !!table.displayRoll,
    resultsCount: table.results?.size ?? table.results?.contents?.length ?? 0
  };
}

function serializeTableResult(result: any): object {
  // From v13 a result has `name`, `description` and `documentUuid`. The v12 fields
  // are deprecated getters there, thus this code computes their values.
  const modern = "description" in result;
  const uuid = result.documentUuid ?? null;
  const parsed: any = modern && uuid ? (foundry.utils as any).parseUuid(uuid) : null;
  return {
    id: result.id,
    type: result.type,
    name: modern ? result.name ?? null : null,
    text: (modern ? (result.type === "text" ? result.description : result.name) : result.text) ?? "",
    img: result.img || null,
    weight: result.weight,
    range: result.range,
    drawn: !!result.drawn,
    documentCollection: modern
      ? parsed?.collection?.metadata?.id ?? parsed?.type ?? ""
      : result.documentCollection ?? null,
    documentId: modern ? parsed?.id ?? null : result.documentId ?? null,
    documentUuid: uuid
  };
}

function assertTableRead(table: any, user: User | null): void {
  if (user && !hasPermission(table, user, "OBSERVER")) {
    throw new Error(`User '${user.name}' does not have permission to view table '${table.name}'`);
  }
}

router.addHandledRoute({
  actionType: "tables",
  resultType: "tables-result",
  handler: async (_data, { user }) => {
    ModuleLogger.info(`Received tables list request`);

    let tables = game.tables?.contents || [];
    if (user) {
      tables = tables.filter((t: any) => hasPermission(t, user, "OBSERVER"));
    }

    return {
      tables: tables.map((t: any) => serializeTableSummary(t))
    };
  }
});

router.addHandledRoute({
  actionType: "get-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received get-table request for: ${data.tableId}`);

    const table = requireTable(data.tableId, user);
    assertTableRead(table, user);

    return {
      table: {
        ...serializeTableSummary(table),
        results: (table.results?.contents || []).map((r: any) => serializeTableResult(r))
      }
    };
  }
});

router.addHandledRoute({
  actionType: "roll-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received roll-table request for: ${data.tableId}`);

    const table = requireTable(data.tableId, user);
    // A draw writes: it flips drawn state on a no-replacement table and posts
    // chat as the GM. So a non-GM needs OWNER, not OBSERVER.
    if (user && !user.isGM) {
      assertWritePermission(table, user, "draw from");
    }

    const draw = await table.draw({ displayChat: data.displayChat !== false });

    return {
      tableId: table.id,
      total: draw?.roll?.total ?? null,
      formula: draw?.roll?.formula ?? table.formula ?? null,
      results: (draw?.results || []).map((r: any) => serializeTableResult(r))
    };
  }
});

router.addHandledRoute({
  actionType: "create-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received create-table request:`, data);

    if (user) {
      assertGM(user, "create rollable tables");
    }

    // The relay always inserts `data: {}`, so it overrides the top-level fields
    // only when it has content.
    const hasDataOverride = data.data && typeof data.data === "object" && Object.keys(data.data).length > 0;
    const tableData: any = hasDataOverride ? { ...data.data } : {
      name: data.name,
      description: data.description,
      formula: data.formula,
      replacement: data.replacement,
      displayRoll: data.displayRoll,
      img: data.img,
      results: data.results
    };

    // Strip undefined fields so Foundry applies its own defaults
    Object.keys(tableData).forEach(key => {
      if (tableData[key] === undefined) delete tableData[key];
    });

    if (!tableData.name) {
      throw new Error("Table 'name' is required");
    }

    const table = await (RollTable as any).create(tableData);
    if (!table) {
      throw new Error("Failed to create table");
    }

    return {
      table: {
        ...serializeTableSummary(table),
        results: (table.results?.contents || []).map((r: any) => serializeTableResult(r))
      }
    };
  }
});

router.addHandledRoute({
  actionType: "update-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received update-table request for: ${data.tableId}`);

    if (user) {
      assertGM(user, "update rollable tables");
    }

    const table = findTable(data.tableId);
    if (!table) {
      throw new Error(`Table not found: ${data.tableId}`);
    }

    if (!data.data || typeof data.data !== "object") {
      throw new Error("Update 'data' object is required");
    }

    await table.update(data.data);

    return {
      table: serializeTableSummary(table)
    };
  }
});

router.addHandledRoute({
  actionType: "delete-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received delete-table request for: ${data.tableId}`);

    if (user) {
      assertGM(user, "delete rollable tables");
    }

    const table = findTable(data.tableId);
    if (!table) {
      throw new Error(`Table not found: ${data.tableId}`);
    }

    const tableId = table.id;
    await table.delete();

    return {
      tableId,
      message: "Table deleted"
    };
  }
});

router.addHandledRoute({
  actionType: "get-table-results",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received get-table-results request for: ${data.tableId}`);

    const table = requireTable(data.tableId, user);
    assertTableRead(table, user);

    return {
      tableId: table.id,
      results: (table.results?.contents || []).map((r: any) => serializeTableResult(r))
    };
  }
});

router.addHandledRoute({
  actionType: "reset-table",
  handler: async (data, { user }) => {
    ModuleLogger.info(`Received reset-table request for: ${data.tableId}`);

    const table = requireTable(data.tableId, user);

    if (user) {
      assertWritePermission(table, user, "reset");
    }

    await table.reset();

    return {
      tableId: table.id,
      message: "Table reset"
    };
  }
});
