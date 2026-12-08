import { checkIntakeEvent, type IntakeEvent } from "@talket-settlement/domain";
import type { Pool } from "mysql2/promise";
import { fail, type CommandResult } from "../result";
import { receivePurchaseConfirmed, receiveSessionEnded } from "./receive-facts";
import { receiveDeliveryFeeRefunded, receiveLineRefunded } from "./receive-refund";
import { receivePaid } from "./receive-paid";

/** 이벤트 하나를 종류에 맞는 수신기로 보낸다. 컨슈머가 부르는 입구. */
export async function receive(pool: Pool, event: IntakeEvent): Promise<CommandResult<unknown>> {
  const checked = checkIntakeEvent(event);
  if (!checked.ok) return fail(checked.reason);
  switch (event.type) {
    case "PAID":
    case "PAYMENT_CAPTURED":
      return receivePaid(pool, event);
    case "LINE_REFUNDED":
      return receiveLineRefunded(pool, event);
    case "DELIVERY_FEE_REFUNDED":
      return receiveDeliveryFeeRefunded(pool, event);
    case "PURCHASE_CONFIRMED":
      return receivePurchaseConfirmed(pool, event);
    case "SESSION_ENDED":
      return receiveSessionEnded(pool, event);
  }
}
