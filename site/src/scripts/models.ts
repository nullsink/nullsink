import { syncOverflowFocus } from "./shared/overflow-focus";

const form = document.querySelector<HTMLFormElement>("[data-catalogue-form]");
const queryInput = document.querySelector<HTMLInputElement>("[data-catalogue-query]");
const providerSelect = document.querySelector<HTMLSelectElement>("[data-catalogue-provider]");
const clearLink = document.querySelector<HTMLAnchorElement>("[data-catalogue-clear]");
const resultCount = document.querySelector<HTMLOutputElement>("[data-result-count]");
const emptyState = document.querySelector<HTMLElement>("[data-catalogue-empty]");
const copyStatus = document.querySelector<HTMLElement>("[data-copy-status]");
const modelGroups = [...document.querySelectorAll<HTMLTableSectionElement>("[data-model-row]")];
const racks = [...document.querySelectorAll<HTMLElement>("[data-provider-rack]")];
const copyTimers = new WeakMap<HTMLButtonElement, number>();

type Filters = { query: string; provider: string };

function announceCopy(message: string): void {
  if (!copyStatus) return;
  copyStatus.textContent = "";
  window.setTimeout(() => {
    copyStatus.textContent = message;
  }, 0);
}

function resetCopyButton(button: HTMLButtonElement): void {
  window.clearTimeout(copyTimers.get(button));
  copyTimers.set(button, window.setTimeout(() => {
    button.textContent = "Copy";
    delete button.dataset.copied;
  }, 1400));
}

function selectModelId(button: HTMLButtonElement): boolean {
  const code = button.closest("[data-model-row]")?.querySelector("[data-model-code]");
  if (!code) return false;
  const range = document.createRange();
  range.selectNodeContents(code);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return true;
}

if (form && queryInput && providerSelect && resultCount && emptyState) {
  const catalogueForm = form;
  const catalogueQuery = queryInput;
  const catalogueProvider = providerSelect;
  const catalogueResultCount = resultCount;
  const catalogueEmptyState = emptyState;
  const allowedProviders = new Set(
    [...catalogueProvider.options].map((option) => option.value).filter(Boolean),
  );
  const total = modelGroups.length;

  function normalizeFilters(query: string, provider: string): Filters {
    const normalizedProvider = provider.toLocaleLowerCase();
    return {
      query: query.trim().slice(0, 120),
      provider: allowedProviders.has(normalizedProvider) ? normalizedProvider : "",
    };
  }

  function filtersFromLocation(): Filters {
    const params = new URLSearchParams(window.location.search);
    return normalizeFilters(params.get("q") ?? "", params.get("provider") ?? "");
  }

  function filtersFromControls(): Filters {
    return normalizeFilters(catalogueQuery.value, catalogueProvider.value);
  }

  function updateLocation(filters: Filters, method: "push" | "replace" = "push"): void {
    const next = new URL(catalogueForm.action, window.location.href);
    if (filters.query) next.searchParams.set("q", filters.query);
    if (filters.provider) next.searchParams.set("provider", filters.provider);
    const relative = `${next.pathname}${next.search}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (relative === current) return;
    if (method === "replace") window.history.replaceState(null, "", relative);
    else window.history.pushState(null, "", relative);
  }

  function applyFilters(filters: Filters): void {
    catalogueQuery.value = filters.query;
    catalogueProvider.value = filters.provider;

    const needle = filters.query.toLocaleLowerCase();
    const providerCounts = new Map<string, number>();
    let visibleCount = 0;

    for (const group of modelGroups) {
      const provider = group.dataset.provider ?? "";
      const matchesProvider = !filters.provider || provider === filters.provider;
      const matchesQuery = !needle || (group.dataset.search ?? "").includes(needle);
      const visible = matchesProvider && matchesQuery;
      group.hidden = !visible;
      if (!visible) continue;
      visibleCount += 1;
      providerCounts.set(provider, (providerCounts.get(provider) ?? 0) + 1);
    }

    for (const rack of racks) {
      const provider = rack.dataset.providerRack ?? "";
      const count = providerCounts.get(provider) ?? 0;
      rack.hidden = count === 0;
      const countElement = rack.querySelector<HTMLElement>("[data-provider-result-count]");
      const labelElement = rack.querySelector<HTMLElement>("[data-provider-result-label]");
      if (countElement) countElement.textContent = String(count);
      if (labelElement) labelElement.textContent = count === 1 ? "ID" : "IDs";
    }

    const label = `${visibleCount} of ${total} priced IDs`;
    catalogueResultCount.value = label;
    catalogueResultCount.textContent = label;
    catalogueEmptyState.hidden = visibleCount !== 0;
    window.requestAnimationFrame(syncOverflowFocus);
  }

  catalogueForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const filters = filtersFromControls();
    updateLocation(filters);
    applyFilters(filters);
  });

  clearLink?.addEventListener("click", (event) => {
    event.preventDefault();
    const filters = normalizeFilters("", "");
    updateLocation(filters);
    applyFilters(filters);
    catalogueQuery.focus();
  });

  window.addEventListener("popstate", () => {
    applyFilters(filtersFromLocation());
  });

  const initialFilters = filtersFromLocation();
  updateLocation(initialFilters, "replace");
  applyFilters(initialFilters);
  catalogueForm.hidden = false;
}

window.addEventListener("resize", syncOverflowFocus);
syncOverflowFocus();

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-model]")) {
  button.hidden = false;
}

document.addEventListener("click", async (event) => {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLButtonElement>("[data-copy-model]");
  if (!button) return;
  const modelId = button.dataset.copyModel;
  if (!modelId) return;

  try {
    if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
    await navigator.clipboard.writeText(modelId);
    button.textContent = "Copied";
    button.dataset.copied = "true";
    announceCopy(`Copied model ID ${modelId}.`);
  } catch {
    const selected = selectModelId(button);
    button.textContent = selected ? "Selected" : "Retry";
    announceCopy(selected
      ? `Could not copy model ID ${modelId}. The exact ID is selected for manual copying.`
      : `Could not copy model ID ${modelId}. Select the ID and copy it manually.`);
  }

  resetCopyButton(button);
});
