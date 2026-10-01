import {
  asFailure,
  getBalance,
  getOrderStatus,
  getRails,
  requestQuote,
  type OrderStatus,
  type Quote,
  type RailsResponse,
} from "../lib/fund/contracts";
import {
  ambiguousQuoteMessage,
  balanceFailureMessage,
  formatTimeLeft,
  paymentAmountDisplay,
  quoteFailureMessage,
  quoteOutcomeIsAmbiguous,
  recoveryStatusDetail,
  recoveryStatusFailureMessage,
  serviceFailureMessage,
  statusDetail,
  statusFailureMessage,
} from "../lib/fund/presentation";
import { generateToken, hashToken, isValidTokenFormat, maskToken } from "../lib/fund/token";
import {
  canRequestReplacement,
  formatFundingFeePercent,
  fundingAmountPresets,
  fundingPricePreview,
  parseCreditAmount,
  paymentAmountRelation,
  paymentBalanceOutcome,
} from "../lib/fund/state";
import { createFundClipboard } from "./fund-copy";
import { createRetryPolicy } from "../lib/fund/retry";

const POLL_MS = 45_000;
const LIGHTNING_POLL_MS = 5_000;
const RAILS_POLL_MS = 5_000;
const RAILS_RETRY_MESSAGE = "Payment methods and limits are unavailable. Retrying automatically.";
const EXPIRY_TICK_MS = 30_000;
const RAIL_LABELS: Record<string, string> = {
  monero: "Monero",
  bitcoin: "Bitcoin",
  lightning: "Bitcoin Lightning",
};
const RAIL_ORDER: Record<string, number> = { monero: 0, lightning: 1, bitcoin: 2 };
const RAIL_DISCLOSURES: Record<string, string> = {
  monero: "Private by default",
  bitcoin: "Public ledger",
};
const USD_BALANCE = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 6,
  maximumFractionDigits: 6,
});
const USD_CREDIT = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const USD_PRESET = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

type Stage = "setup" | "save" | "pay" | "recover" | "complete";
type ActiveOrder = {
  token: string;
  hash: string;
  creditUsd: number;
  rail: string;
  quote?: Quote;
  paymentSeen: boolean;
  confirmed: boolean;
  statusReadFailed: boolean;
};

function initFunding(root: HTMLElement, initNotice: HTMLElement | null): void {
  const required = <T extends Element>(selector: string): T => {
    const found = root.querySelector<T>(selector);
    if (!found) throw new Error(`Missing funding element: ${selector}`);
    return found;
  };

  const stages = [...root.querySelectorAll<HTMLElement>("[data-stage]")];
  const setupForm = required<HTMLFormElement>("[data-setup-form]");
  const keyInput = required<HTMLInputElement>("[data-key-input]");
  const existingKeyToggle = required<HTMLButtonElement>("[data-existing-key-toggle]");
  const keyHint = required<HTMLElement>("[data-key-hint]");
  const amountInput = required<HTMLInputElement>("[data-amount-input]");
  const amountSteps = root.querySelectorAll<HTMLButtonElement>("[data-amount-step]");
  const amountLimits = required<HTMLElement>("[data-amount-limits]");
  const amountMin = required<HTMLElement>("[data-amount-min]");
  const amountMax = required<HTMLElement>("[data-amount-max]");
  const amountPresets = required<HTMLElement>("[data-amount-presets]");
  const amountPresetList = required<HTMLElement>("[data-amount-preset-list]");
  const amountHint = required<HTMLOutputElement>("[data-amount-hint]");
  const priceFeeGroup = required<HTMLElement>("[data-price-fee-group]");
  const priceFee = required<HTMLElement>("[data-price-fee]");
  const priceTotalGroup = required<HTMLElement>("[data-price-total-group]");
  const priceTotal = required<HTMLElement>("[data-price-total]");
  const priceMessage = required<HTMLElement>("[data-price-message]");
  const railField = required<HTMLFieldSetElement>("[data-rail-field]");
  const railOptions = required<HTMLElement>("[data-rail-options]");
  const railHint = required<HTMLElement>("[data-rail-hint]");
  const termsInput = required<HTMLInputElement>("[data-terms-input]");
  const fundButton = required<HTMLButtonElement>("[data-fund-button]");
  const recoverButton = required<HTMLButtonElement>("[data-recover-button]");
  const setupError = required<HTMLElement>("[data-setup-error]");
  const generatedKey = required<HTMLElement>("[data-generated-key]");
  const toggleKeyButton = required<HTMLButtonElement>("[data-toggle-key]");
  const copyKeyButton = required<HTMLButtonElement>("[data-copy-key]");
  const copyStatus = required<HTMLElement>("[data-copy-status]");
  const savedInput = required<HTMLInputElement>("[data-saved-input]");
  const continueButton = required<HTMLButtonElement>("[data-continue-button]");
  const clearFromSaveButton = required<HTMLButtonElement>("[data-clear-from-save]");
  const saveError = required<HTMLElement>("[data-save-error]");
  const saveAvailability = required<HTMLElement>("[data-save-availability]");
  const editFromSaveButton = required<HTMLButtonElement>("[data-edit-from-save]");
  const payable = required<HTMLElement>("[data-payable]");
  const payTitle = required<HTMLElement>("[data-pay-title]");
  const payIntro = required<HTMLElement>("[data-pay-intro]");
  const expiredNotice = required<HTMLElement>("[data-expired-notice]");
  const quoteAmountValue = required<HTMLElement>("[data-quote-amount-value]");
  const quoteUnit = required<HTMLElement>("[data-quote-unit]");
  const quoteAddress = required<HTMLElement>("[data-quote-address]");
  const quoteAddressLabel = required<HTMLElement>("[data-quote-address-label]");
  const quoteExpiry = required<HTMLElement>("[data-quote-expiry]");
  const quoteConfirmations = required<HTMLElement>("[data-quote-confirmations]");
  const quoteConfirmationsRow = required<HTMLElement>("[data-quote-confirmations-row]");
  const paymentRule = required<HTMLElement>("[data-payment-rule]");
  const copyAmountButton = required<HTMLButtonElement>("[data-copy-amount]");
  const copyAddressButton = required<HTMLButtonElement>("[data-copy-address]");
  const walletLink = required<HTMLAnchorElement>("[data-wallet-link]");
  const paymentQrPanel = required<HTMLElement>("[data-payment-qr-panel]");
  const paymentQrCode = required<HTMLElement>("[data-payment-qr-code]");
  const detectedSummary = required<HTMLElement>("[data-detected-summary]");
  const detectedRelation = required<HTMLElement>("[data-detected-relation]");
  const detectedAmount = required<HTMLElement>("[data-detected-amount]");
  const detectedExpected = required<HTMLElement>("[data-detected-expected]");
  const detectedConfirmations = required<HTMLElement>("[data-detected-confirmations]");
  const detectedConfirmationsRow = required<HTMLElement>("[data-detected-confirmations-row]");
  const detectedAmountRow = required<HTMLElement>("[data-detected-amount-row]");
  const paymentStatus = required<HTMLElement>("[data-payment-status]");
  const paymentDetail = required<HTMLElement>("[data-payment-detail]");
  const checkButton = required<HTMLButtonElement>("[data-check-button]");
  const newQuoteButton = required<HTMLButtonElement>("[data-new-quote-button]");
  const payError = required<HTMLElement>("[data-pay-error]");
  const recoveryStatus = required<HTMLElement>("[data-recovery-status]");
  const recoveryDetail = required<HTMLElement>("[data-recovery-detail]");
  const recoveryContext = required<HTMLElement>("[data-recovery-context]");
  const recoveryBalance = required<HTMLElement>("[data-recovery-balance]");
  const recoveryExpiryRow = required<HTMLElement>("[data-recovery-expiry-row]");
  const recoveryExpiry = required<HTMLElement>("[data-recovery-expiry]");
  const recoveryError = required<HTMLElement>("[data-recovery-error]");
  const recoveryCheck = required<HTMLButtonElement>("[data-recovery-check]");
  const recoveryNewQuote = required<HTMLButtonElement>("[data-recovery-new-quote]");
  const returnFromRecoveryButton = required<HTMLButtonElement>("[data-return-from-recovery]");
  const finalTitle = required<HTMLElement>("[data-final-title]");
  const finalIntro = required<HTMLElement>("[data-final-intro]");
  const finalOrderRow = required<HTMLElement>("[data-final-order-row]");
  const finalOrder = required<HTMLElement>("[data-final-order]");
  const finalBalance = required<HTMLElement>("[data-final-balance]");
  const finalNote = required<HTMLElement>("[data-final-note]");
  const clearCompleteButton = required<HTMLButtonElement>("[data-clear-complete]");

  let rails: RailsResponse | null = null;
  let railsVerified = false;
  let railsBusy = false;
  let railsGeneration = 0;
  let railsTimer: number | undefined;
  const railsRetry = createRetryPolicy();
  const statusRetry = createRetryPolicy();
  const balanceRetry = createRetryPolicy();
  const quoteRetry = createRetryPolicy();
  let retryControlsTimer: number | undefined;
  const paymentErrors = { qr: "", status: "", balance: "", quote: "" };
  const recoveryErrors = { qr: "", status: "", balance: "", quote: "" };
  let nextStatusReadAt = 0;
  let nextBalanceReadAt = 0;
  let editingSavedOrder = false;
  let order: ActiveOrder | null = null;
  let stage: Stage = "setup";
  let statusBusy = false;
  let quoteBusy = false;
  let setupBusy = false;
  let observedStatus: OrderStatus | null = null;
  let navigationGuarded = false;
  let paymentQrUri: string | null = null;
  let paymentQrGeneration = 0;
  let expiryTimer: number | undefined;
  let pollTimer: number | undefined;
  const retargetedLinks = new Map<HTMLAnchorElement, { target: string | null; rel: string | null }>();
  const copyValue = createFundClipboard(copyStatus);

  function showFailure(recovered: boolean, source: keyof typeof paymentErrors, message: string): void {
    const errors = recovered ? recoveryErrors : paymentErrors;
    errors[source] = message;
    const target = recovered ? recoveryError : payError;
    const text = Object.values(errors).filter(Boolean).join(" ");
    // Preserve independent failures and announce only changed messages during background polling.
    if (target.textContent !== text) target.textContent = text;
  }

  function clearFailures(): void {
    for (const errors of [paymentErrors, recoveryErrors]) errors.qr = errors.status = errors.balance = errors.quote = "";
    payError.textContent = recoveryError.textContent = "";
  }

  function updateRetryControls(): void {
    updateKeyState();
    updateSaveAvailability();
    updateNewQuoteControl();
    checkButton.disabled = statusBusy || quoteBusy || !canCheck(false);
    recoveryCheck.disabled = statusBusy || quoteBusy || !canCheck(true);
    if (retryControlsTimer !== undefined) window.clearTimeout(retryControlsTimer);
    const waits = [railsRetry, statusRetry, balanceRetry, quoteRetry].map((retry) => retry.remainingMs()).filter((ms) => ms > 0);
    retryControlsTimer = waits.length
      ? window.setTimeout(updateRetryControls, Math.min(2_147_483_647, ...waits)) : undefined;
  }

  function setExistingKeyVisible(visible: boolean): void {
    keyInput.type = visible ? "text" : "password";
    existingKeyToggle.textContent = visible ? "Hide key" : "Show key";
    existingKeyToggle.setAttribute("aria-pressed", visible ? "true" : "false");
  }

  function syncExistingKeyDisclosure(): void {
    const empty = keyInput.value.trim() === "";
    existingKeyToggle.disabled = empty;
    if (empty) setExistingKeyVisible(false);
  }

  function showStage(next: Stage): void {
    stage = next;
    for (const item of stages) item.hidden = item.dataset.stage !== next;
    const heading = root.querySelector<HTMLElement>(`[data-stage="${next}"] h2`);
    if (next !== "setup") heading?.focus({ preventScroll: true });
    root.scrollIntoView({ block: "start" });
    restartRailsRefresh();
    updateSaveAvailability();
  }

  function clearTimers(): void {
    if (expiryTimer !== undefined) window.clearInterval(expiryTimer);
    if (pollTimer !== undefined) window.clearTimeout(pollTimer);
    expiryTimer = undefined;
    pollTimer = undefined;
  }

  function setGeneratedKeyVisible(visible: boolean): void {
    const token = order?.token ?? "";
    generatedKey.textContent = visible ? token : maskToken(token);
    if (visible) generatedKey.removeAttribute("aria-label");
    else generatedKey.setAttribute("aria-label", "Your key, hidden except for its prefix and final four characters");
    toggleKeyButton.textContent = visible ? "Hide key" : "Show key";
    toggleKeyButton.setAttribute("aria-pressed", visible ? "true" : "false");
  }

  function onBeforeUnload(event: BeforeUnloadEvent): void {
    if (!order) return;
    event.preventDefault();
    event.returnValue = "Your API key and payment progress are held in this tab.";
  }

  function guardNavigation(enabled: boolean): void {
    if (enabled === navigationGuarded) return;
    navigationGuarded = enabled;
    window.removeEventListener("beforeunload", onBeforeUnload);
    if (!enabled) {
      for (const [link, original] of retargetedLinks) {
        if (original.target === null) link.removeAttribute("target"); else link.setAttribute("target", original.target);
        if (original.rel === null) link.removeAttribute("rel"); else link.setAttribute("rel", original.rel);
      }
      retargetedLinks.clear();
      return;
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      const href = link.getAttribute("href");
      if (!href || href.startsWith("#") || link === walletLink || link.target === "_blank") continue;
      retargetedLinks.set(link, { target: link.getAttribute("target"), rel: link.getAttribute("rel") });
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
  }

  function reset(preserveToken = ""): void {
    clearTimers();
    guardNavigation(false);
    order = null;
    statusBusy = false;
    quoteBusy = false;
    setupBusy = false;
    observedStatus = null;
    editingSavedOrder = false;
    keyInput.value = preserveToken;
    generatedKey.textContent = "";
    setGeneratedKeyVisible(false);
    savedInput.checked = false;
    clearFromSaveButton.disabled = false;
    termsInput.checked = false;
    quoteAmountValue.textContent = "—";
    quoteUnit.textContent = "";
    quoteAddress.textContent = "—";
    copyAmountButton.disabled = true;
    copyAddressButton.disabled = true;
    detectedSummary.hidden = true;
    walletLink.removeAttribute("href");
    clearPaymentQr();
    setupError.textContent = "";
    saveError.textContent = "";
    clearFailures();
    recoveryContext.textContent = "Use your API key to check your balance and any payment in progress. The previous payment instructions cannot be restored here.";
    recoveryExpiryRow.hidden = true;
    recoveryExpiry.textContent = "—";
    recoveryNewQuote.hidden = true;
    recoveryCheck.disabled = false;
    recoveryError.textContent = "";
    showStage("setup");
    keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    keyInput.focus({ preventScroll: true });
  }

  function updateKeyState(): void {
    syncExistingKeyDisclosure();
    const value = keyInput.value.trim();
    const valid = isValidTokenFormat(value);
    const malformed = value.length > 0 && !valid;
    root.dataset.target = valid ? "existing" : "new";
    keyInput.setAttribute("aria-invalid", malformed ? "true" : "false");
    keyHint.textContent = malformed
      ? "This API key’s format is invalid. Check that you copied the complete key before funding."
      : valid
        ? "Valid key format. You can add credit or check the balance for this key."
        : "Leave blank to create a new key.";
    keyHint.classList.toggle("fund-key-hint--new", value.length === 0);
    fundButton.textContent = malformed ? "Fix key format" : valid ? "Add credit" : "Create key";
    const validAmount = rails && parseCreditAmount(amountInput.value, rails.purchase.min_usd, rails.purchase.max_usd) !== null;
    fundButton.disabled = !validAmount || selectedRail() === null || malformed || quoteBusy || setupBusy ||
      quoteRetry.remainingMs() > 0 || (valid && balanceRetry.remainingMs() > 0);
    recoverButton.disabled = !valid || statusBusy || setupBusy || (balanceRetry.remainingMs() > 0 && statusRetry.remainingMs() > 0);
  }

  function renderAmountPresets(min: number, max: number): void {
    const values = fundingAmountPresets(min, max);
    amountPresetList.replaceChildren(...values.map((value) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.amountPreset = String(value);
      button.setAttribute("aria-pressed", "false");
      button.textContent = USD_PRESET.format(value);
      return button;
    }));
    amountPresets.hidden = values.length === 0;
  }

  function syncAmountPresetSelection(amount: number | null): void {
    for (const button of amountPresetList.querySelectorAll<HTMLButtonElement>("[data-amount-preset]")) {
      const selected = amount !== null && Number(button.dataset.amountPreset) === amount;
      button.setAttribute("aria-pressed", selected ? "true" : "false");
    }
  }

  function showAmountMessage(message: string, danger = false): void {
    priceFeeGroup.hidden = true;
    priceTotalGroup.hidden = true;
    priceMessage.hidden = false;
    priceMessage.textContent = message;
    amountHint.classList.toggle("fund-price-preview--danger", danger);
  }

  function showAmountPreview(feePercent: string, total: number): void {
    priceMessage.hidden = true;
    priceMessage.textContent = "";
    priceFee.textContent = feePercent;
    priceTotal.textContent = USD_CREDIT.format(total);
    priceFeeGroup.hidden = false;
    priceTotalGroup.hidden = false;
    amountHint.classList.remove("fund-price-preview--danger");
  }

  function validateAmount(): number | null {
    if (!rails) {
      syncAmountPresetSelection(null);
      return null;
    }
    const { min_usd: min, max_usd: max } = rails.purchase;
    const amount = parseCreditAmount(amountInput.value, min, max);
    syncAmountPresetSelection(amount);
    const valid = amount !== null;
    amountInput.setAttribute("aria-invalid", valid ? "false" : "true");
    if (amount === null) {
      showAmountMessage(`Enter an amount from $${min.toLocaleString("en-US")} to $${max.toLocaleString("en-US")}.`, true);
      return null;
    }
    const [, , total] = fundingPricePreview(amount, rails.purchase.markup_multiplier);
    showAmountPreview(formatFundingFeePercent(rails.purchase.markup_multiplier), total);
    return amount;
  }

  function selectedRail(): string | null {
    if (!railsVerified) return null;
    return root.querySelector<HTMLInputElement>("[data-rail-option]:checked:not(:disabled)")?.value ?? null;
  }

  function preInvoiceFormVisible(): boolean {
    return document.visibilityState === "visible" && (stage === "setup" || stage === "save") && !quoteBusy;
  }

  function scheduleRailsRefresh(delay = RAILS_POLL_MS): void {
    if (railsTimer !== undefined) window.clearTimeout(railsTimer);
    railsTimer = undefined;
    if (!preInvoiceFormVisible() || railsBusy) return;
    railsTimer = window.setTimeout(() => void refreshRails(), railsRetry.delayMs(delay));
  }

  function restartRailsRefresh(): void {
    // Stage/visibility changes invalidate old results, even if the user returns before they arrive.
    railsGeneration += 1;
    scheduleRailsRefresh(0);
  }

  function purchaseUnavailable(activeOrder: ActiveOrder): string | null {
    if (!railsVerified || !rails) return RAILS_RETRY_MESSAGE;
    if (!rails.rails.some((rail) => rail.name === activeOrder.rail && rail.available !== false)) {
      return `${RAIL_LABELS[activeOrder.rail] ?? activeOrder.rail} is temporarily unavailable. Retrying automatically; your selection is saved.`;
    }
    const { min_usd: min, max_usd: max } = rails.purchase;
    if (parseCreditAmount(String(activeOrder.creditUsd), min, max) === null) {
      return `Purchase limits changed. Edit funding details and enter an amount from ${USD_PRESET.format(min)} to ${USD_PRESET.format(max)}.`;
    }
    return null;
  }

  function updateSaveAvailability(): void {
    if (stage !== "save" || !order) return;
    const unavailable = purchaseUnavailable(order);
    continueButton.disabled = quoteBusy || unavailable !== null || quoteRetry.remainingMs() > 0;
    editFromSaveButton.disabled = quoteBusy;
    saveAvailability.classList.toggle("fund-field__hint--danger", unavailable !== null);
    let message = unavailable;
    if (!message && rails) {
      const [, , total] = fundingPricePreview(order.creditUsd, rails.purchase.markup_multiplier);
      message = `${USD_CREDIT.format(order.creditUsd)} credit · ${RAIL_LABELS[order.rail] ?? order.rail} · ${formatFundingFeePercent(rails.purchase.markup_multiplier)} fee · ${USD_CREDIT.format(total)} total`;
    }
    if (saveAvailability.textContent !== message) saveAvailability.textContent = message;
  }

  function renderRails(next: RailsResponse): void {
    // Avoid rebuilding presets or repeating live announcements when discovery is unchanged.
    if (railsVerified && JSON.stringify(next) === JSON.stringify(rails)) return;
    const initial = rails === null;
    const previousPurchase = rails?.purchase;
    const selected = root.querySelector<HTMLInputElement>("[data-rail-option]:checked")?.value;
    rails = next;
    railsVerified = true;
    const { min_usd: min, max_usd: max } = next.purchase;
    amountInput.min = String(min);
    amountInput.max = String(max);
    amountMin.textContent = USD_PRESET.format(min);
    amountMax.textContent = USD_PRESET.format(max);
    amountLimits.hidden = false;
    if (initial) amountInput.value = String(Math.min(max, Math.max(min, 10)));
    amountInput.disabled = false;
    amountSteps.forEach((button) => { button.disabled = false; });
    if (initial || previousPurchase?.min_usd !== min || previousPurchase?.max_usd !== max) renderAmountPresets(min, max);
    const orderedRails = next.rails.toSorted((a, b) => (RAIL_ORDER[a.name] ?? 3) - (RAIL_ORDER[b.name] ?? 3));
    const initialRail = orderedRails.find((rail) => rail.name === next.default && rail.available !== false)
      ?? orderedRails.find((rail) => rail.available !== false)
      ?? orderedRails.find((rail) => rail.name === next.default);
    if (initial) railOptions.replaceChildren();
    // Keep controls stable across refreshes so focus, checked state, and customer input survive.
    for (const rail of orderedRails) {
      let input = [...railOptions.querySelectorAll<HTMLInputElement>("[data-rail-option]")].find((input) => input.value === rail.name);
      if (!input) {
        const label = document.createElement("label");
        label.className = "fund-rail-option";
        input = document.createElement("input");
        input.type = "radio";
        input.name = "fund-rail";
        input.value = rail.name;
        input.dataset.railOption = "";
        input.checked = rail.name === (selected ?? initialRail?.name);
        const name = document.createElement("strong");
        name.textContent = RAIL_LABELS[rail.name] ?? rail.name;
        if (rail.name === "lightning") {
          const beta = document.createElement("span");
          beta.className = "fund-rail-beta";
          beta.textContent = "BETA";
          name.append(" ", beta);
        }
        label.append(input, name, document.createElement("span"));
        railOptions.append(label);
      }
      input.disabled = rail.available === false;
      const detail = input.parentElement!.lastElementChild!;
      const confirmationUnit = rail.confirmations === 1 ? "confirmation" : "confirmations";
      const disclosure = RAIL_DISCLOSURES[rail.name] ?? "On-chain payment";
      detail.textContent = rail.available === false
        ? "Temporarily unavailable"
        : rail.payment_kind === "lightning_invoice"
          ? "Pay a single-use invoice"
          : `${disclosure} · ${rail.confirmations} ${confirmationUnit}`;
    }
    for (const input of railOptions.querySelectorAll<HTMLInputElement>("[data-rail-option]")) {
      if (next.rails.some((rail) => rail.name === input.value)) continue;
      input.disabled = true;
      input.parentElement!.lastElementChild!.textContent = "Temporarily unavailable";
    }
    railField.disabled = false;
    updateRailHint();
    validateAmount();
  }

  function updateRailHint(): void {
    if (!railsVerified) return;
    const available = selectedRail() !== null;
    railHint.textContent = available ? "Choose one payment method."
      : "Your payment method is temporarily unavailable. Retrying automatically; your selection is saved. You can still check an existing key.";
    railHint.classList.toggle("fund-field__hint--danger", !available);
  }

  async function refreshRails(): Promise<void> {
    if (railsBusy || !preInvoiceFormVisible()) return;
    if (railsRetry.remainingMs() > 0) {
      scheduleRailsRefresh(0);
      return;
    }
    const generation = railsGeneration;
    railsBusy = true;
    railOptions.setAttribute("aria-busy", "true");
    try {
      const next = await railsRetry.run(getRails);
      if (generation !== railsGeneration || !preInvoiceFormVisible()) return;
      renderRails(next);
    } catch {
      if (generation !== railsGeneration || !preInvoiceFormVisible()) return;
      railsVerified = false;
      railField.disabled = true;
      if (!rails) showAmountMessage("Service fee unavailable.", true);
      railHint.classList.add("fund-field__hint--danger");
      railHint.textContent = RAILS_RETRY_MESSAGE;
    } finally {
      railsBusy = false;
      railOptions.setAttribute("aria-busy", "false");
      if (generation === railsGeneration && preInvoiceFormVisible()) {
        updateRetryControls();
      }
      scheduleRailsRefresh(generation === railsGeneration ? RAILS_POLL_MS : 0);
    }
  }

  function clearPaymentQr(): void {
    paymentQrGeneration += 1;
    paymentQrUri = null;
    paymentQrCode.replaceChildren();
    paymentQrPanel.hidden = true;
    paymentQrPanel.removeAttribute("aria-busy");
    showFailure(false, "qr", "");
  }

  function preparePaymentQr(uri: string): void {
    clearPaymentQr();
    paymentQrUri = uri;
    paymentQrPanel.hidden = false;
    paymentQrPanel.setAttribute("aria-busy", "true");
    void showPaymentQr(uri);
  }

  async function showPaymentQr(uri: string): Promise<void> {
    const generation = ++paymentQrGeneration;
    showFailure(false, "qr", "");
    try {
      const { createPaymentQr } = await import("../lib/fund/payment-qr");
      if (paymentQrUri !== uri || paymentQrGeneration !== generation) return;
      const svg = createPaymentQr(uri);
      paymentQrCode.replaceChildren(svg);
    } catch {
      if (paymentQrUri === uri && paymentQrGeneration === generation) {
        paymentQrPanel.hidden = true;
        showFailure(false, "qr", "The payment QR could not be generated. Copy the payment instructions above or open your wallet instead.");
      }
    } finally {
      if (paymentQrUri === uri && paymentQrGeneration === generation) paymentQrPanel.removeAttribute("aria-busy");
    }
  }

  async function requestAndShowQuote(errorTarget: HTMLElement): Promise<void> {
    if (!order || quoteBusy || statusBusy || quoteRetry.remainingMs() > 0) return;
    const activeOrder = order;
    if (stage === "setup" || stage === "save") {
      const unavailable = purchaseUnavailable(activeOrder);
      if (unavailable) {
        errorTarget.textContent = `${unavailable} No payment instructions were created.`;
        updateSaveAvailability();
        return;
      }
    }
    let shouldTrack = false;
    let recoveryContext: string | null = null;
    quoteBusy = true;
    restartRailsRefresh();
    editFromSaveButton.disabled = true;
    if (errorTarget === payError) showFailure(false, "quote", "");
    else errorTarget.textContent = "";
    continueButton.disabled = true;
    clearFromSaveButton.disabled = true;
    fundButton.disabled = true;
    checkButton.disabled = true;
    updateNewQuoteControl();
    try {
      const quote = await quoteRetry.run(() => requestQuote(activeOrder.hash, activeOrder.creditUsd, activeOrder.rail));
      if (order !== activeOrder) return;
      activeOrder.quote = quote;
      activeOrder.paymentSeen = false;
      activeOrder.confirmed = false;
      activeOrder.statusReadFailed = false;
      observedStatus = null;
      renderQuote(quote);
      guardNavigation(true);
      showStage("pay");
      shouldTrack = true;
    } catch (caught) {
      if (order !== activeOrder) return;
      const quoteFailure = asFailure(caught);
      if (quoteOutcomeIsAmbiguous(quoteFailure)) {
        recoveryContext = ambiguousQuoteMessage(quoteFailure);
      } else {
        const message = quoteFailureMessage(quoteFailure);
        if (errorTarget === payError) showFailure(false, "quote", message);
        else errorTarget.textContent = message;
      }
    } finally {
      if (order !== activeOrder) return;
      quoteBusy = false;
      continueButton.disabled = false;
      clearFromSaveButton.disabled = false;
      checkButton.disabled = false;
      updateRetryControls();
      restartRailsRefresh();
    }
    if (recoveryContext !== null) enterRecovery(recoveryContext);
    else if (shouldTrack) startTracking();
  }

  function renderQuote(quote: Quote): void {
    const lightning = quote.payment_kind === "lightning_invoice";
    const display = paymentAmountDisplay(quote.amount, quote.unit, quote.payment_kind);
    root.dataset.paymentKind = quote.payment_kind;
    quoteAmountValue.textContent = display.amount;
    quoteUnit.textContent = display.unit;
    quoteAddress.textContent = quote.pay_to;
    quoteAddress.tabIndex = lightning ? 0 : -1;
    quoteAddressLabel.textContent = lightning ? "Lightning invoice" : "Pay to";
    copyAddressButton.textContent = lightning ? "Copy invoice" : "Copy address";
    copyAddressButton.dataset.copyIdle = copyAddressButton.textContent;
    copyAddressButton.dataset.copyAnnouncement = lightning ? "Payment invoice copied." : "Payment address copied.";
    copyAmountButton.textContent = lightning ? "Copy sats" : "Copy amount";
    copyAmountButton.dataset.copyIdle = copyAmountButton.textContent;
    copyAmountButton.dataset.copyAnnouncement = lightning ? "Payment amount in satoshis copied." : "Payment amount copied.";
    quoteConfirmationsRow.hidden = lightning;
    quoteConfirmations.textContent = `${quote.confirmations_required} confirmation${quote.confirmations_required === 1 ? "" : "s"}`;
    walletLink.href = quote.pay_uri;
    preparePaymentQr(quote.pay_uri);
    copyAmountButton.disabled = false;
    copyAddressButton.disabled = false;
    paymentStatus.textContent = "Watching this order…";
    delete paymentStatus.dataset.state;
    paymentDetail.textContent = "Waiting for payment. Keep this page open to follow its progress. If you already paid, do not send another payment.";
    clearFailures();
    payTitle.textContent = "Pay the exact quote";
    payIntro.textContent = lightning ? "Scan the invoice or open it in your Lightning wallet. Pay it once." : "This address is single-use.";
    paymentRule.textContent = lightning ? "One invoice · pay once · use a Lightning wallet"
      : "One transaction · exact amount · do not reuse this address";
    expiredNotice.textContent = lightning
      ? "This invoice expired. Do not pay it. If you already started paying, do not resend; status checks continue below."
      : "This quote expired. Do not pay this address. If you already sent payment, do not resend; status checks continue below.";
    paymentDetail.hidden = false;
    detectedSummary.hidden = true;
    payable.hidden = false;
    expiredNotice.hidden = true;
    newQuoteButton.hidden = true;
    updateExpiry();
  }

  function quoteExpired(): boolean {
    return Boolean(order?.quote && Date.now() >= order.quote.expires_at);
  }

  function updateExpiry(): void {
    if (!order?.quote) return;
    const remaining = order.quote.expires_at - Date.now();
    if (remaining > 0) {
      quoteExpiry.textContent = `in ${formatTimeLeft(remaining)}`;
      quoteExpiry.setAttribute("title", new Date(order.quote.expires_at).toISOString());
      return;
    }
    quoteExpiry.textContent = "expired";
    const returnFocus = payable.contains(document.activeElement);
    clearPaymentQr();
    walletLink.removeAttribute("href");
    copyAmountButton.disabled = true;
    copyAddressButton.disabled = true;
    payable.hidden = true;
    expiredNotice.hidden = false;
    if (returnFocus) expiredNotice.focus({ preventScroll: true });
    updateNewQuoteControl();
  }

  function updateNewQuoteControl(): void {
    const canReplace = Boolean(
      stage === "pay" && order && canRequestReplacement({
        paymentKind: order.quote?.payment_kind,
        expired: quoteExpired(),
        paymentSeen: order.paymentSeen,
        statusReadFailed: order.statusReadFailed,
        status: paymentStatus.dataset.state as OrderStatus["state"] | undefined,
      })
    );
    newQuoteButton.hidden = !canReplace;
    newQuoteButton.disabled = statusBusy || quoteBusy || quoteRetry.remainingMs() > 0;
  }

  function renderRecoveryExpiry(status: OrderStatus): boolean | null {
    if (status.state !== "waiting" || status.expires_at === undefined) {
      recoveryExpiryRow.hidden = true;
      recoveryExpiry.textContent = "—";
      recoveryExpiry.removeAttribute("title");
      return null;
    }
    const remaining = status.expires_at - Date.now();
    const expired = remaining <= 0;
    recoveryExpiry.textContent = expired ? "Expired" : `in ${formatTimeLeft(remaining)}`;
    recoveryExpiry.setAttribute("title", new Date(status.expires_at).toISOString());
    recoveryExpiryRow.hidden = false;
    return expired;
  }

  function updateRecoveryNewQuoteControl(status: OrderStatus, expired: boolean | null): void {
    recoveryNewQuote.hidden = !(
      order &&
      status.state === "waiting" &&
      expired === true &&
      canRequestReplacement({
        paymentKind: status.payment_kind,
        expired: true,
        paymentSeen: order.paymentSeen,
        statusReadFailed: order.statusReadFailed,
        status: status.state,
      })
    );
  }

  function renderDetected(status: OrderStatus): void {
    const lightning = status.payment_kind === "lightning_invoice";
    const returnFocus = payable.contains(document.activeElement);
    payable.hidden = true;
    expiredNotice.hidden = true;
    quoteAmountValue.textContent = "—";
    quoteUnit.textContent = "";
    quoteAddress.textContent = "—";
    walletLink.removeAttribute("href");
    clearPaymentQr();
    copyAmountButton.disabled = true;
    copyAddressButton.disabled = true;
    detectedSummary.hidden = false;
    paymentDetail.hidden = !lightning;
    detectedAmountRow.hidden = lightning;
    detectedConfirmationsRow.hidden = lightning;
    const relation = status.received && status.expected ? paymentAmountRelation(status.received, status.expected) : null;
    const relationLabel = lightning ? "Payment in progress" : relation === "partial"
      ? "Partial payment detected"
      : relation === "over"
        ? "Payment above the quote detected"
        : relation === "exact"
          ? "Exact payment detected"
          : "Payment detected";
    payTitle.textContent = relationLabel;
    payIntro.textContent = "Payment instructions are now locked.";
    detectedRelation.textContent = relationLabel;
    const received = status.received && status.unit ? paymentAmountDisplay(status.received, status.unit, status.payment_kind) : null;
    const expected = status.expected && status.unit ? paymentAmountDisplay(status.expected, status.unit, status.payment_kind) : null;
    detectedAmount.textContent = relation && relation !== "none" && received ? `${received.amount} ${received.unit}` : "Seen";
    detectedExpected.textContent = expected ? `${expected.amount} ${expected.unit}` : "—";
    detectedConfirmations.textContent = status.state === "finalizing"
      ? "Complete"
      : status.state === "detected"
        ? "Restoring"
        : `${status.confirmations ?? 0} / ${status.required ?? "?"}`;
    if (returnFocus) detectedSummary.focus({ preventScroll: true });
  }

  function renderStatus(status: OrderStatus, recovered: boolean): void {
    observedStatus = status;
    if (!recovered && status.state !== "waiting") showFailure(false, "quote", "");
    const title = recovered ? recoveryStatus : paymentStatus;
    const detail = recovered ? recoveryDetail : paymentDetail;
    const expired = !recovered && quoteExpired();
    title.dataset.state = status.state;
    if (!recovered && (status.state === "detected" || status.state === "confirming" || status.state === "finalizing")) renderDetected(status);
    if (!recovered && status.state === "closed") {
      const returnFocus = payable.contains(document.activeElement);
      payable.hidden = true;
      expiredNotice.hidden = true;
      payTitle.textContent = "Checking this order";
      payIntro.textContent = "Payment instructions are no longer available.";
      clearPaymentQr();
      walletLink.removeAttribute("href");
      if (returnFocus) payTitle.focus({ preventScroll: true });
    }
    switch (status.state) {
      case "waiting":
        title.textContent = recovered ? "Open payment — nothing detected yet" : expired ? "Quote expired; no payment is currently detected." : "No payment detected yet.";
        break;
      case "detected":
        title.textContent = status.payment_kind === "lightning_invoice" ? "Payment in progress. Do not resend." : "Restoring confirmation details…";
        break;
      case "confirming":
        title.textContent = `Confirming ${status.confirmations ?? 0}/${status.required ?? "?"}.`;
        break;
      case "finalizing":
        title.textContent = "Confirmed. Reading the current balance…";
        break;
      case "closed":
        title.textContent = recovered ? "No open payment" : "Order closed. Reading the current balance…";
        break;
    }
    detail.textContent = statusDetail(status);
    if (recovered) {
      const recoveredExpired = renderRecoveryExpiry(status);
      detail.textContent = recoveryStatusDetail(status, recoveredExpired);
      updateRecoveryNewQuoteControl(status, recoveredExpired);
    }
  }

  async function readBalanceAfterPayment(activeOrder: ActiveOrder, state: OrderStatus["state"]): Promise<void> {
    if (order !== activeOrder) return;
    let balance: number | null;
    try {
      balance = await balanceRetry.run(() => getBalance(activeOrder.token));
      if (order !== activeOrder) return;
      showFailure(false, "balance", "");
    } catch (caught) {
      if (order !== activeOrder) return;
      showFailure(false, "balance", balanceFailureMessage(asFailure(caught), state));
      return;
    }
    const outcome = paymentBalanceOutcome({
      confirmationObserved: activeOrder.confirmed,
      state,
      balance,
    });
    if (outcome === "confirmed") {
      clearTimers();
      clearPaymentQr();
      finalTitle.textContent = "Payment confirmed";
      finalIntro.textContent = "The required network confirmations were observed.";
      finalOrderRow.hidden = false;
      finalOrder.textContent = USD_CREDIT.format(activeOrder.creditUsd);
      finalBalance.textContent = USD_BALANCE.format(balance!);
      finalNote.hidden = false;
      finalNote.textContent = "The balance may change while this key is in use, so it is shown separately from the requested credit. The key remains only in this tab's memory until you clear this page or leave.";
      showStage("complete");
      return;
    }
    if (outcome === "closed-with-balance") {
      clearTimers();
      clearPaymentQr();
      finalTitle.textContent = "Balance checked";
      finalIntro.textContent = "This order is closed and no longer exposes payment details.";
      finalOrderRow.hidden = true;
      finalBalance.textContent = USD_BALANCE.format(balance!);
      finalNote.textContent = "";
      finalNote.hidden = true;
      showStage("complete");
      return;
    }
    paymentDetail.hidden = false;
    if (state === "closed") {
      paymentStatus.textContent = "Order closed. Waiting for a visible balance…";
      paymentDetail.textContent = "This order closed before this tab received confirmation. Credit may still be added to your balance, or the order may have expired. Automatic checks continue; keep the key and do not resend.";
    } else {
      paymentStatus.textContent = "Payment confirmed. Credit is being applied.";
      paymentDetail.textContent = balance === null
        ? "No balance is visible yet. Keep the key; automatic checks continue. Do not resend."
        : `Current balance: ${USD_BALANCE.format(balance)}. It cannot verify this top-up while the key is in use. Do not resend.`;
    }
  }

  async function refreshRecoveryBalance(activeOrder: ActiveOrder): Promise<boolean> {
    if (order !== activeOrder) return false;
    try {
      const balance = await balanceRetry.run(() => getBalance(activeOrder.token));
      if (order !== activeOrder) return false;
      showFailure(true, "balance", "");
      recoveryBalance.textContent = balance === null ? "No balance found" : USD_BALANCE.format(balance);
    } catch (caught) {
      if (order !== activeOrder) return false;
      recoveryBalance.textContent = "Unavailable";
      showFailure(true, "balance", `${serviceFailureMessage(asFailure(caught))} The balance could not be refreshed.`);
    }
    return true;
  }

  function needsBalance(recovered: boolean): boolean {
    return recovered || observedStatus?.state === "finalizing" || observedStatus?.state === "closed";
  }

  function canCheck(recovered: boolean): boolean {
    return order !== null && (statusRetry.remainingMs() === 0 || (needsBalance(recovered) && balanceRetry.remainingMs() === 0));
  }

  function pollInterval(recovered: boolean): number {
    const kind = recovered ? observedStatus?.payment_kind : order?.quote?.payment_kind;
    return kind === "lightning_invoice" ? LIGHTNING_POLL_MS : POLL_MS;
  }

  async function refreshPaymentStatus(activeOrder: ActiveOrder, recovered: boolean): Promise<void> {
    try {
      const quote = activeOrder.quote;
      const selector = recovered || !quote ? undefined
        : quote.payment_kind === "lightning_invoice" ? { payment_ref: quote.payment_ref! } : { address: quote.pay_to };
      const status = await statusRetry.run(async () => {
        const next = await getOrderStatus(activeOrder.hash, selector);
        if (!recovered && next.state !== "closed" && next.rail !== undefined && next.rail !== activeOrder.rail) {
          throw { kind: "invalid_response", status: 0, code: "invalid_response" };
        }
        return next;
      });
      if (order !== activeOrder) return;
      activeOrder.statusReadFailed = false;
      showFailure(recovered, "status", "");
      if (status.state !== "waiting" && status.state !== "closed") activeOrder.paymentSeen = true;
      if (status.state === "finalizing") activeOrder.confirmed = true;
      renderStatus(status, recovered);
    } catch (caught) {
      if (order !== activeOrder) return;
      activeOrder.statusReadFailed = true;
      const failure = recovered ? recoveryStatusFailureMessage(asFailure(caught)) : statusFailureMessage(asFailure(caught));
      if (recovered) recoveryStatus.textContent = "Payment status unavailable";
      showFailure(recovered, "status", failure);
    }
  }

  async function checkStatus(recovered = stage === "recover", automatic = false): Promise<void> {
    if (!order || statusBusy || quoteBusy || !canCheck(recovered)) return;
    const activeOrder = order;
    const statusReady = statusRetry.remainingMs() === 0 && (!automatic || Date.now() >= nextStatusReadAt);
    const balanceReady = balanceRetry.remainingMs() === 0 && (!automatic || Date.now() >= nextBalanceReadAt);
    statusBusy = true;
    updateRetryControls();
    let balanceReadAt: number | undefined;
    try {
      if (recovered && balanceReady) {
        if (!await refreshRecoveryBalance(activeOrder)) return;
        balanceReadAt = Date.now();
      }
      if (statusReady) {
        if (recovered) recoveryNewQuote.hidden = true;
        await refreshPaymentStatus(activeOrder, recovered);
        if (order !== activeOrder) return;
        nextStatusReadAt = Date.now() + statusRetry.delayMs(pollInterval(recovered));
      }
      if (balanceReadAt !== undefined) nextBalanceReadAt = balanceReadAt + balanceRetry.delayMs(pollInterval(recovered));
      if (!recovered && needsBalance(false) && balanceReady) {
        await readBalanceAfterPayment(activeOrder, observedStatus!.state);
        if (order !== activeOrder) return;
        nextBalanceReadAt = Date.now() + balanceRetry.delayMs(pollInterval(recovered));
      }
    } finally {
      if (order !== activeOrder) return;
      statusBusy = false;
      updateRetryControls();
    }
  }

  function startTracking(recovered = false): void {
    clearTimers();
    const trackedOrder = order;
    nextStatusReadAt = nextBalanceReadAt = 0;
    if (!recovered) {
      expiryTimer = window.setInterval(updateExpiry, EXPIRY_TICK_MS);
      updateExpiry();
    }
    async function poll(): Promise<void> {
      if (document.visibilityState === "visible") await checkStatus(recovered, true);
      if (order !== trackedOrder || stage !== (recovered ? "recover" : "pay")) return;
      const now = Date.now();
      const nextReads = [Math.max(nextStatusReadAt, now + statusRetry.remainingMs())];
      if (needsBalance(recovered)) nextReads.push(Math.max(nextBalanceReadAt, now + balanceRetry.remainingMs()));
      const delay = document.visibilityState === "visible" && !statusBusy && !quoteBusy
        ? Math.min(...nextReads) - now : pollInterval(recovered);
      pollTimer = window.setTimeout(() => void poll(), Math.min(2_147_483_647, Math.max(1, delay)));
    }
    void poll();
  }

  function releaseSetupLock(): void {
    setupBusy = false;
    setupForm.removeAttribute("aria-busy");
    updateRetryControls();
  }

  function enterRecovery(context = "Use your API key to check your balance and any payment in progress. The previous payment instructions cannot be restored here."): void {
    if (!order) return;
    clearPaymentQr();
    guardNavigation(true);
    recoveryContext.textContent = context;
    recoveryBalance.textContent = "Checking…";
    recoveryStatus.textContent = "Checking payment status…";
    recoveryDetail.textContent = "";
    recoveryExpiryRow.hidden = true;
    recoveryNewQuote.hidden = true;
    clearFailures();
    observedStatus = null;
    showStage("recover");
    statusBusy = false;
    updateRetryControls();
    startTracking(true);
  }

  async function beginExistingOrder(token: string, creditUsd: number, rail: string): Promise<void> {
    fundButton.disabled = true;
    fundButton.textContent = "Preparing quote…";
    keyHint.textContent = "Checking the balance service before requesting a quote…";
    setupError.textContent = "";
    try {
      await balanceRetry.run(() => getBalance(token));
      order = { token, hash: await hashToken(token), creditUsd, rail, paymentSeen: false, confirmed: false, statusReadFailed: false };
      await requestAndShowQuote(setupError);
    } catch (caught) {
      setupError.textContent = `${serviceFailureMessage(asFailure(caught))} No quote was requested.`;
      order = null;
      guardNavigation(false);
    } finally {
      releaseSetupLock();
    }
  }

  async function beginNewOrder(creditUsd: number, rail: string): Promise<void> {
    fundButton.textContent = "Creating key…";
    try {
      const token = generateToken();
      savedInput.checked = false;
      const hash = await hashToken(token);
      order = { token, hash, creditUsd, rail, paymentSeen: false, confirmed: false, statusReadFailed: false };
      continueButton.textContent = rail === "lightning" ? "Request Lightning invoice" : "Request payment address";
      setGeneratedKeyVisible(false);
      guardNavigation(true);
      showStage("save");
    } catch {
      setupError.textContent = "This browser could not prepare your new API key. No quote was requested.";
      order = null;
      guardNavigation(false);
    } finally {
      releaseSetupLock();
    }
  }

  setupForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (stage !== "setup" || setupBusy || quoteRetry.remainingMs() > 0) return;
    setExistingKeyVisible(false);
    setupError.textContent = "";
    const supplied = keyInput.value.trim();
    const amount = validateAmount();
    const rail = selectedRail();
    if (!rails || amount === null || !rail) {
      setupError.textContent = "Wait for payment methods and limits to load, then choose a method and enter an amount within the shown range.";
      return;
    }
    if (!termsInput.checked) {
      setupError.textContent = "Accept the API key warning and terms before requesting a quote.";
      termsInput.focus();
      return;
    }
    if (supplied && !isValidTokenFormat(supplied)) {
      setupError.textContent = "Fix the key format before continuing.";
      keyInput.focus();
      return;
    }
    if (editingSavedOrder && order?.token === supplied) {
      order.creditUsd = amount;
      order.rail = rail;
      continueButton.textContent = rail === "lightning" ? "Request Lightning invoice" : "Request payment address";
      editingSavedOrder = false;
      showStage("save");
      return;
    }
    editingSavedOrder = false;
    setupBusy = true;
    setupForm.setAttribute("aria-busy", "true");
    updateKeyState();
    if (supplied) {
      void beginExistingOrder(supplied, amount, rail);
      return;
    }
    void beginNewOrder(amount, rail);
  });

  recoverButton.addEventListener("click", () => {
    const token = keyInput.value.trim();
    if (!isValidTokenFormat(token) || statusBusy || setupBusy) return;
    setExistingKeyVisible(false);
    statusBusy = true;
    recoverButton.disabled = true;
    void hashToken(token).then((hash) => {
      order = { token, hash, creditUsd: 0, rail: "", paymentSeen: false, confirmed: false, statusReadFailed: false };
      setupError.textContent = "";
      enterRecovery();
    }).catch((caught) => {
      setupError.textContent = `${serviceFailureMessage(asFailure(caught))} Recovery did not start.`;
      statusBusy = false;
      recoverButton.disabled = false;
    });
  });

  continueButton.addEventListener("click", () => {
    if (!savedInput.checked) {
      saveError.textContent = "Confirm that you saved the key before requesting payment instructions.";
      savedInput.focus();
      return;
    }
    void requestAndShowQuote(saveError);
  });

  newQuoteButton.addEventListener("click", () => {
    if (!order || statusBusy || quoteBusy || !canRequestReplacement({
      paymentKind: order.quote?.payment_kind,
      expired: quoteExpired(),
      paymentSeen: order.paymentSeen,
      statusReadFailed: order.statusReadFailed,
      status: paymentStatus.dataset.state as OrderStatus["state"] | undefined,
    })) return;
    void requestAndShowQuote(payError);
  });

  keyInput.addEventListener("input", updateKeyState);
  railOptions.addEventListener("change", () => {
    updateRailHint();
    updateKeyState();
  });
  existingKeyToggle.addEventListener("click", () => {
    setExistingKeyVisible(existingKeyToggle.getAttribute("aria-pressed") !== "true");
  });
  amountInput.addEventListener("input", () => {
    validateAmount();
    updateKeyState();
  });
  function stepAmount(direction: 1 | -1): void {
    if (amountInput.disabled) return;
    // Keep cent precision and native min/max clamping; 100 cent steps make one dollar.
    amountInput.stepUp(direction * 100);
    amountInput.dispatchEvent(new Event("input", { bubbles: true }));
  }
  amountSteps.forEach((button) => {
    button.addEventListener("click", () => stepAmount(button.dataset.amountStep === "up" ? 1 : -1));
  });
  amountInput.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    stepAmount(event.key === "ArrowUp" ? 1 : -1);
  });
  amountPresetList.addEventListener("click", (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("[data-amount-preset]");
    if (!button || !amountPresetList.contains(button)) return;
    amountInput.value = button.dataset.amountPreset ?? "";
    amountInput.dispatchEvent(new Event("input", { bubbles: true }));
  });
  toggleKeyButton.addEventListener("click", () => setGeneratedKeyVisible(toggleKeyButton.getAttribute("aria-pressed") !== "true"));
  copyKeyButton.addEventListener("click", () => {
    if (order) void copyValue(order.token, copyKeyButton, generatedKey, () => setGeneratedKeyVisible(true));
  });
  copyAmountButton.addEventListener("click", (event) => {
    if (quoteExpired()) { updateExpiry(); return; }
    if (order?.quote) {
      const { amount, unit, payment_kind } = order.quote;
      void copyValue(paymentAmountDisplay(amount, unit, payment_kind).amount, event.currentTarget as HTMLButtonElement, quoteAmountValue);
    }
  });
  copyAddressButton.addEventListener("click", (event) => {
    if (quoteExpired()) { updateExpiry(); return; }
    if (order?.quote) void copyValue(order.quote.pay_to, event.currentTarget as HTMLButtonElement, quoteAddress);
  });
  walletLink.addEventListener("click", (event) => {
    if (quoteExpired()) {
      event.preventDefault();
      updateExpiry();
    }
  });
  checkButton.addEventListener("click", () => void checkStatus(false));
  recoveryCheck.addEventListener("click", () => void checkStatus(true));
  editFromSaveButton.addEventListener("click", () => {
    if (!order || quoteBusy) return;
    editingSavedOrder = true;
    keyInput.value = order.token;
    setExistingKeyVisible(false);
    showStage("setup");
    updateKeyState();
    amountInput.focus({ preventScroll: true });
  });
  clearFromSaveButton.addEventListener("click", () => reset());
  recoveryNewQuote.addEventListener("click", () => {
    if (
      statusBusy || quoteBusy ||
      !order ||
      !observedStatus ||
      observedStatus.state !== "waiting" ||
      observedStatus.expires_at === undefined ||
      Date.now() < observedStatus.expires_at ||
      !canRequestReplacement({
        paymentKind: observedStatus.payment_kind,
        expired: true,
        paymentSeen: order.paymentSeen,
        statusReadFailed: order.statusReadFailed,
        status: observedStatus.state,
      })
    ) return;
    reset(order.token);
  });
  returnFromRecoveryButton.addEventListener("click", () => reset(order?.token ?? ""));
  clearCompleteButton.addEventListener("click", () => reset());
  document.addEventListener("visibilitychange", () => {
    restartRailsRefresh();
    if (document.visibilityState !== "visible" || !order) return;
    if (stage === "pay") updateExpiry();
    if (stage === "pay" || stage === "recover") void checkStatus(stage === "recover");
  });

  initNotice?.setAttribute("hidden", "");
  root.hidden = false;
  railHint.textContent = "Loading payment methods and limits…";
  updateKeyState();
  restartRailsRefresh();
}

const fundingRoot = document.querySelector<HTMLElement>("[data-fund-app]");
const fundingInit = document.querySelector<HTMLElement>("[data-fund-init]");
if (fundingRoot) initFunding(fundingRoot, fundingInit);
