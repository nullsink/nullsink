import { syncOverflowFocus } from "./shared/overflow-focus";
import { initializeCodeCopy } from "./shared/copy-code";

const wireChoices = [...document.querySelectorAll<HTMLAnchorElement>("[data-wire-choice]")];
const wirePanels = [...document.querySelectorAll<HTMLElement>("[data-wire-panel]")];
const wireKeys = new Set(wirePanels.map((panel) => panel.dataset.wirePanel).filter(Boolean));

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

initializeCodeCopy();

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
