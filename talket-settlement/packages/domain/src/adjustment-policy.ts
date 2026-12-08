import type { Checked, ProductKind, RefundFault } from "./events";
import { resolveRecipientRef } from "./rules";

// 조정 정책: 환불에 딸린 공제를 누가 받는지 정한다.
// - 규칙 묶음과 같이 position 순서로 보고 조건이 맞는 첫 정책에서 멈춘다.
// - 기간은 조정 이벤트 시각으로 본다. 공제는 취소 때 생기는 일이라 결제 시점 버전이 아니다.
// - TRANSFER: from이 내고 to가 받는다. WAIVE: 공제하지 않는다 (행을 쓰지 않는다).
// - 맞는 정책이 없으면 거절한다. 받는 쪽을 추측하지 않는다.

export const adjustmentActions = ["TRANSFER", "WAIVE"] as const;
export type AdjustmentAction = (typeof adjustmentActions)[number];

export type AdjustmentConditions = {
  // 조정 사유. 적지 않으면 모든 사유.
  reasons?: string[];
  // 환불 귀책. 적으면 귀책이 없는 환불에는 맞지 않는다.
  faults?: RefundFault[];
  partnerIds?: string[];
  productKinds?: ProductKind[];
};

export type AdjustmentPolicy = {
  id: number;
  position: number;
  conditions: AdjustmentConditions;
  action: AdjustmentAction;
  // TRANSFER일 때 받는 쪽. 파트너 id, 'platform', '@product_partner'.
  toRef: string | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
};

export type AdjustmentContext = {
  reason: string;
  fault: RefundFault | null;
  // 환불 대상(줄·배송비)의 카탈로그 주인.
  partnerId: string;
  productKind: ProductKind | null;
  at: Date;
};

export function checkAdjustmentPolicy(policy: Pick<AdjustmentPolicy, "action" | "toRef">): Checked<true> {
  if (!adjustmentActions.includes(policy.action)) return { ok: false, reason: "bad-adjustment-action" };
  if (policy.action === "TRANSFER" && !policy.toRef) return { ok: false, reason: "transfer-without-recipient" };
  if (policy.action === "WAIVE" && policy.toRef) return { ok: false, reason: "waive-with-recipient" };
  return { ok: true, value: true };
}

export function matchAdjustmentPolicy(
  policies: readonly AdjustmentPolicy[],
  context: AdjustmentContext,
): AdjustmentPolicy | null {
  const ordered = [...policies].sort((a, b) => a.position - b.position || a.id - b.id);
  for (const policy of ordered) {
    if (policy.effectiveFrom.getTime() > context.at.getTime()) continue;
    if (policy.effectiveTo && context.at.getTime() >= policy.effectiveTo.getTime()) continue;
    if (matches(policy.conditions, context)) return policy;
  }
  return null;
}

function matches(conditions: AdjustmentConditions, context: AdjustmentContext): boolean {
  if (conditions.reasons && !conditions.reasons.includes(context.reason)) return false;
  if (conditions.faults && !(context.fault !== null && conditions.faults.includes(context.fault))) return false;
  if (conditions.partnerIds && !conditions.partnerIds.includes(context.partnerId)) return false;
  if (conditions.productKinds && !(context.productKind !== null && conditions.productKinds.includes(context.productKind))) {
    return false;
  }
  return true;
}

export type ResolvedAdjustment =
  | { action: "TRANSFER"; policyId: number; from: string; to: string; amount: number; reason: string }
  | { action: "WAIVE"; policyId: number; from: string; amount: number; reason: string };

/** 이벤트의 조정 하나를 정책으로 풀어낸다. 수신자 자리(@product_partner)도 여기서 바꾼다. */
export function resolveAdjustment(
  policies: readonly AdjustmentPolicy[],
  adjustment: { from: string; amount: number; reason: string },
  context: Omit<AdjustmentContext, "reason">,
): Checked<ResolvedAdjustment> {
  const policy = matchAdjustmentPolicy(policies, { ...context, reason: adjustment.reason });
  if (!policy) return { ok: false, reason: `no-adjustment-policy:${adjustment.reason}` };
  const from = resolveRecipientRef(adjustment.from, context.partnerId);
  if (policy.action === "WAIVE") {
    return { ok: true, value: { action: "WAIVE", policyId: policy.id, from, amount: adjustment.amount, reason: adjustment.reason } };
  }
  const to = resolveRecipientRef(policy.toRef ?? "", context.partnerId);
  if (to === from) return { ok: false, reason: `adjustment-to-self:${adjustment.reason}` };
  return {
    ok: true,
    value: { action: "TRANSFER", policyId: policy.id, from, to, amount: adjustment.amount, reason: adjustment.reason },
  };
}
