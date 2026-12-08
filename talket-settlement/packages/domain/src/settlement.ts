import { PLATFORM_RECIPIENT_ID } from "./vocabulary";
import type {
  BusinessRegistrationType,
  NegativeBalancePolicy,
  SettlementItemRoute,
  SettlementItemType,
  SettlementPhase,
  SettlementStatus,
  TransferStatus,
} from "./vocabulary";

// 정산 운영 규칙 (노션 정산 요구사항). DB 없이 계산만 한다.

/**
 * 수정 마감 시각. 지급예정일(KST 날짜)의 daysBefore일 전 hourKst시.
 * 노션 타임라인: 9/10 지급 → 9/9 10시 마감. 정책 값이라 인자로 받는다.
 */
export function editDeadline(payoutOn: string, policy: { daysBefore: number; hourKst: number } = { daysBefore: 1, hourKst: 10 }): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(payoutOn);
  if (!match) throw new Error(`payoutOn must be YYYY-MM-DD: ${payoutOn}`);
  const [, year, month, day] = match;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) - policy.daysBefore, policy.hourKst - 9));
}

export type PayoutProfile = {
  accountHolderMatches: boolean;
  businessStatus: string;
  documentsStatus: string;
  businessRegistrationType: BusinessRegistrationType | string;
};

/**
 * 지급 차단 사유 (seller-type.md). 차단은 지급만 멈춘다. 몫·발생·정산 집계는 계속된다.
 * 빈 배열이면 지급할 수 있다.
 */
export function payoutBlocks(profile: PayoutProfile): string[] {
  const reasons: string[] = [];
  if (!profile.accountHolderMatches) reasons.push("account-holder-mismatch");
  if (profile.businessStatus !== "ACTIVE") reasons.push(`business-${profile.businessStatus.toLowerCase()}`);
  if (profile.businessRegistrationType === "UNKNOWN") reasons.push("registration-unknown");
  if (profile.documentsStatus !== "APPROVED") reasons.push("documents-not-approved");
  return reasons;
}

export type TransferFacts = {
  phase: SettlementPhase;
  // 지급할 금액 (REGULAR + LATE 행의 합).
  payable: number;
  // 성공한 지급기록의 합.
  paid: number;
  // 보류·지급 차단 사유. 하나라도 있으면 보류.
  holds: string[];
};

export function transferStatus(facts: TransferFacts): TransferStatus {
  if (facts.phase === "CANCELED") return "CANCELED";
  if (facts.phase === "REQUESTED" && facts.paid >= facts.payable) return "COMPLETED";
  if (facts.holds.length > 0) return "ON_HOLD";
  return "SCHEDULED";
}

/**
 * 정산 건 대표 상태. 저장하지 않고 수취인 건에서 계산한다 (노션 도움말 툴팁 순서).
 * 취소 → 지급취소, 모두 완료 → 지급완료, 미지급 중 보류 → 지급보류, 일부 지급 → 일부지급, 그 외 → 지급예정.
 */
export function settlementStatus(
  phase: SettlementPhase,
  transfers: readonly { status: TransferStatus; paid: number }[],
): SettlementStatus {
  if (phase === "CANCELED") return "CANCELED";
  if (phase === "DRAFT") return "DRAFT";
  if (transfers.every((transfer) => transfer.status === "COMPLETED")) return "SUCCEEDED";
  if (transfers.some((transfer) => transfer.status === "ON_HOLD")) return "ON_HOLD";
  if (transfers.some((transfer) => transfer.paid > 0)) return "PARTIALLY_PAID";
  return "REQUESTED";
}

export type SettlementItem = {
  itemType: SettlementItemType;
  recipientId: string;
  // 수신자 기준 부호. 발생 +, 역분개 −, 원천징수 −, 조정 ±.
  amount: number;
  route: SettlementItemRoute;
};

export type SettlementSummary = {
  // 거래대금: 발생 − 역분개, 플랫폼 몫 포함 (구매자가 낸 금액 중 남은 것).
  sales: number;
  // 수수료: 플랫폼의 발생 − 역분개.
  fee: number;
  // 조정액 (일별공제/환급). 플랫폼을 뺀 수신자 기준.
  adjustments: number;
  withholding: number;
  // 정산총액 = 거래대금 − 수수료 + 조정액 − 원천징수 = 플랫폼을 뺀 수신자 행 합.
  total: number;
  // 수신자별 지급할 금액. 플랫폼 제외.
  byRecipient: Map<string, number>;
};

/** 사후 회수로 넘긴 행은 합계에서 뺀다. */
export function summarize(items: readonly SettlementItem[]): SettlementSummary {
  let sales = 0;
  let fee = 0;
  let adjustments = 0;
  let withholding = 0;
  const byRecipient = new Map<string, number>();
  for (const item of items) {
    if (item.route === "RECOVERY") continue;
    const platform = item.recipientId === PLATFORM_RECIPIENT_ID;
    if (item.itemType === "ACCRUAL" || item.itemType === "REVERSAL") {
      sales += item.amount;
      if (platform) fee += item.amount;
    }
    if (platform) continue;
    if (item.itemType === "ADJUSTMENT") adjustments += item.amount;
    if (item.itemType === "WITHHOLDING") withholding -= item.amount;
    byRecipient.set(item.recipientId, (byRecipient.get(item.recipientId) ?? 0) + item.amount);
  }
  const total = sales - fee + adjustments - withholding;
  return { sales, fee, adjustments, withholding, total, byRecipient };
}

/**
 * 수정 마감 뒤에 생긴 행 묶음(수신자 하나, 원래 정산 건 하나)을 어디로 보낼지.
 * - 남은 지급액에 붙여도 0 이상이면 LATE (노션: 미지급 수취인은 조정액).
 * - 아니면 정책을 따른다. RECOVER_AFTER는 사후 회수, OFFSET_NEXT_PERIOD는 다음 정산 건으로 넘긴다.
 * - 붙일 지급 건이 없는데 + 금액이면 다음 정산 건으로 넘긴다.
 * 플랫폼 행은 지급 건이 없어서 언제나 LATE다 (수수료만 줄어든다).
 */
export function routeLateGroup(
  input: { recipientId: string; net: number; remaining: number | null },
  policy: NegativeBalancePolicy,
): "LATE" | "RECOVERY" | "CARRY" {
  if (input.recipientId === PLATFORM_RECIPIENT_ID) return "LATE";
  if (input.remaining !== null && input.remaining + input.net >= 0) return "LATE";
  // 붙일 지급 건이 없는 + 금액은 다음 정산 건이 가져간다.
  if (input.net >= 0) return "CARRY";
  return policy === "RECOVER_AFTER" ? "RECOVERY" : "CARRY";
}

/**
 * 수정 마감(또는 수동정산 발행) 때 음수인 수신자를 어떻게 할지.
 * 음수는 지급 건이 되지 않는다. RECOVER_AFTER는 그 금액을 사후 회수로 열고, OFFSET_NEXT_PERIOD는 그 수신자의 행을 다음 정산 건으로 넘긴다.
 */
export function negativeAtRequest(policy: NegativeBalancePolicy): "RECOVERY" | "CARRY" {
  return policy === "RECOVER_AFTER" ? "RECOVERY" : "CARRY";
}
