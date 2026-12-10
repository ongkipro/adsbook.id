// PR-47 (T-75): warehouses and their Mengantar pickup address, through src/lib/warehouses.ts as the
// admin page does. The Mengantar API key is never read or written here: without it, writes refuse.
import { z } from "zod/v4";
import { fetchProviderLocations } from "../../location-search.ts";
import { MengantarClient } from "../../mengantar-client.ts";
import { getProviderConfig } from "../../provider-config.ts";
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

async function mengantar(ctx: McpToolContext): Promise<MengantarClient> {
  const config = (await getProviderConfig(ctx.db, ctx.locals)).mengantar;
  if (!config.apiKey) throw new McpToolError(NO_KEY);
  return new MengantarClient(config.apiKey, config.baseUrl);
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
      "Finds a Mengantar sub-district (kecamatan/kelurahan) for a warehouse origin. Pass the chosen item's id, label, city and province to warehouses_add. Needs the store's Mengantar API key.",
    permission: "mcp:warehouse:write",
    readOnly: true,
    input: z.object({ query: z.string().min(3).max(100).describe("Kecamatan or kelurahan name, optionally with the city") }),
    async run(ctx, args) {
      const client = await mengantar(ctx);
      const payload = await fetchProviderLocations((keyword) => client.searchAddress(keyword), {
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
    description: "Adds a warehouse and registers its pickup address at Mengantar. The store's first warehouse becomes its primary.",
    permission: "mcp:warehouse:write",
    input: z.object(fields),
    async run(ctx, args) {
      const client = await mengantar(ctx);
      const id = await guarded(() => addWarehouse(ctx.db, args, (input) => client.ensurePickupAddress(input)));
      const saved = (await listWarehouses(ctx.db)).find((row) => row.id === id);
      return { warehouse: saved ? view(saved) : { id: String(id) } };
    },
  }),
  defineTool({
    name: "warehouses_update",
    title: "Update warehouse",
    description: "Changes a warehouse; fields left out keep their value. The pickup address at Mengantar is updated too.",
    permission: "mcp:warehouse:write",
    input: z.object({ warehouse_id: z.string().regex(/^\d+$/).describe("From warehouses_list"), ...z.object(fields).partial().shape }),
    async run(ctx, args) {
      const id = Number(args.warehouse_id);
      const current = (await listWarehouses(ctx.db)).find((row) => row.id === id);
      if (!current) throw new McpToolError(`Gudang ${args.warehouse_id} tidak ada di toko ini.`);
      const { warehouse_id: _id, ...changes } = args;
      const client = await mengantar(ctx);
      await guarded(() =>
        updateWarehouse(ctx.db, id, { ...current, ...changes }, (input) => client.ensurePickupAddress(input)),
      );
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
