import { initializeCodeCopy } from "./shared/copy-code";
import { syncOverflowFocus } from "./shared/overflow-focus";

initializeCodeCopy();
syncOverflowFocus();
window.addEventListener("resize", syncOverflowFocus);
