import { syncOverflowFocus } from "./shared/overflow-focus";

const copyStatus = document.querySelector<HTMLElement>("[data-copy-status]");
const copyTimers = new WeakMap<HTMLButtonElement, number>();
const wireChoices = [...document.querySelectorAll<HTMLAnchorElement>("[data-wire-choice]")];
const wirePanels = [...document.querySelectorAll<HTMLElement>("[data-wire-panel]")];
const wireKeys = new Set(wirePanels.map((panel) => panel.dataset.wirePanel).filter(Boolean));

function announce(message: string): void {
  if (!copyStatus) return;
  copyStatus.textContent = "";
  window.setTimeout(() => {
    copyStatus.textContent = message;
  }, 0);
}

function restore(button: HTMLButtonElement): void {
  window.clearTimeout(copyTimers.get(button));
  copyTimers.set(button, window.setTimeout(() => {
    button.textContent = button.dataset.copyLabel || "Copy";
    delete button.dataset.copied;
  }, 1500));
}

function selectedWire(): string {
  const hashMatch = /^#wire-(chat|responses|messages)$/.exec(window.location.hash);
  if (hashMatch && wireKeys.has(hashMatch[1])) return hashMatch[1];
  const query = new URLSearchParams(window.location.search).get("wire") || "";
  return wireKeys.has(query) ? query : "chat";
}

function syncWire(): void {
  const selected = selectedWire();
  for (const choice of wireChoices) {
    if (choice.dataset.wireChoice === selected) choice.setAttribute("aria-current", "page");
    else choice.removeAttribute("aria-current");
  }
  for (const panel of wirePanels) panel.hidden = panel.dataset.wirePanel !== selected;
  window.requestAnimationFrame(syncOverflowFocus);
}

if (navigator.clipboard?.writeText) {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-target]")) button.hidden = false;
  document.addEventListener("click", async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("[data-copy-target]");
    if (!button) return;
    const target = document.getElementById(button.dataset.copyTarget || "");
    if (!target) return;
    const value = target.textContent || "";
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "Copied";
      button.dataset.copied = "true";
      announce(button.dataset.copyAnnouncement || "Copied code.");
    } catch {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      button.textContent = "Retry";
      announce("Copy failed. The code is selected for manual copying.");
    }
    restore(button);
  });
}

for (const choice of wireChoices) {
  choice.addEventListener("click", (event) => {
    event.preventDefault();
    window.history.pushState({}, "", choice.href);
    syncWire();
    document.getElementById("first-request")?.scrollIntoView();
  });
}

window.addEventListener("hashchange", syncWire);
window.addEventListener("popstate", syncWire);
window.addEventListener("resize", syncOverflowFocus);
syncWire();
syncOverflowFocus();
