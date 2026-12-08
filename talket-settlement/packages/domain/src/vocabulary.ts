// 정산이 받는 이벤트와 원장에 쓰는 값들. DB·Nest에 의존하지 않는다.

export const intakeEventTypes = [
  "PAID",
  "LINE_REFUNDED",
  "PURCHASE_CONFIRMED",
  "SESSION_ENDED",
  "DELIVERY_FEE_REFUNDED",
  "PAYMENT_CAPTURED",
] as const;
export type IntakeEventType = (typeof intakeEventTypes)[number];

// 몫이 걸리는 대상: 주문 줄 또는 배송비.
export const shareTargetTypes = ["LINE", "DELIVERY_FEE"] as const;
export type ShareTargetType = (typeof shareTargetTypes)[number];

// 플랫폼도 수신자 행 하나다.
export const PLATFORM_RECIPIENT_ID = "platform";

// 파트너 세무 4축 (commerce-study/분석/정산/seller-type.md). 값 이름은 그 문서를 따른다.
// 문서를 고르는 것은 vat_tax_type이다. seller_legal_category로 세금계산서·원천징수를 고르지 않는다.
export const sellerLegalCategories = ["BUSINESS_SELLER", "NON_BUSINESS_SELLER", "UNINCORPORATED_ORG"] as const;
export const sellerEntityTypes = ["INDIVIDUAL", "CORPORATION", "UNINCORPORATED_ORG"] as const;
export const businessRegistrationTypes = ["SOLE_PROPRIETOR", "CORPORATION", "NOT_REGISTERED", "UNKNOWN"] as const;
export const vatTaxTypes = [
  "TAXABLE_GENERAL",
  "TAXABLE_SIMPLIFIED_ISSUER",
  "TAXABLE_SIMPLIFIED_NONE",
  "TAX_FREE",
  "NO_REGISTRATION",
  "UNIQUE_NUMBER_REG",
] as const;

export type SellerLegalCategory = (typeof sellerLegalCategories)[number];
export type SellerEntityType = (typeof sellerEntityTypes)[number];
export type BusinessRegistrationType = (typeof businessRegistrationTypes)[number];
export type VatTaxType = (typeof vatTaxTypes)[number];

export const tradeModels = ["BROKERAGE", "CONSIGNMENT", "DIRECT_PURCHASE"] as const;
export type TradeModel = (typeof tradeModels)[number];

// 정산 건 상태 (노션). 대표 상태는 수취인 건에서 계산하고 저장하지 않는다 (settlement.ts).
export const settlementStatuses = ["DRAFT", "REQUESTED", "PARTIALLY_PAID", "ON_HOLD", "SUCCEEDED", "CANCELED"] as const;
export type SettlementStatus = (typeof settlementStatuses)[number];

// 정산 건에 저장하는 단계. 나머지 상태는 수취인 건과 지급기록에서 계산한다.
export const settlementPhases = ["DRAFT", "REQUESTED", "CANCELED"] as const;
export type SettlementPhase = (typeof settlementPhases)[number];

// 수취인별 지급 건 상태 (노션). 저장하지 않고 계산한다.
export const transferStatuses = ["SCHEDULED", "COMPLETED", "ON_HOLD", "CANCELED"] as const;
export type TransferStatus = (typeof transferStatuses)[number];

// 정산 건에 들어가는 원장 행 종류. 한 행은 활성 정산 건 하나에만 들어간다.
export const settlementItemTypes = ["ACCRUAL", "REVERSAL", "WITHHOLDING", "ADJUSTMENT"] as const;
export type SettlementItemType = (typeof settlementItemTypes)[number];

// 정산 건에 들어간 길.
// REGULAR: 집계(또는 수동정산 선택)로 들어감. 지급 건 금액의 근거.
// LATE: 수정 마감 뒤에 생긴 행을 아직 덜 지급한 수취인 건의 조정액으로 붙임.
// RECOVERY: 이미 지급한 수취인 건에 붙일 수 없어 사후 회수로 넘김.
export const settlementItemRoutes = ["REGULAR", "LATE", "RECOVERY"] as const;
export type SettlementItemRoute = (typeof settlementItemRoutes)[number];

export const settlementMethods = ["REGULAR", "MANUAL"] as const;
export type SettlementMethod = (typeof settlementMethods)[number];

// 보류 범위 (노션 3단계 + 정산 건 전체).
// TARGET: 거래 건(줄·배송비). 정산 집계에서 빠진다.
// TRANSFER: 수취인 지급 건 하나. SETTLEMENT: 정산 건의 모든 지급 건. PARTNER: 그 수신자에게 가는 모든 지급 건.
export const holdScopes = ["TARGET", "TRANSFER", "SETTLEMENT", "PARTNER"] as const;
export type HoldScope = (typeof holdScopes)[number];

export const reconClasses = ["BOTH", "OURS_ONLY", "PG_ONLY", "AMOUNT_MISMATCH"] as const;
export type ReconClass = (typeof reconClasses)[number];

// 3절 결정 3: 마이너스 처리. 기본값은 노션 최신(사후 회수).
export const negativeBalancePolicies = ["RECOVER_AFTER", "OFFSET_NEXT_PERIOD"] as const;
export type NegativeBalancePolicy = (typeof negativeBalancePolicies)[number];
export const DEFAULT_NEGATIVE_BALANCE_POLICY: NegativeBalancePolicy = "RECOVER_AFTER";

export const DEFAULT_CURRENCY = "KRW";
