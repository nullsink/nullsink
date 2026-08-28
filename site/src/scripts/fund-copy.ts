export function createFundClipboard(copyStatus: HTMLElement) {
  const resetTimers = new WeakMap<HTMLButtonElement, number>();
  const copyGenerations = new WeakMap<HTMLButtonElement, number>();

  function focusAndSelect(target: HTMLElement): boolean {
    target.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(target);
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString().length > 0;
  }

  return async function copyValue(
    value: string,
    button: HTMLButtonElement,
    target: HTMLElement,
    reveal?: () => void,
  ): Promise<void> {
    const idleLabel = button.dataset.copyIdle ?? button.textContent?.trim() ?? "Copy";
    button.dataset.copyIdle = idleLabel;
    const priorTimer = resetTimers.get(button);
    if (priorTimer !== undefined) window.clearTimeout(priorTimer);
    const generation = (copyGenerations.get(button) ?? 0) + 1;
    copyGenerations.set(button, generation);
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(value);
      if (copyGenerations.get(button) !== generation) return;
      button.textContent = "Copied";
      copyStatus.textContent = "";
      window.setTimeout(() => {
        if (copyGenerations.get(button) === generation) {
          copyStatus.textContent = button.dataset.copyAnnouncement ?? "Value copied.";
        }
      }, 0);
    } catch {
      if (copyGenerations.get(button) !== generation) return;
      reveal?.();
      const selected = focusAndSelect(target);
      button.textContent = selected ? "Selected" : "Copy unavailable";
      copyStatus.textContent = "";
      window.setTimeout(() => {
        if (copyGenerations.get(button) === generation) {
          copyStatus.textContent = selected
            ? "Copy failed. The visible value is selected; press Control+C or Command+C to copy it."
            : "Copy failed. Select the visible value and copy it manually.";
        }
      }, 0);
    }
    const timer = window.setTimeout(() => {
      if (copyGenerations.get(button) === generation) button.textContent = idleLabel;
      resetTimers.delete(button);
    }, 1600);
    resetTimers.set(button, timer);
  };
}
