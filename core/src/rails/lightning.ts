// Product adapter around the receiver. Node configuration stays in the payments composition root.
import type { makeLnd } from "./lnd";
import { RAIL_META } from "./catalog";
import { MSATS_PER_SAT } from "./units";
import { btcUsd } from "./rate";
import type { LightningPayRail } from "./types";

export function makeLightningRail(receiver: ReturnType<typeof makeLnd>): LightningPayRail {
  return {
    name: "lightning",
    paymentKind: "lightning_invoice",
    unit: RAIL_META.lightning!.unit,
    scale: RAIL_META.lightning!.scale,
    confirmations: 0,
    rateUsd: btcUsd,
    receiver,
    async createPayment(expectedAtomic) {
      if (!Number.isSafeInteger(expectedAtomic) || expectedAtomic <= 0 || expectedAtomic % MSATS_PER_SAT !== 0)
        throw new Error("invalid Lightning quote");
      const invoice = await receiver.createInvoice(expectedAtomic / MSATS_PER_SAT);
      if (invoice.expectedMsat !== expectedAtomic) throw new Error("invalid Lightning quote");
      return { paymentKind: "lightning_invoice", address: invoice.invoice, orderIndex: invoice.orderIndex,
        paymentRef: invoice.paymentRef, expiresAt: invoice.expiresAt };
    },
    paymentUri: (invoice) => `lightning:${invoice}`,
  };
}
