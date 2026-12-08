import type { TaxCategory } from "./events";
import { assertWon } from "./rounding";
import type { VatTaxType } from "./vocabulary";

// 세금 숫자 (seller-type.md, PLAN 3절 결정 5).
// - 세 공급을 섞지 않는다: 구매자 공급(줄의 공급자), 플랫폼 수수료(플랫폼 행), 수신자 간 지급(나머지 수신자 행).
// - 문서는 몫 행 수신자의 vat_tax_type으로 고른다. seller_legal_category로 고르지 않는다.
// - 원천징수는 몫 비율 안에서 빼지 않는다. 발생에 붙는 별도 행이다 (withholdingOf).
// - 원천징수 3.3%만 레포 문서 값이다. 부가세율·간이과세 처리·끝수 처리는 픽스처다 (세무사 확인 전).

/** 부가세율 10% (픽스처). 금액은 부가세 포함가로 받는다. */
export const VAT_RATE_BPS = 1_000;
/** 사업소득 원천징수: 소득세 3% + 지방소득세(소득세의 10%) = 3.3%. */
export const WITHHOLDING_INCOME_TAX_BPS = 300;
export const WITHHOLDING_LOCAL_TAX_RATIO_BPS = 1_000;
export const WITHHOLDING_RATE_BPS = 330;

/**
 * 몫 행에 붙는 문서.
 * - TAX_INVOICE: 세금계산서 (일반과세, 세금계산서 발급 간이과세, 플랫폼 수수료)
 * - RECEIPT: 영수증 (세금계산서를 못 끊는 간이과세)
 * - INVOICE: 계산서 (면세사업자, 또는 면세 상품의 공급)
 * - WITHHOLDING: 문서 대신 원천징수 (사업자 미등록)
 * - NONE: 문서 없음 (고유번호 단체. 82 법인격 단체는 원천징수 없음. 80/89는 대표자 소득 구분을 봐야 해서 여기서 정하지 않는다)
 */
export const taxDocuments = ["TAX_INVOICE", "RECEIPT", "INVOICE", "WITHHOLDING", "BUYER_SUPPLY", "NONE"] as const;
export type TaxDocument = (typeof taxDocuments)[number];

/**
 * 몫 행이 세 공급 중 어디에 속하나 (정산 README 세금 절).
 * - BUYER_SUPPLIER: 그 줄을 구매자에게 판 공급자의 몫. 문서는 줄 단위 구매자 공급(buyerSupply)이다.
 * - PLATFORM_FEE: 플랫폼이 공급자에게 하는 수수료 용역. 플랫폼이 세금계산서를 끊는다.
 * - RECIPIENT_PAYMENT: 공급자가 아티스트·송출사·매입처 등에 나눠 주는 돈. 받는 쪽 유형으로 문서를 고른다.
 */
export const supplyRoles = ["BUYER_SUPPLIER", "PLATFORM_FEE", "RECIPIENT_PAYMENT"] as const;
export type SupplyRole = (typeof supplyRoles)[number];

export type ShareTaxInput = {
  // 플랫폼 행이면 수수료 공급. 수신자 유형과 관계없이 과세다 (플랫폼이 구매자 공급자인 직매입은 예외).
  platform: boolean;
  // 이 행의 수신자가 그 줄의 구매자 공급자인가 (중개면 카탈로그 주인, 직매입이면 플랫폼).
  buyerSupplier?: boolean;
  // 판매 시점 스냅샷. 플랫폼 행은 null.
  vatTaxType: VatTaxType | null;
  registrationMiddleDigits: string | null;
  // 줄의 상품 과세 구분. 배송비는 TAXABLE.
  taxCategory: TaxCategory;
};

export type ShareTax = { supplyAmount: number; vatAmount: number; document: TaxDocument; supplyRole: SupplyRole };

/** 부가세 포함 금액을 공급가액과 세액으로 나눈다. 공급가액 = 포함가 × 10/11 반올림, 세액 = 나머지. */
export function splitVatIncluded(amount: number): { supplyAmount: number; vatAmount: number } {
  assertWon(amount, "amount");
  const scale = 10_000n;
  const doubled = (BigInt(amount) * scale * 2n) / (scale + BigInt(VAT_RATE_BPS));
  const supply = Number((doubled + 1n) / 2n);
  return { supplyAmount: supply, vatAmount: amount - supply };
}

/** 몫 한 행의 공급가액·세액·문서. 결제 때 한 번 계산해 행에 얼린다. */
export function shareTax(amount: number, input: ShareTaxInput): ShareTax {
  assertWon(amount, "amount");
  const supplyRole: SupplyRole = input.buyerSupplier ? "BUYER_SUPPLIER" : input.platform ? "PLATFORM_FEE" : "RECIPIENT_PAYMENT";
  const taxed = (document: TaxDocument): ShareTax => ({ ...splitVatIncluded(amount), document, supplyRole });
  const exempt = (document: TaxDocument): ShareTax => ({ supplyAmount: amount, vatAmount: 0, document, supplyRole });

  if (input.platform) return input.buyerSupplier ? taxed("BUYER_SUPPLY") : taxed("TAX_INVOICE");
  if (!input.vatTaxType) throw new Error("non-platform share needs a vat tax type snapshot");

  if (input.buyerSupplier) {
    // 공급자 자신의 몫: 따로 끊는 문서가 없고 구매자 공급이 그 문서다. 미등록이면 지급에 원천징수가 붙는다.
    switch (input.vatTaxType) {
      case "NO_REGISTRATION":
        return exempt("WITHHOLDING");
      case "UNIQUE_NUMBER_REG":
        return exempt("NONE");
      case "TAX_FREE":
        return exempt("BUYER_SUPPLY");
      default:
        return input.taxCategory === "TAX_FREE" ? exempt("BUYER_SUPPLY") : taxed("BUYER_SUPPLY");
    }
  }
  switch (input.vatTaxType) {
    case "TAXABLE_GENERAL":
    case "TAXABLE_SIMPLIFIED_ISSUER":
      return input.taxCategory === "TAX_FREE" ? exempt("INVOICE") : taxed("TAX_INVOICE");
    case "TAXABLE_SIMPLIFIED_NONE":
      // 간이과세 세액은 업종별 부가가치율을 쓰지만 여기서는 픽스처로 일반 세율로 나눈다.
      return input.taxCategory === "TAX_FREE" ? exempt("INVOICE") : taxed("RECEIPT");
    case "TAX_FREE":
      return exempt("INVOICE");
    case "NO_REGISTRATION":
      return exempt("WITHHOLDING");
    case "UNIQUE_NUMBER_REG":
      // 고유번호만으로 원천징수하지 않는다. 82는 법인격 단체. 80/89는 대표자 소득 구분 입력이 생기면 다시 본다.
      return exempt("NONE");
  }
}

/**
 * 구매자 공급 문서.
 * - TAX_INVOICE / INVOICE: 사업자 구매자가 요청하고 공급자가 끊을 수 있을 때 (면세면 계산서).
 * - PG_RECEIPT: 개인 구매자. 카드 전표·현금영수증은 PG가 가진다.
 * - NONE: 공급자가 미등록·고유번호라 부가세가 없다.
 */
export const buyerDocuments = ["TAX_INVOICE", "INVOICE", "PG_RECEIPT", "NONE"] as const;
export type BuyerDocument = (typeof buyerDocuments)[number];

export type BuyerSupplyInput = {
  supplierIsPlatform: boolean;
  // 공급자의 판매 시점 유형. 플랫폼이면 무시한다 (일반과세로 본다).
  supplierVatType: VatTaxType | null;
  taxCategory: TaxCategory;
  buyerBusiness: boolean;
};

export type BuyerSupply = {
  supplyAmount: number;
  vatAmount: number;
  document: BuyerDocument;
  // 사업자 구매자가 세금계산서를 원했지만 공급자가 끊을 수 없을 때. 운영자가 구매자에게 알려야 한다.
  warning: "supplier-cannot-issue-tax-invoice" | null;
};

/** 줄 하나의 구매자 공급. 줄마다 공급자는 한 명이다. 수신자 여럿이 구매자에게 각각 문서를 끊지 않는다. */
export function buyerSupply(amount: number, input: BuyerSupplyInput): BuyerSupply {
  assertWon(amount, "amount");
  const type: VatTaxType | null = input.supplierIsPlatform ? "TAXABLE_GENERAL" : input.supplierVatType;
  if (!type) throw new Error("buyer supply needs the supplier vat tax type");
  const cannot = input.buyerBusiness ? ("supplier-cannot-issue-tax-invoice" as const) : null;
  const exempt = input.taxCategory === "TAX_FREE" || type === "TAX_FREE";
  switch (type) {
    case "NO_REGISTRATION":
    case "UNIQUE_NUMBER_REG":
      return { supplyAmount: amount, vatAmount: 0, document: "NONE", warning: cannot };
    case "TAXABLE_SIMPLIFIED_NONE":
      return exempt
        ? { supplyAmount: amount, vatAmount: 0, document: "PG_RECEIPT", warning: cannot }
        : { ...splitVatIncluded(amount), document: "PG_RECEIPT", warning: cannot };
    default:
      if (exempt) return { supplyAmount: amount, vatAmount: 0, document: input.buyerBusiness ? "INVOICE" : "PG_RECEIPT", warning: null };
      return { ...splitVatIncluded(amount), document: input.buyerBusiness ? "TAX_INVOICE" : "PG_RECEIPT", warning: null };
  }
}

export type Withholding = { baseAmount: number; incomeTax: number; localTax: number; rateBps: number };

/**
 * 원천징수액. 소득세 = 지급액 × 3%, 지방소득세 = 소득세 × 10%, 각각 10원 미만 절사.
 * 소액부징수(소득세 1,000원 미만 미징수)는 지급 한 번 단위로 보는 규칙이라 지급(5단계)에서 정한다.
 */
export function withholdingOf(baseAmount: number): Withholding {
  assertWon(baseAmount, "baseAmount");
  const floorTen = (value: bigint) => Number((value / 10n) * 10n);
  const incomeTax = floorTen((BigInt(baseAmount) * BigInt(WITHHOLDING_INCOME_TAX_BPS)) / 10_000n);
  const localTax = floorTen((BigInt(incomeTax) * BigInt(WITHHOLDING_LOCAL_TAX_RATIO_BPS)) / 10_000n);
  return { baseAmount, incomeTax, localTax, rateBps: WITHHOLDING_RATE_BPS };
}
