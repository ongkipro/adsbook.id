import {
  SELLER_BANK_OPTIONS,
  isSellerBankCode,
  type SellerBankCode,
} from "./payment-brand.ts";

export type SellerBankAccountInput = {
  bankCode: SellerBankCode;
  bankName: string;
  accountHolder: string;
  accountNumber: string;
  isActive: boolean;
};

const ACCOUNT_HOLDER_PATTERN = /^[\p{L} .'-]+$/u;
const ACCOUNT_NUMBER_PATTERN = /^\d{6,24}$/;
export function parseSellerBankAccountInput(value: unknown): SellerBankAccountInput {
  if (!value || typeof value !== "object") {
    throw new Error("Data rekening bank tidak valid.");
  }
  const row = value as Record<string, unknown>;
  const bankCode = String(row.bank_code || row.bankCode || "").trim().toUpperCase();
  const accountHolder = String(row.account_holder || row.accountHolder || "")
    .trim()
    .replace(/\s+/g, " ");
  const accountNumber = String(
    row.account_number || row.accountNumber || "",
  ).trim();

  if (!isSellerBankCode(bankCode)) {
    throw new Error("Jenis bank belum didukung.");
  }
  if (
    accountHolder.length < 2 ||
    accountHolder.length > 100 ||
    !ACCOUNT_HOLDER_PATTERN.test(accountHolder)
  ) {
    throw new Error(
      "Nama penerima hanya boleh berisi 2 sampai 100 huruf, spasi, titik, apostrof, atau tanda hubung.",
    );
  }
  if (!ACCOUNT_NUMBER_PATTERN.test(accountNumber)) {
    throw new Error(
      "Nomor rekening harus berisi 6 sampai 24 digit angka tanpa spasi atau tanda baca.",
    );
  }

  return {
    bankCode,
    bankName:
      SELLER_BANK_OPTIONS.find((bank) => bank.code === bankCode)?.label || bankCode,
    accountHolder,
    accountNumber,
    isActive: row.is_active === undefined ? true : Boolean(row.is_active),
  };
}

export function sellerBankDuplicateKey(
  bankCode: string,
  accountNumber: string,
) {
  return `${bankCode.trim().toUpperCase()}:${accountNumber.replace(/\D/g, "")}`;
}

export const SELLER_BANK_ACCOUNTS_MAX = 20;

/** A refusal the admin route and the MCP tool both show as is. */
export class SellerBankAccountError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Adds one account at the end of the list: the cap and the duplicate check, then the insert.
 * The one add path for `POST /api/admin/seller-bank-accounts` and MCP `bank_accounts_add` (PR-48).
 */
export async function addSellerBankAccount(database: D1Database, storeId: number, input: SellerBankAccountInput): Promise<void> {
  const count = await database
    .prepare("SELECT COUNT(*) AS total FROM seller_bank_accounts WHERE store_id = ?")
    .bind(storeId)
    .first<{ total: number }>();
  if (Number(count?.total || 0) >= SELLER_BANK_ACCOUNTS_MAX) {
    throw new SellerBankAccountError(`Maksimal ${SELLER_BANK_ACCOUNTS_MAX} rekening bank per store.`, 409);
  }
  const duplicate = await database
    .prepare("SELECT id FROM seller_bank_accounts WHERE store_id = ? AND bank_code = ? AND account_number = ? LIMIT 1")
    .bind(storeId, input.bankCode, input.accountNumber)
    .first();
  if (duplicate) throw new SellerBankAccountError("Rekening bank tersebut sudah tersimpan.", 409);
  const now = new Date().toISOString();
  await database
    .prepare(
      `INSERT INTO seller_bank_accounts (
        store_id, bank_code, account_holder, account_number, is_active, display_order, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(display_order), -1) + 1 FROM seller_bank_accounts WHERE store_id = ?), ?, ?)`,
    )
    .bind(storeId, input.bankCode, input.accountHolder, input.accountNumber, input.isActive ? 1 : 0, storeId, now, now)
    .run();
}

