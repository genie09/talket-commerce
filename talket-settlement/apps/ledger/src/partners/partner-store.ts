import type {
  BusinessRegistrationType,
  SellerEntityType,
  SellerLegalCategory,
  SettlementMethod,
  TradeModel,
  VatTaxType,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";

export type PartnerInput = {
  id: string;
  name: string;
  sellerLegalCategory: SellerLegalCategory;
  sellerEntityType: SellerEntityType;
  businessRegistrationType: BusinessRegistrationType;
  vatTaxType: VatTaxType;
  registrationMiddleDigits?: string | null;
};

export type ContractInput = {
  partnerId: string;
  version: number;
  tradeModel: TradeModel;
  settlementMethod: SettlementMethod;
  settlementCycle: string;
  effectiveFrom: Date;
};

// 몫 행에 복사하는 세무 스냅샷 (seller-type.md). 파트너를 나중에 고쳐도 몫은 그대로다.
export type TaxSnapshot = {
  sellerLegalCategory: string;
  sellerEntityType: string;
  businessRegistrationType: string;
  vatTaxType: string;
  registrationMiddleDigits: string | null;
  contractId: number | null;
};

export async function createPartner(pool: Pool, input: PartnerInput): Promise<void> {
  await pool.query(
    `INSERT INTO partners
      (id, name, seller_legal_category, seller_entity_type, business_registration_type, vat_tax_type, registration_middle_digits)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      input.id,
      input.name,
      input.sellerLegalCategory,
      input.sellerEntityType,
      input.businessRegistrationType,
      input.vatTaxType,
      input.registrationMiddleDigits ?? null,
    ],
  );
}

export type PartnerTaxChange = Pick<
  PartnerInput,
  "sellerLegalCategory" | "sellerEntityType" | "businessRegistrationType" | "vatTaxType" | "registrationMiddleDigits"
>;

/**
 * 국세청 유형 변경 (예: 미등록 단체가 사업자 등록, 간이 → 일반 전환). 다음 판매부터만 영향이 있다.
 * 과거 몫·발생·원천징수 행은 판매 때 얼린 스냅샷을 쓰므로 다시 계산하지 않는다.
 */
export async function changePartnerTax(pool: Pool, partnerId: string, change: PartnerTaxChange): Promise<void> {
  await pool.query(
    `UPDATE partners SET seller_legal_category = ?, seller_entity_type = ?, business_registration_type = ?, vat_tax_type = ?,
            registration_middle_digits = ?
      WHERE id = ?`,
    [
      change.sellerLegalCategory,
      change.sellerEntityType,
      change.businessRegistrationType,
      change.vatTaxType,
      change.registrationMiddleDigits ?? null,
      partnerId,
    ],
  );
}

export type PayoutProfileChange = {
  accountHolderMatches?: boolean;
  businessStatus?: "ACTIVE" | "SUSPENDED" | "CLOSED";
  documentsStatus?: "APPROVED" | "PENDING" | "REJECTED";
};

/** 지급 차단 조건 (seller-type.md). 몫·발생에는 영향이 없고 지급만 막는다. */
export async function changePayoutProfile(pool: Pool, partnerId: string, change: PayoutProfileChange): Promise<void> {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (change.accountHolderMatches !== undefined) {
    sets.push("account_holder_matches = ?");
    args.push(change.accountHolderMatches ? 1 : 0);
  }
  if (change.businessStatus) {
    sets.push("business_status = ?");
    args.push(change.businessStatus);
  }
  if (change.documentsStatus) {
    sets.push("documents_status = ?");
    args.push(change.documentsStatus);
  }
  if (sets.length === 0) return;
  await pool.query(`UPDATE partners SET ${sets.join(", ")} WHERE id = ?`, [...args, partnerId]);
}

export async function createContract(pool: Pool, input: ContractInput): Promise<number> {
  const [result] = await pool.query(
    `INSERT INTO partner_contracts (partner_id, version, trade_model, settlement_method, settlement_cycle, effective_from)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [input.partnerId, input.version, input.tradeModel, input.settlementMethod, input.settlementCycle, input.effectiveFrom],
  );
  return Number((result as { insertId: number }).insertId);
}

type SnapshotRow = RowDataPacket & {
  id: string;
  seller_legal_category: string;
  seller_entity_type: string;
  business_registration_type: string;
  vat_tax_type: string;
  registration_middle_digits: string | null;
  contract_id: number | null;
};

/** 파트너별 세무 스냅샷과 결제 시점에 유효한 계약 버전. 파트너가 아닌 id는 결과에 없다. */
export async function readTaxSnapshots(
  connection: PoolConnection,
  partnerIds: readonly string[],
  at: Date,
): Promise<Map<string, TaxSnapshot>> {
  if (partnerIds.length === 0) return new Map();
  const [rows] = await connection.query<SnapshotRow[]>(
    `SELECT p.id, p.seller_legal_category, p.seller_entity_type, p.business_registration_type, p.vat_tax_type,
            p.registration_middle_digits,
            (SELECT c.id FROM partner_contracts c
              WHERE c.partner_id = p.id AND c.effective_from <= ?
              ORDER BY c.version DESC LIMIT 1) AS contract_id
       FROM partners p
      WHERE p.id IN (?)`,
    [at, [...partnerIds]],
  );
  return new Map(
    rows.map((row) => [
      row.id,
      {
        sellerLegalCategory: row.seller_legal_category,
        sellerEntityType: row.seller_entity_type,
        businessRegistrationType: row.business_registration_type,
        vatTaxType: row.vat_tax_type,
        registrationMiddleDigits: row.registration_middle_digits,
        contractId: row.contract_id === null ? null : Number(row.contract_id),
      },
    ]),
  );
}

/** 결제 시점에 유효한 계약의 거래 모델. 계약이 없는 파트너는 결과에 없다. */
export async function readTradeModels(
  connection: PoolConnection,
  partnerIds: readonly string[],
  at: Date,
): Promise<Map<string, TradeModel>> {
  if (partnerIds.length === 0) return new Map();
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT p.id,
            (SELECT c.trade_model FROM partner_contracts c
              WHERE c.partner_id = p.id AND c.effective_from <= ? ORDER BY c.version DESC LIMIT 1) AS trade_model
       FROM partners p WHERE p.id IN (?)`,
    [at, [...partnerIds]],
  );
  return new Map(rows.filter((row) => row.trade_model).map((row) => [String(row.id), row.trade_model as TradeModel]));
}
