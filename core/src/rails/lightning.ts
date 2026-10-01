// Lightning product metadata. Receiver access and creation authorization belong to the worker.
import { RAIL_META } from "./catalog";
import { btcUsd } from "./rate";
import type { LightningPayRail } from "./types";

export function makeLightningRail(): LightningPayRail {
  return {
    name: "lightning",
    paymentKind: "lightning_invoice",
    unit: RAIL_META.lightning!.unit,
    scale: RAIL_META.lightning!.scale,
    confirmations: 0,
    rateUsd: btcUsd,
    paymentUri: (invoice) => `lightning:${invoice}`,
  };
}
