// PR-48 (T-76): bank accounts for manual transfer. Add only: no MCP tool edits, reorders,
// deactivates or deletes an account, so an AI client can never redirect or remove where buyers pay.
import { z } from "zod/v4";
import { SELLER_BANK_OPTIONS } from "../../payment-brand.ts";
import { addSellerBankAccount, parseSellerBankAccountInput, SellerBankAccountError } from "../../seller-bank-account.ts";
import { defineTool, McpToolError } from "./define.ts";

const BANK_CODES = SELLER_BANK_OPTIONS.map((bank) => bank.code) as [string, ...string[]];

const mask = (number: string) => `•••• ${number.slice(-4)}`;

async function storeId(db: D1Database): Promise<number> {
  const store = await db.prepare("SELECT id FROM stores ORDER BY id LIMIT 1").first<{ id: number }>();
  if (!store) throw new Error("store row missing");
  return store.id;
}

async function listAccounts(db: D1Database) {
  const { results } = await db
    .prepare("SELECT id, bank_code, account_holder, account_number, is_active FROM seller_bank_accounts ORDER BY display_order, id")
    .all<{ id: number; bank_code: string; account_holder: string; account_number: string; is_active: number }>();
  return (results ?? []).map((row) => ({
    id: String(row.id),
    bank: SELLER_BANK_OPTIONS.find((bank) => bank.code === row.bank_code)?.label ?? row.bank_code,
    bank_code: row.bank_code,
    account_holder: row.account_holder,
    account_number: mask(row.account_number),
    active: row.is_active === 1,
  }));
}

export const bankTools = [
  defineTool({
    name: "bank_accounts_list",
    title: "List bank accounts",
    description: "The store's bank accounts for manual transfer, account numbers masked to the last 4 digits.",
    permission: "mcp:payment:write",
    readOnly: true,
    input: z.object({}),
    async run(ctx) {
      return { accounts: await listAccounts(ctx.db), supported_banks: SELLER_BANK_OPTIONS.map((bank) => ({ code: bank.code, name: bank.label })) };
    },
  }),
  defineTool({
    name: "bank_accounts_add",
    title: "Add bank account",
    description:
      "Adds a bank account buyers transfer to, validated like admin › Pembayaran. Ask the seller to confirm the bank, holder name and number before calling. Editing or removing an account is only possible in admin.",
    permission: "mcp:payment:write",
    input: z.object({
      bank_code: z.enum(BANK_CODES).describe("From bank_accounts_list supported_banks"),
      account_holder: z.string().min(2).max(100).describe("Name exactly as on the account"),
      account_number: z.string().regex(/^\d{6,24}$/).describe("Digits only"),
    }),
    async run(ctx, args) {
      let input;
      try {
        input = parseSellerBankAccountInput({ ...args, is_active: true });
      } catch (error) {
        throw new McpToolError(error instanceof Error ? error.message : "Data rekening bank tidak valid.");
      }
      try {
        await addSellerBankAccount(ctx.db, await storeId(ctx.db), input);
      } catch (error) {
        if (error instanceof SellerBankAccountError) throw new McpToolError(error.message);
        throw error;
      }
      return { saved: true, accounts: await listAccounts(ctx.db), admin_url: `${ctx.origin}/admin/payments` };
    },
  }),
];
