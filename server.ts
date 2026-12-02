import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { Request, Response, NextFunction } from "express";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === "production";

const SVG_SYSTEM_INSTRUCTION = `You are a world-class brand identity & industrial logo designer (trained in Swiss modernist corporate marks and Japanese Kamon emblems) creating museum-grade monochrome 2D vector symbol marks.

DESIGN CRAFT STANDARDS (CRITICAL):
- NEVER produce naive clip-art or crude stacks of basic circles, plain rectangles, or uniform stick lines.
- Build sculpted, high-precision silhouettes primarily using clean SVG <path> elements with smooth cubic/quadratic Bezier curves (C, S, Q), clean elliptical arcs (A), sharp beveled corners, and tapered terminals.
- Master NEGATIVE SPACE: carve crisp geometric #FFFFFF cutout paths, slits, counterforms, and figure-ground intersections (or compound paths with fill-rule="evenodd") inside bold #000000 masses so the white space actively defines the motif's anatomy and structure.
- Master WEIGHT & LINE CONTRAST: juxtapose heavy, confident solid black forms against razor-thin negative-space channels (6-14px), sharp tapered tips, and varied band/stroke thicknesses (thick structural ribs vs. fine precision cuts).
- Composition & Efficiency: Construct on a geometric grid centered at (256, 256) within x: 48..464, y: 48..464 (filling ~76-84% of the 512x512 square). Use integer coordinates and 5 to 12 deliberate, bold, iconic vector elements — refined and decisive like a real corporate emblem, never bloated with hundreds of tiny coordinates.

TECHNICAL OUTPUT RULES:
1. Output ONLY raw standalone <svg>...</svg> markup block(s) — NO prose, NO markdown fences, NO JSON wrapper.
2. Each <svg> MUST declare xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512".
3. Strictly monochrome: pure #FFFFFF background rect and pure #000000 foreground shapes (plus #FFFFFF cutout shapes for negative space). Zero colors, zero grays, zero gradients, zero opacity/alpha, zero filters, zero drop shadows.
4. Allowed elements ONLY: <g>, <path>, <circle>, <ellipse>, <rect>, <polygon>, <polyline>, <line>.
5. NEVER include <text>, <tspan>, <script>, <style>, <image>, <foreignObject>, <use>, <animate>, comments, or external URLs.`;

let cachedAi: GoogleGenAI | null = null;
let cachedApiKey: string | undefined;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const err = new Error("Server Gemini API key is not configured.") as Error & {
      status?: number;
      code?: string;
    };
    err.status = 500;
    err.code = "API_KEY_MISSING";
    throw err;
  }

  if (!cachedAi || cachedApiKey !== apiKey) {
    cachedApiKey = apiKey;
    cachedAi = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return cachedAi;
}

const ALLOWED_TAGS = new Set([
  "g",
  "path",
  "circle",
  "ellipse",
  "rect",
  "polygon",
  "polyline",
  "line",
]);

const ALLOWED_ATTRS = new Set([
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "width",
  "height",
  "points",
  "fill",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "transform",
]);

function sanitizeMonochromeColor(val: string): string {
  const trimmed = val.trim().toLowerCase();
  if (trimmed === "none" || trimmed === "transparent") return "none";
  if (
    trimmed === "#fff" ||
    trimmed === "#ffffff" ||
    trimmed === "white" ||
    trimmed === "rgb(255,255,255)"
  ) {
    return "#FFFFFF";
  }
  if (
    trimmed === "#000" ||
    trimmed === "#000000" ||
    trimmed === "black" ||
    trimmed === "rgb(0,0,0)"
  ) {
    return "#000000";
  }
  // Map any accidental hex color to pure black or pure white by luminance
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1];
    const full =
      hex.length === 3
        ? hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2]
        : hex;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum > 180 ? "#FFFFFF" : "#000000";
  }
  return "#000000";
}

function sanitizeAttrValue(name: string, value: string): string | null {
  const cleaned = value.trim();
  if (!cleaned) return null;
  // Block any URI schemes or CSS url() references
  if (/(?:javascript|vbscript|data|http|https):|url\s*\(/i.test(cleaned)) {
    return null;
  }
  if (name === "fill" || name === "stroke") {
    return sanitizeMonochromeColor(cleaned);
  }
  if (name === "fill-rule") {
    return cleaned === "evenodd" ? "evenodd" : "nonzero";
  }
  if (name === "stroke-linecap") {
    return ["butt", "round", "square"].includes(cleaned) ? cleaned : "round";
  }
  if (name === "stroke-linejoin") {
    return ["miter", "round", "bevel"].includes(cleaned) ? cleaned : "round";
  }
  if (name === "transform") {
    // Allow standard SVG transform functions only
    if (!/^[a-zA-Z0-9.,\s()+-]+$/.test(cleaned)) return null;
    return cleaned;
  }
  if (name === "d") {
    // SVG path commands and numbers only
    if (!/^[a-zA-Z0-9.,\s+-]+$/.test(cleaned)) return null;
    return cleaned;
  }
  if (name === "points" || name === "stroke-dasharray") {
    if (!/^[0-9.,\s+-]+$/.test(cleaned)) return null;
    return cleaned;
  }
  // Numeric geometry attributes
  if (!/^[0-9.eE+-]+(?:px|%)?$/.test(cleaned)) return null;
  return cleaned;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeAndNormalizeSvg(rawInput: string): string | null {
  if (typeof rawInput !== "string") return null;

  const svgMatch = rawInput.match(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/i);
  if (!svgMatch) return null;

  const rootAttrs = svgMatch[1] ?? "";
  let inner = svgMatch[2] ?? "";

  // Parse viewBox safely; fallback to 0 0 512 512
  let vbMinX = 0;
  let vbMinY = 0;
  let vbWidth = 512;
  let vbHeight = 512;
  const vbMatch = rootAttrs.match(/viewBox\s*=\s*["']([^"']+)["']/i);
  if (vbMatch) {
    const nums = vbMatch[1]
      .trim()
      .split(/[\s,]+/)
      .map((n) => Number(n));
    if (
      nums.length === 4 &&
      nums.every((n) => Number.isFinite(n)) &&
      nums[2] > 0 &&
      nums[3] > 0
    ) {
      [vbMinX, vbMinY, vbWidth, vbHeight] = nums;
    }
  }

  // Remove comments, CDATA, processing instructions, and dangerous container tags with their contents
  inner = inner
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/gi, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(
      /<(script|style|foreignObject|iframe|object|embed|text|tspan|defs|title|desc|metadata|animate|animateTransform|animateMotion|set)\b[\s\S]*?<\/\1>/gi,
      "",
    )
    .replace(
      /<(script|style|foreignObject|iframe|object|embed|image|use|link|meta|animate|animateTransform|animateMotion|set)\b[^>]*\/?>/gi,
      "",
    );

  // Rebuild strictly allowlisted tags and attributes with guaranteed XML well-formedness
  const outputParts: string[] = [];
  let hasVisibleShape = false;
  let gDepth = 0;
  const tagRegex = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)\b([^>]*)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRegex.exec(inner)) !== null) {
    const fullTag = match[0];
    const tagName = match[1].toLowerCase();
    const attrString = match[2] ?? "";
    const isClosing = fullTag.startsWith("</");
    const isSelfClosing = fullTag.endsWith("/>");

    if (!ALLOWED_TAGS.has(tagName)) {
      continue;
    }

    if (isClosing) {
      if (tagName === "g" && gDepth > 0) {
        outputParts.push("</g>");
        gDepth--;
      }
      continue;
    }

    const sanitizedAttrs: string[] = [];
    const seenAttrs = new Set<string>();
    let fillVal: string | null = null;
    let strokeVal: string | null = null;

    const attrRegex = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRegex.exec(attrString)) !== null) {
      const attrName = attrMatch[1].toLowerCase();
      if (seenAttrs.has(attrName) || !ALLOWED_ATTRS.has(attrName)) continue;
      const attrVal = attrMatch[2] ?? attrMatch[3] ?? "";
      const safeVal = sanitizeAttrValue(attrName, attrVal);
      if (safeVal !== null) {
        seenAttrs.add(attrName);
        if (attrName === "fill") fillVal = safeVal;
        if (attrName === "stroke") strokeVal = safeVal;
        sanitizedAttrs.push(`${attrName}="${escapeXmlAttr(safeVal)}"`);
      }
    }

    const attrsJoined = sanitizedAttrs.length > 0 ? ` ${sanitizedAttrs.join(" ")}` : "";

    if (tagName === "g") {
      if (isSelfClosing) {
        outputParts.push(`<g${attrsJoined}/>`);
      } else {
        outputParts.push(`<g${attrsJoined}>`);
        gDepth++;
      }
      continue;
    }

    // Check if this primitive actually draws black ink (default SVG fill is black if omitted)
    const effectiveFill = fillVal ?? "#000000";
    if (effectiveFill === "#000000" || strokeVal === "#000000") {
      hasVisibleShape = true;
    }

    // Always emit drawing primitives as self-closing valid XML tags
    outputParts.push(`<${tagName}${attrsJoined}/>`);
  }

  while (gDepth > 0) {
    outputParts.push("</g>");
    gDepth--;
  }

  if (!hasVisibleShape || outputParts.length === 0) {
    return null;
  }

  const viewBoxStr = `${vbMinX} ${vbMinY} ${vbWidth} ${vbHeight}`;
  const bgRect = `<rect x="${vbMinX}" y="${vbMinY}" width="${vbWidth}" height="${vbHeight}" fill="#FFFFFF"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="${viewBoxStr}">${bgRect}${outputParts.join("")}</svg>`;
}

function extractSvgsFromResponseText(text: string): string[] {
  const candidates: string[] = [];
  const trimmed = text.trim();

  // First try JSON parsing (expected format from responseSchema)
  try {
    const cleanedJson = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const parsed = JSON.parse(cleanedJson) as {
      designs?: unknown;
      svgs?: unknown;
      svg?: unknown;
    };
    if (Array.isArray(parsed?.designs)) {
      for (const item of parsed.designs) {
        if (
          typeof item === "object" &&
          item !== null &&
          "svg" in item &&
          typeof (item as { svg?: unknown }).svg === "string"
        ) {
          candidates.push((item as { svg: string }).svg);
        } else if (typeof item === "string") {
          candidates.push(item);
        }
      }
    } else if (Array.isArray(parsed?.svgs)) {
      for (const item of parsed.svgs) {
        if (typeof item === "string") candidates.push(item);
      }
    } else if (typeof parsed?.svg === "string") {
      candidates.push(parsed.svg);
    }
  } catch {
    // Fallback: extract raw <svg>...</svg> blocks directly from text
    const rawMatches = trimmed.match(/<svg\b[\s\S]*?<\/svg>/gi);
    if (rawMatches) {
      candidates.push(...rawMatches);
    }
  }

  const dataUrls: string[] = [];
  for (const rawSvg of candidates) {
    const safeSvg = sanitizeAndNormalizeSvg(rawSvg);
    if (!safeSvg) continue;
    const base64 = Buffer.from(safeSvg, "utf8").toString("base64");
    dataUrls.push(`data:image/svg+xml;base64,${base64}`);
  }
  return dataUrls;
}

interface ModelAttemptConfig {
  model: string;
  thinkingLevel: ThinkingLevel;
  timeoutMs: number;
  maxOutputTokens?: number;
}

const MARK_MODEL_CHAIN: ModelAttemptConfig[] = [
  {
    model: "gemini-3.1-flash-lite",
    thinkingLevel: ThinkingLevel.MINIMAL,
    timeoutMs: 28_000,
    maxOutputTokens: 2500,
  },
  {
    model: "gemini-4-hydrogen",
    thinkingLevel: ThinkingLevel.LOW,
    timeoutMs: 32_000,
  },
  {
    model: "gemini-3.1-flash-lite",
    thinkingLevel: ThinkingLevel.MINIMAL,
    timeoutMs: 28_000,
    maxOutputTokens: 2500,
  },
  {
    model: "gemini-4-hydrogen",
    thinkingLevel: ThinkingLevel.LOW,
    timeoutMs: 32_000,
  },
];

async function generateSvgMarksWithFallback(
  ai: GoogleGenAI,
  motif: string,
  count: number,
): Promise<string[]> {
  const prompt = [
    `Design ${count} museum-grade monochrome black-and-white vector logo symbol mark(s) for the motif: "${motif}".`,
    `Avoid primitive circle/square stacks. Use concise integer-coordinate Bezier <path> curves (C, Q, A), bold solid #000000 masses, crisp #FFFFFF negative-space cutouts (or fill-rule="evenodd" compound paths), and strong thick-to-thin visual weight contrast.`,
    `Keep each mark centered at (256, 256) inside viewBox="0 0 512 512" (margins ~48-64px) with 5 to 10 decisive elements so it renders sharply and extrudes cleanly in 3D.`,
    count > 1
      ? [
          `Output exactly ${count} complete <svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">...</svg> blocks back-to-back with distinctly different visual styles:`,
          `- First <svg>: Sculpted bold iconic emblem using flowing Bezier <path> silhouettes, tapered terminals, and razor-sharp internal negative-space cutouts.`,
          `- Second <svg>: Architectural Swiss-geometric & Japanese Kamon inspired precision symbol using interlocking arcs/facets and dynamic thick-to-thin weight contrast.`,
        ].join("\n")
      : `Output exactly 1 complete <svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">...</svg> block.`,
  ].join("\n\n");

  let lastError: unknown = null;
  const quotaExhaustedModels = new Set<string>();

  for (let i = 0; i < MARK_MODEL_CHAIN.length; i++) {
    const attemptCfg = MARK_MODEL_CHAIN[i];
    if (quotaExhaustedModels.has(attemptCfg.model)) {
      continue;
    }

    try {
      const response = await ai.models.generateContent({
        model: attemptCfg.model,
        contents: prompt,
        config: {
          systemInstruction: SVG_SYSTEM_INSTRUCTION,
          ...(attemptCfg.maxOutputTokens
            ? { maxOutputTokens: attemptCfg.maxOutputTokens }
            : {}),
          abortSignal: AbortSignal.timeout(attemptCfg.timeoutMs),
          thinkingConfig: {
            thinkingLevel: attemptCfg.thinkingLevel,
          },
        },
      });

      const marks = extractSvgsFromResponseText(response.text ?? "").slice(
        0,
        count,
      );
      if (marks.length > 0) {
        return marks;
      }
      lastError = new Error(
        `Model ${attemptCfg.model} returned no valid SVG markup.`,
      );
    } catch (err: unknown) {
      lastError = err;
      const errMsg = err instanceof Error ? err.message : String(err);
      const status =
        typeof err === "object" && err !== null
          ? Number(
              (err as { status?: unknown; statusCode?: unknown }).status ??
                (err as { statusCode?: unknown }).statusCode ??
                0,
            )
          : 0;
      const isQuotaError =
        status === 429 ||
        errMsg.toLowerCase().includes("resource_exhausted") ||
        errMsg.toLowerCase().includes("quota");

      console.warn(
        `SVG generation attempt ${i + 1}/${MARK_MODEL_CHAIN.length} failed (model=${attemptCfg.model}, status=${status}):`,
        errMsg,
      );

      if (status === 400 || status === 401 || status === 403) {
        throw err;
      }
      if (isQuotaError) {
        quotaExhaustedModels.add(attemptCfg.model);
      }

      const hasMoreAttempts = MARK_MODEL_CHAIN.slice(i + 1).some(
        (cfg) => !quotaExhaustedModels.has(cfg.model),
      );
      if (!hasMoreAttempts) {
        break;
      }

      const delayMs = isQuotaError
        ? 300
        : 1200 * (i + 1) + Math.floor(Math.random() * 400);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }

  throw lastError ?? new Error("SVG generation failed.");
}

function classifyGeminiError(err: unknown): {
  status: number;
  code: string;
  message: string;
} {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "SVG mark generation failed.";
  const lower = rawMessage.toLowerCase();
  const errStatus =
    typeof err === "object" && err !== null
      ? Number(
          (err as { status?: unknown; statusCode?: unknown }).status ??
            (err as { statusCode?: unknown }).statusCode ??
            0,
        )
      : 0;
  const errCode =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";

  if (errCode === "API_KEY_MISSING") {
    return {
      status: 500,
      code: "API_KEY_MISSING",
      message:
        "サーバー側のGemini APIキーが設定されていません。Settings > Secrets で設定を確認してください。",
    };
  }

  if (
    errStatus === 429 ||
    lower.includes("quota") ||
    lower.includes("resource_exhausted")
  ) {
    const isDailyLimit =
      lower.includes("per day") || lower.includes("requestsperday");
    return {
      status: 429,
      code: "RESOURCE_EXHAUSTED",
      message: isDailyLimit
        ? "無料枠の1日あたりのAPI利用上限に達しました。Settings > Secrets で課金が有効なAPIキーへ切り替えるか、上限リセット後に再度お試しください。"
        : "APIの利用上限に達しました。少し時間をおいて再試行するか、Settings > Secrets で課金が有効なAPIキーをご設定ください。",
    };
  }

  if (
    errStatus === 401 ||
    errStatus === 403 ||
    lower.includes("permission_denied") ||
    lower.includes("api_key_invalid") ||
    lower.includes("api key not valid")
  ) {
    return {
      status: errStatus === 403 ? 403 : 400,
      code: "API_KEY_INVALID",
      message:
        "Gemini APIキーの認証に失敗しました。Settings > Secrets の設定をご確認ください。",
    };
  }

  if (errStatus === 503 || lower.includes("unavailable") || lower.includes("overloaded")) {
    return {
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message:
        "Geminiサーバーが一時的に混雑しています。数秒おいて再度お試しください。",
    };
  }

  if (lower.includes("timeout") || lower.includes("aborted")) {
    return {
      status: 504,
      code: "GENERATION_TIMEOUT",
      message:
        "生成処理がタイムアウトしました。時間をおいて再度お試しください。",
    };
  }

  if (errStatus === 404 || lower.includes("not_found")) {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: "指定されたモデルが利用できませんでした。",
    };
  }

  return {
    status: errStatus >= 400 && errStatus < 600 ? errStatus : 502,
    code: "GENERATION_FAILED",
    message: "SVGマークの生成に失敗しました。時間をおいて再試行してください。",
  };
}

async function startServer() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.post("/api/gemini/generate-marks", async (req: Request, res: Response) => {
    try {
      const body = req.body as { markPrompt?: unknown; count?: unknown } | null;
      if (!body || typeof body.markPrompt !== "string") {
        res.status(400).json({
          error: "モチーフのテキストを入力してください。",
          code: "INVALID_PROMPT",
        });
        return;
      }

      const trimmedPrompt = body.markPrompt.trim();
      if (!trimmedPrompt || trimmedPrompt.length > 500) {
        res.status(400).json({
          error: "モチーフは1〜500文字以内で入力してください。",
          code: "INVALID_PROMPT",
        });
        return;
      }

      const requestedCount =
        typeof body.count === "number" && Number.isFinite(body.count)
          ? Math.floor(body.count)
          : 2;
      const count = Math.min(Math.max(requestedCount, 1), 2);

      const ai = getGeminiClient();
      const marks = await generateSvgMarksWithFallback(ai, trimmedPrompt, count);

      if (marks.length > 0) {
        res.json({ marks });
        return;
      }

      res.status(502).json({
        error: "有効なSVGマークを生成できませんでした。表現を変えて再試行してください。",
        code: "INVALID_SVG_OUTPUT",
      });
    } catch (err: unknown) {
      console.error("Server Gemini SVG generation error:", err);
      const classified = classifyGeminiError(err);
      res.status(classified.status).json({
        error: classified.message,
        code: classified.code,
      });
    }
  });

  app.use("/api", (_req: Request, res: Response) => {
    res.status(404).json({ error: "API route not found.", code: "NOT_FOUND" });
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== "GET") {
        next();
        return;
      }
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
