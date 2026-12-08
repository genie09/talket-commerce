import { createHash } from "node:crypto";
import type { RowDataPacket } from "mysql2";
import type { Pool } from "mysql2/promise";

// PLAN.md 5절 테이블 초안. 금액은 BIGINT 원 단위 정수, 금액 행마다 currency.
// 원장 행(shares, accruals, reversals, withholdings, payouts, recoveries)은 추가만 한다.
// 상태가 바뀌는 운영 행(settlements, holds 등)은 별도 테이블에 둔다.

// 자식 → 부모 순서. 비울 때 이 순서를 쓴다.
export const tables = [
  "recon_results",
  "recon_runs",
  "pg_records",
  "payouts",
  "settlement_items",
  "recoveries",
  "holds",
  "withholdings",
  "settlement_transfers",
  "settlements",
  "adjustments",
  "reversals",
  "accruals",
  "share_reductions",
  "shares",
  "share_targets",
  "rule_recipients",
  "rule_bundles",
  "adjustment_policies",
  "partner_contracts",
  "partners",
  "intake_events",
] as const;

// 이전 스키마에 있던 테이블. 스키마를 다시 만들 때 지운다.
const retiredTables = ["settlement_accruals"];

const statements = [
  // 이벤트 수신함. 이벤트 id가 멱등 키다.
  `CREATE TABLE IF NOT EXISTS intake_events (
    id VARCHAR(64) NOT NULL,
    type VARCHAR(32) NOT NULL,
    order_id VARCHAR(64) NULL,
    payload JSON NOT NULL,
    occurred_at DATETIME(3) NOT NULL,
    received_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    processed_at DATETIME(3) NULL,
    last_error VARCHAR(200) NULL,
    PRIMARY KEY (id),
    KEY intake_events_order (order_id, occurred_at)
  ) ENGINE=InnoDB`,

  // 파트너와 세무 4축. 지급 차단 조건(명의, 휴·폐업, 서류)은 지급만 막는다.
  `CREATE TABLE IF NOT EXISTS partners (
    id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    seller_legal_category VARCHAR(32) NOT NULL,
    seller_entity_type VARCHAR(32) NOT NULL,
    business_registration_type VARCHAR(32) NOT NULL,
    vat_tax_type VARCHAR(32) NOT NULL,
    registration_middle_digits CHAR(2) NULL,
    account_holder_matches TINYINT NOT NULL DEFAULT 1,
    business_status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    documents_status VARCHAR(16) NOT NULL DEFAULT 'APPROVED',
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id)
  ) ENGINE=InnoDB`,

  // 계약은 버전 관리. 결제 시점 버전을 적용한다.
  `CREATE TABLE IF NOT EXISTS partner_contracts (
    id BIGINT NOT NULL AUTO_INCREMENT,
    partner_id VARCHAR(64) NOT NULL,
    version INT NOT NULL,
    trade_model VARCHAR(32) NOT NULL,
    settlement_method VARCHAR(16) NOT NULL,
    settlement_cycle VARCHAR(16) NOT NULL,
    effective_from DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY partner_contracts_version (partner_id, version),
    CONSTRAINT partner_contracts_partner FOREIGN KEY (partner_id) REFERENCES partners (id)
  ) ENGINE=InnoDB`,

  // 규칙 묶음. position 순서대로 보고 첫 매치에서 멈춘다. 상품·파트너·상품군·옵션은 match_conditions.
  // 고쳐도 과거 몫에는 안 닿는다.
  `CREATE TABLE IF NOT EXISTS rule_bundles (
    id BIGINT NOT NULL AUTO_INCREMENT,
    name VARCHAR(100) NOT NULL,
    position INT NOT NULL,
    match_conditions JSON NOT NULL,
    effective_from DATETIME(3) NOT NULL,
    effective_to DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY rule_bundles_position (position)
  ) ENGINE=InnoDB`,

  // 묶음 안의 수신자. kind는 RATE(bps, 하한·상한) / FIXED(정액) / REMAINDER(나머지).
  // recipient_ref는 파트너 id, 'platform', 또는 '@product_partner'(줄의 카탈로그 주인).
  `CREATE TABLE IF NOT EXISTS rule_recipients (
    id BIGINT NOT NULL AUTO_INCREMENT,
    bundle_id BIGINT NOT NULL,
    recipient_ref VARCHAR(64) NOT NULL,
    role VARCHAR(32) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    rate_bps INT NULL,
    fixed_amount BIGINT NULL,
    min_amount BIGINT NULL,
    max_amount BIGINT NULL,
    position INT NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY rule_recipients_role (bundle_id, recipient_ref, role),
    CONSTRAINT rule_recipients_bundle FOREIGN KEY (bundle_id) REFERENCES rule_bundles (id)
  ) ENGINE=InnoDB`,

  // 몫 대상(결제 × 줄 또는 배송비). 발생 시점 재료와 사실(확정·회차 종료)을 담는 운영 행이다.
  // 금액의 진실은 shares·share_reductions·accruals다. 이 행은 발생 처리의 잠금 지점이기도 하다.
  `CREATE TABLE IF NOT EXISTS share_targets (
    id BIGINT NOT NULL AUTO_INCREMENT,
    payment_id VARCHAR(64) NOT NULL,
    order_id VARCHAR(64) NOT NULL,
    target_type VARCHAR(16) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    partner_id VARCHAR(64) NOT NULL,
    product_kind VARCHAR(32) NULL,
    session_id VARCHAR(64) NULL,
    claim_deadline_at DATETIME(3) NULL,
    departure_at DATETIME(3) NULL,
    bound_line_ids JSON NULL,
    base_amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    paid_at DATETIME(3) NOT NULL,
    confirmed_at DATETIME(3) NULL,
    session_ended_at DATETIME(3) NULL,
    fully_refunded_at DATETIME(3) NULL,
    accrued_at DATETIME(3) NULL,
    -- 구매자 공급 (줄마다 공급자 한 명). 결제 때 계약의 거래 모델로 정한다: 직매입이면 플랫폼, 아니면 카탈로그 주인.
    trade_model VARCHAR(32) NOT NULL,
    buyer_supplier_id VARCHAR(64) NOT NULL,
    buyer_supply_amount BIGINT NOT NULL,
    buyer_vat_amount BIGINT NOT NULL,
    buyer_document VARCHAR(16) NOT NULL,
    buyer_business_number VARCHAR(16) NULL,
    buyer_warning VARCHAR(64) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY share_targets_target (payment_id, target_type, target_id),
    KEY share_targets_order (order_id, target_type, target_id),
    KEY share_targets_session (session_id),
    KEY share_targets_pending (accrued_at, fully_refunded_at)
  ) ENGINE=InnoDB`,

  // 몫. PAID(또는 PAYMENT_CAPTURED) 때 줄·배송비마다 수신자별 금액과 세무 스냅샷을 얼린다.
  // 예약금·잔금·구독 갱신처럼 한 줄에 결제가 여럿이라 유니크에 payment_id를 넣는다.
  `CREATE TABLE IF NOT EXISTS shares (
    id BIGINT NOT NULL AUTO_INCREMENT,
    event_id VARCHAR(64) NOT NULL,
    order_id VARCHAR(64) NOT NULL,
    payment_id VARCHAR(64) NOT NULL,
    target_type VARCHAR(16) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    product_id VARCHAR(64) NULL,
    recipient_id VARCHAR(64) NOT NULL,
    role VARCHAR(32) NOT NULL,
    bundle_id BIGINT NULL,
    contract_id BIGINT NULL,
    rule_kind VARCHAR(16) NOT NULL,
    rate_bps INT NULL,
    quantity INT NOT NULL,
    base_amount BIGINT NOT NULL,
    amount BIGINT NOT NULL,
    tax_category VARCHAR(16) NOT NULL,
    supply_amount BIGINT NOT NULL,
    vat_amount BIGINT NOT NULL,
    tax_document VARCHAR(16) NOT NULL,
    supply_role VARCHAR(24) NOT NULL,
    currency CHAR(3) NOT NULL,
    seller_legal_category VARCHAR(32) NULL,
    seller_entity_type VARCHAR(32) NULL,
    business_registration_type VARCHAR(32) NULL,
    vat_tax_type VARCHAR(32) NULL,
    registration_middle_digits CHAR(2) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY shares_target_recipient_role (payment_id, target_type, target_id, recipient_id, role),
    KEY shares_order (order_id),
    KEY shares_recipient (recipient_id),
    CONSTRAINT shares_event FOREIGN KEY (event_id) REFERENCES intake_events (id)
  ) ENGINE=InnoDB`,

  // 발생 전 환불로 줄어든 몫. 수신자별, 남은 몫 비례. 발생 = 몫 − 이 행들의 합.
  `CREATE TABLE IF NOT EXISTS share_reductions (
    id BIGINT NOT NULL AUTO_INCREMENT,
    share_id BIGINT NOT NULL,
    event_id VARCHAR(64) NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    reduced_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY share_reductions_event_share (event_id, share_id),
    KEY share_reductions_share (share_id),
    CONSTRAINT share_reductions_share_fk FOREIGN KEY (share_id) REFERENCES shares (id),
    CONSTRAINT share_reductions_event FOREIGN KEY (event_id) REFERENCES intake_events (id)
  ) ENGINE=InnoDB`,

  // 발생. 몫 하나에 발생 하나. 일부 환불 뒤 확정이면 남은 금액만.
  `CREATE TABLE IF NOT EXISTS accruals (
    id BIGINT NOT NULL AUTO_INCREMENT,
    share_id BIGINT NOT NULL,
    event_id VARCHAR(64) NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    accrued_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY accruals_share (share_id),
    KEY accruals_recipient (recipient_id, accrued_at),
    CONSTRAINT accruals_share_fk FOREIGN KEY (share_id) REFERENCES shares (id)
  ) ENGINE=InnoDB`,

  // 역분개. 발생 뒤 환불. 같은 이벤트가 같은 발생을 두 번 되돌리지 않는다.
  `CREATE TABLE IF NOT EXISTS reversals (
    id BIGINT NOT NULL AUTO_INCREMENT,
    accrual_id BIGINT NOT NULL,
    event_id VARCHAR(64) NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    reason VARCHAR(32) NOT NULL,
    reversed_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY reversals_event_accrual (event_id, accrual_id),
    KEY reversals_recipient (recipient_id),
    CONSTRAINT reversals_accrual FOREIGN KEY (accrual_id) REFERENCES accruals (id),
    CONSTRAINT reversals_event FOREIGN KEY (event_id) REFERENCES intake_events (id)
  ) ENGINE=InnoDB`,

  // 조정 정책. 공제를 누가 받는지 사유·귀책·파트너·상품군으로 고른다. position 순서, 첫 매치.
  // 고쳐도 과거 조정 행에는 안 닿는다. 조정 행이 policy_id를 남긴다.
  `CREATE TABLE IF NOT EXISTS adjustment_policies (
    id BIGINT NOT NULL AUTO_INCREMENT,
    name VARCHAR(100) NOT NULL,
    position INT NOT NULL,
    match_conditions JSON NOT NULL,
    action VARCHAR(16) NOT NULL,
    to_ref VARCHAR(64) NULL,
    effective_from DATETIME(3) NOT NULL,
    effective_to DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    KEY adjustment_policies_position (position)
  ) ENGINE=InnoDB`,

  // 수신자 간 조정 (노션 일별공제/환급). 환불에 딸려 오고, 한 이벤트의 행 합은 0이다.
  // 이벤트 시각에 바로 빚이 된다 (공제 시점 = 취소 완료 시점).
  `CREATE TABLE IF NOT EXISTS adjustments (
    id BIGINT NOT NULL AUTO_INCREMENT,
    event_id VARCHAR(64) NOT NULL,
    payment_id VARCHAR(64) NOT NULL,
    target_type VARCHAR(16) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    reason VARCHAR(64) NOT NULL,
    policy_id BIGINT NOT NULL,
    position INT NOT NULL,
    adjusted_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY adjustments_event_position (event_id, position),
    KEY adjustments_recipient (recipient_id, adjusted_at),
    CONSTRAINT adjustments_event FOREIGN KEY (event_id) REFERENCES intake_events (id)
  ) ENGINE=InnoDB`,

  // 정산 건. 저장하는 것은 단계(DRAFT / REQUESTED / CANCELED)뿐이다.
  // 일부지급·보류·완료는 수취인 지급 건과 지급기록에서 계산한다 (domain settlement.ts).
  `CREATE TABLE IF NOT EXISTS settlements (
    id BIGINT NOT NULL AUTO_INCREMENT,
    partner_id VARCHAR(64) NOT NULL,
    name VARCHAR(200) NOT NULL,
    method VARCHAR(16) NOT NULL,
    phase VARCHAR(16) NOT NULL,
    period_start DATETIME(3) NULL,
    period_end DATETIME(3) NULL,
    scheduled_payout_on CHAR(10) NOT NULL,
    edit_deadline_at DATETIME(3) NOT NULL,
    currency CHAR(3) NOT NULL,
    requested_at DATETIME(3) NULL,
    canceled_at DATETIME(3) NULL,
    cancel_reason VARCHAR(200) NULL,
    created_at DATETIME(3) NOT NULL,
    -- 파트너·기간마다 살아 있는 정기정산은 하나. 취소한 건은 키에서 빠져 같은 기간을 다시 만들 수 있다.
    regular_key VARCHAR(100) AS (
      CASE WHEN method = 'REGULAR' AND phase <> 'CANCELED' THEN CONCAT(partner_id, '|', DATE_FORMAT(period_start, '%Y-%m-%d %H:%i:%s')) END
    ) STORED,
    PRIMARY KEY (id),
    UNIQUE KEY settlements_regular_period (regular_key),
    KEY settlements_phase (phase, edit_deadline_at),
    CONSTRAINT settlements_partner_fk FOREIGN KEY (partner_id) REFERENCES partners (id)
  ) ENGINE=InnoDB`,

  // 사후 회수. 이미 지급한 수취인 건에서 돌려받을 금액. 회수하면 collected_at을 채운다.
  `CREATE TABLE IF NOT EXISTS recoveries (
    id BIGINT NOT NULL AUTO_INCREMENT,
    settlement_id BIGINT NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    reason VARCHAR(32) NOT NULL,
    opened_at DATETIME(3) NOT NULL,
    collected_at DATETIME(3) NULL,
    PRIMARY KEY (id),
    KEY recoveries_recipient (recipient_id),
    CONSTRAINT recoveries_settlement FOREIGN KEY (settlement_id) REFERENCES settlements (id)
  ) ENGINE=InnoDB`,

  // 정산 건에 들어간 원장 행 (발생·역분개·원천징수·조정). PLAN의 settlement_accruals를 넓혔다.
  // 한 원장 행은 활성 정산 건 하나에만 들어간다: active는 1 또는 NULL이고 (item_type, item_id, active)가 유니크다.
  // 수동정산으로 옮기거나 정산 건을 취소하면 행을 지우지 않고 active를 NULL로 바꿔 이력을 남긴다.
  `CREATE TABLE IF NOT EXISTS settlement_items (
    id BIGINT NOT NULL AUTO_INCREMENT,
    settlement_id BIGINT NOT NULL,
    item_type VARCHAR(16) NOT NULL,
    item_id BIGINT NOT NULL,
    target_ref BIGINT NOT NULL,
    origin_accrual_id BIGINT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    occurred_at DATETIME(3) NOT NULL,
    route VARCHAR(16) NOT NULL,
    recovery_id BIGINT NULL,
    active TINYINT NULL DEFAULT 1,
    included_at DATETIME(3) NOT NULL,
    released_at DATETIME(3) NULL,
    release_reason VARCHAR(200) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY settlement_items_once (item_type, item_id, active),
    KEY settlement_items_settlement (settlement_id, recipient_id),
    KEY settlement_items_origin (origin_accrual_id),
    CONSTRAINT settlement_items_settlement_fk FOREIGN KEY (settlement_id) REFERENCES settlements (id),
    CONSTRAINT settlement_items_recovery_fk FOREIGN KEY (recovery_id) REFERENCES recoveries (id)
  ) ENGINE=InnoDB`,

  // 수취인별 지급 건. 수정 마감(수동정산은 발행) 때 금액을 고정한다. 플랫폼은 지급 건이 없다.
  // 마감 뒤에 붙은 LATE 행은 amount를 고치지 않고 지급할 금액(payable)에서 계산한다.
  `CREATE TABLE IF NOT EXISTS settlement_transfers (
    id BIGINT NOT NULL AUTO_INCREMENT,
    settlement_id BIGINT NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY settlement_transfers_recipient (settlement_id, recipient_id),
    KEY settlement_transfers_recipient_id (recipient_id),
    CONSTRAINT settlement_transfers_settlement FOREIGN KEY (settlement_id) REFERENCES settlements (id)
  ) ENGINE=InnoDB`,

  // 원천징수. 몫 비율 안에서 빼지 않고 발생에 붙는 별도 행 (seller-type.md).
  // 발생 때 한 행(reversal_id NULL), 역분개마다 차액 행(음수)을 더한다. 발생별 합 = 남은 발생액에 대한 원천징수액.
  // 세율은 행에 복사한다. 지급(5단계)은 발생 − 역분개 + 조정 − 원천징수를 보낸다.
  `CREATE TABLE IF NOT EXISTS withholdings (
    id BIGINT NOT NULL AUTO_INCREMENT,
    source_key VARCHAR(40) NOT NULL,
    accrual_id BIGINT NOT NULL,
    reversal_id BIGINT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    base_amount BIGINT NOT NULL,
    income_tax BIGINT NOT NULL,
    local_tax BIGINT NOT NULL,
    rate_bps INT NOT NULL,
    currency CHAR(3) NOT NULL,
    withheld_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY withholdings_source (source_key),
    KEY withholdings_recipient (recipient_id),
    CONSTRAINT withholdings_accrual FOREIGN KEY (accrual_id) REFERENCES accruals (id),
    CONSTRAINT withholdings_reversal FOREIGN KEY (reversal_id) REFERENCES reversals (id)
  ) ENGINE=InnoDB`,

  // 지급기록. 분할 지급이면 행이 여럿. 실패도 행으로 남긴다. external_ref(이체 증빙)가 멱등 키다.
  `CREATE TABLE IF NOT EXISTS payouts (
    id BIGINT NOT NULL AUTO_INCREMENT,
    transfer_id BIGINT NOT NULL,
    recipient_id VARCHAR(64) NOT NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    result VARCHAR(16) NOT NULL,
    external_ref VARCHAR(128) NOT NULL,
    paid_at DATETIME(3) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE KEY payouts_external_ref (transfer_id, external_ref),
    KEY payouts_recipient (recipient_id),
    CONSTRAINT payouts_transfer_fk FOREIGN KEY (transfer_id) REFERENCES settlement_transfers (id)
  ) ENGINE=InnoDB`,

  // 보류. 해제는 released_at만 채운다. 사유·처리 시각을 남긴다.
  `CREATE TABLE IF NOT EXISTS holds (
    id BIGINT NOT NULL AUTO_INCREMENT,
    scope VARCHAR(16) NOT NULL,
    target_id VARCHAR(64) NOT NULL,
    reason VARCHAR(200) NOT NULL,
    held_at DATETIME(3) NOT NULL,
    released_at DATETIME(3) NULL,
    PRIMARY KEY (id),
    KEY holds_target (scope, target_id)
  ) ENGINE=InnoDB`,

  // PG 원본 기록 (CSV 픽스처).
  `CREATE TABLE IF NOT EXISTS pg_records (
    id BIGINT NOT NULL AUTO_INCREMENT,
    pg_tx_id VARCHAR(128) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    order_id VARCHAR(64) NULL,
    amount BIGINT NOT NULL,
    currency CHAR(3) NOT NULL,
    occurred_at DATETIME(3) NOT NULL,
    source_file VARCHAR(200) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY pg_records_tx (pg_tx_id, kind)
  ) ENGINE=InnoDB`,

  // 대사·검사 배치 실행. 같은 run id로 다시 돌리면 결과를 갈아 끼운다 (운영 행, 원장 아님).
  `CREATE TABLE IF NOT EXISTS recon_runs (
    id VARCHAR(64) NOT NULL,
    window_from DATETIME(3) NOT NULL,
    window_to DATETIME(3) NOT NULL,
    summary JSON NOT NULL,
    ran_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id)
  ) ENGINE=InnoDB`,

  // 대사 결과. 양쪽 / 우리만 / PG만 / 금액 불일치.
  `CREATE TABLE IF NOT EXISTS recon_results (
    id BIGINT NOT NULL AUTO_INCREMENT,
    run_id VARCHAR(64) NOT NULL,
    classification VARCHAR(16) NOT NULL,
    kind VARCHAR(16) NOT NULL,
    match_key VARCHAR(128) NOT NULL,
    our_amount BIGINT NULL,
    pg_amount BIGINT NULL,
    currency CHAR(3) NOT NULL,
    event_ids JSON NOT NULL,
    note VARCHAR(200) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY recon_results_key (run_id, kind, match_key),
    KEY recon_results_run (run_id, classification),
    CONSTRAINT recon_results_run_fk FOREIGN KEY (run_id) REFERENCES recon_runs (id)
  ) ENGINE=InnoDB`,
];

// 프로토타입이라 마이그레이션 대신, 스키마 문장이 바뀌면 테이블을 지우고 다시 만든다.
const schemaHash = createHash("sha256").update(statements.join("\n")).digest("hex");

export async function ensureSchema(pool: Pool): Promise<void> {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS schema_meta (id TINYINT NOT NULL, hash CHAR(64) NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB",
  );
  const [rows] = await pool.query<RowDataPacket[]>("SELECT hash FROM schema_meta WHERE id = 1");
  if (rows[0]?.hash === schemaHash) return;

  await dropAll(pool);
  for (const statement of statements) {
    await pool.query(statement);
  }
  await pool.query("REPLACE INTO schema_meta (id, hash) VALUES (1, ?)", [schemaHash]);
}

async function dropAll(pool: Pool): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of [...tables, ...retiredTables]) {
      await connection.query(`DROP TABLE IF EXISTS ${table}`);
    }
  } finally {
    await connection.query("SET FOREIGN_KEY_CHECKS = 1");
    connection.release();
  }
}

// 테스트용. 운영 앱 계정에는 원장 테이블 DELETE 권한을 주지 않는다 (PLAN 8절).
export async function truncateAll(pool: Pool): Promise<void> {
  const connection = await pool.getConnection();
  try {
    await connection.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of tables) {
      await connection.query(`TRUNCATE TABLE ${table}`);
    }
  } finally {
    await connection.query("SET FOREIGN_KEY_CHECKS = 1");
    connection.release();
  }
}
