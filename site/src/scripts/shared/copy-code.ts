export function initializeCodeCopy(): void {
  const status = document.querySelector<HTMLElement>("[data-copy-status]");
  const timers = new WeakMap<HTMLButtonElement, number>();
  if (!navigator.clipboard?.writeText) return;

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy-target]")) button.hidden = false;
  document.addEventListener("click", async (event) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("[data-copy-target]");
    if (!button) return;
    const target = document.getElementById(button.dataset.copyTarget || "");
    if (!target) return;
    let message = button.dataset.copyAnnouncement || "Copied code.";
    try {
      await navigator.clipboard.writeText(target.textContent || "");
      button.textContent = "Copied";
      button.dataset.copied = "true";
    } catch {
      const range = document.createRange();
      range.selectNodeContents(target);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      button.textContent = "Retry";
      message = "Copy failed. The code is selected for manual copying.";
    }
    if (status) {
      status.textContent = "";
      window.setTimeout(() => { status.textContent = message; }, 0);
    }
    window.clearTimeout(timers.get(button));
    timers.set(button, window.setTimeout(() => {
      button.textContent = button.dataset.copyLabel || "Copy";
      delete button.dataset.copied;
    }, 1500));
  });
}
