import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  asText,
  auditAssets,
  brand,
  createGenerationPrompt,
  createOnePagerBrief,
  createQuotePostSvg,
  createSocialSvg,
  getPostReferenceAssets,
  getOnePagerReferenceAssets,
  getOnePagerWorkingTemplateAssets,
  getBrandSection,
  materializeOnePagerWorkingTemplate,
  postReferencePaths,
  onePagerReferencePaths,
  onePagerTemplateIds,
  qaSocialLayout,
  quotePeople,
  quotePersonIds,
  socialStyleVariants,
  socialTemplates,
  validateSvgArtifact,
  validateIllustratorSvg,
  validateOnePagerFile,
  validateOnePagerSvg,
  validateSpec,
} from "./brand.js";
import { createPolicyPrimer } from "./policy-primer.js";
import { reviewSpelling } from "./spelling.js";

const packageMetadata = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
};

export type BrandMcpMode = "stdio" | "remote";

export const REMOTE_TOOL_NAMES = [
  "get_mcp_status",
  "get_brand_guidelines",
  "validate_design_spec",
  "audit_brand_assets",
  "qa_social_layout",
  "validate_svg_artifact",
  "validate_illustrator_svg",
  "create_generation_prompt",
  "validate_one_pager_svg",
  "create_quote_post",
  "create_social_svg",
] as const;

export const REMOTE_EXCLUDED_TOOL_NAMES = [
  "create_one_pager",
  "validate_one_pager_file",
  "create_policy_primer",
] as const;

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const cccSpellingTerms = [
  brand.brand.name,
  brand.brand.shortName,
  brand.brand.tagline,
  "one-pager",
  "one-pagers",
  "short-term rentals",
  "consumerchoicecenter.org",
  ...quotePeople.flatMap((person) => [person.fullName, person.title, ...person.aliases]),
];

function correctTextInput<T extends Record<string, unknown>>(input: T, fields: Array<keyof T>) {
  const text = Object.fromEntries(
    fields
      .filter((field) => typeof input[field] === "string")
      .map((field) => [String(field), input[field] as string]),
  );
  const spelling = reviewSpelling(text, { extraTerms: cccSpellingTerms });
  const corrected = { ...input };
  for (const field of fields) {
    const replacement = spelling.correctedFields[String(field)];
    if (replacement !== undefined) corrected[field] = replacement as T[keyof T];
  }
  return { corrected, spelling };
}

function correctOnePagerInput<T extends {
  request: string;
  headline?: string;
  centralObject?: string;
  keyMessage?: string;
  sources: string[];
}>(input: T) {
  const fields: Record<string, string | undefined> = {
    request: input.request,
    headline: input.headline,
    centralObject: input.centralObject,
    keyMessage: input.keyMessage,
  };
  input.sources.forEach((source, index) => {
    fields[`sources[${index}]`] = source;
  });
  const spelling = reviewSpelling(fields, { extraTerms: cccSpellingTerms });
  return {
    corrected: {
      ...input,
      request: spelling.correctedFields.request,
      headline: spelling.correctedFields.headline,
      centralObject: spelling.correctedFields.centralObject,
      keyMessage: spelling.correctedFields.keyMessage,
      sources: input.sources.map((source, index) => spelling.correctedFields[`sources[${index}]`] ?? source),
    },
    spelling,
  };
}

const sectionSchema = z
  .enum([
    "all",
    "colors",
    "typography",
    "logo",
    "social",
    "video",
    "policyOutputs",
    "spelling",
    "strictGenerationRules",
  ])
  .default("all");

export function createBrandMcpServer(mode: BrandMcpMode = "stdio") {
  const server = new McpServer({
    name: packageMetadata.name,
    version: packageMetadata.version,
  });
  const runtimeStartedAt = new Date().toISOString();

server.resource("ccc-brand-guidelines", "brand://ccc/guidelines", async (uri) => ({
  contents: [
    {
      uri: uri.href,
      mimeType: "application/json",
      text: asText(brand),
    },
  ],
}));

server.resource("ccc-brand-colors", "brand://ccc/colors", async (uri) => ({
  contents: [
    {
      uri: uri.href,
      mimeType: "application/json",
      text: asText(brand.colors),
    },
  ],
}));

server.resource("ccc-social-templates", "brand://ccc/social-templates", async (uri) => ({
  contents: [
    {
      uri: uri.href,
      mimeType: "application/json",
      text: asText({
        canonicalSize: brand.social.canonicalSize,
        requiredFooter: brand.social.requiredFooter,
        templates: socialTemplates,
        styleVariants: socialStyleVariants,
        variantSelection: brand.visualSystem.socialPosts.variantSelection,
        postReferences: postReferencePaths,
      }),
    },
  ],
}));

server.resource("ccc-post-references", "brand://ccc/post-references", async (uri) => {
  const references = getPostReferenceAssets();
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: asText({
          usage: "Reference-locked layout contracts. Preserve their geometry, typography slots, icons, watermark crop, CTA placement, and footer structure while replacing the wording.",
          references: references.map(({ svg, path, ...reference }) => mode === "remote" ? reference : { ...reference, path }),
        }),
      },
      ...references
        .filter((reference) => reference.exists && reference.svg)
        .map((reference) => ({
          uri: `${uri.href}/${reference.fileName.split("/").pop()}`,
          mimeType: "image/svg+xml",
          text: reference.svg ?? "",
        })),
    ],
  };
});

server.resource("ccc-quote-people", "brand://ccc/quote-people", async (uri) => ({
  contents: [
    {
      uri: uri.href,
      mimeType: "application/json",
      text: asText({
        usage: "Approved people for reference-5 quote posts. Match the requested person by id, full name, or alias; use the packaged portrait and verified attribution exactly.",
        sourceUrl: brand.visualSystem.socialPosts.quotePost.sourceUrl,
        verifiedOn: brand.visualSystem.socialPosts.quotePost.verifiedOn,
        people: quotePeople,
      }),
    },
  ],
}));

server.resource("ccc-one-pager-references", "brand://ccc/one-pager-references", async (uri) => {
  const references = getOnePagerReferenceAssets();
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: asText({
          usage: mode === "remote"
            ? "Reference metadata for remote validation and generation. Server filesystem paths and local materialization tools are intentionally unavailable."
            : "Metadata for local visual references only. Never retrieve the multi-megabyte SVGs through chat. Call create_one_pager to materialize a clean working file, and inspect the returned local visualReferencePath only when visual comparison is needed.",
          canvas: brand.visualSystem.onePagers.canvas,
          lockedElements: brand.visualSystem.onePagers.lockedElements,
          mutableElements: brand.visualSystem.onePagers.mutableElements,
          illustrationRules: brand.visualSystem.onePagers.illustrationRules,
          typographyContracts: brand.visualSystem.onePagers.typographyContracts,
          componentLayoutRules: brand.visualSystem.onePagers.componentLayoutRules,
          templates: references.map(({ svg, ...reference }) => reference),
          ...(mode === "stdio" ? { referencePaths: onePagerReferencePaths } : {}),
        }),
      },
    ],
  };
});

server.resource("ccc-one-pager-working-templates", "brand://ccc/one-pager-working-templates", async (uri) => {
  const templates = getOnePagerWorkingTemplateAssets();
  return {
    contents: [
      {
        uri: uri.href,
        mimeType: "application/json",
        text: asText({
          usage: mode === "remote"
            ? "Template metadata for remote generation and SVG validation. Local template materialization is intentionally unavailable."
            : "Metadata only. Do not retrieve a working shell as SVG text. Call create_one_pager to materialize the complete clean shell directly into the shared workspace, then validate it by local path with validate_one_pager_file.",
          canvas: brand.visualSystem.onePagers.canvas,
          componentLayoutRules: brand.visualSystem.onePagers.componentLayoutRules,
          templates: templates.map(({ svg, path, ...template }) => mode === "remote" ? template : { ...template, path }),
        }),
      },
    ],
  };
});

server.tool(
  "get_mcp_status",
  "Report the live CCC Brand MCP version, runtime paths, core capabilities, and packaged asset health. Use this to confirm a client loaded the latest rebuilt server after an update.",
  {},
  readOnlyAnnotations,
  async () => {
    const assets = auditAssets();
    const workspacePath = process.env.CCC_BRAND_WORKSPACE_DIR || process.cwd();
    return {
      content: [{
        type: "text",
        text: asText({
          ok: assets.ok,
          server: packageMetadata.name,
          version: packageMetadata.version,
          runtimeStartedAt,
          nodeVersion: process.version,
          workspacePath: mode === "remote" ? "hidden-in-remote-mode" : workspacePath,
          assetBasePath: mode === "remote" ? "hidden-in-remote-mode" : assets.basePath,
          outputPath: mode === "remote"
            ? "disabled-in-remote-mode"
            : process.env.CCC_BRAND_OUTPUT_DIR || resolve(workspacePath, "deliverables"),
          capabilities: [
            "brand-guidelines",
            "spelling-correction-us-uk",
            "reference-locked-social-svg",
            "weighted-diverse-social-routing",
            "quote-post-svg",
            ...(mode === "stdio" ? ["one-pager-materialization", "one-pager-file-validation", "policy-primer-pdf"] : []),
            "one-pager-svg-validation",
            "illustrator-svg-validation",
          ],
          spellingDictionaries: {
            americanEnglish: packageMetadata.dependencies?.["dictionary-en"],
            britishEnglish: packageMetadata.dependencies?.["dictionary-en-gb"],
          },
          assetHealth: {
            ok: assets.ok,
            missingFonts: assets.missingFonts,
            missingLogos: assets.missingLogos,
            missingQuotePeople: assets.missingQuotePeople,
            missingOnePagerReferences: assets.missingOnePagerReferences,
          },
          restartAdvice: "If this version is older than the repository package version, rebuild dist and restart the MCP client or open a new chat.",
        }),
      }],
    };
  },
);

server.tool(
  "get_brand_guidelines",
  "Return CCC brand guidelines from the 2026 guide. Use this before generating any CCC-branded output.",
  {
    section: sectionSchema,
  },
  readOnlyAnnotations,
  async ({ section }) => ({
    content: [{ type: "text", text: asText(getBrandSection(section)) }],
  }),
);

server.tool(
  "validate_design_spec",
  "Validate a proposed design against the strict CCC 2026 brand palette, typography, logo, and format rules.",
  {
    colors: z.array(z.string()).default([]).describe("Color names or hex values used by the design."),
    fonts: z.array(z.string()).default([]).describe("Font families or font descriptors used by the design."),
    assetType: z.enum(["social", "video", "policyPrimer", "policyNote", "policyMemo", "coalitionLetter", "website", "ad", "other"]).default("other"),
    mode: z.enum(["draft", "final"]).default("final"),
    widthPx: z.number().int().positive().optional(),
    heightPx: z.number().int().positive().optional(),
    usesLogo: z.boolean().default(false),
    hasOfficialLogoAsset: z.boolean().default(false).describe("Legacy hint only. Final validation requires officialLogoHref."),
    officialLogoHref: z.string().optional().describe("Optional href/path for an approved logo file listed in assets/manifest.json. If omitted, create_social_svg auto-selects a packaged official SVG logo."),
    ...(mode === "stdio" ? {
      assetBasePath: z.string().optional().describe("Optional asset directory used to verify officialLogoHref."),
    } : {}),
    usesDecorativeElements: z.boolean().default(false),
  },
  readOnlyAnnotations,
  async (input) => ({
    content: [{ type: "text", text: asText(validateSpec(input)) }],
  }),
);

server.tool(
  "audit_brand_assets",
  "Check whether required CCC logo and font assets are available for final branded output.",
  mode === "stdio" ? {
    basePath: z.string().optional().describe("Optional asset directory. Defaults to CCC_BRAND_ASSET_DIR or ./assets."),
  } : {},
  readOnlyAnnotations,
  async (input) => {
    const audit = auditAssets("basePath" in input ? input.basePath : undefined);
    const { basePath: _basePath, ...remoteAudit } = audit;
    return {
      content: [{
        type: "text",
        text: asText(mode === "remote" ? remoteAudit : audit),
      }],
    };
  },
);

server.tool(
  "qa_social_layout",
  "Correct and visibly report spelling issues, then check whether the corrected social or lower-third copy fits CCC layout limits before generating SVG. For templates that resolve to the navy_poster guide style, the headline is measured against the same real packaged-font metrics and locked reference slot create_social_svg renders with, so this reports the exact line breaks, font size, and fit the SVG will use.",
  {
    template: z.enum(["policy_alert", "statistic", "quote", "cta", "lower_third"]).default("policy_alert"),
    headline: z.string().min(1).max(240),
    kicker: z.string().max(40).optional().describe("Optional lead label; only affects which CCC guide style variant this headline is measured against."),
    body: z.string().max(500).optional(),
    cta: z.string().max(160).optional(),
    mode: z.enum(["draft", "final"]).default("final"),
    ...(mode === "stdio" ? {
      assetBasePath: z.string().optional().describe("Optional asset directory containing the packaged fonts used to measure the headline."),
    } : {}),
  },
  readOnlyAnnotations,
  async (input) => {
    const { corrected, spelling } = correctTextInput(input, ["headline", "kicker", "body", "cta"]);
    return {
      content: [{ type: "text", text: asText({ ...qaSocialLayout(corrected), spelling }) }],
    };
  },
);

server.tool(
  "validate_svg_artifact",
  "Validate a generated SVG artifact against CCC brand rules and the Illustrator-safe SVG 1.1 export contract, including approved fonts, palette discipline, social dimensions, embedded raster compatibility, official logo usage, and reference-1 (navy_poster) headline text overflow measured from real packaged font metrics (textOverflow/overflowElements; other reference systems report textOverflowChecked: false rather than a false-negative pass).",
  {
    svg: z.string().min(1).max(4_000_000).describe("Full standalone SVG markup to validate."),
    assetType: z.enum(["social", "video", "other"]).default("social"),
    mode: z.enum(["draft", "final"]).default("final"),
    requiresLogo: z.boolean().default(true),
    ...(mode === "stdio" ? {
      assetBasePath: z.string().optional().describe("Optional asset directory used to verify official logo references."),
    } : {}),
  },
  readOnlyAnnotations,
  async (input) => ({
    content: [{ type: "text", text: asText(validateSvgArtifact(input)) }],
  }),
);

server.tool(
  "validate_illustrator_svg",
  "Reject browser-only SVG features that commonly trigger missing-link or plug-in warnings in Adobe Illustrator. Requires SVG 1.1, xlink:href base64 raster embedding, editable installed fonts, inline vector logos, and no live SVG filters.",
  {
    svg: z.string().min(1).max(12_000_000).describe("Full standalone SVG markup to check for Adobe Illustrator compatibility."),
    mode: z.enum(["draft", "final"]).default("final"),
  },
  readOnlyAnnotations,
  async (input) => ({
    content: [{ type: "text", text: asText(validateIllustratorSvg(input)) }],
  }),
);

server.tool(
  "create_generation_prompt",
  "Correct and visibly report spelling issues, then create a strict brand-locked prompt for another LLM or image/design model using the corrected request.",
  {
    request: z.string().min(1),
    outputType: z.enum(["social_post", "one_pager", "video_graphic", "policy_document", "website_section", "ad", "general"]).default("general"),
    includeNegativePrompt: z.boolean().default(true),
  },
  readOnlyAnnotations,
  async (input) => {
    const { corrected, spelling } = correctTextInput(input, ["request"]);
    const prompt = createGenerationPrompt(corrected);
    const spellingHeader = spelling.hasCorrections
      ? `${spelling.userNotice}\n${spelling.highlightedCorrections.join("\n")}`
      : spelling.userNotice;
    return {
      content: [{ type: "text", text: `${spellingHeader}\n\n${prompt}` }],
    };
  },
);

if (mode === "stdio") {
server.tool(
  "create_one_pager",
  "Correct and visibly report spelling issues in the request and supplied copy, then materialize a complete clean CCC one-pager working SVG directly into the shared local workspace. Returns a compact file path and SHA-256 instead of transferring the SVG through chat, preventing resource truncation. Edit that file in place, never append content to the populated visual reference, and validate by path with validate_one_pager_file.",
  {
    request: z.string().min(1).max(4000).describe("The policy topic, argument, audience, and evidence the one-pager must communicate."),
    template: z.enum(["auto", ...onePagerTemplateIds]).default("auto").describe("Use auto unless the request explicitly calls for the material/cost-chain or access/barriers composition."),
    headline: z.string().max(120).optional().describe("Optional final headline. It must fit the selected reference title slot."),
    centralObject: z.string().max(240).optional().describe("The physical object, product, device, building, or cutaway composite that should replace the source house/AC illustration."),
    keyMessage: z.string().max(280).optional().describe("Concise closing consumer-choice takeaway for the locked bottom navy panel."),
    sources: z.array(z.string().min(1).max(300)).max(12).default([]).describe("Named source citations for the locked footer source line. At least one is required in final mode."),
    outputFileName: z.string().min(5).max(140).regex(/^[a-z0-9][a-z0-9._-]*\.svg$/i).optional().describe("Optional plain SVG file name for the materialized shell. It is always written inside the configured CCC output directory."),
    mode: z.enum(["draft", "final"]).default("draft"),
  },
  async (input) => {
    const { corrected, spelling } = correctOnePagerInput(input);
    const workingFile = materializeOnePagerWorkingTemplate(corrected);
    const brief = createOnePagerBrief({
      ...corrected,
      workingFilePath: workingFile.outputPath,
      workingFileSha256: workingFile.sha256,
    });
    return {
      content: [
        { type: "text" as const, text: asText({ ...brief, spelling, workingFile }) },
      ],
    };
  },
);

server.tool(
  "validate_one_pager_file",
  "Validate a completed CCC one-pager directly from its local workspace file path. The MCP reads the SVG server-side and returns only a compact validation report, avoiding truncation of large SVG or embedded-image payloads. This includes both strict one-pager and Adobe Illustrator validation.",
  {
    filePath: z.string().min(1).max(1000).describe("Absolute path or CCC-workspace-relative path to the completed SVG file."),
    template: z.enum(onePagerTemplateIds).optional().describe("Expected locked one-pager template id."),
    mode: z.enum(["draft", "final"]).default("final"),
  },
  async (input) => ({
    content: [{ type: "text", text: asText(validateOnePagerFile(input)) }],
  }),
);

server.tool(
  "create_policy_primer",
  "Correct and visibly report spelling issues in the title, subtitle, author title, and Key Findings, then render a complete CCC policy primer PDF into the local output directory: Leila cover with the two-tone wide logo, title, subtitle, author, author title, date, and optional cover illustration; a contents page with real page numbers; a Key Findings box; numbered sections and subsections; figures; superscript endnote citations linked to endnotes with clickable URLs; and a branded back page. Body copy is markdown: ## starts a numbered section, ### a numbered subsection, [^key] cites an endnote, and an image on its own line becomes an illustration, or a numbered figure when it has a title (![alt](path \"Caption\")); end the caption with {page} for a full-page figure. Endnotes come from the endnotes array (cite them as [^1], [^2], ...) or from [^key]: definitions in the body, and are renumbered in order of first citation. Requires a local Chrome or Chromium (set CCC_BRAND_CHROME_PATH if it is not found). Returns the PDF path, SHA-256, page count, the contents with page numbers, and a validation report instead of transferring the PDF through chat.",
  {
    title: z.string().min(1).max(200).describe("Full title. Text up to the first colon is set in Autumn Orange on the cover, e.g. 'Bad Neighbor: How Greenpeace ...'."),
    subtitle: z.string().max(400).optional(),
    author: z.string().min(1).max(120),
    authorTitle: z.string().max(160).optional().describe("Author's role, e.g. 'Deputy Director of the Consumer Choice Center'."),
    date: z.string().max(40).optional().describe("Cover date, Month Year. Defaults to the current month."),
    runningTitle: z.string().max(60).optional().describe("Short title for the page header. Defaults to the title before its first colon."),
    keyFindings: z.array(z.string().min(1).max(1200)).max(12).default([]).describe("Key Findings, one markdown string each. At least one is required in final mode."),
    body: z.string().max(2_000_000).optional().describe("Body copy as markdown. Do not repeat the title, contents, Key Findings, or endnote list here."),
    bodyPath: z.string().max(1000).optional().describe("Alternative to body: absolute or workspace-relative path of a markdown file inside the CCC workspace. Image paths in it resolve from its folder."),
    endnotes: z.array(z.string().min(1).max(2000)).max(400).default([]).describe("Endnote texts in markdown, cited in the body as [^1], [^2], ... in this order. Bare URLs become links."),
    coverImagePath: z.string().max(1000).optional().describe("Optional full-bleed cover illustration (PNG, JPEG, WebP, or SVG) inside the CCC workspace. Keep its top two-thirds dark enough for Warm White type."),
    pageSize: z.enum(["A4", "Letter"]).default("A4").describe("A4 by default; US Letter only when specifically requested."),
    outputFileName: z.string().min(5).max(140).regex(/^[a-z0-9][a-z0-9._-]*\.pdf$/i).optional().describe("Optional plain PDF file name. It is always written inside the configured CCC output directory."),
    mode: z.enum(["draft", "final"]).default("draft"),
  },
  async (input) => {
    const fields: Record<string, string | undefined> = {
      title: input.title,
      subtitle: input.subtitle,
      authorTitle: input.authorTitle,
      runningTitle: input.runningTitle,
    };
    input.keyFindings.forEach((finding, index) => {
      fields[`keyFindings[${index}]`] = finding;
    });
    const spelling = reviewSpelling(fields, { extraTerms: cccSpellingTerms });
    const corrected = {
      ...input,
      title: spelling.correctedFields.title ?? input.title,
      subtitle: spelling.correctedFields.subtitle,
      authorTitle: spelling.correctedFields.authorTitle,
      runningTitle: spelling.correctedFields.runningTitle,
      keyFindings: input.keyFindings.map((finding, index) => spelling.correctedFields[`keyFindings[${index}]`] ?? finding),
    };
    const result = await createPolicyPrimer(corrected);
    return {
      content: [{ type: "text" as const, text: asText({ ...result, spelling }) }],
    };
  },
);
}

server.tool(
  "validate_one_pager_svg",
  "Compatibility validator for callers that already hold complete SVG markup. For normal one-pager workflows use validate_one_pager_file so large SVG and embedded-image payloads never pass through chat.",
  {
    svg: z.string().min(1).max(12_000_000).describe("Full standalone one-pager SVG markup."),
    template: z.enum(onePagerTemplateIds).optional().describe("Expected locked one-pager template id."),
    mode: z.enum(["draft", "final"]).default("final"),
  },
  readOnlyAnnotations,
  async (input) => ({
    content: [{ type: "text", text: asText(validateOnePagerSvg(input)) }],
  }),
);

server.tool(
  "create_quote_post",
  "Correct and visibly report spelling issues in the supplied quote, then create a download-ready, Illustrator-safe SVG 1.1 CCC quote post for an approved team member using corrected text. Keeps text and portrait in protected non-overlapping zones, scales portrait prominence proportionally to quote length, contains the full uncropped portrait, embeds it through xlink:href, keeps text editable with packaged installed fonts, verifies the name/title, and always applies Autumn Orange emphasis.",
  {
    quote: z.string().min(1).max(150).describe("Exact quote text without surrounding quotation marks."),
    person: z.enum(quotePersonIds).describe("Approved quoted person. Read brand://ccc/quote-people when the user's name or role needs resolving."),
    emphasis: z.string().max(40).optional().describe("Optional word or short phrase from the quote. The generator highlights one matching meaningful word in Autumn Orange; if omitted or invalid, it selects one automatically so emphasis is never missing."),
    officialLogoHref: z.string().optional().describe("Optional approved CCC logo reference. Defaults to the packaged orange wide logo used on dark fields."),
    ...(mode === "stdio" ? {
      assetBasePath: z.string().optional().describe("Optional asset directory containing the template, portraits, logo, and fonts."),
    } : {}),
    mode: z.enum(["draft", "final"]).default("draft"),
  },
  readOnlyAnnotations,
  async (input) => {
    const { corrected, spelling } = correctTextInput(input, ["quote", "emphasis"]);
    return {
      content: [{ type: "text", text: asText({ ...createQuotePostSvg(corrected), spelling }) }],
    };
  },
);

server.tool(
  "create_social_svg",
  "Correct and visibly report spelling issues in all supplied copy, then generate an Illustrator-safe SVG 1.1 CCC artwork from the reference-locked social templates using only corrected text. This is the only supported social-post renderer: never recreate its SVG through a legacy or freeform generator. Diverse mode performs deterministic weighted selection across semantically eligible templates and penalizes recently used variants; an explicit styleVariant always wins. Outputs use editable packaged CCC fonts, native unscaled headline glyphs, inline official logo geometry, and xlink:href for embedded rasters. Any PNG preview must be rendered with the packaged files in assets/fonts; never accept a system-font fallback preview. For template=quote, provide person and put the quote in headline; the generator uses reference 5 with a non-overlapping, uncropped, fully embedded approved portrait, verified attribution, and mandatory orange emphasis.",
  {
    template: z.enum(["policy_alert", "statistic", "quote", "cta", "lower_third"]).default("policy_alert"),
    styleVariant: z.enum(["auto", "navy_poster", "petition_push", "orange_alert", "statistic_card", "contrast_cards", "quote_post"]).default("auto").describe("Optional CCC guide variant. An explicit variant overrides routing. auto lets selectionMode choose among semantically eligible reference systems."),
    selectionMode: z.enum(["auto", "diverse"]).default("diverse").describe("Use diverse for weighted, repetition-aware template selection. Use auto for the original strict semantic mapping."),
    recentVariants: z.array(z.enum(["navy_poster", "petition_push", "orange_alert", "statistic_card", "contrast_cards", "quote_post"])).max(5).default([]).describe("Most recently used social variants, oldest first. The last item receives the strongest repetition penalty."),
    diversitySeed: z.string().max(120).optional().describe("Optional campaign or batch seed. The same copy and seed produce the same weighted selection for reproducible output."),
    headline: z.string().min(1).max(150),
    leadIn: z.string().max(60).optional().describe("Optional reference-3 lead-in above the main headline, for example 'TELL YOUR LAWMAKERS:'. Omit to use that reference-locked default."),
    kicker: z.string().max(40).optional(),
    body: z.string().max(220).optional(),
    cta: z.string().max(80).optional(),
    comparisonLeft: z.string().max(120).optional().describe("Optional left-side copy for contrast_cards. Use for the BAD/NO policy position."),
    comparisonRight: z.string().max(120).optional().describe("Optional right-side copy for contrast_cards. Use for the GOOD/YES policy position."),
    person: z.enum(quotePersonIds).optional().describe("Required for template=quote. The approved person whose packaged portrait, full name, and current CCC title will be used."),
    emphasis: z.string().max(40).optional().describe("Optional exact quote word or phrase to emphasize in Autumn Orange."),
    variation: z.number().int().min(0).max(2).optional().describe("Compatibility field. Reference-locked social outputs preserve variation 0 geometry; choose another styleVariant for genuine layout variety."),
    includeLogoPlaceholder: z.boolean().default(true),
    officialLogoHref: z.string().optional().describe("Optional href/path for an approved logo file listed in assets/manifest.json. Defaults to a packaged official SVG logo chosen for the background."),
    ...(mode === "stdio" ? {
      assetBasePath: z.string().optional().describe("Optional asset directory used to verify officialLogoHref and default logo assets."),
    } : {}),
    mode: z.enum(["draft", "final"]).default("draft"),
  },
  readOnlyAnnotations,
  async (input) => {
    const { corrected, spelling } = correctTextInput(input, [
      "headline",
      "leadIn",
      "kicker",
      "body",
      "cta",
      "comparisonLeft",
      "comparisonRight",
      "emphasis",
    ]);
    return {
      content: [
        {
          type: "text",
          text: asText({ ...createSocialSvg(corrected), spelling }),
        },
      ],
    };
  },
);

  return server;
}
