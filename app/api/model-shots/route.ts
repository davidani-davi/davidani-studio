import { directOutfitInput, renderDirectOutfit, DIRECT_IDENTITIES } from '@/lib/direct-outfit';
import { isPantsReference, pantsReferences } from "@/lib/pants-references";
import { PEOPLE, personOf } from '@/lib/people';
import { simpleReferenceShot, simpleFaceMask, isReviewedContour, faceProtectionOf, simpleImageSize, parseGarmentBorrowed, borrowRefusal, parsePromptRules } from '@/lib/simple-reference-shot';
import sharp from 'sharp';
import { referencePixels, validateEdit, editMask, compositeGarment, providerMask, donutsFaceMask } from '@/lib/garment-only';
import { checkFace, faceBadness, type FaceCheck } from '@/lib/face-check';
import { capRefusal, recordRender, spendSummary } from '@/lib/spend';
import { uploadToFal, groundPhrase, readGarmentDetails } from '@/lib/fal';
import { chooseSetPose, type PosePickDeps } from '@/lib/pose-pick';
import { readPoseUsage, recordPoseUse, readCachedGarmentRead, writeCachedGarmentRead } from '@/lib/pose-usage';
import { slotPoses, type UserPose } from '@/lib/user-poses';
import { detectAutoContour } from '@/lib/draft-contour';
import { isFullBodyBase } from '@/lib/full-body-base';
import { thighUpReference, type ViewCrop } from '@/lib/view-crop';
import { list, put } from '@vercel/blob';
import { parseHeal, rawFrameCandidates, matchRawFrame, frameAtReference, type HealInput } from '@/lib/heal';
import type { AutoContour } from '@/lib/model-admin-core';
import { buildReferenceShot, runReferenceShot, NANO_REFERENCE_MODEL } from '@/lib/nano-reference-shots';
import { viewReference, referenceCoverage } from '@/lib/view-reference';
import { NextResponse, after } from "next/server";
import { readShotTask, writeShotTask, createShotTask, isSafeTaskId } from "@/lib/shot-tasks";
import { createHash } from "node:crypto";
import { POST as generateModel } from "../generate-model/route";
import { listAllHumanModels, plateTagStats, getPoseUrl, type PresetView } from "@/lib/models-registry";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth";
import { MULTI_MODEL_VIEWS, sanitizeOperatorNote } from "@/lib/multi-model-prompt";
import type { KnownGarment } from "@/lib/garment-contract";
import { assignPlate } from "@/lib/plate-assign";
import { silhouetteOf } from "@/lib/plate-wear";
import { framingFor, hemFor, isDerivedPlate, shotCategory } from "@/lib/plate-framing";
import { buildTryOnInput, garmentForView, runTryOn, tryOnSeed } from "@/lib/tryon-engine";
import { GPT_NATIVE_SIZE } from "@/lib/gpt-variants";
import { houseFaceOf, noPlateQualityOf, noPlateVariantOf, shootNoPlate, shootReference } from "@/lib/no-plate";
/** A no-plate shot is one paid render: count it for the spend meter (lib/spend.ts). */
async function recordedNoPlate(o: Parameters<typeof shootNoPlate>[0]): ReturnType<typeof shootNoPlate> {
  const out = await shootNoPlate(o);
  await recordRender({ engine: "noplate", style: (o as any).known?.styleCode, view: (o as any).view });
  return out;
}
import { isGptModel } from "@/lib/models";
import { cleanFacts } from "@/lib/garment-facts";

export const runtime = "nodejs";
export const maxDuration = 800;

const posePickDeps: PosePickDeps = {
  readUsage: readPoseUsage, recordUse: recordPoseUse,
  readCachedGarment: readCachedGarmentRead, writeCachedGarment: writeCachedGarmentRead,
  visionRead: readGarmentDetails,
};

/**
 * POST /api/model-shots — one view of the four-view photoshoot, for callers
 * that are not a browser tab on this studio.
 *
 * WHY IT EXISTS
 * -------------
 * The Faire extension works styles that have no photography at all. Multi
 * Model Studio already turns one garment photo into front/side/back/full, but
 * only from its own page, with its own session cookie, driven by hand. This
 * exposes the same run to the extension: one view per call, so the caller can
 * fire all four at once and show each as it lands, and so a single failed view
 * is a retry rather than a lost run.
 *
 * Each view is one independent native edit from its exact view reference and
 * original garment photographs. No generated-front anchor, analyzer rewrite,
 * restoration, sharpening, or resizing runs on the reference-set path.
 *
 * AUTH
 * ----
 * A shared token in X-DDTO-TOKEN, checked against MODEL_SHOTS_TOKEN — or, when
 * that is not set, against APP_PASSWORD, which already unlocks the whole studio
 * and so grants nothing new. That fallback is what lets the extension work
 * without a second secret to deploy and rotate; set MODEL_SHOTS_TOKEN when you
 * want the extension's key to be revocable on its own.
 *
 * A logged-in browser session also gets in, so the route can be exercised from
 * a tab (the proxy skips this path, so the cookie is checked here instead).
 *
 * It fails CLOSED: no configured secret means every call is refused rather than
 * silently open — this route spends money per request.
 */

const CORS = {
  // The caller is a Chrome extension service worker (origin
  // chrome-extension://<id>), which cannot be allow-listed by name across
  // installs. The token is the gate; the origin is not.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, X-DDTO-TOKEN",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
} as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: CORS });
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

async function authorized(req: Request): Promise<boolean> {
  const expected = process.env.MODEL_SHOTS_TOKEN || process.env.APP_PASSWORD;
  const got = req.headers.get("x-ddto-token") || "";
  // Length first, then a full compare. The values are short and the route is
  // rate-limited by how long a render takes anyway.
  if (expected && got.length === expected.length && got === expected) return true;

  const secret = process.env.AUTH_SECRET;
  if (!secret) return false;
  const cookie = req.headers.get("cookie") || "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
  return match ? verifySessionToken(decodeURIComponent(match[1]), secret) : false;
}

/** GET — the model catalog the extension's picker shows. */
export async function GET(req: Request) {
  if (!(await authorized(req))) return json({ ok: false, error: "unauthorized" }, 401);
  // ?spend=1: renders and estimated dollars today and this month, plus the daily cap (lib/spend.ts).
  if (new URL(req.url).searchParams.get("spend")) return json({ ok: true, spend: await spendSummary() });
  // ?taskId= polls a shot started with `async: true` (lib/shot-tasks.ts)
  const taskId = new URL(req.url).searchParams.get("taskId");
  if (taskId) {
    const task = await readShotTask(taskId);
    if (!task) return json({ ok: false, error: "task not found" }, 404);
    return json({ ok: true, task });
  }
  const models = await listAllHumanModels();
  const requestedReference = new URL(req.url).searchParams.get("referencePath");
  if (requestedReference) {
    // Only installed model assets can be inspected; never fetch an arbitrary URL.
    const pathname = requestedReference.split('?')[0];
    const permitted = models.some(m => m.poses.some(p => Object.values(p.views).some(f => f?.publicPath === pathname)));
    if (!permitted) return json({ ok:false,error:"Unknown model reference." },400);
    try {
      const url = new URL(requestedReference,req.url).href;
      const response = await fetch(url,{cache:'no-store'});
      if (!response.ok) throw Error('Reference could not be loaded.');
      const ref = await referencePixels(Buffer.from(await response.arrayBuffer()));
      return json({ok:true,referencePath:requestedReference,url,width:ref.width,height:ref.height,sha256:ref.sha256});
    } catch (e:any) { return json({ok:false,error:e.message},400); }
  }
  return json({
    ok: true,
    views: MULTI_MODEL_VIEWS,
    directIdentities: DIRECT_IDENTITIES,
    // The person library (lib/people.ts): who wears the clothes; each model below names its person.
    people: PEOPLE,
    plateTags: plateTagStats(),
    // the crop/low families are the house plates re-framed, never picked by
    // hand — but their fronts ride along as previews, so a picker can show the
    // framing a category will actually shoot on (waist-down for a bottom)
    models: models.filter((m) => m.userAdded || !isDerivedPlate(m.id)).map((m) => {
      return {
        id: m.id,
        name: m.name,
        // the shared bottom-half collection serves DP and DS alike (2026-10-12)
        categories: isPantsReference(m.id) ? ["pants", "skirt"] : undefined,
        referenceKind: isPantsReference(m.id) ? "pants" : undefined,
        userAdded: Boolean(m.userAdded),
        ...(m.createdAt ? { createdAt: m.createdAt } : {}),
        managed: Boolean(m.managed),
        wears: m.wears,
        lowOk: m.lowOk === true,
        silhouette: m.silhouette,
        // the house character's tags (plates.json via lib/plate-wear.ts), so a
        // picker can fold the plates into one card per pose with the
        // expressions inside, and keep the wardrobe variants off the front row
        ...(m.character ? { character: m.character } : {}),
        ...(personOf(m) ? { person: personOf(m) } : {}),
        ...(m.expression ? { expression: m.expression } : {}),
        ...(m.poseKey ? { poseKey: m.poseKey } : {}),
        ...(m.pose ? { pose: m.pose } : {}),
        // A recast set's live poses per view (GET /api/user-models/<id>/poses?view= lists them for Other pose)
        ...(m.userPoses?.length ? { poseCounts: Object.fromEntries(MULTI_MODEL_VIEWS.map((v) => [v, slotPoses(m.userPoses!, v as PresetView).length])) } : {}),
        autoPool: m.autoPool !== false,
        ...(m.fullLength ? { fullLength: true } : {}),
        poses: m.poses.map((p) => {
          const references = referenceCoverage(models, m.id, p.id);
          return ({
          id: p.id,
          label: p.label,
          preview: p.publicPath,
          references,
          previews: { full: references.full.front?.publicPath || p.publicPath, crop: references.crop.front?.publicPath, knee: references.knee?.front?.publicPath, low: references.low.front?.publicPath },
        }); }),
      };
    }),
  });
}

export async function POST(req: Request) {
  if (!(await authorized(req))) return json({ ok: false, error: "unauthorized" }, 401);

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON body" }, 400);
  }

  // Keep original face (the DONUTS full-shot face lock) stays retired; bottoms full shots use Simple.
  if (body.editMode === "face-locked")
    return json({ ok: false, error: "Keep original face is retired. Use Simple garment swap." }, 400);
  if (body.fullReferenceUrl != null && body.fullReferenceUrl !== "" && !isFullBodyBase(body.fullReferenceUrl))
    return json({ ok: false, error: "Use a full-body photo from the ERP or one you uploaded." }, 400);
  // Borrowed colourway photos (2026-11-03): refused before anything is queued or paid for.
  const borrowError = borrowRefusal({ borrowed: parseGarmentBorrowed(body.garmentBorrowed), editMode: body.editMode,
    modelId: body.modelId || (body.engine && body.engine !== "gpt25" ? String(body.engine) : "gpt-image-25"),
    view: String(body.view || "front"), hasBackPhoto: Array.isArray(body.garmentImageUrls) && Boolean(body.garmentImageUrls[1]),
    anchorImageUrl: typeof body.anchorImageUrl === "string" && body.anchorImageUrl ? body.anchorImageUrl : typeof body.anchorSheetUrl === "string" ? body.anchorSheetUrl : "" });
  if (borrowError) return json({ ok: false, error: borrowError }, 400);
  // Daily render cap (FAL_DAILY_RENDER_CAP, lib/spend.ts). Heal generates nothing, so it always runs.
  if (body.heal == null) {
    const capped = await capRefusal();
    if (capped) return json(capped, 429);
  }

  /**
   * `async: true` — answer with a task id now, render after the response and
   * keep the outcome in lib/shot-tasks.ts for GET ?taskId= to hand back. A
   * view with a fal retry or two runs past 300 s, and the held connection is
   * cut there whatever maxDuration says; the render itself may take the
   * whole 800 s inside after().
   */
  // Heal re-composites an existing render (lib/heal.ts) in a few seconds: never queued as a task.
  if (body.async === true && body.heal == null) {
    if (body.requestId != null && (typeof body.requestId !== "string" || !isSafeTaskId(body.requestId)))
      return json({ ok: false, error: "invalid requestId" }, 400);
    const id = body.requestId || crypto.randomUUID();
    // The exact saved request is resent on recovery; changed inputs require a
    // new ID. The reservation prevents parallel devices from scheduling twice.
    const requestFingerprint = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const view = String(MULTI_MODEL_VIEWS.includes(body.view) ? body.view : "front");
    const createdAt = Date.now();
    const reserved = await createShotTask({ id, status: "running", view, createdAt, updatedAt: createdAt, requestFingerprint });
    if (!reserved) {
      const existing = await readShotTask(id);
      if (!existing) return json({ ok: false, error: "request reserved; retry the same request shortly" }, 503);
      if (existing.requestFingerprint !== requestFingerprint)
        return json({ ok: false, error: "requestId already used with different inputs" }, 409);
      return json({ ok: true, taskId: id, view: existing.view, status: existing.status });
    }
    after(async () => {
      let result: Record<string, unknown>;
      try {
        const res = await renderShot(req, body);
        result = await res.json().catch(() => ({ ok: false, view, error: `model-shots answered ${res.status}` }));
      } catch (err: any) {
        result = { ok: false, view, error: String(err?.message || err) };
      }
      await writeShotTask({ id, status: result.ok ? "done" : "failed", view, createdAt, updatedAt: Date.now(), result, requestFingerprint });
    });
    return json({ ok: true, taskId: id, view });
  }
  return renderShot(req, body);
}

/** One view, start to finish: the synchronous POST body. */
async function renderShot(req: Request, body: any): Promise<Response> {
  const started = Date.now();
  if (['direct','real-shoot'].includes(body.editMode)) {
    let input;
    try {
      input = directOutfitInput(body);
      if (input.poseMode === 'reference') {
        const models = await listAllHumanModels();
        const framing = framingFor(shotCategory(body.known), body.view, hemFor(body.known));
        const reference = viewReference(models, input.humanModelId, input.poseId, body.view, framing);
        input.framing = framing;
        input.poseReference = new URL(reference.publicPath, req.url).toString();
      }
    }
    catch (error: any) { return json({ok:false,error:error.message},400); }
    try { const out = await renderDirectOutfit(input,sanitizeOperatorNote(body.note));
      await recordRender({ engine: "direct", style: body.known?.styleCode, view: body.view });
      return json(out); }
    catch (error: any) { return json({ok:false,view:body.view,error:error.message},502); }
  }
  if (body.editMode && !['simple','native','garment-only','face-locked'].includes(body.editMode)) return json({ok:false,error:'Choose a valid editing mode.'},400);
  const simple = body.editMode === 'simple';
  let heal: HealInput | undefined;
  if (body.heal != null) {
    if (!simple) return json({ok:false,error:'Heal works on Simple garment swap renders.'},400);
    try { heal = parseHeal(body.heal); } catch (error: any) { return json({ok:false,error:error.message},400); }
    // Heal never pays for anything: the render's model and pose are sent back, so nothing is picked again.
    if (!body.humanModelId || body.humanModelId === 'auto' || !body.poseId) return json({ok:false,error:'Heal needs the model and pose the render used.'},400);
  }
  if (simple && (body.engine === 'tryon' || body.reference || String(body.humanModelId || '').startsWith('face:'))) return json({ok:false,error:'Simple garment swap needs a matching model reference and GPT or Nano.'},400);
  const faceLocked = body.editMode === 'face-locked';
  const locked = body.editMode === 'garment-only' || faceLocked;
  if (locked && (body.engine === 'tryon' || body.engine === 'nano' || (body.modelId && !['gpt-image','gpt-image-25'].includes(body.modelId))))
    return json({ok:false,error:'Garment-only mode currently supports GPT 2.5 and GPT 2. Your chosen engine was not changed.'},400);
  if (locked && (body.humanModelId === 'auto' || String(body.humanModelId||'').startsWith('face:') || body.reference))
    return json({ok:false,error:'Choose an explicit view reference and review its edit area.'},400);
  const garmentImageUrls: string[] = (body.garmentImageUrls || []).filter(
    (u: unknown): u is string => typeof u === "string" && u.length > 0
  );
  let humanModelId: string = body.humanModelId || "";
  let poseId: string = body.poseId || "";
  const view: PresetView = MULTI_MODEL_VIEWS.includes(body.view) ? body.view : "front";
  const engines: Record<string, string> = { gpt25: "gpt-image-25", gpt2: "gpt-image", nano: NANO_REFERENCE_MODEL };
  if (body.engine && body.engine !== "tryon" && !engines[body.engine])
    return json({ ok: false, error: "Choose a supported image engine." }, 400);
  if (body.modelId && engines[body.engine] && body.modelId !== engines[body.engine])
    return json({ ok: false, error: "Engine and model selections conflict. Choose the image model again." }, 400);
  const modelId: string = body.modelId || engines[body.engine] || "gpt-image-25";
  const nanoReference = modelId === NANO_REFERENCE_MODEL;
  // What the caller already knows about this style — style code, garment type,
  // the listing title we approved, ERP fabric and colourway. Optional: without
  // it the run behaves exactly as before, on vision alone.
  const known: KnownGarment = (body.known && typeof body.known === "object" ? body.known : {}) as KnownGarment;

  // A Redo's fix note from the extension: what the operator says is wrong
  // with this one view. Empty on a normal run.
  const note = sanitizeOperatorNote(body.note);
  // The set's rendered FRONT, for the views shot after it (ANCHOR_RULE): the
  // extension shoots the front first and hands its URL to the other three.
  const anchorImageUrl: string =
    typeof body.anchorImageUrl === "string" && /^https?:\/\//.test(body.anchorImageUrl) && view !== "front"
      ? body.anchorImageUrl
      : "";
  // Look sheet anchor (2026-11-24, opt-in): a front/back/side sheet made from the approved front. Simple only;
  // when sent it takes image 3's place instead of the front render.
  const anchorSheetUrl: string =
    typeof body.anchorSheetUrl === "string" && /^https?:\/\//.test(body.anchorSheetUrl) && view !== "front" ? body.anchorSheetUrl : "";
  // House reference set (lib/no-plate.ts shootReference): the model herself in
  // the house outfit, no garment photo. `engine: "gpt25", reference: true`.
  if (body.engine === "gpt25" && body.reference === true) {
    const face = houseFaceOf(body.face) ?? houseFaceOf(humanModelId) ?? "vision";
    try {
      return json(await shootReference({
        origin: new URL(req.url).origin, face, variant: noPlateVariantOf(body.variant),
        quality: noPlateQualityOf(body.quality), view, note, anchorImageUrl,
      }));
    } catch (err: any) {
      return json({ ok: false, view, engine: "gpt25", face, reference: true, error: String(err?.message || err) }, 502);
    }
  }
  if (!garmentImageUrls.length) return json({ ok: false, error: "garmentImageUrls is required" }, 400);

  // What is being shot decides the views and the plate framing
  // (lib/plate-framing.ts): pants and skirts waist-down, tops and outerwear
  // head-to-thigh, everything else full-length. The extension planned the run
  // with the same rule and says which category it used.
  const category = shotCategory({ ...known, category: body.category ?? (known as { category?: unknown }).category });
  // Pants and skirts share one bottom-half collection (real DP/DS shoots,
  // waist-down, face-free) with front, side and back only (2026-10-12: the
  // house waist-down plates have no back, so skirts had no usable reference).
  const bottoms = category === "pants" || category === "skirt";
  // Bottoms add a full shot again (David, 2026-10-13). The shared bottoms references are waist-down
  // shoots, so its base is a full-body photo the operator picks from the ERP or uploads; a
  // reference set that carries its own full view (Donuts) needs none.
  const fullBase = bottoms && view === "full" && typeof body.fullReferenceUrl === "string" ? body.fullReferenceUrl : "";
  // A long layer (a coat, a longline cardigan) has its hem in every frame, so
  // it is shot on the full-length plate throughout (lib/plate-framing.ts hemFor).
  const hem = hemFor({ ...known, hem: body.hem ?? known.hem });
  known.hem = known.hem || hem;
  const framing = framingFor(category, view, hem);


  /**
   * The no-plate path (lib/no-plate.ts, 2026-09-08): GPT Image 2.5 renders
   * the frame from the house face references and the garment photo. No plate
   * is assigned, no analyzer runs and there is nothing to restore onto; the
   * anchor still rides last for the views after the front. The extension asks
   * for it with `engine: "gpt25"` and names the face (`face` or the picker's
   * humanModelId "face:vision"); the variant is flare unless asked otherwise.
   */
  if (body.engine === "gpt25" && humanModelId.startsWith("face:")) {
    const face = houseFaceOf(body.face) ?? houseFaceOf(humanModelId) ?? "vision";
    try {
      return json(await recordedNoPlate({
        origin: new URL(req.url).origin, face, variant: noPlateVariantOf(body.variant),
        quality: noPlateQualityOf(body.quality),
        view, framing, category, hem, known, note, garmentImageUrls, anchorImageUrl,
      }));
    } catch (err: any) {
      return json({ ok: false, view, engine: "gpt25", face, error: String(err?.message || err) }, 502);
    }
  }
  const catalogue = await listAllHumanModels();

  /**
   * "auto" assigns the plate from the style code (lib/plate-assign.ts):
   * deterministic, so a style always comes back on the same model, and spread,
   * so the catalogue stops being one woman in one stance under every garment.
   */
  let assigned: string | null = null;
  if (!humanModelId || humanModelId === "auto") {
    const styleCode = String(known.styleCode || body.styleCode || "").trim();
    if (!styleCode) {
      return json({ ok: false, error: "auto model needs a styleCode to assign from" }, 400);
    }
    // A skirt shows legs below its hem, so auto picks a bare-legged (shorts)
    // base when one exists rather than asking the model to invent legs.
    const shared = pantsReferences(catalogue), bareLegs = shared.filter(m => m.wears === "shorts");
    const pool = category === "skirt" ? (bareLegs.length ? bareLegs : shared) : category === "pants" ? shared : catalogue.filter(m => !isPantsReference(m.id));
    const choice = assignPlate(styleCode, pool, {
      preferPrefix: body.platePrefix, category,
      silhouette: silhouetteOf((known as { title?: unknown }).title ?? body.title), hem,
    });
    if (!choice) return json({ ok: false, error: "no plates installed" }, 500);
    humanModelId = choice.humanModelId;
    poseId = choice.poseId;
    assigned = `${humanModelId} · ${poseId}`;
  }
  // A recast set (lib/user-poses.ts) may be asked for without a pose: Studio picks one per view.
  const poseSet = catalogue.find((m) => m.id === humanModelId && m.userPoses?.length);
  if (poseSet && !poseId) poseId = poseSet.poses[0]?.id || "";
  if (!humanModelId || !poseId) return json({ ok: false, error: "humanModelId and poseId are required" }, 400);

  if (bottoms && !isPantsReference(humanModelId))
    return json({ok:false,error:"Choose a reference from the shared bottoms collection."},400);
  if (isPantsReference(humanModelId) && !bottoms)
    return json({ ok: false, error: "This is a bottoms reference. Choose a model reference for this garment." }, 400);
  if (body.engine !== "tryon" && !nanoReference && !isGptModel(modelId))
    return json({ ok: false, error: `Unsupported image model: ${modelId}` }, 400);

  // A recast set's pose for this view: the one asked for (Other pose), else the best fit for the garment, then the
  // least recently used, and the same one for every colour of the style. Its outline was checked at upload.
  let setPose: { pose: UserPose; reason: string } | undefined;
  if (poseSet && !fullBase) {
    const chosen = await chooseSetPose(poseSet, { requestedPoseId: poseId, view, framing, known, garmentImageUrls, frontFraming: framingFor(category, "front", hem) }, posePickDeps);
    if (chosen && !chosen.ok) return json({ ok: false, view, error: chosen.error }, chosen.status);
    if (chosen?.ok) {
      setPose = chosen;
      poseId = poseSet.poses[0]?.id || poseId;
    }
  }

  // Exact view selection happens before any paid request. Never fall back to front.
  let reference;
  try {
    reference = fullBase
      ? { humanModelId, poseId, view, publicPath: fullBase, framing, protection: undefined, autoContour: undefined as AutoContour | undefined, reframed: false, synthesized: false }
      : setPose
        ? { humanModelId, poseId, view, publicPath: setPose.pose.url, framing, protection: undefined, autoContour: setPose.pose.contour, reframed: false, synthesized: false }
        : viewReference(catalogue, humanModelId, poseId, view, framing);
  }
  catch (err: any) {
    return json({ ok: false, view, error: bottoms && view === "full"
      ? "Choose a full-body photo for the full shot: pick one from the ERP or upload your own." : err.message }, 400);
  }
  // A full-body base without a reviewed face outline (an ERP pick, an upload, Donuts' archived
  // full) gets the outline found automatically, as a Listing Team draft set does; when the head
  // cannot be found at all Simple refuses it rather than repaint the face (another photo can be picked).
  if (heal && bottoms && view === "full" && !reference.autoContour && !isReviewedContour(reference.publicPath)) {
    const c = heal.autoContour as AutoContour | undefined;
    if (!c || c.source !== 'auto-draft-v1' || c.kind !== 'contour' || !Array.isArray(c.points)) return json({ ok: false, view, error: 'Heal needs the face outline this render reported. Render it again instead.' }, 400);
    reference = { ...reference, autoContour: c };
  }
  if (simple && !heal && bottoms && view === "full" && !reference.autoContour && !isReviewedContour(reference.publicPath)) {
    const found = await detectAutoContour(new URL(reference.publicPath, req.url).toString(), "full", { referencePixels, ground: groundPhrase }).catch(() => null);
    if (!found || found.fit === "none-found") return json({ ok: false, view, error: "Model Studio could not outline the face in this full-body photo. Choose another one (head fully in frame)." }, 400);
    reference = { ...reference, autoContour: found };
  }
  humanModelId = reference.humanModelId;
  poseId = reference.poseId;
  try {
    let referenceUrl = process.env.VERCEL || /^https?:|^\/user-assets\//.test(reference.publicPath) || catalogue.find(m => m.id === humanModelId)?.userAdded
      ? new URL(reference.publicPath, req.url).toString()
      : await getPoseUrl(humanModelId, poseId, view, 0);
    // A full-length set photo (a recast or draft set built for pants) for a thigh-up or knee view: shoot on its
    // thigh-up window, or a top's Front comes out head to toe (DCJ67197, 2026-11-02). lib/view-crop.ts.
    let cropped: ViewCrop | null = null, cropError: string | undefined;
    const uncroppedUrl = referenceUrl, contour = reference.autoContour;
    if (simple && !reference.reframed && view !== 'full' && (framing === 'crop' || framing === 'knee')
      && contour?.kind === 'contour' && !isReviewedContour(reference.publicPath)) {
      try {
        const response = await fetch(referenceUrl, { cache: 'no-store' });
        if (!response.ok) throw Error('Reference could not be loaded.');
        const source = await referencePixels(Buffer.from(await response.arrayBuffer()));
        if (source.width === contour.width && source.height === contour.height && source.sha256 === contour.sha256)
          cropped = await thighUpReference(source, contour, framing, storeViewCrop);
      } catch (err: any) { cropError = String(err?.message || err); console.warn('[model-shots] thigh-up crop failed:', cropError); }
      if (cropped) { referenceUrl = cropped.url; reference = { ...reference, autoContour: cropped.contour }; }
    }
    const input = buildReferenceShot({ view, referenceUrl, garmentImageUrls, category, framing,
      color: typeof known.color === "string" ? known.color : undefined, note });
    // Pose only (2026-10-30): the reference lends its pose alone; fit comes from the style and the notes
    // typed for its other colours. Anything else is Fit + pose, the prompt every earlier run used.
    const fitSource = simple && body.fitSource === 'style' ? 'style' as const : 'reference' as const;
    const styleNotes = fitSource === 'style' && Array.isArray(body.styleNotes) ? body.styleNotes.map(sanitizeOperatorNote).filter(Boolean).slice(0, 6) : [];
    const simpleInput = simple ? simpleReferenceShot({ view, referenceUrl, garmentImageUrls, category, framing, color: typeof known.color === 'string' ? known.color : undefined, note, anchorImageUrl: anchorSheetUrl || anchorImageUrl, anchorKind: anchorSheetUrl ? 'look-sheet' : undefined, garmentName: typeof known.title === 'string' ? known.title : undefined,
      fitSource, styleNotes, garmentDescription: typeof known.description === 'string' ? known.description : undefined,
      // A real side photo of the garment (2026-10-30): the side view's garment photo, a check image elsewhere.
      garmentSideUrl: typeof body.garmentSideImageUrl === 'string' && /^https:\/\//.test(body.garmentSideImageUrl) ? body.garmentSideImageUrl : undefined,
      garmentFacts: cleanFacts(body.garmentFacts), garmentBorrowed: parseGarmentBorrowed(body.garmentBorrowed), promptRules: parsePromptRules(body.promptRules) }) : undefined;
    if (simpleInput) { input.prompt = simpleInput.prompt; input.image_urls = simpleInput.image_urls; }
    let simplePrepared: { ref: Awaited<ReturnType<typeof referencePixels>>; mask: Buffer } | undefined;
    let simpleRef: Awaited<ReturnType<typeof referencePixels>> | undefined;
    if (simple) {
      if (reference.reframed) throw Error('Simple garment swap needs an exact view reference. Choose a complete reference set.');
      let ref = cropped?.ref;
      if (!ref) {
        const response = await fetch(referenceUrl, {cache:'no-store'});
        if (!response.ok) throw Error('Reference could not be loaded.');
        ref = await referencePixels(Buffer.from(await response.arrayBuffer()));
      }
      simpleRef = ref;
      const mask = simpleFaceMask(ref, reference.publicPath, view, framing, reference.protection, reference.autoContour);
      if (mask) simplePrepared = {ref,mask};
    }
    let preservation: Awaited<ReturnType<typeof compositeGarment>>['report'] | undefined;
    let prepared: { ref: Awaited<ReturnType<typeof referencePixels>>; mask: Buffer; canvasUrl:string; maskUrl:string } | undefined;
    if (locked) {
      if (reference.reframed) throw Error('Garment-only mode needs an exact framing reference. Choose a reference with this view already framed.');
      if(faceLocked && (category!=='pants'||view!=='full'))throw Error('Keep original face is available for DONUTS pants full shots.');
      const e=faceLocked?null:validateEdit(body.garmentEdit);
      if(e && e.referencePath!==reference.publicPath) throw Error('This edit area belongs to another view reference. Review the matching view.');
      const response=await fetch(referenceUrl,{cache:'no-store'});
      if(!response.ok) throw Error('Reference could not be loaded.');
      const ref=await referencePixels(Buffer.from(await response.arrayBuffer()));
      const mask=faceLocked?donutsFaceMask(ref,reference.publicPath):await editMask(e!,ref,framing!=='low');
      const pixels=ref.width*ref.height;
      if(ref.width%16||ref.height%16||Math.max(ref.width,ref.height)>3840||pixels<655360||pixels>8294400)
        throw Error('This reference size is not supported for a native-size garment edit. Choose another reference.');
      const canvas=await sharp(ref.data,{raw:{width:ref.width,height:ref.height,channels:4}}).png().toBuffer();
      const [canvasUrl,maskUrl]=await Promise.all([
        uploadToFal(new Blob([Uint8Array.from(canvas)],{type:'image/png'}),'protected-reference.png'),
        providerMask(mask,ref.width,ref.height).then(b=>uploadToFal(new Blob([Uint8Array.from(b)],{type:'image/png'}),'garment-edit-mask.png'))
      ]);
      prepared={ref,mask,canvasUrl,maskUrl};
      input.prompt=`Edit the original reference photograph. Replace ONLY the ${category === 'pants' || category === 'skirt' ? 'bottoms' : 'garment'} with the garment from the other image. Keep the original pose, arm and hand positions, other clothing, shoes, background and framing. Do not add hands at the waistband or pockets. One person, two arms, two hands. Keep the head unchanged. No sharpening. ${known.color ? 'Garment color: '+known.color+'.' : ''} ${note || ''}`;
    }
    let url: string | undefined;
    let healed: Record<string, unknown> | undefined, healedFrame: Buffer | undefined;
    // One fresh render on GPT or Nano. Simple calls it a second time when the face check fails.
    // Every paid render is counted for the spend meter (lib/spend.ts), the face-check Redo included.
    const generateOnce = async (): Promise<string | undefined> => {
      const out = await generateOnceUncounted();
      if (out) await recordRender({ engine: nanoReference ? "nano" : modelId === "gpt-image-25" ? "gpt25" : "gpt2", style: known.styleCode, view });
      return out;
    };
    const generateOnceUncounted = async (): Promise<string | undefined> => {
      if (nanoReference) return (await runReferenceShot(input)).url;
      const res = await generateModel(new Request(new URL("/api/generate-model", req.url), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId, humanModelId, poseId, view,
          canvasImageUrl: prepared?.canvasUrl || referenceUrl, garmentImageUrls: simpleInput?.garmentImageUrls || garmentImageUrls,
          preserveSecondaryReferences: true, rawPrompt: true, prompt: input.prompt,
          imageSize: simple ? simpleImageSize(simpleRef) : prepared ? {width:prepared.ref.width,height:prepared.ref.height} : GPT_NATIVE_SIZE, maskUrl: prepared?.maskUrl, aspectRatio: "2:3", resolution: simple ? "2K" : "4K", format: "png", numImages: 1 }),
      }));
      const result = await res.json();
      if (!res.ok) throw new Error(result.error || "Image generation failed");
      return result.images?.[0]?.url;
    };
    // Simple GPT renders at medium quality ("2K"); Nano keeps its own 1K path.
    let outputResolution = nanoReference ? "1K" : simple ? "2K" : "4K";
    if (heal) {
      if (!simplePrepared) throw Error('This reference has no face outline, so there is nothing to heal.');
      const render = await fetch(heal.url, { cache: 'no-store' });
      if (!render.ok) throw Error('The render could not be loaded.');
      const bytes = Buffer.from(await render.arrayBuffer()), meta = await sharp(bytes).metadata();
      if (meta.width !== simplePrepared.ref.width || meta.height !== simplePrepared.ref.height) throw Error('This render was made on another reference photo.');
      const px = await frameAtReference(bytes, meta.width, meta.height);
      const candidates = await rawFrameCandidates(referenceUrl, { renderedAt: heal.renderedAt });
      const found = await matchRawFrame(px, simplePrepared.ref, simplePrepared.mask, candidates);
      if (!found.matched || !found.bytes || !found.frame) throw Error(candidates.length
        ? 'Could not find the original frame of this render (already healed, or older than 14 days). Render it again instead.'
        : 'No generation on this reference photo was found in the last 14 days. Render it again instead.');
      url = found.frame.url; healedFrame = found.bytes;
      healed = { requestId: found.frame.requestId, generatedAt: found.frame.endedAt, difference: +found.difference!.toFixed(3), checked: found.checked, from: heal.url };
    } else if (body.engine === "tryon") {
      // This engine has no prompt/framing control; do not silently substitute it
      // for a selected GPT engine or claim an unavailable pants-only crop.
      if (reference.reframed) return json({ ok: false, error: "Try-on needs a reference with this framing. Choose GPT 2.5 for this view." }, 400);
      const out = await runTryOn(buildTryOnInput({ plateUrl: referenceUrl,
        garmentUrl: garmentForView(view, garmentImageUrls), category,
        seed: tryOnSeed(String(known.styleCode || ""), view, note), samples: 1 }));
      url = out.urls[0]; outputResolution = "native";
      await recordRender({ engine: "tryon", style: known.styleCode, view });
    } else {
      url = await generateOnce();
    }
    if (!url) throw new Error("Image model returned no image");
    const protectedInput = simplePrepared || prepared;
    let faceCheck: (FaceCheck & { attempts: number; firstAttempt?: Pick<FaceCheck, 'ok' | 'headMatch' | 'worstEdge' | 'worstAt'> }) | undefined;
    if(protectedInput) {
      const load=async(u:string)=>{const response=await fetch(u);
        if(!response.ok)throw Error('Generated garment could not be loaded.');
        return Buffer.from(await response.arrayBuffer());};
      // Simple renders come back shifted/scaled a little: line the head up before the face goes back.
      const compose=(generated:Buffer)=>compositeGarment(protectedInput.ref,generated,protectedInput.mask,{matchSeam:!simplePrepared,align:Boolean(simplePrepared)});
      let composed=await compose(healedFrame||await load(url));
      if(simplePrepared){
        // Face check (lib/face-check.ts, 2026-11-03): did the real face join the AI frame cleanly?
        // 2026-12-01 (fal bill): a failed check only reports it, so one view costs one render. The view shows
        // "Face needs a look" and Redo renders it again on purpose. A caller that sends retryOnFaceFail:true
        // still gets the old behaviour: render once more and keep the better of the two.
        let check=checkFace(simplePrepared.ref,composed.candidate,simplePrepared.mask,composed.report.alignment);
        const first=check;let attempts=1;
        if(!check.ok&&body.retryOnFaceFail===true&&!heal&&body.engine!=='tryon'&&Date.now()-started<(body.async===true?480_000:150_000)){
          try{
            const again=await generateOnce();
            if(again){
              const next=await compose(await load(again));
              const nextCheck=checkFace(simplePrepared.ref,next.candidate,simplePrepared.mask,next.report.alignment);
              attempts=2;
              if(faceBadness(nextCheck)<faceBadness(check)){url=again;composed=next;check=nextCheck;}
            }
          }catch(err:any){console.warn('[model-shots] face-check retry failed:',String(err?.message||err));}
        }
        faceCheck={...check,attempts,...(attempts>1?{firstAttempt:{ok:first.ok,headMatch:first.headMatch,worstEdge:first.worstEdge,worstAt:first.worstAt}}:{})};
        if(!check.ok)console.warn('[model-shots] face needs a look',JSON.stringify({style:known.styleCode,view,reference:reference.publicPath,...faceCheck}));
      }
      url=await uploadToFal(new Blob([Uint8Array.from(composed.png)],{type:'image/png'}),'garment-only.png');
      // Verify the hosted delivery too. Never expose the unverified generated frame.
      const hosted=await fetch(url,{cache:'no-store'});
      if(!hosted.ok || !Buffer.from(await hosted.arrayBuffer()).equals(composed.png))throw Error('Hosted protected image verification failed.');
      preservation=composed.report;outputResolution=`${protectedInput.ref.width}×${protectedInput.ref.height}`;
    }
    // Existing mode keeps its native-output behavior. Protected mode returns lossless composition.
    return json({ ok: true, view, url, prompt: input.prompt, ...(healed ? { healed } : {}),
      modelId: body.engine === "tryon" ? undefined : modelId,
      engine: body.engine === "tryon" ? "tryon" : nanoReference ? "nano" : modelId === "gpt-image-25" ? "gpt25" : "gpt2",
      faceProtection: simple ? faceProtectionOf(reference.publicPath, reference.autoContour, Boolean(simplePrepared)) : undefined,
      spend: await spendSummary().catch(() => undefined),
      resolution: outputResolution, editMode: simple ? "simple" : faceLocked ? "face-locked" : locked ? "garment-only" : "native", preservation, ...(faceCheck ? { faceCheck } : {}), humanModelId,
      // A recast set reports the pose it shot on and why; the catalogue pose id stays on `reference`.
      poseId: setPose ? setPose.pose.id : poseId, assigned, category, hem, framing,
      ...(setPose ? { poseReason: setPose.reason, pose: { id: setPose.pose.id, view: setPose.pose.view, framing: setPose.pose.framing, stance: setPose.pose.stance, arms: setPose.pose.arms, thumbUrl: setPose.pose.thumbUrl } } : {}),
      reference: { ...reference, url: referenceUrl },
      ...(cropped ? { referenceCrop: { from: uncroppedUrl, box: cropped.box, scale: cropped.scale, width: cropped.ref.width, height: cropped.ref.height } }
        : cropError ? { referenceCrop: { from: uncroppedUrl, error: cropError } } : {}),
      garmentBackInferred: view === "back" && garmentImageUrls.length < 2,
      anchored: Boolean(simpleInput?.anchored), anchorKind: simpleInput?.anchorKind, fitSource: simpleInput?.fitSource, garmentSideUsed: simpleInput ? simpleInput.garmentSideUsed : undefined, garmentBorrowedUsed: simpleInput?.garmentBorrowedUsed, garmentFactsUsed: simpleInput ? simpleInput.garmentFactsUsed : undefined, promptRules: simpleInput?.promptRules, restore: { applied: false }, photoFinish: { method: protectedInput ? "original-face-pixels" : "native", applied: !!protectedInput }, corrections: [] });
  } catch (err: any) {
    return json({ ok: false, view, error: String(err?.message || err) }, 502);
  }
}

/** Saves a thigh-up reference once under its fixed name, so a render, its retries and Heal share one URL. */
async function storeViewCrop(key: string, png: Buffer): Promise<string> {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return uploadToFal(new Blob([Uint8Array.from(png)], { type: 'image/png' }), 'view-crop.png');
  const found = await list({ prefix: key, limit: 1 });
  const hit = found.blobs.find(b => b.pathname === key);
  if (hit) return hit.url;
  return (await put(key, png, { access: 'public', contentType: 'image/png', addRandomSuffix: false, allowOverwrite: true })).url;
}
