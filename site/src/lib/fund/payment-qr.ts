import { encode } from "uqr";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/**
 * Encode an already validated same-page wallet URI as a local inline SVG.
 * The four-module quiet zone and square monochrome modules are intentionally
 * conventional: scan reliability matters more than visual customization.
 */
export function createPaymentQr(uri: string): SVGSVGElement {
  const result = encode(uri, { border: 4, boostEcc: true, ecc: "M" });
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", `0 0 ${result.size} ${result.size}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code for the exact payment URI");
  svg.setAttribute("shape-rendering", "crispEdges");

  const background = document.createElementNS(SVG_NAMESPACE, "rect");
  background.setAttribute("width", String(result.size));
  background.setAttribute("height", String(result.size));
  background.setAttribute("fill", "#ffffff");

  const modules = document.createElementNS(SVG_NAMESPACE, "path");
  const path: string[] = [];
  for (let row = 0; row < result.size; row += 1) {
    for (let column = 0; column < result.size; column += 1) {
      if (result.data[row]?.[column]) path.push(`M${column},${row}h1v1h-1z`);
    }
  }
  modules.setAttribute("d", path.join(""));
  modules.setAttribute("fill", "#0b0b0c");
  svg.append(background, modules);
  return svg;
}
