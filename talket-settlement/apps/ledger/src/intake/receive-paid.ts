import {
  PLATFORM_RECIPIENT_ID,
  allocate,
  buyerSupply,
  checkPaidEvent,
  matchBundle,
  shareTax,
  targetsOf,
  type VatTaxType,
  type Allocation,
  type PaidEvent,
  type BuyerSupply,
  type ShareTarget,
  type TradeModel,
} from "@talket-settlement/domain";
import type { RowDataPacket } from "mysql2";
import type { Pool, PoolConnection } from "mysql2/promise";
import { readTaxSnapshots, readTradeModels } from "../partners/partner-store";
import { fail, succeed, type CommandResult } from "../result";
import { loadBundles } from "../rules/rule-store";
import { processEvent } from "./process-event";
import { readSharesOfPayment, type ShareRow } from "./shares";

// PAID·PAYMENT_CAPTURED 수신: 줄·배송비마다 규칙 묶음을 매칭해 수신자별 몫을 얼린다.
// - 이벤트는 먼저 수신함에 커밋한다 (process-event.ts). 몫 계산이 실패해도 이벤트는 남고 last_error에 이유를 적는다.
// - 몫과 몫 대상(share_targets)은 한 트랜잭션에서 전부 쓰거나 전혀 쓰지 않는다.
// - 같은 이벤트 재전달, 또는 같은 결제의 다른 이벤트 id는 이미 쓴 몫을 그대로 돌려준다.
//   규칙이 그 사이 바뀌어도 다시 계산하지 않는다.

type Planned = { target: ShareTarget; bundleId: number; allocations: Allocation[] };
type Supplied = { supplierId: string; tradeModel: TradeModel; supply: BuyerSupply };

export async function receivePaid(pool: Pool, event: PaidEvent): Promise<CommandResult<ShareRow[]>> {
  const checked = checkPaidEvent(event);
  if (!checked.ok) return fail(checked.reason);
  return processEvent(pool, event, event.orderId, {
    run: (connection) => writeShares(connection, event),
    replay: (connection) => readSharesOfPayment(connection, event.paymentId),
  });
}

async function writeShares(connection: PoolConnection, event: PaidEvent): Promise<CommandResult<ShareRow[]>> {
  const existing = await readSharesOfPayment(connection, event.paymentId);
  if (existing.length > 0) return succeed(existing, true);
  // 다음 결제(잔금·갱신)는 이미 첫 결제를 받은 주문에만 붙는다.
  if (event.type === "PAYMENT_CAPTURED") {
    const [paid] = await connection.query<RowDataPacket[]>(
      "SELECT 1 FROM intake_events WHERE order_id = ? AND type = 'PAID' AND processed_at IS NOT NULL LIMIT 1",
      [event.orderId],
    );
    if (paid.length === 0) return fail("order-not-paid");
  }

  const paidAt = new Date(event.occurredAt);
  const bundles = await loadBundles(connection, paidAt);
  const planned: Planned[] = [];
  for (const target of targetsOf(event)) {
    const bundle = matchBundle(bundles, target);
    if (!bundle) return fail(`no-rule:${target.targetType}:${target.targetId}`);
    const allocation = allocate(bundle, target);
    if (!allocation.ok) return fail(`${allocation.reason}:${target.targetType}:${target.targetId}`);
    planned.push({ target, bundleId: bundle.id, allocations: allocation.value });
  }

  const recipientIds = new Set(planned.flatMap((p) => p.allocations.map((a) => a.recipientId)));
  recipientIds.delete(PLATFORM_RECIPIENT_ID);
  const catalogIds = new Set(planned.map((p) => p.target.partnerId));
  const snapshots = await readTaxSnapshots(connection, [...new Set([...recipientIds, ...catalogIds])], paidAt);
  for (const id of recipientIds) {
    if (!snapshots.has(id)) return fail(`unknown-recipient:${id}`);
  }
  for (const id of catalogIds) {
    if (!snapshots.has(id)) return fail(`unknown-partner:${id}`);
  }

  // 구매자 공급: 줄마다 공급자 한 명. 결제 시점 계약이 직매입이면 플랫폼, 아니면 카탈로그 주인.
  const tradeModels = await readTradeModels(connection, [...catalogIds], paidAt);
  const supplied = new Map<string, Supplied>();
  for (const { target } of planned) {
    const tradeModel = tradeModels.get(target.partnerId);
    if (!tradeModel) return fail(`no-contract:${target.partnerId}`);
    const supplierId = tradeModel === "DIRECT_PURCHASE" ? PLATFORM_RECIPIENT_ID : target.partnerId;
    const supply = buyerSupply(target.amount, {
      supplierIsPlatform: supplierId === PLATFORM_RECIPIENT_ID,
      supplierVatType: (snapshots.get(supplierId)?.vatTaxType as VatTaxType | undefined) ?? null,
      taxCategory: target.taxCategory,
      buyerBusiness: event.buyerBusiness !== undefined,
    });
    supplied.set(`${target.targetType}|${target.targetId}`, { supplierId, tradeModel, supply });
  }

  for (const { target, bundleId, allocations } of planned) {
    for (const a of allocations) {
      const tax = snapshots.get(a.recipientId) ?? null;
      const supplierId = supplied.get(`${target.targetType}|${target.targetId}`)?.supplierId;
      const amounts = shareTax(a.amount, {
        platform: a.recipientId === PLATFORM_RECIPIENT_ID,
        buyerSupplier: a.recipientId === supplierId,
        vatTaxType: (tax?.vatTaxType as VatTaxType | undefined) ?? null,
        registrationMiddleDigits: tax?.registrationMiddleDigits ?? null,
        taxCategory: target.taxCategory,
      });
      await connection.query(
        `INSERT INTO shares
          (event_id, order_id, payment_id, target_type, target_id, product_id, recipient_id, role, bundle_id, contract_id,
           rule_kind, rate_bps, quantity, base_amount, amount, tax_category, supply_amount, vat_amount, tax_document, supply_role,
           currency, seller_legal_category, seller_entity_type, business_registration_type, vat_tax_type, registration_middle_digits)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          event.id,
          event.orderId,
          event.paymentId,
          target.targetType,
          target.targetId,
          target.productId,
          a.recipientId,
          a.role,
          bundleId,
          tax?.contractId ?? null,
          a.kind,
          a.rateBps,
          target.quantity,
          target.amount,
          a.amount,
          target.taxCategory,
          amounts.supplyAmount,
          amounts.vatAmount,
          amounts.document,
          amounts.supplyRole,
          event.currency,
          tax?.sellerLegalCategory ?? null,
          tax?.sellerEntityType ?? null,
          tax?.businessRegistrationType ?? null,
          tax?.vatTaxType ?? null,
          tax?.registrationMiddleDigits ?? null,
        ],
      );
    }
  }

  // 불변 조건: 한 대상의 몫 합 = 그 대상의 이번 결제액. 어긋나면 트랜잭션째 버린다.
  const [sums] = await connection.query<RowDataPacket[]>(
    `SELECT target_type, target_id, SUM(amount) AS total, MAX(base_amount) AS base
       FROM shares WHERE payment_id = ? GROUP BY target_type, target_id`,
    [event.paymentId],
  );
  for (const row of sums) {
    if (Number(row.total) !== Number(row.base)) {
      throw new Error(`share sum ${row.total} != base ${row.base} for ${row.target_type}:${row.target_id}`);
    }
  }

  await writeTargets(connection, event, supplied);
  return succeed(await readSharesOfPayment(connection, event.paymentId));
}

// 발생 시점 재료와 구매자 공급을 대상마다 한 행씩. 확정·회차 종료 사실은 나중 이벤트가 채운다.
async function writeTargets(connection: PoolConnection, event: PaidEvent, supplied: Map<string, Supplied>): Promise<void> {
  const paidAt = new Date(event.occurredAt);
  const time = (value: string | undefined) => (value ? new Date(value) : null);
  const buyer = (targetType: string, targetId: string) => {
    const s = supplied.get(`${targetType}|${targetId}`);
    if (!s) throw new Error(`no buyer supply for ${targetType}:${targetId}`);
    return [
      s.tradeModel,
      s.supplierId,
      s.supply.supplyAmount,
      s.supply.vatAmount,
      s.supply.document,
      event.buyerBusiness?.businessNumber ?? null,
      s.supply.warning,
    ];
  };
  const buyerColumns =
    "trade_model, buyer_supplier_id, buyer_supply_amount, buyer_vat_amount, buyer_document, buyer_business_number, buyer_warning";
  for (const line of event.lines) {
    await connection.query(
      `INSERT INTO share_targets
        (payment_id, order_id, target_type, target_id, partner_id, product_kind, session_id, claim_deadline_at, departure_at,
         base_amount, currency, paid_at, ${buyerColumns})
       VALUES (?, ?, 'LINE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.paymentId,
        event.orderId,
        line.lineId,
        line.partnerId,
        line.productKind,
        line.sessionId ?? null,
        time(line.claimDeadlineAt),
        time(line.departureAt),
        line.amount,
        event.currency,
        paidAt,
        ...buyer("LINE", line.lineId),
      ],
    );
  }
  for (const fee of event.deliveryFees ?? []) {
    await connection.query(
      `INSERT INTO share_targets
        (payment_id, order_id, target_type, target_id, partner_id, bound_line_ids, base_amount, currency, paid_at, ${buyerColumns})
       VALUES (?, ?, 'DELIVERY_FEE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        event.paymentId,
        event.orderId,
        fee.deliveryFeeId,
        fee.partnerId,
        JSON.stringify(fee.lineIds),
        fee.amount,
        event.currency,
        paidAt,
        ...buyer("DELIVERY_FEE", fee.deliveryFeeId),
      ],
    );
  }
}
