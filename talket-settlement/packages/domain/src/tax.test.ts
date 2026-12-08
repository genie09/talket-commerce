import assert from "node:assert/strict";
import { test } from "node:test";
import { buyerSupply, shareTax, splitVatIncluded, withholdingOf, type ShareTaxInput } from "./tax";

const partner = (overrides: Partial<ShareTaxInput>): ShareTaxInput => ({
  platform: false,
  vatTaxType: "TAXABLE_GENERAL",
  registrationMiddleDigits: null,
  taxCategory: "TAXABLE",
  ...overrides,
});

test("splits a VAT-inclusive amount into supply and tax that add back up", () => {
  assert.deepEqual(splitVatIncluded(11_000), { supplyAmount: 10_000, vatAmount: 1_000 });
  assert.deepEqual(splitVatIncluded(2_500), { supplyAmount: 2_273, vatAmount: 227 });
  for (const amount of [0, 1, 5, 9_999, 33_333]) {
    const { supplyAmount, vatAmount } = splitVatIncluded(amount);
    assert.equal(supplyAmount + vatAmount, amount);
  }
});

test("platform fee keeps its VAT whatever the recipient is", () => {
  const fee = shareTax(2_500, partner({ platform: true, vatTaxType: null, taxCategory: "TAX_FREE" }));
  assert.deepEqual(fee, { supplyAmount: 2_273, vatAmount: 227, document: "TAX_INVOICE", supplyRole: "PLATFORM_FEE" });
});

test("the recipient's vat tax type picks the document", () => {
  const doc = (input: Partial<ShareTaxInput>) => shareTax(11_000, partner(input));
  assert.deepEqual(doc({ vatTaxType: "TAXABLE_GENERAL" }), { supplyAmount: 10_000, vatAmount: 1_000, document: "TAX_INVOICE", supplyRole: "RECIPIENT_PAYMENT" });
  assert.equal(doc({ vatTaxType: "TAXABLE_SIMPLIFIED_ISSUER" }).document, "TAX_INVOICE");
  assert.equal(doc({ vatTaxType: "TAXABLE_SIMPLIFIED_NONE" }).document, "RECEIPT");
  assert.deepEqual(doc({ vatTaxType: "TAX_FREE" }), { supplyAmount: 11_000, vatAmount: 0, document: "INVOICE", supplyRole: "RECIPIENT_PAYMENT" });
  assert.deepEqual(doc({ vatTaxType: "NO_REGISTRATION" }), { supplyAmount: 11_000, vatAmount: 0, document: "WITHHOLDING", supplyRole: "RECIPIENT_PAYMENT" });
  // 고유번호만으로 원천징수하지 않는다.
  assert.equal(doc({ vatTaxType: "UNIQUE_NUMBER_REG", registrationMiddleDigits: "82" }).document, "NONE");
  assert.equal(doc({ vatTaxType: "UNIQUE_NUMBER_REG", registrationMiddleDigits: "80" }).document, "NONE");
  // 과세사업자라도 면세 상품의 공급은 계산서.
  assert.deepEqual(doc({ taxCategory: "TAX_FREE" }), { supplyAmount: 11_000, vatAmount: 0, document: "INVOICE", supplyRole: "RECIPIENT_PAYMENT" });
});

test("a non-platform share without a snapshot is refused", () => {
  assert.throws(() => shareTax(1_000, partner({ vatTaxType: null })));
});

test("withholding is 3% income tax plus 10% of it as local tax, cut below 10 won", () => {
  assert.deepEqual(withholdingOf(100_000), { baseAmount: 100_000, incomeTax: 3_000, localTax: 300, rateBps: 330 });
  // 19,334 × 3% = 580.02 → 580, 580 × 10% = 58 → 50
  assert.deepEqual(withholdingOf(19_334), { baseAmount: 19_334, incomeTax: 580, localTax: 50, rateBps: 330 });
  assert.deepEqual(withholdingOf(0), { baseAmount: 0, incomeTax: 0, localTax: 0, rateBps: 330 });
});

test("the buyer supplier's own share points at the buyer supply, unless it needs withholding", () => {
  const own = (input: Partial<ShareTaxInput>) => shareTax(11_000, partner({ buyerSupplier: true, ...input }));
  assert.deepEqual(own({ vatTaxType: "TAXABLE_GENERAL" }), {
    supplyAmount: 10_000,
    vatAmount: 1_000,
    document: "BUYER_SUPPLY",
    supplyRole: "BUYER_SUPPLIER",
  });
  assert.equal(own({ vatTaxType: "NO_REGISTRATION" }).document, "WITHHOLDING");
  // 직매입: 플랫폼이 구매자 공급자다. 수수료 세금계산서가 아니다.
  assert.deepEqual(own({ platform: true, vatTaxType: null }), {
    supplyAmount: 10_000,
    vatAmount: 1_000,
    document: "BUYER_SUPPLY",
    supplyRole: "BUYER_SUPPLIER",
  });
});

test("buyer supply: one supplier per line, the document depends on the buyer and the supplier", () => {
  const supply = (input: Partial<Parameters<typeof buyerSupply>[1]>) =>
    buyerSupply(110_000, { supplierIsPlatform: false, supplierVatType: "TAXABLE_GENERAL", taxCategory: "TAXABLE", buyerBusiness: false, ...input });
  assert.deepEqual(supply({}), { supplyAmount: 100_000, vatAmount: 10_000, document: "PG_RECEIPT", warning: null });
  assert.deepEqual(supply({ buyerBusiness: true }), { supplyAmount: 100_000, vatAmount: 10_000, document: "TAX_INVOICE", warning: null });
  assert.deepEqual(supply({ buyerBusiness: true, taxCategory: "TAX_FREE" }), {
    supplyAmount: 110_000,
    vatAmount: 0,
    document: "INVOICE",
    warning: null,
  });
  // 미등록 주최에게 업체가 세금계산서를 원하면 끊을 수 없다. 숨기지 않고 경고로 남긴다.
  assert.deepEqual(supply({ buyerBusiness: true, supplierVatType: "NO_REGISTRATION" }), {
    supplyAmount: 110_000,
    vatAmount: 0,
    document: "NONE",
    warning: "supplier-cannot-issue-tax-invoice",
  });
  assert.equal(supply({ supplierIsPlatform: true, supplierVatType: null }).document, "PG_RECEIPT");
});
