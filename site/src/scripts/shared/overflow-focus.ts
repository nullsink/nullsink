export function syncOverflowFocus(): void {
  for (const region of document.querySelectorAll<HTMLElement>("[data-scroll-region]")) {
    if (region.scrollWidth > region.clientWidth + 1) region.tabIndex = 0;
    else region.removeAttribute("tabindex");
  }
}
