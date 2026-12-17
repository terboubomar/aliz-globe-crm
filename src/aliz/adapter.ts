// Connects the original Aliz Globe screens (which call a REST API by path) to
// this project's backend: TanStack server functions for every write and for
// reads that decrypt, and RLS-scoped Supabase selects for plain scoped reads.
// The screens keep their original markup and behaviour; only data access
// changes here. Paths with no backend yet fail with a clear Arabic message.
import { supabase } from "@/integrations/supabase/client";
import type { ExportBook } from "@/lib/report-export";
import { downloadBook, type ExportFormat } from "./export-download";
import { passkeyMessage } from "@/lib/passkey-errors";
import {
  complaintAction,
  createPhoneComplaint,
  getBootstrap,
  getComplaint,
  searchComplaints,
} from "@/functions/complaints.functions";
import { listRefunds, refundAction, requestRefund } from "@/functions/refunds.functions";
import {
  googleConnect,
  googleDisconnect,
  googleLinkLocation,
  googleLocations,
  googleReply,
  googleReviews,
  googleSaveRules,
  googleStatus,
  googleSuggest,
  googleSyncNow,
} from "@/functions/google.functions";
import {
  cancelShift,
  createStaff,
  evidenceLink,
  listQrs,
  listShifts,
  listStaff,
  qrForBranch,
  qrForBrand,
  retireQr,
  runReport,
  saveBranch,
  saveShifts,
  setBranchActive,
  updateBrand,
  updateSetting,
  updateSla,
  telegramAccount,
  telegramLink,
  telegramConfirm,
  telegramDisconnect,
  telegramStatus,
  telegramRegisterWebhook,
  telegramTest,
  telegramSendSchedule,
  getReplyTemplates,
  saveReplyTemplates,
  getTelegramWords,
  saveTelegramWords,
  saveCatalog,
  getRotation,
  saveRotation,
  applyRotation,
  receiptChannelStatus,
  updateStaff,
  uploadEvidence,
} from "@/functions/admin.functions";
import {
  publicAttach,
  publicCreate,
  publicQrInfo,
  trackRate,
  trackStatus,
} from "@/functions/public.functions";
import { prepareImage } from "./prepare-image";
import { aggregateReport, previousReportPeriod, summarize } from "./report-aggregate";
import type { Brand, Branch, Data, Refund, Shift, Ticket, User } from "./types";
import { applyCatalog } from "./catalog-state";
import { SUGGESTION } from "@/lib/catalog";

/** Thrown when the account needs two-factor, has no role yet, or is disabled. */
export class AccessError extends Error {
  constructor(
    public code: "MFA_REQUIRED" | "NO_ACCESS" | "DISABLED",
    message: string,
  ) {
    super(message);
  }
}

const NOT_YET = "هذه الميزة غير مفعلة بعد في هذا الإصدار.";
const logoFiles: Record<string, string> = {
  waqf: "waqf.jpeg",
  kabab: "kabab.png",
  batatisyon: "batatisyon.jpeg",
  mazmuzil: "mazmuzil.webp",
  aliz: "aliz.webp",
};
const logoFile = (logo: string) => logoFiles[logo] ?? (logo.includes(".") ? logo : "neutral.svg");

type Row = Record<string, unknown>;
type BootstrapOk = Extract<Awaited<ReturnType<typeof getBootstrap>>, { status: "OK" }>;

let directory: { brands: Brand[]; branches: Branch[] } = { brands: [], branches: [] };
let qrCache: { id: string; branchId: string | null; brandId: string | null }[] = [];

function toBranch(b: Row): Branch {
  return {
    id: String(b["id"]),
    brandId: String(b["brand_id"]),
    name: String(b["name"]),
    city: String(b["city"] ?? ""),
    region: (b["region"] as string) ?? null,
    district: (b["district"] as string) ?? null,
    address: (b["address"] as string) ?? null,
    mapsUrl: (b["maps_url"] as string) ?? null,
    latitude: (b["latitude"] as number) ?? null,
    longitude: (b["longitude"] as number) ?? null,
    phone: (b["phone"] as string) ?? null,
    code: String(b["code"] ?? ""),
    active: !!b["active"],
    demo: false,
  };
}
function toDirectory(brands: Row[], branches: Row[]) {
  const all = branches.map(toBranch);
  return {
    branches: all,
    brands: brands.map((b) => ({
      id: String(b["id"]),
      name: String(b["name"]),
      nameEn: String(b["name_en"] ?? ""),
      logo: logoFile(String(b["logo"])),
      color: String(b["color"]),
      status: String(b["status"]),
      branches: all.filter((x) => x.brandId === b["id"]),
    })),
  };
}
const brandOf = (id: string) =>
  directory.brands.find((b) => b.id === id) ??
  ({
    id,
    name: id,
    nameEn: "",
    logo: "neutral.svg",
    color: "#6f645e",
    status: "DRAFT",
    branches: [],
  } as Brand);
const branchOf = (id: string | null) =>
  id ? (directory.branches.find((b) => b.id === id) ?? null) : null;

type ListTicket = Awaited<ReturnType<typeof searchComplaints>>["tickets"][number];
type Timer = {
  ticket_id: string;
  milestone: string;
  due_at: string;
  warning_at: string;
  completed_at: string | null;
  breached_at: string | null;
};
const toTimer = (t: Timer) => ({
  id: `${t.ticket_id}:${t.milestone}`,
  milestone: t.milestone,
  dueAt: t.due_at,
  warningAt: t.warning_at,
  completedAt: t.completed_at,
  breachedAt: t.breached_at,
});

function toTicket(t: ListTicket, timers: Timer[] = []): Ticket {
  return {
    ...(t as unknown as Ticket),
    description: t.description ?? "",
    branchBrief: t.branchBrief ?? null,
    customer: t.customer ?? null,
    brand: brandOf(t.brandId),
    branch: branchOf(t.branchId),
    events: [],
    timers: timers.filter((x) => x.ticket_id === t.id).map(toTimer),
    refunds: [],
    tasks: [],
    attachments: [],
    reviews: [],
  };
}

async function allTickets(limit = 500) {
  const out: ListTicket[] = [];
  let offset: number | null = 0,
    total = 0;
  while (offset !== null && out.length < limit) {
    const page: Awaited<ReturnType<typeof searchComplaints>> = await searchComplaints({
      data: { filter: "all", q: "", offset },
    });
    out.push(...page.tickets);
    total = page.total;
    offset = page.nextOffset;
  }
  return { tickets: out, total };
}
async function timersFor(ids: string[]) {
  const rows: Timer[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await supabase
      .from("ticket_timers")
      .select("*")
      .in("ticket_id", ids.slice(i, i + 200));
    rows.push(...((data ?? []) as Timer[]));
  }
  return rows;
}

type LovableRefund = Awaited<ReturnType<typeof listRefunds>>[number];
function toRefund(r: LovableRefund, tickets: Ticket[], files: Row[]): Refund {
  const linked = r.ticketId ? tickets.find((t) => t.id === r.ticketId) : null;
  return {
    ...(r as unknown as Refund),
    brand: brandOf(r.brandId),
    branch: branchOf(r.branchId),
    updatedAt: r.createdAt,
    ticket: r.ticketId ? { id: r.ticketId, number: linked?.number ?? "" } : null,
    attachments: files
      .filter((f) => f["refund_id"] === r.id)
      .map((f) => ({ id: String(f["id"]), status: String(f["status"]) })),
  };
}
const toShift = (s: Row): Shift => ({
  id: String(s["id"]),
  userId: String(s["user_id"]),
  brandId: null,
  version: Number(s["version"]),
  cancelledAt: (s["cancelled_at"] as string) ?? null,
  start: String(s["start_at"]),
  end: String(s["end_at"]),
  breakStart: (s["break_start"] as string) ?? null,
  breakEnd: (s["break_end"] as string) ?? null,
  lead: !!s["lead"],
  dayOff: !!s["day_off"],
});

async function bootstrap(): Promise<Data> {
  const boot = await getBootstrap();
  if (boot.status === "MFA_REQUIRED") throw new AccessError("MFA_REQUIRED", "يلزم التحقق بخطوتين");
  if (boot.status === "DISABLED") throw new AccessError("DISABLED", "الحساب موقوف");
  if (boot.status !== "OK") throw new AccessError("NO_ACCESS", "لا توجد صلاحية مسندة لهذا الحساب");
  const b = boot as BootstrapOk;
  directory = toDirectory(b.brands as Row[], b.branches as Row[]);
  applyCatalog(b.catalog);
  const from = new Date(Date.now() - 14 * 86400000).toISOString(),
    to = new Date(Date.now() + 56 * 86400000).toISOString();
  // Refund-only roles (IT manager) never load complaints.
  const [{ tickets, total }, refunds, shifts] = await Promise.all([
    b.permissions.includes("read")
      ? allTickets()
      : Promise.resolve({ tickets: [] as ListTicket[], total: 0 }),
    b.permissions.includes("read") || b.permissions.includes("refund.view")
      ? listRefunds()
      : Promise.resolve([] as LovableRefund[]),
    listShifts({ data: { from, to } }).catch(() => [] as Row[]),
  ]);
  const timers = await timersFor(tickets.map((t) => t.id));
  const mapped = tickets.map((t) => toTicket(t, timers));
  const { data: refundFiles } = refunds.length
    ? await supabase
        .from("attachments")
        .select("id,refund_id,status")
        .in(
          "refund_id",
          refunds.map((r) => r.id),
        )
    : { data: [] as Row[] };
  return {
    authMode: "password",
    me: { ...(b.me as unknown as User), branchIds: b.me!.branchIds ?? [] },
    demo: false,
    brands: directory.brands,
    users: b.staff as User[],
    tickets: mapped,
    ticketCount: total,
    refunds: refunds.map((r) => toRefund(r, mapped, (refundFiles ?? []) as Row[])),
    tasks: [],
    shifts: (shifts as Row[]).map(toShift),
    leave: [],
    permissions: b.permissions,
    catalog: b.catalog,
    integrations: { whatsapp: b.flags.whatsapp, email: b.flags.email, google: b.flags.google },
    policy: {
      sla: b.flags.slaVersion,
      slaApproved: b.flags.slaApproved,
      slaPolicy: b.flags.slaPolicy,
      finance: b.flags.financeApproved,
      publicIntake: b.flags.publicIntake,
      autoAssign: b.flags.autoAssign,
      requireMfa: b.flags.requireMfa,
    },
  };
}

async function ticketDetail(id: string): Promise<Ticket> {
  const d = await getComplaint({ data: { id } });
  if (!d) throw new Error("الشكوى غير متاحة ضمن صلاحيات حسابك.");
  const t = toTicket(d.ticket as ListTicket);
  return {
    ...t,
    events: d.events.map((e) => ({ ...e, note: e.note ?? null })),
    timers: (d.timers as Timer[]).map(toTimer),
    refunds: d.refunds as unknown as Refund[],
    attachments: d.attachments.map((f) => ({ id: f.id, status: f.status })),
  };
}

const ticketActions: Record<string, string> = { acknowledge: "start", confirm: "contact" };
async function ticketAction(id: string, action: string, body: Row) {
  const mapped = ticketActions[action] ?? action;
  return complaintAction({
    data: {
      id,
      action: mapped as never,
      input: {
        version: Number(body["version"]),
        note: body["note"] ?? (mapped === "contact" ? "تم التواصل مع العميل" : ""),
        resolutionOwner: body["resolutionOwner"] || undefined,
        outcome: body["outcome"] || undefined,
        branchBrief: body["branchBrief"] || undefined,
      },
    },
  });
}

const toBase64 = async (file: Blob) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
async function upload(
  owner: { ticketId?: string; refundId?: string },
  body: BodyInit | null | undefined,
) {
  const files = body instanceof FormData ? (body.getAll("files") as File[]) : [];
  if (!files.length) throw new Error("اختر صورة واحدة على الأقل");
  for (const f of files) {
    const prepared = await prepareImage(f);
    await uploadEvidence({
      data: { ...owner, mime: prepared.type || f.type, base64: await toBase64(prepared) },
    });
  }
  return { ok: true };
}

/** Photos from the QR form, authorized by the new complaint's tracking link. */
async function publicUpload(token: string, body: BodyInit | null | undefined) {
  const files = body instanceof FormData ? (body.getAll("files") as File[]) : [];
  if (!files.length) throw new Error("اختر صورة واحدة على الأقل");
  if (!token) throw new Error("انتهت جلسة إرفاق الصور");
  for (const f of files)
    await publicAttach({ data: { token, base64: await toBase64(await prepareImage(f)) } });
  return { ok: true };
}

const num = (v: unknown) => (v === "" || v === undefined || v === null ? undefined : Number(v));
const branchFields = (b: Row) => ({
  brandId: String(b["brandId"]),
  name: String(b["name"] ?? ""),
  code: String(b["code"] ?? ""),
  city: String(b["city"] ?? ""),
  region: ((b["region"] as string) || null) as never,
  district: (b["district"] as string) || null,
  address: (b["address"] as string) || null,
  mapsUrl: (b["mapsUrl"] as string) || null,
  latitude: num(b["latitude"]) ?? null,
  longitude: num(b["longitude"]) ?? null,
  phone: (b["phone"] as string) || null,
});
const staffFields = (b: Row) => ({
  name: String(b["name"] ?? ""),
  role: b["role"] as never,
  financeDuty: ((b["financeDuty"] as string) || "NONE") as never,
  brandIds: (b["brandIds"] as string[]) ?? [],
  branchIds: (b["branchIds"] as string[]) ?? [],
});
const shiftEntry = (b: Row) => ({
  userId: String(b["userId"]),
  start: new Date(String(b["start"])).toISOString(),
  end: new Date(String(b["end"])).toISOString(),
  breakStart: b["breakStart"] ? new Date(String(b["breakStart"])).toISOString() : null,
  breakEnd: b["breakEnd"] ? new Date(String(b["breakEnd"])).toISOString() : null,
  lead: !!b["lead"],
  dayOff: !!b["dayOff"],
});

/** The score embedded with a complaint row (an object, or a one-item list). */
const ratingOf = (v: unknown) => {
  const r = (Array.isArray(v) ? v[0] : v) as { score?: number } | null | undefined;
  return typeof r?.score === "number" ? r.score : null;
};
async function report(params: URLSearchParams) {
  const q = Object.fromEntries([...params].filter(([, v]) => v)) as Record<string, string>;
  // Complaints only by default; customer suggestions are reported apart.
  const kind = q["kind"] === "suggestion" || q["kind"] === "all" ? q["kind"] : "complaint";
  const rowsFor = async (from: string, to: string, only = kind) => {
    const start = new Date(from + "T00:00:00+03:00").toISOString(),
      end = new Date(Date.parse(to + "T00:00:00+03:00") + 86400000).toISOString();
    const out: Row[] = [];
    for (let off = 0; ; off += 1000) {
      let qb = supabase
        .from("tickets")
        .select(
          "brand_id,branch_id,state,source,category,priority,escalated,resolution_owner,received_at,closed_at,complaint_ratings(score)",
        )
        .gte("received_at", start)
        .lt("received_at", end);
      if (q["brandId"]) qb = qb.eq("brand_id", q["brandId"]);
      if (q["branchId"]) qb = qb.eq("branch_id", q["branchId"]);
      if (q["source"]) qb = qb.eq("source", q["source"] as never);
      if (q["priority"]) qb = qb.eq("priority", q["priority"] as never);
      if (only === "complaint") qb = qb.neq("category", SUGGESTION.id);
      if (only === "suggestion") qb = qb.eq("category", SUGGESTION.id);
      const { data, error } = await qb.order("received_at").range(off, off + 999);
      if (error) throw new Error("تعذر تحميل التقرير");
      out.push(...((data ?? []) as Row[]));
      if (!data || data.length < 1000) break;
    }
    return out.map((r) => {
      const brand = brandOf(String(r["brand_id"])),
        branch = branchOf(r["branch_id"] as string | null);
      return {
        brandId: String(r["brand_id"]),
        branchId: (r["branch_id"] as string) ?? null,
        state: String(r["state"]),
        source: String(r["source"]),
        category: String(r["category"]),
        priority: String(r["priority"]),
        escalated: !!r["escalated"],
        resolutionOwner: (r["resolution_owner"] as string) ?? null,
        receivedAt: new Date(String(r["received_at"])),
        closedAt: r["closed_at"] ? new Date(String(r["closed_at"])) : null,
        rating: ratingOf(r["complaint_ratings"]),
        brand: { name: brand.name, logo: brand.logo, color: brand.color },
        branch: branch ? { name: branch.name } : null,
      };
    });
  };
  const input = { from: q["from"] ?? "", to: q["to"] ?? "" };
  if (!input.from || !input.to) throw new Error("اختر فترة التقرير");
  const previous = previousReportPeriod(input),
    now = new Date();
  const [rows, previousRows, staff, suggestions] = await Promise.all([
    rowsFor(input.from, input.to),
    rowsFor(previous.from, previous.to),
    getBootstrap().then((b) => (b.status === "OK" ? (b as BootstrapOk).staff : [])),
    // How many suggestions came in over the same period, shown beside the complaint figures.
    kind === "complaint" ? rowsFor(input.from, input.to, "suggestion").then((r) => r.length) : 0,
  ]);
  const result = aggregateReport(rows, input.from, input.to, now);
  return {
    ...result,
    team: result.team.map((t) => ({
      ...t,
      name:
        t.id === "UNASSIGNED"
          ? "غير مسند"
          : (staff.find((u) => u.id === t.id)?.name ?? "موظف سابق"),
    })),
    previous: {
      from: previous.from,
      to: previous.to,
      summary: summarize(previousRows),
      trend: aggregateReport(previousRows, previous.from, previous.to, now).trend,
    },
    filters: q,
    kind,
    suggestions,
    generatedAt: now.toISOString(),
  };
}

/** Excel or CSV download for the reports page (no customer data; audited by the server). */
export async function downloadReport(query: string, format: ExportFormat) {
  const q = Object.fromEntries(new URLSearchParams(query)) as Record<string, string>;
  const out = await runReport({
    data: {
      from: q["from"],
      to: q["to"],
      brandId: q["brandId"] || undefined,
      branchId: q["branchId"] || undefined,
      source: (q["source"] || undefined) as never,
      priority: (q["priority"] || undefined) as never,
      kind: (q["kind"] || undefined) as never,
      exportBook: true,
    },
  });
  const book = (out as { book?: ExportBook }).book;
  if (!book) throw new Error("تعذر إعداد ملف التقرير");
  downloadBook(book, format);
}

/** The customer's 1-5 score from the tracking page. */
export async function rateComplaint(token: string, score: number, comment: string) {
  return trackRate({ data: { token, score, comment } });
}

/** Short-lived signed link for a scanned photo; null while the scan is pending. */
export async function evidenceUrl(id: string) {
  const { url } = await evidenceLink({ data: { id } });
  return url;
}

async function route(
  method: string,
  path: string,
  body: Row,
  extra?: RequestInit,
): Promise<unknown> {
  const [p = "", query = ""] = path.split("?");
  const s = p.split("/");
  const at = (i: number) => s[i] ?? "";
  const params = new URLSearchParams(query);
  const is = (...parts: string[]) =>
    parts.length === s.length && parts.every((x, i) => x === "*" || x === s[i]);

  // Session
  if (is("auth", "options")) return { mode: "password", available: true };
  if (is("login")) {
    const { error } = await supabase.auth.signInWithPassword({
      email: String(body["email"]),
      password: String(body["password"]),
    });
    if (error) throw new Error("بيانات الدخول غير صحيحة");
    return { ok: true };
  }
  if (is("login", "passkey")) {
    const { error } = await supabase.auth.signInWithPasskey();
    if (error) throw new Error(passkeyMessage(error, "signin"));
    return { ok: true };
  }
  if (is("logout")) {
    await supabase.auth.signOut();
    return { ok: true };
  }
  if (is("bootstrap")) {
    const { data } = await supabase.auth.getSession();
    if (!data.session) throw new Error("يرجى تسجيل الدخول");
    return bootstrap();
  }

  // Complaints
  if (is("tickets", "search")) {
    const filter = params.get("filter") || "all";
    const allowed = ["all", "open", "working", "contact", "waiting", "escalated", "closed", "mine"];
    const r = await searchComplaints({
      data: {
        q: params.get("q") ?? "",
        brandId: params.get("brandId") || undefined,
        filter: (allowed.includes(filter) ? filter : "all") as never,
        offset: Number(params.get("offset") ?? 0),
      },
    });
    const timers = await timersFor(r.tickets.map((t) => t.id));
    return { ...r, tickets: r.tickets.map((t) => toTicket(t, timers)) };
  }
  if (is("tickets", "phone")) {
    const key = String(
      (extra?.headers as Record<string, string>)?.["Idempotency-Key"] ?? crypto.randomUUID(),
    );
    const input = {
      ...body,
      priority: body["priority"] || "P3",
      whatsappConsent: !!body["whatsappConsent"],
      emailConsent: !!body["emailConsent"],
    };
    return createPhoneComplaint({ data: { key, input } });
  }
  if (is("tickets", "*", "actions", "*")) return ticketAction(at(1), at(3), body);
  if (is("tickets", "*", "attachments")) return upload({ ticketId: at(1) }, extra?.body);
  if (is("tickets", "*") && method === "GET") return ticketDetail(at(1));
  if (is("customers", "search")) {
    const r = await searchComplaints({
      data: { q: String(body["phone"] ?? ""), filter: "all", offset: 0 },
    });
    return (r?.tickets ?? []).map((t) => ({ ...toTicket(t), number: t.number }));
  }

  // Refunds
  if (is("refunds") && method === "POST")
    return requestRefund({
      data: {
        brandId: String(body["brandId"] ?? ""),
        branchId: String(body["branchId"] ?? ""),
        externalOrder: String(body["externalOrder"] ?? ""),
        platform: String(body["platform"] ?? "") as never,
        reason: String(body["reason"] ?? ""),
        amountMinor: num(body["amountMinor"]) as number,
        destination: body["destination"] as never,
      },
    });
  if (is("refunds", "*", "evidence", "images")) return upload({ refundId: at(1) }, extra?.body);
  if (is("refunds", "*", "*"))
    return refundAction({
      data: {
        id: at(1),
        action: at(2) as never,
        version: Number(body["version"]),
        note: String(body["note"] ?? ""),
        reference: (body["reference"] as string) || undefined,
        proofId: (body["proofId"] as string) || undefined,
        reason: (body["reason"] as string) || undefined,
        amountMinor: num(body["amountMinor"]),
      },
    });

  // Directory and QR
  if (is("brands", "*", "status"))
    return updateBrand({ data: { id: at(1), status: body["status"] as never } });
  if (is("brands", "*") && method === "POST")
    return updateBrand({ data: { id: at(1), name: String(body["name"] ?? "") || undefined } });
  if (is("branches") && method === "POST")
    return saveBranch({ data: { fields: branchFields(body) } });
  if (is("branches", "*", "status"))
    return setBranchActive({ data: { id: at(1), active: !!body["active"] } });
  if (is("branches", "*") && method === "POST")
    return saveBranch({ data: { id: at(1), fields: branchFields(body) } });
  if (is("qrs") && method === "GET") {
    const list = await listQrs();
    qrCache = list.map((q) => ({ id: q.id, branchId: q.branchId, brandId: q.brandId }));
    return list.map((q) => ({
      ...q,
      placement: "استلام الطلبات",
      active: true,
      revokedAt: null,
      reusable: true,
    }));
  }
  // A QR belongs to a brand (one per brand) or, for older codes, to a branch.
  const qrLink = (q: { branchId: string | null; brandId: string | null }) =>
    q.brandId
      ? qrForBrand({ data: { brandId: q.brandId, origin: window.location.origin } })
      : qrForBranch({ data: { branchId: q.branchId!, origin: window.location.origin } });
  if (is("qrs") && method === "POST")
    return qrLink({
      brandId: (body["brandId"] as string) || null,
      branchId: (body["branchId"] as string) || null,
    });
  if (is("qrs", "*", "link")) {
    const q = qrCache.find((x) => x.id === at(1));
    if (!q) throw new Error("حدّث القائمة ثم أعد المحاولة");
    return qrLink(q);
  }
  if (is("qrs", "*", "*")) {
    const q = qrCache.find((x) => x.id === at(1));
    await retireQr({ data: { id: at(1), rotate: at(2) === "rotate" } });
    if (at(2) === "rotate" && q) return qrLink(q);
    return { ok: true };
  }

  // Staff
  if (is("users") && method === "GET") {
    const rows = (await listStaff()) ?? [];
    const { assignableRoles, financeDuties, permissionsForRole } = await import("@/lib/domain");
    return {
      users: rows.map((u) => ({
        id: u.user_id,
        name: u.name,
        email: u.email,
        role: u.role,
        financeDuty: u.finance_duty,
        brandIds: u.brand_ids ?? [],
        branchIds: u.branch_ids ?? [],
        enabled: u.enabled,
        active: u.enabled,
        version: 1,
        loginType: "password" as const,
        subject: null,
        createdAt: u.created_at,
        primary: !!(u as { primary?: boolean }).primary,
      })),
      roles: assignableRoles.map((id) => ({ id, permissions: permissionsForRole(id) })),
      financeDuties: financeDuties.map((id) => ({
        id,
        permissions: permissionsForRole("AGENT", id),
      })),
      passwordLogin: true,
    };
  }
  if (is("users") && method === "POST")
    return createStaff({
      data: {
        ...staffFields(body),
        email: String(body["email"]),
        password: String(body["password"]),
        enabled: body["enabled"] !== false,
      },
    });
  if (is("users", "*", "status")) {
    const u = (await listStaff()).find((x) => x.user_id === at(1));
    if (!u) throw new Error("المستخدم غير موجود");
    return updateStaff({
      data: {
        userId: at(1),
        name: u.name,
        role: u.role as never,
        financeDuty: u.finance_duty as never,
        brandIds: u.brand_ids,
        branchIds: u.branch_ids,
        enabled: !!body["active"],
      },
    });
  }
  if (is("users", "*") && method === "POST")
    return updateStaff({
      data: {
        ...staffFields(body),
        userId: at(1),
        enabled: (body["enabled"] ?? body["active"]) !== false,
        ...(body["password"] ? { password: String(body["password"]) } : {}),
      },
    });

  // Schedule
  if (is("shifts")) return saveShifts({ data: { entries: [shiftEntry(body)] } });
  if (is("schedule", "rotation") && method === "GET")
    return getRotation({ data: params.get("sunday") ? { sunday: params.get("sunday")! } : {} });
  if (is("schedule", "rotation")) return saveRotation({ data: body as never });
  if (is("schedule", "telegram"))
    return telegramSendSchedule({ data: { sunday: String(body["sunday"] ?? "") } });
  if (is("schedule", "rotation", "apply"))
    return applyRotation({
      data: { sunday: String(body["sunday"] ?? ""), replace: body["replace"] === true },
    });
  if (is("shifts", "bulk"))
    return saveShifts({
      data: { entries: ((body["entries"] ?? body["shifts"]) as Row[]).map(shiftEntry) },
    });
  if (is("shifts", "*", "cancel"))
    return cancelShift({ data: { id: at(1), version: Number(body["version"]) } });
  if (is("shifts", "*", "update")) {
    await cancelShift({ data: { id: at(1), version: Number(body["version"]) } });
    return saveShifts({ data: { entries: [shiftEntry(body)] } });
  }

  // Settings (super admin; the server authorizes and audits)
  if (is("settings", "receipts", "*")) {
    const key = at(2) === "email" ? "email_receipts_enabled" : "whatsapp_enabled";
    return updateSetting({ data: { key, value: !!body["enabled"] } });
  }
  if (is("settings", "sla")) return updateSla({ data: body as never });
  if (is("settings", "require-mfa"))
    return updateSetting({ data: { key: "require_mfa", value: !!body["enabled"] } });
  if (is("settings", "auto-assign"))
    return updateSetting({ data: { key: "auto_assign_enabled", value: !!body["enabled"] } });
  if (is("settings", "public-intake"))
    return updateSetting({ data: { key: "public_intake_enabled", value: !!body["enabled"] } });

  // Reports
  if (is("reports")) return report(params);

  // Public QR form and tracking (no staff session)
  if (is("public", "q", "*") && method === "GET") {
    const info = await publicQrInfo({ data: { code: at(2) } });
    if (!info.ok) throw new Error(info.message);
    return {
      brand: info.brandName,
      branch: info.branchName,
      logo: logoFile(info.logo),
      demo: false,
      whatsappAvailable: info.whatsappAvailable,
      emailAvailable: info.emailAvailable,
      categories: info.categories,
      platforms: info.platforms,
      // Brand QR codes: the customer picks region, city and branch.
      branches: info.branches,
    };
  }
  if (is("public", "q", "*")) {
    const key = String(
      (extra?.headers as Record<string, string>)?.["Idempotency-Key"] ?? crypto.randomUUID(),
    );
    const res = await publicCreate({
      data: {
        code: at(2),
        key,
        input: {
          description: String(body["description"] ?? ""),
          category: String(body["category"] ?? "OTHER"),
          name: (body["name"] as string) || undefined,
          phone: (body["phone"] as string) || undefined,
          externalOrder: (body["externalOrder"] as string) || undefined,
          platform: (body["platform"] as string) || undefined,
          otherDetail: (body["otherDetail"] as string) || undefined,
          consent: body["consent"] === true ? true : (undefined as never),
          email: (body["email"] as string) || undefined,
          whatsappConsent: body["whatsappConsent"] === true,
          emailConsent: body["emailConsent"] === true,
          branchId: (body["branchId"] as string) || undefined,
        },
      },
    });
    return {
      id: "",
      number: res.number,
      trackingToken: res.trackingToken ?? "",
      confirmationStatus: res.confirmationStatus,
      emailStatus: res.emailStatus,
    };
  }
  if (is("public", "attachments", "*"))
    return publicUpload(
      String((extra?.headers as Record<string, string> | undefined)?.["x-case-token"] ?? ""),
      extra?.body,
    );
  if (is("public", "status", "*")) {
    const r = await trackStatus({ data: { token: at(2) } });
    if (!r.ok) throw new Error(r.message);
    return {
      number: r.number,
      state: r.state,
      createdAt: r.receivedAt,
      logo: r.logo ? logoFile(r.logo) : "",
      startedAt: r.startedAt,
      solvedAt: r.solvedAt,
      closedAt: r.closedAt,
      rating: r.rating,
      canRate: r.canRate,
      receipt: {
        number: r.number,
        brand: r.brand,
        branch: r.branch,
        receivedAt: r.receivedAt,
        category: r.category,
        description: "",
        customerName: "",
        externalOrder: "",
        platform: "",
        source: "QR",
        trackingPath: "",
      },
    };
  }

  if (is("integrations", "telegram", "account")) return telegramAccount();
  if (is("integrations", "telegram", "link")) return telegramLink();
  if (is("integrations", "telegram", "confirm"))
    return telegramConfirm({ data: { fingerprint: String(body["fingerprint"] ?? "") } });
  if (is("integrations", "telegram", "disconnect")) return telegramDisconnect();
  if (is("integrations", "telegram", "webhook")) return telegramRegisterWebhook();
  if (is("integrations", "telegram", "test")) return telegramTest();
  if (is("settings", "lists")) {
    const saved = await saveCatalog({ data: body as never });
    applyCatalog(saved);
    return saved;
  }
  if (is("templates", "replies") && method === "GET") return getReplyTemplates();
  if (is("templates", "replies"))
    return saveReplyTemplates({ data: { templates: (body["templates"] ?? []) as never } });
  if (is("templates", "telegram") && method === "GET") return getTelegramWords();
  if (is("templates", "telegram"))
    return saveTelegramWords({ data: { words: (body["words"] ?? {}) as never } });
  if (is("settings", "telegram"))
    return updateSetting({ data: { key: "telegram_enabled", value: !!body["enabled"] } });
  if (is("integrations", "whatsapp") || is("integrations", "email"))
    return receiptChannelStatus({ data: { channel: at(1) as "whatsapp" | "email" } });
  if (is("integrations", "telegram")) return telegramStatus();

  // Google Business Profile reviews
  if (is("integrations", "google")) return googleStatus();
  if (is("integrations", "google", "connect")) return googleConnect();
  if (is("integrations", "google", "disconnect")) return googleDisconnect();
  if (is("integrations", "google", "locations")) return googleLocations();
  if (is("integrations", "google", "link"))
    return googleLinkLocation({
      data: {
        branchId: String(body["branchId"] ?? ""),
        location: (body["location"] as string) || null,
      },
    });
  if (is("integrations", "google", "sync")) return googleSyncNow();
  if (is("settings", "google")) return googleSaveRules({ data: body as never });
  if (is("reviews") && method === "GET")
    return googleReviews({
      data: {
        filter: (params.get("filter") || "unanswered") as "pending" | "unanswered" | "all",
        ...(params.get("brandId") ? { brandId: params.get("brandId")! } : {}),
        limit: 100,
      },
    });
  if (is("reviews", "reply"))
    return googleReply({
      data: { id: String(body["id"] ?? ""), text: String(body["text"] ?? "") },
    });
  if (is("reviews", "suggest")) return googleSuggest({ data: { id: String(body["id"] ?? "") } });
  throw new Error(NOT_YET);
}

/** Same signature as the original fetch-based helper. */
export async function api<T = Record<string, unknown>>(
  path: string,
  body?: unknown,
  extra?: RequestInit,
): Promise<T> {
  const method = body !== undefined ? "POST" : (extra?.method ?? "GET");
  try {
    return (await route(method, path, (body ?? {}) as Row, extra)) as T;
  } catch (e) {
    if (e instanceof AccessError) throw e;
    throw new Error(readable(e));
  }
}

function readable(e: unknown) {
  if (!(e instanceof Error)) return "تعذر الاتصال بالخادم";
  try {
    const parsed = JSON.parse(e.message);
    if (Array.isArray(parsed) && parsed[0]?.message) return String(parsed[0].message);
  } catch {
    /* plain message */
  }
  return e.message || "تعذر الاتصال بالخادم";
}
