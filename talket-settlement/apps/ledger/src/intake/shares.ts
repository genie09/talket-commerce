import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";

export type ShareRow = {
  id: number;
  eventId: string;
  paymentId: string;
  targetType: string;
  targetId: string;
  recipientId: string;
  role: string;
  ruleKind: string;
  rateBps: number | null;
  baseAmount: number;
  amount: number;
  currency: string;
  bundleId: number | null;
  contractId: number | null;
  businessRegistrationType: string | null;
  vatTaxType: string | null;
  taxCategory: string;
  supplyAmount: number;
  vatAmount: number;
  taxDocument: string;
  supplyRole: string;
};

type Row = RowDataPacket & {
  id: number;
  event_id: string;
  payment_id: string;
  target_type: string;
  target_id: string;
  recipient_id: string;
  role: string;
  rule_kind: string;
  rate_bps: number | null;
  base_amount: number;
  amount: number;
  currency: string;
  bundle_id: number | null;
  contract_id: number | null;
  business_registration_type: string | null;
  vat_tax_type: string | null;
  tax_category: string;
  supply_amount: number;
  vat_amount: number;
  tax_document: string;
  supply_role: string;
};

export async function readSharesOfPayment(db: Pool | PoolConnection, paymentId: string): Promise<ShareRow[]> {
  const [rows] = await db.query<Row[]>("SELECT * FROM shares WHERE payment_id = ? ORDER BY id", [paymentId]);
  return rows.map((row) => ({
    id: Number(row.id),
    eventId: row.event_id,
    paymentId: row.payment_id,
    targetType: row.target_type,
    targetId: row.target_id,
    recipientId: row.recipient_id,
    role: row.role,
    ruleKind: row.rule_kind,
    rateBps: row.rate_bps,
    baseAmount: Number(row.base_amount),
    amount: Number(row.amount),
    currency: row.currency,
    bundleId: row.bundle_id === null ? null : Number(row.bundle_id),
    contractId: row.contract_id === null ? null : Number(row.contract_id),
    businessRegistrationType: row.business_registration_type,
    vatTaxType: row.vat_tax_type,
    taxCategory: row.tax_category,
    supplyAmount: Number(row.supply_amount),
    vatAmount: Number(row.vat_amount),
    taxDocument: row.tax_document,
    supplyRole: row.supply_role,
  }));
}
