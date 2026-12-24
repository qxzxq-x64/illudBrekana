// LaTeX -> compact SVG for the offline drill (called by engine/studyengine/mathtext.py).
// stdin:  JSON [key, ...], key = "I" + tex (inline) or "D" + tex (display)
// stdout: {math: {key: {h: html} | {e: message}}, glyphs: {id: path data}}; the html refers to glyphs: <use href="#id">
// Unknown commands are errors here (no "noundefined"/"noerrors"), so broken LaTeX never reaches the drill unnoticed.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { createHash } from "node:crypto";
const NM = pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "node_modules", "@mathjax")).href;
const pkgs = ["boldsymbol", "braket", "cancel", "cases", "mathtools", "gensymb", "upgreek"];
const CONFIG = {
  loader: {
    failed: (e) => { process.stderr.write("mathjax load failed: " + e.message + "\n"); },
    load: ["input/tex-base", "[tex]/ams", "output/svg", ...pkgs.map((p) => "[tex]/" + p)],
    paths: { mathjax: NM + "/src/bundle", "mathjax-tex": NM + "/mathjax-tex-font" },
  },
  output: { font: "mathjax-tex", fontCache: "none" },
  tex: {
    packages: { "[+]": ["ams", ...pkgs] }, formatError: (_, err) => { throw err; },
    inlineMath: [], displayMath: [], processEscapes: false, processEnvironments: false, processRefs: false,
  },
  startup: { typeset: false },
};
const MJ = (await import("@mathjax/src")).default ?? (await import("@mathjax/src"));
const BREAK = [0.001, 0.111, 0.167, 0.222, 0.278, 0.333];
const n3 = (x) => String(+x.toFixed(3));

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", async () => {
  await MJ.init(CONFIG);
  const MathJax = global.MathJax, ad = MathJax.startup.adaptor, math = {}, glyphs = {};
  const slim = (s) => s
    .replace(/<path([^>]*?) d="([^"]*)"([^>]*?)(?:\/>|><\/path>)/g, (_, a, d, b) => {
      if (!d) return "";
      const id = "g" + createHash("sha1").update(d).digest("hex").slice(0, 7);
      if (glyphs[id] && glyphs[id] !== d) throw new Error("glyph id clash");
      glyphs[id] = d;
      const t = (a + b).match(/transform="[^"]*"/);
      return `<use href="#${id}"${t ? " " + t[0] : ""}/>`;
    })
    .replace(/ (?:data-[\w-]+|xmlns(?::\w+)?|role|focusable|aria-[\w-]+)="[^"]*"/g, "")
    .replace(/<g>(<use [^>]*\/>)<\/g>/g, "$1");
  for (const key of JSON.parse(input)) {
    try {
      const node = await MathJax.tex2svgPromise(key.slice(1), { display: key[0] === "D", em: 16, ex: 8, containerWidth: 1e6 });
      if (ad.outerHTML(node).includes('data-mml-node="merror"')) throw new Error("math error");
      let h = "";
      for (const ch of ad.childNodes(node)) {
        const k = ad.kind(ch);
        if (k === "svg") {
          const [x, y, w, hh] = ad.getAttribute(ch, "viewBox").split(/\s+/).map(Number);
          h += `<svg viewBox="${[x, y, w, hh].map(n3).join(" ")}" style="width:${n3(w / 1000)}em;height:${n3(hh / 1000)}em;vertical-align:${n3(-(hh + y) / 1000)}em">` +
            slim(ad.innerHTML(ch)) + "</svg>";
        } else if (k === "mjx-break") {                 // a place where a long formula may wrap
          const sz = ad.getAttribute(ch, "size"), ls = (ad.getAttribute(ch, "style") || "").match(/letter-spacing:\s*(-?[\d.]+)em/);
          h += `<i style="margin-right:${sz != null ? BREAK[+sz] : ls ? n3(1 + parseFloat(ls[1])) : 0}em"></i><wbr>`;
        }
      }
      if (!h) throw new Error("empty output");
      math[key] = { h };
    } catch (e) {
      math[key] = { e: String((e && e.message) || e) };
    }
  }
  process.stdout.write(JSON.stringify({ math, glyphs }));
});
