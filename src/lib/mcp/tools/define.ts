// The MCP tool shape, apart from server.ts so tool modules can import it without a cycle.
import type { z } from "zod/v4";
import type { AdminRole } from "../../auth.ts";
import type { McpPermission } from "../grants.ts";

export type McpToolContext = {
  locals: App.Locals;
  db: D1Database;
  request: Request;
  origin: string;
  username: string;
  role: AdminRole;
  permissions: McpPermission[];
  nowMs: number;
};

/** A refusal the AI should read and act on (validation, missing permission). Not logged as a failure. */
export class McpToolError extends Error {}

export type McpTool<Shape extends z.ZodRawShape = z.ZodRawShape> = {
  name: string;
  title: string;
  description: string;
  permission: McpPermission;
  input: z.ZodObject<Shape>;
  readOnly?: boolean;
  run: (ctx: McpToolContext, args: z.infer<z.ZodObject<Shape>>) => Promise<unknown>;
};

/** Typed helper so each tool's `run` sees its own argument type. */
export const defineTool = <Shape extends z.ZodRawShape>(tool: McpTool<Shape>) => tool as unknown as McpTool;

