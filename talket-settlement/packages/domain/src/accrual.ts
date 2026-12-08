import { sessionKinds, type ProductKind } from "./events";
import { apportion } from "./rounding";

// 발생 시점 정책 (PLAN 4절, 정산 README "발생").
//
// | 줄                    | 발생 시점                                   |
// | 배송 굿즈             | 구매확정 confirmedAt                        |
// | 티켓·시청권·멤버십    | 회차 종료와 클레임 마감 중 이른 쪽          |
// | 현장 수령             | 구매확정 (수령 때 확정을 낼지는 주문 쪽 상품 정책) |
// | 여행                  | 출발일 (정책 미정. 픽스처)                  |
// | 후원                  | 클레임 마감, 없으면 결제 시각               |
// | 배송비                | 묶인 줄이 전부 끝난 뒤 (발생 또는 전액 환불) |

export type LineFacts = {
  productKind: ProductKind;
  paidAt: Date;
  confirmedAt: Date | null;
  sessionEndedAt: Date | null;
  claimDeadlineAt: Date | null;
  departureAt: Date | null;
};

/** 줄의 발생 시점. 아직 정해지지 않았으면 null. now와 비교는 호출하는 쪽이 한다. */
export function lineDueAt(facts: LineFacts): Date | null {
  switch (facts.productKind) {
    case "SHIPPED_GOODS":
    case "PICKUP":
      return facts.confirmedAt;
    case "TRAVEL":
      return facts.departureAt;
    case "DONATION":
      return facts.claimDeadlineAt ?? facts.paidAt;
    default:
      if (sessionKinds.includes(facts.productKind)) return earliest(facts.sessionEndedAt, facts.claimDeadlineAt);
      return null;
  }
}

// 배송비에 묶인 줄 하나의 상태.
export type BoundLine = { accruedAt: Date | null; fullyRefundedAt: Date | null };

/** 배송비 발생 시점: 묶인 줄이 모두 발생했거나 전액 환불됐으면 그중 가장 늦은 시각. */
export function deliveryFeeDueAt(lines: readonly BoundLine[]): Date | null {
  if (lines.length === 0) return null;
  let latest: Date | null = null;
  for (const line of lines) {
    const closed = line.accruedAt ?? line.fullyRefundedAt;
    if (!closed) return null;
    if (!latest || closed.getTime() > latest.getTime()) latest = closed;
  }
  return latest;
}

/**
 * 발생 전 환불액을 수신자별로 나눈다. 지금 남은 몫에 비례하고, 끝전은 최대 잔여.
 * 수신자마다 0 이상, 남은 몫 이하다. 플랫폼 수수료도 같은 비율로 줄어든다
 * (정산 README 5절: 기본은 수수료도 원래 비율대로).
 */
export function splitRefund(amount: number, remaining: readonly number[]): number[] {
  const total = remaining.reduce((sum, value) => sum + value, 0);
  if (amount > total) throw new Error(`refund ${amount} exceeds remaining ${total}`);
  if (total === 0) return remaining.map(() => 0);
  return apportion(amount, remaining);
}

function earliest(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}
