import assert from "node:assert/strict";
import { test } from "node:test";
import type { RowDataPacket } from "mysql2";
import { receivePaid } from "../src/intake/receive-paid";
import type { ShareRow } from "../src/intake/shares";
import type { CommandResult } from "../src/result";
import { createRuleBundle } from "../src/rules/rule-store";
import { festivalTicketPaid, ruleStart, seedFestival } from "./fixtures/festival";
import { useDatabase } from "./harness";

const db = useDatabase();

function unwrap<T>(result: CommandResult<T>): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

function summary(rows: ShareRow[]) {
  return rows.map((r) => [r.targetId, r.recipientId, r.role, r.amount]);
}

async function shareCount(): Promise<number> {
  const [rows] = await db.pool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM shares");
  return Number(rows[0]?.n);
}

test("one festival ticket freezes organizer, artist, broadcaster and platform shares that add up to the line", async () => {
  await db.reset();
  await seedFestival(db.pool());

  const result = await receivePaid(db.pool(), festivalTicketPaid());
  const shares = unwrap(result);
  assert.equal(result.ok && result.replay, false);
  assert.deepEqual(summary(shares), [
    ["line-1", "student-council", "organizer", 19_333],
    ["line-1", "artist-a", "artist", 10_000],
    ["line-1", "broadcaster-b", "broadcaster", 1_500],
    ["line-1", "platform", "platform", 2_500],
  ]);
  assert.equal(
    shares.reduce((sum, s) => sum + s.amount, 0),
    33_333,
  );
  assert.ok(shares.every((s) => s.baseAmount === 33_333 && s.currency === "KRW"));

  // 세무 스냅샷은 파트너 행에만 복사된다. 플랫폼은 비어 있다.
  const council = shares.find((s) => s.recipientId === "student-council");
  assert.equal(council?.businessRegistrationType, "NOT_REGISTERED");
  assert.ok(council?.contractId);
  const platform = shares.find((s) => s.recipientId === "platform");
  assert.equal(platform?.vatTaxType, null);
  assert.equal(platform?.contractId, null);
});

test("redelivered PAID returns the frozen shares even after the rule changes", async () => {
  await db.reset();
  const { festivalBundleId } = await seedFestival(db.pool());
  const first = unwrap(await receivePaid(db.pool(), festivalTicketPaid()));

  // 규칙을 고친다. 아티스트 30% → 40%.
  await db
    .pool()
    .query("UPDATE rule_recipients SET rate_bps = 4000 WHERE bundle_id = ? AND role = 'artist'", [festivalBundleId]);

  const again = await receivePaid(db.pool(), festivalTicketPaid());
  assert.ok(again.ok && again.replay);
  assert.deepEqual(again.value, first);

  // 같은 결제가 다른 이벤트 id로 와도 새 몫을 쓰지 않는다.
  const otherId = await receivePaid(db.pool(), festivalTicketPaid({ id: "evt-paid-1-dup" }));
  assert.ok(otherId.ok && otherId.replay);
  assert.deepEqual(otherId.value, first);
  assert.equal(await shareCount(), 4);

  // 다음 판매만 새 규칙을 따른다.
  const next = unwrap(
    await receivePaid(
      db.pool(),
      festivalTicketPaid({ id: "evt-paid-2", orderId: "order-2", paymentId: "pay-2" }),
    ),
  );
  assert.equal(next.find((s) => s.role === "artist")?.amount, 13_333);
  assert.equal(
    next.reduce((sum, s) => sum + s.amount, 0),
    33_333,
  );
});

test("concurrent deliveries of the same PAID write the shares once", async () => {
  await db.reset();
  await seedFestival(db.pool());

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      receivePaid(db.pool(), festivalTicketPaid(i % 2 === 0 ? {} : { id: `evt-paid-1-copy-${i}` })),
    ),
  );
  assert.ok(results.every((r) => r.ok));
  assert.equal(results.filter((r) => r.ok && !r.replay).length, 1);
  assert.equal(await shareCount(), 4);
});

test("lines without a specific bundle fall back to the platform default, delivery fee gets its own target", async () => {
  await db.reset();
  await seedFestival(db.pool());

  const shares = unwrap(
    await receivePaid(
      db.pool(),
      festivalTicketPaid({
        lines: [
          { lineId: "line-ticket", productId: "festival-ticket", partnerId: "student-council", productKind: "TICKET", sessionId: "festival-day1", quantity: 2, amount: 40_000 },
          { lineId: "line-keyring", productId: "keyring", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 3, amount: 14_999 },
        ],
        deliveryFees: [{ deliveryFeeId: "fee-1", partnerId: "goods-shop", amount: 3_000, lineIds: ["line-keyring"] }],
      }),
    ),
  );
  assert.deepEqual(summary(shares), [
    ["line-ticket", "student-council", "organizer", 22_000],
    ["line-ticket", "artist-a", "artist", 12_000],
    ["line-ticket", "broadcaster-b", "broadcaster", 3_000],
    ["line-ticket", "platform", "platform", 3_000],
    ["line-keyring", "goods-shop", "seller", 13_499],
    ["line-keyring", "platform", "platform", 1_500],
    ["fee-1", "goods-shop", "seller", 3_000],
  ]);
});

test("an event with no matching rule is kept unprocessed and succeeds once a rule exists", async () => {
  await db.reset();
  await seedFestival(db.pool());
  await db.pool().query("DELETE FROM rule_recipients WHERE bundle_id IN (SELECT id FROM rule_bundles WHERE position = 1001)");
  await db.pool().query("DELETE FROM rule_bundles WHERE position = 1001");

  const event = festivalTicketPaid({
    lines: [{ lineId: "line-cup", productId: "cup", partnerId: "goods-shop", productKind: "SHIPPED_GOODS", quantity: 1, amount: 5_000 }],
    deliveryFees: [{ deliveryFeeId: "fee-1", partnerId: "goods-shop", amount: 3_000, lineIds: ["line-cup"] }],
  });
  const failed = await receivePaid(db.pool(), event);
  assert.deepEqual(failed, { ok: false, reason: "no-rule:DELIVERY_FEE:fee-1" });
  assert.equal(await shareCount(), 0);
  const [events] = await db.pool().query<RowDataPacket[]>("SELECT processed_at, last_error FROM intake_events");
  assert.equal(events[0]?.processed_at, null);
  assert.equal(events[0]?.last_error, "no-rule:DELIVERY_FEE:fee-1");

  unwrap(
    await createRuleBundle(db.pool(), {
      name: "배송비 기본",
      position: 1_001,
      conditions: { targetType: "DELIVERY_FEE" },
      effectiveFrom: ruleStart,
      recipients: [{ recipientRef: "@product_partner", role: "seller", kind: "REMAINDER", position: 1 }],
    }),
  );
  const retried = unwrap(await receivePaid(db.pool(), event));
  assert.equal(retried.length, 3);
  const [after] = await db.pool().query<RowDataPacket[]>("SELECT processed_at, last_error FROM intake_events");
  assert.ok(after[0]?.processed_at);
  assert.equal(after[0]?.last_error, null);
});

test("a rule pointing at an unknown partner writes nothing", async () => {
  await db.reset();
  await seedFestival(db.pool());
  unwrap(
    await createRuleBundle(db.pool(), {
      name: "오타 난 수신자",
      position: 1,
      conditions: { productIds: ["festival-ticket"] },
      effectiveFrom: ruleStart,
      recipients: [
        { recipientRef: "@product_partner", role: "organizer", kind: "REMAINDER", position: 1 },
        { recipientRef: "artsit-a", role: "artist", kind: "RATE", rateBps: 3_000, position: 2 },
      ],
    }),
  );
  assert.deepEqual(await receivePaid(db.pool(), festivalTicketPaid()), { ok: false, reason: "unknown-recipient:artsit-a" });
  assert.equal(await shareCount(), 0);
});

test("malformed events are refused before they reach the intake table", async () => {
  await db.reset();
  const bad = festivalTicketPaid({ lines: [{ ...festivalTicketPaid().lines[0], amount: 10.5 }] });
  assert.deepEqual(await receivePaid(db.pool(), bad), { ok: false, reason: "bad-amount:line-1" });
  const [rows] = await db.pool().query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM intake_events");
  assert.equal(Number(rows[0]?.n), 0);
});
