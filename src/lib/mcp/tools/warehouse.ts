// PR-47 (T-75): warehouses and their Mengantar pickup address, through src/lib/warehouses.ts as the
// admin page does. The Mengantar API key is never read or written here.
// ADR-045: before the store saves its own key, the origin search runs on adsbook.id's key and a
// warehouse is saved with its origin only (as in the admin); the pickup address is registered in
// the store's own account, and only with its own key, never the platform's.
import { z } from "zod/v4";
import { getRuntimeEnv } from "../../env.ts";
import { fetchProviderLocations } from "../../location-search.ts";
import { MengantarClient } from "../../mengantar-client.ts";
import { getProviderConfig } from "../../provider-config.ts";
import { metered, PlatformMengantarLimitError, quoteMengantarConfig } from "../../../platform/platform-mengantar.ts";
import {
  addWarehouse,
  listWarehouses,
  setPrimaryWarehouse,
  updateWarehouse,
  WarehouseError,
  type Warehouse,
} from "../../warehouses.ts";
import { defineTool, McpToolError, type McpToolContext } from "./define.ts";

const NO_KEY = "API key Mengantar belum disimpan. Minta pemilik toko mengisinya di admin › Profil (Pengiriman), lalu ulangi.";

/** The store's own account, for the pickup address; null until the store saves its key (the warehouse keeps its origin only). */
async function pickupRegistrar(ctx: McpToolContext) {
  const config = (await getProviderConfig(ctx.db, ctx.locals)).mengantar;
  if (!config.apiKey) return null;
  const client = new MengantarClient(config.apiKey, config.baseUrl);
  return (input: Parameters<MengantarClient["ensurePickupAddress"]>[0]) => client.ensurePickupAddress(input);
}

const view = (row: Warehouse) => ({
  id: String(row.id),
  name: row.name,
  contact_name: row.contact_name,
  contact_phone: row.contact_phone,
  origin_area_id: row.origin_area_id,
  origin_label: row.origin_label,
  address: row.address,
  city: row.city,
  province: row.province,
  primary: row.is_primary,
  active: row.is_active,
  ready: row.ready,
  served_provinces: row.served_provinces,
});

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof WarehouseError) throw new McpToolError(error.message);
    throw error;
  }
}

const fields = {
  name: z.string().min(1).max(120).describe("e.g. Gudang Depok"),
  contact_name: z.string().min(1).max(120).describe("Person the courier calls at pickup"),
  contact_phone: z.string().min(9).max(20).describe("9-15 digits, e.g. 081234567890"),
  origin_area_id: z.string().min(1).max(120).describe("id from locations_search"),
  origin_label: z.string().max(300).describe("label from locations_search"),
  city: z.string().min(1).max(120).describe("city from locations_search"),
  province: z.string().min(1).max(120).describe("province from locations_search"),
  address: z.string().min(1).max(500).describe("Street, number, RT/RW, landmark"),
};

export const warehouseTools = [
  defineTool({
    name: "locations_search",
    title: "Search pickup area",
    description:
      "Finds a Mengantar sub-district (kecamatan/kelurahan) for a warehouse origin. Pass the chosen item's id, label, city and province to warehouses_add.",
    permission: "mcp:warehouse:write",
    readOnly: true,
    input: z.object({ query: z.string().min(3).max(100).describe("Kecamatan or kelurahan name, optionally with the city") }),
    async run(ctx, args) {
      const config = await quoteMengantarConfig(ctx.db, getRuntimeEnv(ctx.locals));
      if (!config.apiKey) throw new McpToolError(NO_KEY);
      const client = new MengantarClient(config.apiKey, config.baseUrl);
      const search = metered(ctx.db, config, (keyword: string) => client.searchAddress(keyword), "search");
      const payload = await fetchProviderLocations((keyword) => search(keyword).catch((error: unknown) => {
        if (error instanceof PlatformMengantarLimitError) throw new McpToolError(error.message);
        throw error;
      }), {
        search: args.query,
        city: "",
        province: "",
        resolve: false,
      });
      return {
        items: payload.items
          .filter((item) => item.id)
          .slice(0, 20)
          .map((item) => ({ id: item.id, label: item.label, city: item.city_name || item.city, province: item.province_name || item.province, postal_code: item.postal_code })),
      };
    },
  }),
  defineTool({
    name: "warehouses_list",
    title: "List warehouses",
    description: "The store's warehouses. A physical store needs one primary, active and ready (origin and pickup set) before it opens.",
    permission: "mcp:warehouse:write",
    readOnly: true,
    input: z.object({}),
    async run(ctx) {
      return { warehouses: (await listWarehouses(ctx.db)).map(view) };
    },
  }),
  defineTool({
    name: "warehouses_add",
    title: "Add warehouse",
    description: "Adds a warehouse; with the store's own Mengantar key its pickup address is registered there too (without it the origin alone is saved, and the pickup is registered when the key is saved). The store's first warehouse becomes its primary.",
    permission: "mcp:warehouse:write",
    input: z.object(fields),
    async run(ctx, args) {
      const id = await guarded(async () => addWarehouse(ctx.db, args, await pickupRegistrar(ctx)));
      const saved = (await listWarehouses(ctx.db)).find((row) => row.id === id);
      return { warehouse: saved ? view(saved) : { id: String(id) } };
    },
  }),
  defineTool({
    name: "warehouses_update",
    title: "Update warehouse",
    description: "Changes a warehouse; fields left out keep their value. With the store's own Mengantar key the pickup address there is updated too.",
    permission: "mcp:warehouse:write",
    input: z.object({ warehouse_id: z.string().regex(/^\d+$/).describe("From warehouses_list"), ...z.object(fields).partial().shape }),
    async run(ctx, args) {
      const id = Number(args.warehouse_id);
      const current = (await listWarehouses(ctx.db)).find((row) => row.id === id);
      if (!current) throw new McpToolError(`Gudang ${args.warehouse_id} tidak ada di toko ini.`);
      const { warehouse_id: _id, ...changes } = args;
      await guarded(async () => updateWarehouse(ctx.db, id, { ...current, ...changes }, await pickupRegistrar(ctx)));
      const saved = (await listWarehouses(ctx.db)).find((row) => row.id === id);
      return { warehouse: saved ? view(saved) : { id: args.warehouse_id } };
    },
  }),
  defineTool({
    name: "warehouses_set_primary",
    title: "Set primary warehouse",
    description: "Makes an active, ready warehouse the store's primary origin.",
    permission: "mcp:warehouse:write",
    input: z.object({ warehouse_id: z.string().regex(/^\d+$/) }),
    async run(ctx, args) {
      await guarded(() => setPrimaryWarehouse(ctx.db, Number(args.warehouse_id)));
      return { warehouses: (await listWarehouses(ctx.db)).map(view) };
    },
  }),
];
