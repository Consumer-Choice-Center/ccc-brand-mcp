import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Marked, type Tokens } from "marked";
import { PDFDict, PDFDocument, PDFName, PDFArray, PDFRef, PDFString, PDFHexString } from "pdf-lib";
import puppeteer from "puppeteer-core";
import {
  brand,
  getAssetBase,
  getOnePagerOutputBase,
  getWorkspaceBase,
  isPathInside,
  validateLogoHref,
  validateSpec,
  type ValidationMode,
} from "./brand.js";

/**
 * CCC policy primer generator.
 *
 * Renders a long-form, academic-paper style CCC policy primer to PDF:
 * cover, contents with real page numbers, Key Findings box, numbered sections,
 * figures, superscript endnotes with clickable URLs, and a branded back page.
 *
 * Layout is HTML/CSS printed by a local headless Chrome. The document is rendered
 * twice: the first pass reads the page of every heading from the PDF's named
 * destinations, the second pass writes those page numbers into the contents page.
 * The page runs with JavaScript disabled and every non-data: request blocked, so
 * the only inputs are the copy, the packaged CCC fonts and logo, and images read
 * from inside the CCC workspace.
 */

export type PolicyPrimerPageSize = "A4" | "Letter";

export type PolicyPrimerInput = {
  title: string;
  subtitle?: string;
  author: string;
  authorTitle?: string;
  date?: string;
  runningTitle?: string;
  keyFindings: string[];
  body?: string;
  bodyPath?: string;
  endnotes?: string[];
  coverImagePath?: string;
  pageSize?: PolicyPrimerPageSize;
  outputFileName?: string;
  outputBasePath?: string;
  workspaceBasePath?: string;
  assetBasePath?: string;
  mode?: ValidationMode;
};

const COLORS = {
  leila: brand.colors.primary.leila as string,
  orange: brand.colors.primary.autumnOrange as string,
  warm: brand.colors.secondary.warmWhite as string,
  mist: brand.colors.secondary.coolMist as string,
  slate: brand.colors.secondary.slateBlue as string,
};

const PAGE_SIZES: Record<PolicyPrimerPageSize, { width: string; height: string; widthMm: number; heightMm: number }> = {
  A4: { width: "210mm", height: "297mm", widthMm: 210, heightMm: 297 },
  Letter: { width: "8.5in", height: "11in", widthMm: 215.9, heightMm: 279.4 },
};

const FONT_FACES: Array<{ family: string; file: string; weight: number; style: "normal" | "italic" }> = [
  { family: "Montserrat", file: "Montserrat-Regular.ttf", weight: 400, style: "normal" },
  { family: "Montserrat", file: "Montserrat-Italic.ttf", weight: 400, style: "italic" },
  { family: "Montserrat", file: "Montserrat-Medium.ttf", weight: 500, style: "normal" },
  { family: "Montserrat", file: "Montserrat-MediumItalic.ttf", weight: 500, style: "italic" },
  { family: "Montserrat", file: "Montserrat-SemiBold.ttf", weight: 600, style: "normal" },
  { family: "Montserrat", file: "Montserrat-Bold.ttf", weight: 700, style: "normal" },
  { family: "DM Mono", file: "DMMono-Regular.ttf", weight: 400, style: "normal" },
];

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

const MAX_IMAGE_BYTES = 15_000_000;
const MAX_BODY_BYTES = 2_000_000;
const PRIMER_LOGO = "logos/ccc-wide-orange.svg";

function escapeHtml(value: string) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function plainText(html: string) {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function cssString(value: string) {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ")}"`;
}

function slugify(value: string, fallback: string) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64) || fallback;
}

function defaultDate() {
  return new Date().toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

/** Resolve a file the caller named, refusing anything outside the CCC workspace. */
function readWorkspaceFile(filePath: string, workspaceRoot: string, relativeTo: string, maxBytes: number) {
  const target = resolve(relativeTo, filePath.replace(/^file:\/\//, ""));
  if (!isPathInside(workspaceRoot, target)) throw new Error(`File must remain inside the configured CCC workspace (${workspaceRoot}): ${target}.`);
  if (!existsSync(target)) throw new Error(`File does not exist: ${target}.`);
  const stats = statSync(target);
  if (!stats.isFile()) throw new Error(`Path is not a regular file: ${target}.`);
  if (stats.size > maxBytes) throw new Error(`File exceeds the ${maxBytes}-byte limit: ${target}.`);
  return { path: target, bytes: readFileSync(target) };
}

function imageDataUri(filePath: string, workspaceRoot: string, relativeTo: string) {
  const type = IMAGE_TYPES[extname(filePath).toLowerCase()];
  if (!type) throw new Error(`Unsupported image type for ${filePath}. Use PNG, JPEG, WebP, or SVG.`);
  const file = readWorkspaceFile(filePath, workspaceRoot, relativeTo, MAX_IMAGE_BYTES);
  return { path: file.path, uri: `data:${type};base64,${file.bytes.toString("base64")}` };
}

function fontFaceCss(assetBase: string) {
  return FONT_FACES.map((face) => {
    const data = readFileSync(resolve(assetBase, "fonts", face.file)).toString("base64");
    return `@font-face{font-family:'${face.family}';src:url(data:font/ttf;base64,${data}) format('truetype');font-weight:${face.weight};font-style:${face.style}}`;
  }).join("\n");
}

/**
 * Two-tone "paper colors" version of the approved wide logo for dark covers:
 * the packaged ccc-wide-orange.svg geometry, with CONSUMER and CENTER recolored
 * Warm White and the mark and CHOICE kept Autumn Orange.
 */
function paperLogoSvg(assetBase: string, height: string) {
  const source = readFileSync(resolve(assetBase, PRIMER_LOGO), "utf8");
  const viewBox = source.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1] ?? "0 0 246.1 94.79";
  const shapes = [...source.matchAll(/<(path|polygon|rect)\b([^>]*?)\/?>/gi)];
  const seenMark = new Set<string>();
  const elements = shapes.map(([, tag, attrs]) => {
    const geometry = attrs.match(/\b(?:d|points)\s*=\s*["']([^"']+)["']/i)?.[1] ?? "";
    const x = Number(attrs.match(/\bx\s*=\s*["']([\d.]+)/i)?.[1] ?? geometry.match(/-?[\d.]+/g)?.[0] ?? 0);
    const y = Number(attrs.match(/\by\s*=\s*["']([\d.]+)/i)?.[1] ?? geometry.match(/-?[\d.]+/g)?.[1] ?? 0);
    const isMark = x < 100;
    if (isMark) {
      if (seenMark.has(geometry)) return ""; // the packaged file repeats the mark path
      seenMark.add(geometry);
    }
    const isChoiceRow = y >= 34 && y <= 58;
    const fill = isMark || isChoiceRow ? COLORS.orange : COLORS.warm;
    const cleanAttrs = attrs.replace(/\s*class\s*=\s*["'][^"']*["']/i, "").replace(/\/\s*$/, "");
    return `<${tag} fill="${fill}"${cleanAttrs}/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${escapeHtml(viewBox)}" style="height:${height};width:auto;display:block" role="img" aria-label="Consumer Choice Center" data-ccc-logo-href="${PRIMER_LOGO}">${elements.join("")}</svg>`;
}

type Figure = { number?: number; caption?: string; alt: string; fullPage: boolean; path: string };
type Heading = { level: 2 | 3; number: string; id: string; text: string };

function buildBody(markdown: string, endnoteList: string[], workspaceRoot: string, imageRoot: string, warnings: string[], violations: string[]) {
  // Endnote definitions may live in the body as "[^key]: text" lines, or come in as the endnotes array (keys 1..n).
  const definitions = new Map<string, string>();
  endnoteList.forEach((text, index) => definitions.set(String(index + 1), text));
  const stripped = markdown.replace(/^\[\^([^\]\s]+)\]:[ \t]*(.+(?:\n(?![ \t]*\n|\[\^)[ \t]+.+)*)/gm, (_match, key: string, text: string) => {
    if (definitions.has(key)) warnings.push(`Endnote [^${key}] is defined twice; the body definition wins.`);
    definitions.set(key, text.replace(/\s*\n\s*/g, " ").trim());
    return "";
  });

  const citeOrder: string[] = [];
  const withCites = stripped.replace(/\[\^([^\]\s]+)\](?!:)/g, (_match, key: string) => {
    if (!citeOrder.includes(key)) citeOrder.push(key);
    return `<sup class="cite" data-key="${escapeHtml(key)}"></sup>`;
  });

  const headings: Heading[] = [];
  const figures: Figure[] = [];
  const usedIds = new Set<string>(["key-findings", "endnotes", "contents"]);
  let section = 0;
  let subsection = 0;
  let figureCount = 0;

  const marked = new Marked({ gfm: true, breaks: false });
  const renderFigure = (token: Tokens.Image) => {
    const titleText = token.title?.trim() ?? "";
    const fullPage = /\{page\}\s*$/.test(titleText);
    const caption = titleText.replace(/\{page\}\s*$/, "").trim() || undefined;
    const alt = token.text?.trim() ?? "";
    let uri = "";
    try {
      const image = imageDataUri(token.href, workspaceRoot, imageRoot);
      uri = image.uri;
      if (!alt) warnings.push(`Image ${token.href} has no alt text.`);
      const figure: Figure = { alt, caption, fullPage, path: image.path, number: caption ? ++figureCount : undefined };
      figures.push(figure);
      const label = figure.number ? `<span class="figlabel">Figure ${figure.number}.</span> ` : "";
      const captionHtml = caption ? `<figcaption>${label}${marked.parseInline(caption) as string}</figcaption>` : "";
      const cls = fullPage ? "fullfig" : caption ? "figure" : "illus";
      return `<figure class="${cls}"><img src="${uri}" alt="${escapeHtml(alt)}"/>${captionHtml}</figure>`;
    } catch (error) {
      violations.push(`Image could not be embedded: ${(error as Error).message}`);
      return "";
    }
  };

  marked.use({
    renderer: {
      heading(token: Tokens.Heading) {
        const text = this.parser.parseInline(token.tokens);
        let level = token.depth;
        if (level === 1) {
          warnings.push(`Body heading "${token.text}" uses H1; the title belongs in the title field, so it was rendered as a section.`);
          level = 2;
        }
        if (level === 2 || level === 3) {
          let number: string;
          if (level === 2) {
            section += 1;
            subsection = 0;
            number = String(section);
          } else {
            if (section === 0) section = 1;
            subsection += 1;
            number = `${section}.${subsection}`;
          }
          let id = slugify(token.text, `section-${number.replace(".", "-")}`);
          while (usedIds.has(id)) id = `${id}-${number.replace(".", "-")}`;
          usedIds.add(id);
          headings.push({ level, number, id, text });
          return `<h${level} id="${id}"><span class="secnum">${number}</span>${text}</h${level}>\n`;
        }
        return `<h4>${text}</h4>\n`;
      },
      paragraph(token: Tokens.Paragraph) {
        const meaningful = token.tokens.filter((child) => !(child.type === "text" && !child.raw.trim()));
        if (meaningful.length === 1 && meaningful[0].type === "image") return renderFigure(meaningful[0] as Tokens.Image);
        return `<p>${this.parser.parseInline(token.tokens)}</p>\n`;
      },
      image(token: Tokens.Image) {
        warnings.push(`Image ${token.href} sits inside a paragraph; put images on their own line to render them as figures.`);
        return "";
      },
    },
  });

  let html = marked.parse(withCites, { async: false }) as string;

  // Number citations by first appearance, then merge runs like [^1][^2] into one superscript.
  const numbers = new Map(citeOrder.map((key, index) => [key, index + 1]));
  const refCount = new Map<number, number>();
  html = html.replace(/<sup class="cite" data-key="([^"]+)"><\/sup>/g, (_match, rawKey: string) => {
    const key = rawKey.replace(/&amp;/g, "&").replace(/&quot;/g, '"');
    const number = numbers.get(key) ?? 0;
    if (!definitions.has(key)) violations.push(`Citation [^${key}] has no matching endnote.`);
    const occurrence = refCount.get(number) ?? 0;
    refCount.set(number, occurrence + 1);
    return `<sup class="cite"><a href="#en-${number}" id="ref-${number}-${occurrence}">${number}</a></sup>`;
  });
  html = html.replace(/<\/sup>(\s*)<sup class="cite">/g, (_match, space: string) => (space ? "</sup><sup class=\"cite\">," : ","));

  const uncited = [...definitions.keys()].filter((key) => !numbers.has(key));
  if (uncited.length) warnings.push(`Endnotes never cited in the body were placed after the cited ones: ${uncited.map((key) => `[^${key}]`).join(", ")}.`);
  const ordered = [...citeOrder.filter((key) => definitions.has(key)), ...uncited];
  const notes = ordered.map((key, index) => ({
    number: index + 1,
    key,
    html: marked.parseInline(definitions.get(key) ?? "") as string,
    cited: numbers.has(key),
  }));

  return { html, headings, figures, notes };
}

function primerCss(pageSize: PolicyPrimerPageSize, runningTitle: string) {
  const page = PAGE_SIZES[pageSize];
  return `
:root{--leila:${COLORS.leila};--orange:${COLORS.orange};--warm:${COLORS.warm};--mist:${COLORS.mist};--slate:${COLORS.slate}}
@page{size:${page.width} ${page.height};margin:16mm 25.4mm 16mm 25.4mm;background:var(--warm);
  @top-left{content:"Consumer Choice Center";font:400 7pt 'DM Mono';color:var(--slate);letter-spacing:.08em;text-transform:uppercase;vertical-align:bottom;padding-bottom:3mm}
  @top-right{content:${cssString(`${runningTitle} · Policy Primer`)};font:400 7pt 'DM Mono';color:var(--slate);letter-spacing:.08em;text-transform:uppercase;vertical-align:bottom;padding-bottom:3mm}
  @bottom-center{content:counter(page);font:400 8pt 'DM Mono';color:var(--leila);vertical-align:top;padding-top:4mm}
}
@page cover{margin:0;background:var(--leila);@top-left{content:none}@top-right{content:none}@bottom-center{content:none}}
@page plain{@top-left{content:none}@top-right{content:none}}
@page back{margin:0;background:var(--leila);@top-left{content:none}@top-right{content:none}@bottom-center{content:none}}
*{box-sizing:border-box}
html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;font-family:'Montserrat';font-weight:400;font-size:11pt;line-height:17pt;color:var(--leila);font-variant-numeric:lining-nums}
a{color:inherit;text-decoration:none}
.cover{page:cover;height:${page.height};width:${page.width};position:relative;overflow:hidden;color:var(--warm);break-after:page}
.cover-bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}
.cover-top{position:absolute;z-index:1;left:25.4mm;top:22mm}
.cover-body{position:absolute;z-index:1;left:25.4mm;right:25.4mm;top:55.5mm}
.kicker{font:400 8pt 'DM Mono';letter-spacing:.14em;text-transform:uppercase;color:var(--orange)}
.kicker.dark{margin-bottom:6mm}
.cover .rule{width:14mm;height:1.2mm;background:var(--orange);margin:5mm 0 9mm}
.cover-title{font:700 34pt/1.12 'Montserrat';margin:0 0 9mm;letter-spacing:-.01em;color:var(--warm)}
.cover-title .o{color:var(--orange)}
.cover-sub{font:400 italic 13pt/1.5 'Montserrat';margin:0;max-width:140mm;color:var(--warm)}
.cover-foot{position:absolute;z-index:1;left:25.4mm;bottom:24mm;border-top:.4mm solid var(--slate);padding-top:5mm;width:100mm}
.cover-foot .author{font:500 11pt 'Montserrat';margin-bottom:1.5mm}
.cover-foot .role{font:400 italic 9.5pt/1.4 'Montserrat';color:var(--warm);margin-bottom:3mm}
.cover-foot .date{font:400 8.5pt 'DM Mono';letter-spacing:.1em;text-transform:uppercase;color:var(--mist)}
.front{page:plain;break-after:page;padding-top:6mm}
.toc{list-style:none;margin:0;padding:0}
.toc li a{display:flex;align-items:baseline}
.toc .toc2{margin-top:4.2mm;font-weight:600;font-size:10.5pt}
.toc .toc3{margin-top:1.6mm;font-size:9.5pt;padding-left:10mm;font-weight:400}
.toc .tnum{width:10mm;flex:none;font:400 9pt 'DM Mono';color:var(--orange)}
.toc .toc3 .tnum{width:11mm}
.toc .ttext{flex:0 1 auto;max-width:112mm}
.toc .tdots{flex:1;border-bottom:.25mm dotted var(--slate);margin:0 2.5mm;transform:translateY(-1.2mm)}
.toc .tpg{flex:none;font:400 9pt 'DM Mono';min-width:6mm;text-align:right}
.findings{break-after:page}
.kf-title,.en-title{font:700 20pt/1.2 'Montserrat';margin:0 0 7mm}
.kf-box{background:var(--mist);border-left:1.4mm solid var(--orange);padding:7mm 9mm 3mm 8mm}
.kf-box ol{counter-reset:kf;list-style:none;margin:0;padding:0}
.kf-box li{counter-increment:kf;position:relative;padding-left:11mm;margin-bottom:5mm}
.kf-box li::before{content:counter(kf,decimal-leading-zero);position:absolute;left:0;top:.6mm;font:400 10pt 'DM Mono';color:var(--orange)}
.kf-box strong{font-weight:600}
.body p{margin:0 0 3.2mm;text-align:justify;hyphens:auto;orphans:3;widows:3}
.body ul,.body ol{margin:0 0 3.2mm;padding-left:7mm}
.body li{margin-bottom:1.5mm}
.body h2{font:700 17pt/1.25 'Montserrat';break-inside:avoid;margin:11mm 0 5mm;break-after:avoid;padding-top:3.5mm;border-top:.5mm solid var(--leila)}
.body > h2:first-child{margin-top:0}
.body h2 .secnum{display:block;font:400 8pt 'DM Mono';letter-spacing:.14em;color:var(--orange);margin-bottom:2mm}
.body h2 .secnum::before{content:"Section "}
.body h3{font:500 italic 12pt/1.35 'Montserrat';margin:7mm 0 3mm;break-after:avoid}
.body h3 .secnum{font:400 9pt 'DM Mono';font-style:normal;color:var(--orange);margin-right:3mm}
.body h4{font:600 11pt/1.35 'Montserrat';margin:5mm 0 2mm;break-after:avoid}
.body strong{font-weight:600}
.body a{color:var(--orange)}
sup.cite{font:400 6.5pt 'DM Mono';line-height:0;vertical-align:super;margin-left:.3mm;color:var(--orange)}
sup.cite a{color:var(--orange)}
.body blockquote{margin:5mm 0;padding:1mm 0 1mm 7mm;border-left:1mm solid var(--orange)}
.body blockquote p{font-size:10pt;line-height:16pt;text-align:left}
.body table{width:100%;border-collapse:collapse;margin:4mm 0 5mm;font-size:9pt;line-height:13pt;break-inside:avoid}
.body th{font-weight:600;text-align:left;border-bottom:.5mm solid var(--leila);padding:1.5mm 2mm}
.body td{border-bottom:.25mm solid var(--mist);padding:1.5mm 2mm;vertical-align:top}
.figure,.illus{margin:5mm 0;break-inside:avoid}
.figure img,.illus img{width:100%;display:block}
.figure figcaption,.fullfig figcaption{font:400 7.8pt/1.5 'DM Mono';color:var(--leila);margin-top:3mm}
.fullfig{page:plain;break-before:page;break-after:page;margin:0}
.fullfig img{max-height:236mm;max-width:100%;width:auto;display:block;margin:0 auto 4mm}
.figlabel{color:var(--orange)}
.endnotes{break-before:page}
.enlist{list-style:none;margin:0;padding:0}
.enlist li{display:flex;gap:2.5mm;font-size:8pt;line-height:12pt;margin-bottom:2.2mm;break-inside:avoid}
.enn{flex:none;width:7mm;font:400 7.5pt/12pt 'DM Mono';color:var(--orange)}
.ent{flex:1;overflow-wrap:anywhere}
.ent a{font:400 7pt/12pt 'DM Mono';color:var(--slate);text-decoration:underline;text-decoration-color:rgba(111,120,155,.4);word-break:break-all}
.back{page:back;break-before:page;height:${page.height};width:${page.width};position:relative}
.back-inner{position:absolute;left:0;right:0;top:40%;display:flex;flex-direction:column;align-items:center;gap:8mm}
.back-url{font:400 9pt 'DM Mono';letter-spacing:.12em;color:var(--warm)}
`;
}

function buildHtml(parts: {
  input: PolicyPrimerInput;
  css: string;
  fonts: string;
  coverUri?: string;
  logoCover: string;
  logoBack: string;
  bodyHtml: string;
  headings: Heading[];
  notes: Array<{ number: number; html: string }>;
  keyFindingsHtml: string[];
  pages: Record<string, number>;
  date: string;
}) {
  const { input, pages } = parts;
  const pg = (id: string) => (id in pages ? String(pages[id]) : "00");
  const colon = input.title.indexOf(":");
  const titleHtml = colon > 0
    ? `<span class="o">${escapeHtml(input.title.slice(0, colon + 1))}</span><br>${escapeHtml(input.title.slice(colon + 1).trim())}`
    : escapeHtml(input.title);
  const tocItem = (cls: string, id: string, num: string, text: string) =>
    `<li class="${cls}"><a href="#${id}"><span class="tnum">${num}</span><span class="ttext">${text}</span><span class="tdots"></span><span class="tpg">${pg(id)}</span></a></li>`;
  const toc = [
    parts.keyFindingsHtml.length ? tocItem("toc2", "key-findings", "", "Key Findings") : "",
    ...parts.headings.map((heading) => tocItem(`toc${heading.level}`, heading.id, heading.number, heading.text)),
    parts.notes.length ? tocItem("toc2", "endnotes", "", "Endnotes") : "",
  ].join("");
  const findings = parts.keyFindingsHtml.length
    ? `<section class="findings" id="key-findings"><h2 class="kf-title">Key Findings</h2><div class="kf-box"><ol>${parts.keyFindingsHtml.map((item) => `<li>${item}</li>`).join("")}</ol></div></section>`
    : "";
  const endnotes = parts.notes.length
    ? `<section class="endnotes" id="endnotes"><h2 class="en-title">Endnotes</h2><ol class="enlist">${parts.notes
        .map((note) => `<li id="en-${note.number}"><span class="enn"><a href="#ref-${note.number}-0">${note.number}.</a></span><span class="ent">${note.html}</span></li>`)
        .join("")}</ol></section>`
    : "";
  return `<!DOCTYPE html><html lang="en-US"><head><meta charset="utf-8"><title>${escapeHtml(input.title)}</title><style>${parts.fonts}\n${parts.css}</style></head><body>
<section class="cover">
  ${parts.coverUri ? `<img class="cover-bg" src="${parts.coverUri}" alt=""/>` : ""}
  <div class="cover-top">${parts.logoCover}</div>
  <div class="cover-body">
    <div class="kicker">Policy Primer</div>
    <div class="rule"></div>
    <h1 class="cover-title">${titleHtml}</h1>
    ${input.subtitle ? `<p class="cover-sub">${escapeHtml(input.subtitle)}</p>` : ""}
  </div>
  <div class="cover-foot">
    <div class="author">${escapeHtml(input.author)}</div>
    ${input.authorTitle ? `<div class="role">${escapeHtml(input.authorTitle)}</div>` : ""}
    <div class="date">${escapeHtml(parts.date)}</div>
  </div>
</section>
<section class="front" id="contents"><div class="kicker dark">Contents</div><ol class="toc">${toc}</ol></section>
${findings}
<main class="body">${parts.bodyHtml}</main>
${endnotes}
<section class="back"><div class="back-inner">${parts.logoBack}<div class="back-url">consumerchoicecenter.org</div></div></section>
</body></html>`;
}

function decodePdfName(value: PDFString | PDFHexString | PDFName) {
  if (value instanceof PDFName) return value.decodeText();
  return value.decodeText();
}

/** Map every named destination in a Chrome-printed PDF to its 1-based page number. */
export async function readNamedDestinationPages(pdfBytes: Uint8Array) {
  const pdf = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const pageIndex = new Map<string, number>();
  pdf.getPages().forEach((page, index) => pageIndex.set(page.ref.toString(), index + 1));
  const result: Record<string, number> = {};
  const record = (name: string, dest: unknown) => {
    let target = dest;
    if (target instanceof PDFRef) target = pdf.context.lookup(target);
    if (target instanceof PDFDict) target = target.lookup(PDFName.of("D"));
    if (target instanceof PDFArray) {
      const pageRef = target.get(0);
      const page = pageRef instanceof PDFRef ? pageIndex.get(pageRef.toString()) : undefined;
      if (page) result[name] = page;
    }
  };
  const walk = (node: PDFDict) => {
    const names = node.lookup(PDFName.of("Names"));
    if (names instanceof PDFArray) {
      for (let index = 0; index + 1 < names.size(); index += 2) {
        const key = names.lookup(index);
        if (key instanceof PDFString || key instanceof PDFHexString) record(decodePdfName(key), names.get(index + 1));
      }
    }
    const kids = node.lookup(PDFName.of("Kids"));
    if (kids instanceof PDFArray) for (let index = 0; index < kids.size(); index += 1) {
      const kid = kids.lookup(index);
      if (kid instanceof PDFDict) walk(kid);
    }
  };
  const catalogNames = pdf.catalog.lookup(PDFName.of("Names"));
  if (catalogNames instanceof PDFDict) {
    const dests = catalogNames.lookup(PDFName.of("Dests"));
    if (dests instanceof PDFDict) walk(dests);
  }
  const legacy = pdf.catalog.lookup(PDFName.of("Dests"));
  if (legacy instanceof PDFDict) for (const [key, value] of legacy.entries()) record(key.decodeText(), value);
  return { pages: result, pageCount: pdf.getPageCount() };
}

export function findChromeExecutable() {
  const candidates = [
    process.env.CCC_BRAND_CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate as string));
}

async function printPdf(browser: Awaited<ReturnType<typeof puppeteer.launch>>, html: string) {
  const page = await browser.newPage();
  try {
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on("request", (request) => {
      const url = request.url();
      if (url.startsWith("data:") || url === "about:blank") void request.continue();
      else void request.abort();
    });
    await page.setContent(html, { waitUntil: "load", timeout: 120_000 });
    await page.evaluateHandle("document.fonts.ready").catch(() => undefined);
    const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true, displayHeaderFooter: false, timeout: 180_000 });
    return new Uint8Array(pdf);
  } finally {
    await page.close();
  }
}

export async function createPolicyPrimer(input: PolicyPrimerInput) {
  const mode = input.mode ?? "draft";
  const violations: string[] = [];
  const warnings: string[] = [];
  const workspaceRoot = getWorkspaceBase(input.workspaceBasePath);
  const assetBase = getAssetBase(input.assetBasePath);
  const pageSize = input.pageSize ?? "A4";
  const strict = (message: string) => (mode === "final" ? violations : warnings).push(message);

  // Body copy: inline markdown or a markdown file inside the workspace.
  if (input.body && input.bodyPath) throw new Error("Pass body or bodyPath, not both.");
  let markdown = input.body ?? "";
  let imageRoot = workspaceRoot;
  let bodyFile: string | undefined;
  if (input.bodyPath) {
    const file = readWorkspaceFile(input.bodyPath, workspaceRoot, workspaceRoot, MAX_BODY_BYTES);
    markdown = file.bytes.toString("utf8");
    imageRoot = dirname(file.path);
    bodyFile = file.path;
  }
  if (!markdown.trim()) throw new Error("A policy primer needs body copy: pass body (markdown) or bodyPath.");

  const logoCheck = validateLogoHref(PRIMER_LOGO, input.assetBasePath);
  if (!logoCheck.ok) throw new Error(logoCheck.message ?? "Approved CCC logo is missing.");
  const missingFonts = FONT_FACES.filter((face) => !existsSync(resolve(assetBase, "fonts", face.file))).map((face) => face.file);
  if (missingFonts.length) throw new Error(`Packaged CCC fonts are missing from ${assetBase}/fonts: ${missingFonts.join(", ")}.`);

  const body = buildBody(markdown, input.endnotes ?? [], workspaceRoot, imageRoot, warnings, violations);
  const inline = new Marked({ gfm: true });
  const keyFindingsHtml = input.keyFindings.map((item) => inline.parseInline(item) as string);

  if (!input.keyFindings.length) strict("Policy primers should open with at least one Key Finding.");
  if (!body.headings.some((heading) => heading.level === 2)) strict("The body has no ## section headings, so the contents page would be empty.");
  if (!body.notes.length) strict("The primer has no endnotes. CCC policy primers are written for media, academics, and regulators and should cite their sources.");
  if (!input.authorTitle) warnings.push("authorTitle is empty; the cover will show the author's name without a role.");

  let coverUri: string | undefined;
  if (input.coverImagePath) {
    try {
      coverUri = imageDataUri(input.coverImagePath, workspaceRoot, workspaceRoot).uri;
    } catch (error) {
      violations.push(`Cover image could not be embedded: ${(error as Error).message}`);
    }
  } else {
    warnings.push("No coverImagePath given; the cover is plain Leila. The brand guide calls for a topic reference (vector geometric shapes or a photo).");
  }

  const runningTitle = (input.runningTitle?.trim() || (input.title.includes(":") ? input.title.split(":")[0] : input.title)).slice(0, 60);
  const date = input.date?.trim() || defaultDate();
  const css = primerCss(pageSize, runningTitle);
  const fonts = fontFaceCss(assetBase);
  const shared = {
    input,
    css,
    fonts,
    coverUri,
    logoCover: paperLogoSvg(assetBase, "15mm"),
    logoBack: paperLogoSvg(assetBase, "22mm"),
    bodyHtml: body.html,
    headings: body.headings,
    notes: body.notes,
    keyFindingsHtml,
    date,
  };

  if (violations.length && mode === "final") {
    return { ok: false, mode, violations, warnings, outputPath: undefined };
  }

  const executablePath = findChromeExecutable();
  if (!executablePath) {
    throw new Error("No Chrome or Chromium was found. Install Google Chrome, or set CCC_BRAND_CHROME_PATH to its executable.");
  }
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
  });
  let pdfBytes: Uint8Array;
  let pages: Record<string, number>;
  let pageCount: number;
  try {
    const firstPass = await printPdf(browser, buildHtml({ ...shared, pages: {} }));
    const located = await readNamedDestinationPages(firstPass);
    pdfBytes = await printPdf(browser, buildHtml({ ...shared, pages: located.pages }));
    const check = await readNamedDestinationPages(pdfBytes);
    pages = check.pages;
    pageCount = check.pageCount;
    const moved = Object.keys(located.pages).filter((id) => located.pages[id] !== check.pages[id]);
    if (moved.length) warnings.push(`Pagination shifted between passes for: ${moved.join(", ")}. Check the contents page.`);
  } finally {
    await browser.close();
  }

  const missingPages = body.headings.filter((heading) => !(heading.id in pages)).map((heading) => heading.id);
  if (missingPages.length) warnings.push(`Could not locate pages for: ${missingPages.join(", ")}; the contents page shows 00 for them.`);
  const lengthRule = brand.policyOutputs?.policyPrimer?.length ?? "5-10 pages";
  const bodyPages = pageCount - 3; // cover, contents, back page
  if (bodyPages < 5 || bodyPages > 10) warnings.push(`The primer runs ${pageCount} pages (${bodyPages} excluding cover, contents, and back page). The CCC guide targets ${lengthRule}.`);

  const outputDirectory = getOnePagerOutputBase(input.outputBasePath);
  const defaultName = `${slugify(input.title, "ccc-policy-primer")}-policy-primer.pdf`;
  const outputFileName = input.outputFileName?.trim() || defaultName;
  if (basename(outputFileName) !== outputFileName || !/^[a-z0-9][a-z0-9._-]*\.pdf$/i.test(outputFileName)) {
    throw new Error("outputFileName must be a plain PDF file name using only letters, numbers, dots, underscores, or hyphens.");
  }
  const outputPath = resolve(outputDirectory, outputFileName);
  if (!isPathInside(outputDirectory, outputPath)) throw new Error("Policy primer path escaped the configured output directory.");
  mkdirSync(outputDirectory, { recursive: true });
  writeFileSync(outputPath, pdfBytes, { mode: 0o644 });

  const designCheck = validateSpec({
    colors: Object.values(COLORS),
    fonts: ["Montserrat Regular", "Montserrat Medium", "Montserrat SemiBold", "Montserrat Bold", "DM Mono Regular"],
    assetType: "policyPrimer",
    mode,
    usesLogo: true,
    officialLogoHref: PRIMER_LOGO,
    assetBasePath: input.assetBasePath,
    referenceExact: true,
  });
  violations.push(...designCheck.violations);
  warnings.push(...designCheck.warnings);

  return {
    ok: violations.length === 0,
    mode,
    outputPath,
    fileUri: pathToFileURL(outputPath).href,
    bytes: pdfBytes.byteLength,
    sha256: createHash("sha256").update(pdfBytes).digest("hex"),
    pageSize,
    pageCount,
    bodyFile,
    contents: [
      ...(keyFindingsHtml.length ? [{ id: "key-findings", number: "", title: "Key Findings", page: pages["key-findings"] }] : []),
      ...body.headings.map((heading) => ({ id: heading.id, number: heading.number, title: plainText(heading.text), page: pages[heading.id] })),
      ...(body.notes.length ? [{ id: "endnotes", number: "", title: "Endnotes", page: pages["endnotes"] }] : []),
    ],
    figures: body.figures.map(({ number, caption, alt, fullPage, path }) => ({ number, caption, alt, fullPage, path })),
    endnotes: body.notes.length,
    uncitedEndnotes: body.notes.filter((note) => !note.cited).map((note) => note.key),
    logo: PRIMER_LOGO,
    violations,
    warnings,
    designCheck: { ok: designCheck.ok, colorHarmony: designCheck.colorHarmony, fontChecks: designCheck.fontChecks },
  };
}
