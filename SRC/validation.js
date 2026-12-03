import { z } from "zod";
import { ALLOWED_POSITIONS, ALLOWED_ROLES } from "./authMiddleware.js";

const TRUSTED_UPLOAD_HOSTS = new Set(["res.cloudinary.com"]);
const DEFAULT_ALLOWED_CLOUDINARY_CLOUDS = ["dtc2xaeaf", "rctcet"];
const ALLOWED_RESOURCE_TYPES = new Set(["image", "raw"]);
const DANGEROUS_EXTENSIONS = [".svg", ".html", ".htm", ".js", ".mjs", ".exe", ".bat", ".sh"];
const ALLOWED_EXTENSIONS = [".jpg", ".jpeg", ".png", ".webp", ".pdf"];

function getAllowedCloudinaryClouds(overrideClouds) {
  if (Array.isArray(overrideClouds) && overrideClouds.length > 0) {
    return overrideClouds.map((c) => String(c).trim().toLowerCase()).filter(Boolean);
  }
  const configured = String(process.env.CLOUDINARY_CLOUD_NAMES || "").trim();
  if (configured) {
    return configured
      .split(",")
      .map((c) => c.trim().toLowerCase())
      .filter(Boolean);
  }
  return DEFAULT_ALLOWED_CLOUDINARY_CLOUDS;
}

/**
 * Validates Cloudinary receipt / attachment HTTPS URLs against approved cloud ownership,
 * direct upload resource paths, SSRF/proxy vectors (/fetch/), query injection, and unsafe extensions.
 * Note: Content magic-byte inspection of external third-party unsigned uploads requires signed/proxied uploads.
 */
export function validateUploadedFileUrl(rawUrl, { allowEmpty = true, allowedClouds } = {}) {
  if (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === "") {
    return allowEmpty ? { ok: true, value: "" } : { ok: false, error: "A valid uploaded file URL is required." };
  }

  const trimmed = String(rawUrl).trim();
  if (trimmed.length > 1000) {
    return { ok: false, error: "File URL exceeds maximum length." };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid file URL format." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "File URL must use HTTPS." };
  }

  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Uploaded file URL must not contain query parameters or fragments." };
  }

  const host = parsed.hostname.toLowerCase();
  if (!TRUSTED_UPLOAD_HOSTS.has(host)) {
    return { ok: false, error: "File URL must originate from approved Cloudinary storage." };
  }

  const lowerPath = parsed.pathname.toLowerCase();
  if (lowerPath.includes("..") || lowerPath.includes("%2e") || lowerPath.includes("\\")) {
    return { ok: false, error: "Invalid file path." };
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 4) {
    return { ok: false, error: "Invalid Cloudinary asset path structure." };
  }

  const [cloudName, resourceType, deliveryType] = segments.map((s) => s.toLowerCase());
  const approvedClouds = getAllowedCloudinaryClouds(allowedClouds);
  if (!approvedClouds.includes(cloudName)) {
    return { ok: false, error: "File URL does not belong to an approved RCTCET Cloudinary cloud." };
  }

  if (!ALLOWED_RESOURCE_TYPES.has(resourceType) || deliveryType !== "upload") {
    return { ok: false, error: "Only direct Cloudinary image or raw upload URLs are allowed." };
  }

  if (DANGEROUS_EXTENSIONS.some((ext) => lowerPath.endsWith(ext))) {
    return { ok: false, error: "Disallowed file type." };
  }

  // If URL carries an explicit file extension, ensure it is image or PDF
  const lastSegment = segments[segments.length - 1].toLowerCase();
  if (lastSegment.includes(".")) {
    if (!ALLOWED_EXTENSIONS.some((ext) => lastSegment.endsWith(ext))) {
      return { ok: false, error: "Only JPG, PNG, WEBP, or PDF attachments are allowed." };
    }
  }

  return { ok: true, value: trimmed };
}

export function parseWithZod(schema, payload) {
  const result = schema.safeParse(payload);
  if (!result.success) {
    const firstIssue = result.error.issues?.[0];
    const loc = firstIssue?.path?.length ? `${firstIssue.path.join(".")}: ` : "";
    const err = new Error(`Validation failed: ${loc}${firstIssue?.message || "Invalid input"}`);
    err.statusCode = 400;
    throw err;
  }
  return result.data;
}

const nonEmptyTrimmed = (max = 200) =>
  z.string().trim().min(1, "Field is required").max(max);

const optionalTrimmed = (max = 500) =>
  z.string().trim().max(max).optional().default("");

const emailOrEmpty = z
  .string()
  .trim()
  .max(160)
  .refine((v) => v === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Invalid email format")
  .optional()
  .default("");

const requiredEmail = z
  .string()
  .trim()
  .min(3)
  .max(160)
  .refine((v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), "Valid email address is required");

const gsuiteIdOrNa = z
  .string()
  .trim()
  .max(160)
  .refine(
    (v) => v === "" || /^n\/?a$/i.test(v) || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
    "Invalid GSuite ID or email format"
  )
  .optional()
  .default("");

const phoneString = z
  .string()
  .trim()
  .max(30)
  .refine((v) => v === "" || /^[+\d\s()-]{7,20}$/.test(v), "Invalid phone number format")
  .optional()
  .default("");

const numericOrStringNumber = (min = 0, max = 10_000_000) =>
  z.coerce
    .number()
    .refine((n) => Number.isFinite(n) && n >= min && n <= max, `Value must be between ${min} and ${max}`);

const receiptUrlSchema = (allowEmpty = true) =>
  z
    .string()
    .trim()
    .max(1000)
    .optional()
    .default("")
    .superRefine((val, ctx) => {
      const check = validateUploadedFileUrl(val, { allowEmpty });
      if (!check.ok) {
        ctx.addIssue({ code: "custom", message: check.error });
      }
    });

/* ---------------------- Admin / Core Route Schemas ---------------------- */

export const AssignPositionSchema = z.strictObject({
  targetUid: nonEmptyTrimmed(128),
  newPosition: z.enum(ALLOWED_POSITIONS),
  roles: z.array(z.enum(ALLOWED_ROLES)).max(10).optional(),
});

export const SaaFineCreateSchema = z.strictObject({
  id: z.union([nonEmptyTrimmed(64), z.number().int().positive()]).optional(),
  name: nonEmptyTrimmed(120),
  date: z.string().trim().max(40).optional(),
  baseAmount: numericOrStringNumber(0, 100_000),
  surcharge: numericOrStringNumber(0, 100_000).optional().default(25),
  paymentDeadline: nonEmptyTrimmed(40),
  reason: nonEmptyTrimmed(500),
  mail: emailOrEmpty,
  status: z.enum(["UNPAID", "PAID"]).optional().default("UNPAID"),
});

export const SaaFineUpdateSchema = z
  .strictObject({
    name: nonEmptyTrimmed(120).optional(),
    date: z.string().trim().max(40).optional(),
    baseAmount: numericOrStringNumber(0, 100_000).optional(),
    surcharge: numericOrStringNumber(0, 100_000).optional(),
    paymentDeadline: nonEmptyTrimmed(40).optional(),
    reason: nonEmptyTrimmed(500).optional(),
    mail: emailOrEmpty.optional(),
    status: z.enum(["UNPAID", "PAID"]).optional(),
    totalPaid: numericOrStringNumber(0, 500_000).optional(),
  })
  .refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one updatable field is required.",
  });

export const SaaFinePaySchema = z.strictObject({
  totalPaid: numericOrStringNumber(0, 500_000).optional(),
  mail: emailOrEmpty.optional(),
  name: z.string().trim().max(120).optional(),
  reason: z.string().trim().max(500).optional(),
});

export const FinanceEntrySchema = z.strictObject({
  title: nonEmptyTrimmed(160),
  type: z.enum(["INCOME", "EXPENSE"]).optional().default("EXPENSE"),
  amount: numericOrStringNumber(0.01, 10_000_000),
  avenue: optionalTrimmed(100).default("GENERAL"),
  description: optionalTrimmed(1000),
});

export const ContactUsSchema = z.strictObject({
  id: z.union([nonEmptyTrimmed(64), z.number().int().positive()]).optional(),
  firstname: nonEmptyTrimmed(80),
  lastname: optionalTrimmed(80),
  mail: requiredEmail,
  phno: phoneString,
  message: nonEmptyTrimmed(2000),
});

export const FeedBackSchema = z.strictObject({
  name: nonEmptyTrimmed(120),
  mail: emailOrEmpty,
  event: nonEmptyTrimmed(200),
  feedback: nonEmptyTrimmed(2000),
  clubname: nonEmptyTrimmed(160),
});

const EventFormFieldSchema = z.strictObject({
  id: z.union([z.string().trim().max(80), z.number()]).optional(),
  label: nonEmptyTrimmed(200),
  type: z.enum(["text", "textarea", "number", "radio", "dropdown", "checkbox", "file", "section"]),
  required: z.boolean().optional().default(false),
  options: z.array(z.string().trim().max(200)).max(100).optional().default([]),
  nextSection: z.string().trim().max(100).optional().default(""),
  conditionalRouting: z.record(z.string(), z.string().max(100)).optional().default({}),
});

const priceValueSchema = z.union([
  z.string().trim().max(40),
  z.number().nonnegative().max(1_000_000),
]);

const EventBaseFields = {
  eventId: z.string().trim().max(64).refine((v) => !v.includes("/"), "Invalid eventId").optional(),
  eventName: nonEmptyTrimmed(200),
  date: nonEmptyTrimmed(40),
  startTime: z.string().trim().max(40).optional().default(""),
  endTime: z.string().trim().max(40).optional().default(""),
  hours: z.union([z.string().trim().max(20), z.number().nonnegative().max(1000)]).optional().default(""),
  avenue: z.string().trim().max(120).optional().default(""),
  externalAllowed: z.boolean().optional().default(false),
  memberPrice: priceValueSchema.optional().default("Free"),
  nonMemberPrice: priceValueSchema.optional().default("Free"),
  otherCollegePrice: priceValueSchema.optional().default(""),
  registrationLimit: z.union([z.string().trim().max(20), z.number().int().nonnegative().max(100_000), z.null()]).optional().default(""),
  registrationDeadline: z.string().trim().max(60).optional().default(""),
  upiId: z.string().trim().max(120).optional().default(""),
  eventImage: receiptUrlSchema(true),
  eventDescription: z.string().trim().max(10_000).optional().default(""),
  submitMessage: z.string().trim().max(2000).optional().default(""),
  isTeamEvent: z.boolean().optional().default(false),
  minTeamSize: z.coerce.number().int().min(1).max(50).optional().default(1),
  maxTeamSize: z.coerce.number().int().min(1).max(50).optional().default(1),
  bulkTeamPrice: priceValueSchema.optional().default(""),
  enableMembershipUpgrade: z.boolean().optional().default(false),
  membershipUpgradePrice: priceValueSchema.optional().default(""),
  isActive: z.boolean().optional().default(true),
  formFields: z.array(EventFormFieldSchema).max(100).optional().default([]),
  customFields: z.array(EventFormFieldSchema).max(100).optional(),
};

export const EventCreateSchema = z
  .strictObject(EventBaseFields)
  .refine((d) => d.maxTeamSize >= d.minTeamSize, {
    message: "maxTeamSize must be greater than or equal to minTeamSize.",
  });

export const EventUpdateSchema = z
  .strictObject(
    Object.fromEntries(
      Object.entries(EventBaseFields).map(([k, schema]) => [k, schema.optional()])
    )
  )
  .refine((obj) => Object.keys(obj).length > 0, {
    message: "At least one event field must be provided.",
  });

export const MemberRegistrationSchema = z.strictObject({
  email: emailOrEmpty,
  personalEmail: emailOrEmpty,
  gsuiteId: gsuiteIdOrNa,
  firstName: nonEmptyTrimmed(80),
  middleName: optionalTrimmed(80),
  lastName: optionalTrimmed(80),
  dob: optionalTrimmed(40),
  gender: optionalTrimmed(40),
  bloodGroup: optionalTrimmed(20),
  phone: phoneString.refine((v) => v.length >= 7, "Phone number is required"),
  year: optionalTrimmed(40),
  department: optionalTrimmed(100),
  division: optionalTrimmed(20),
  rollNumber: optionalTrimmed(40),
  addressLine1: optionalTrimmed(250),
  addressLine2: optionalTrimmed(250),
  addressLine3: optionalTrimmed(250),
  pincode: optionalTrimmed(20),
  city: optionalTrimmed(100),
  railwayStation: optionalTrimmed(100),
  fatherName: optionalTrimmed(120),
  fatherAge: z.union([optionalTrimmed(10), z.number().int().min(0).max(150)]).optional().default(""),
  fatherOccupation: optionalTrimmed(120),
  motherName: optionalTrimmed(120),
  motherAge: z.union([optionalTrimmed(10), z.number().int().min(0).max(150)]).optional().default(""),
  motherOccupation: optionalTrimmed(120),
  motherOccupationOther: optionalTrimmed(120),
  parentContact: phoneString,
  hasSiblings: optionalTrimmed(20),
  siblingCount: z.union([optionalTrimmed(10), z.number().int().min(0).max(50)]).optional().default(""),
  rotaractYear: optionalTrimmed(40),
  hobbies: optionalTrimmed(500),
  helpWith: z.union([z.array(z.string().trim().max(120)).max(30), optionalTrimmed(500)]).optional().default([]),
  playSports: optionalTrimmed(20),
  sportsAchievement: optionalTrimmed(500),
  culturalActivities: z.union([z.array(z.string().trim().max(120)).max(30), optionalTrimmed(500)]).optional().default([]),
  culturalAchievement: optionalTrimmed(500),
  paymentMethod: optionalTrimmed(60),
  receiptUrl: receiptUrlSchema(false),
  eventId: z.string().trim().max(64).optional().default("rotaract-membership"),
  eventName: z.string().trim().max(160).optional().default("RC TCET Membership"),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
}).refine(
  (d) =>
    Boolean(d.email) ||
    Boolean(d.personalEmail) ||
    (Boolean(d.gsuiteId) && !/^n\/?a$/i.test(d.gsuiteId)),
  { message: "A valid email or personalEmail address is required.", path: ["email"] }
);

const AttendanceAttendeeSchema = z.strictObject({
  memberId: optionalTrimmed(80),
  name: nonEmptyTrimmed(120),
  email: emailOrEmpty,
  type: optionalTrimmed(60),
  number: phoneString,
  club: optionalTrimmed(120),
  otherClub: optionalTrimmed(120),
  department: optionalTrimmed(80),
  division: optionalTrimmed(20),
});

export const AttendanceSubmitSchema = z.strictObject({
  event: nonEmptyTrimmed(200).refine((v) => !v.includes("/"), "Invalid event name"),
  attendees: z.array(AttendanceAttendeeSchema).min(1).max(500),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});

const CoreEventRegistrationSchema = z.object({
  action: z.literal("submit").optional(),
  id: z.string().trim().max(128).optional(),
  name: nonEmptyTrimmed(120),
  email: requiredEmail,
  phone: phoneString.refine((v) => v.length >= 7, "Valid phone number is required"),
  isFromTcet: z.enum(["Yes", "No"]).optional().default("Yes"),
  branch: optionalTrimmed(100),
  collegeName: optionalTrimmed(160),
  yearOfStudy: optionalTrimmed(40),
  division: optionalTrimmed(20),
  rollNumber: optionalTrimmed(40),
  isMember: z.enum(["Yes", "No"]).optional().default("No"),
  membershipUpgrade: z.enum(["Yes", "No"]).optional().default("No"),
  "Membership Upgrade?": z.enum(["Yes", "No"]).optional(),
  receiptUrl: receiptUrlSchema(true),
  totalAmount: numericOrStringNumber(0, 1_000_000).optional(),
  clientTotal: numericOrStringNumber(0, 1_000_000).optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
  quickRegister: z.boolean().optional(),
});

export const MemberSyncRowSchema = z.strictObject({
  memberId: optionalTrimmed(80),
  email: requiredEmail,
  firstName: optionalTrimmed(80),
  lastName: optionalTrimmed(80),
  department: optionalTrimmed(100),
  year: optionalTrimmed(40),
  division: optionalTrimmed(20),
  rollNumber: optionalTrimmed(40),
  phone: phoneString,
  category: optionalTrimmed(40),
  approved: z.boolean().optional(),
  membershipStatus: z.enum(["ACTIVE", "INACTIVE", "ALUMNI"]).optional(),
});

export const MemberSyncSchema = z.strictObject({
  membershipSecret: nonEmptyTrimmed(256).optional(),
  _operationId: optionalTrimmed(128),
  members: z.array(MemberSyncRowSchema).min(1).max(2000),
});

export const MemberOtpRequestSchema = z.strictObject({
  email: requiredEmail,
});

export const MemberActivateSchema = z.strictObject({
  email: requiredEmail,
  otp: z.string().trim().regex(/^\d{6}$/, "A 6-digit verification code is required."),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters.")
    .max(128, "Password must not exceed 128 characters."),
});

export const AttendanceVisibilityUpdateSchema = z
  .strictObject({
    showEventsToMembers: z.boolean(),
    showHoursToMembers: z.boolean(),
    confirmed: z.boolean().optional().default(false),
  })
  .refine((d) => (!d.showEventsToMembers && !d.showHoursToMembers) || d.confirmed === true, {
    message: "Explicit confirmation is required before publishing attendance events or hours to members.",
    path: ["confirmed"],
  });

/**
 * Validates an event registration payload strictly against core fields, declared team slots,
 * and dynamic `formFields` / `customFields` defined on the authoritative event document.
 */
export function validateEventRegistrationBody(event, rawBody) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    const err = new Error("Validation failed: registration payload must be an object.");
    err.statusCode = 400;
    throw err;
  }

  const maxSlots = event?.isTeamEvent ? Math.max(0, (Number(event.maxTeamSize) || 1) - 1) : 0;
  const declaredFields = Array.isArray(event?.formFields)
    ? event.formFields
    : Array.isArray(event?.customFields)
    ? event.customFields
    : [];
  const customFieldMap = new Map(
    declaredFields
      .filter((f) => f && f.label && f.type !== "section")
      .map((f) => [String(f.label), f])
  );

  const teamSlotKeys = new Set();
  for (let i = 1; i <= maxSlots; i++) {
    teamSlotKeys.add(`Member ${i} Rotaractor?`);
    teamSlotKeys.add(`Member ${i} Name`);
    teamSlotKeys.add(`Member ${i} Phone`);
    teamSlotKeys.add(`Member ${i} College / Club`);
    teamSlotKeys.add(`Member ${i} Membership Upgrade?`);
  }

  const coreKeys = new Set(Object.keys(CoreEventRegistrationSchema.shape));
  const coreInput = {};
  const teamData = {};
  const customData = {};

  for (const [k, v] of Object.entries(rawBody)) {
    if (coreKeys.has(k)) {
      coreInput[k] = v;
    } else if (teamSlotKeys.has(k)) {
      if (typeof v !== "string" && typeof v !== "number") {
        const err = new Error(`Validation failed: ${k} must be a string.`);
        err.statusCode = 400;
        throw err;
      }
      teamData[k] = String(v).trim().slice(0, 200);
    } else if (customFieldMap.has(k)) {
      const def = customFieldMap.get(k);
      if (def.type === "file" && String(v || "").trim() !== "") {
        const urlCheck = validateUploadedFileUrl(v, { allowEmpty: !def.required });
        if (!urlCheck.ok) {
          const err = new Error(`Validation failed: ${k}: ${urlCheck.error}`);
          err.statusCode = 400;
          throw err;
        }
        customData[k] = urlCheck.value;
      } else if (Array.isArray(v)) {
        customData[k] = v.map((x) => String(x).trim().slice(0, 200)).slice(0, 30);
      } else {
        customData[k] = String(v ?? "").trim().slice(0, 2000);
      }
    } else {
      const err = new Error(`Validation failed: unexpected field '${k}'.`);
      err.statusCode = 400;
      throw err;
    }
  }

  const coreParsed = parseWithZod(CoreEventRegistrationSchema, coreInput);

  // Enforce required custom fields declared on the event
  for (const [label, def] of customFieldMap.entries()) {
    if (def.required) {
      const val = customData[label];
      const empty =
        val === undefined ||
        val === "" ||
        (Array.isArray(val) && val.length === 0);
      if (empty) {
        const err = new Error(`Validation failed: required field '${label}' is missing.`);
        err.statusCode = 400;
        throw err;
      }
    }
  }

  return { core: coreParsed, teamData, customData };
}
