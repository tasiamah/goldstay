// Shared zod schemas for the admin Server Actions. Each schema lives
// in one place so the test suite can hit them directly and the Server
// Actions can import without dragging extra weight into the bundle.
import { z } from "zod";
import {
  BookingSource,
  BookingStatus,
  Country,
  LeaseStatus,
  LeadSource,
  PayoutMethodKind,
  PropertyStatus,
  PropertyType,
  SigningCapacity,
  TransactionDirection,
  TransactionType,
  UnitStatus,
} from "@prisma/client";
import {
  optionalDate,
  optionalDecimal,
  optionalInt,
  optionalString,
  personFullName,
  requiredAmount,
  requiredDate,
} from "./preprocessors";

export const ClientInput = z.object({
  email: z.string().trim().toLowerCase().email(),
  fullName: personFullName,
  phone: z
    .string()
    .trim()
    .max(40)
    .optional()
    .transform((v) => (v ? v : undefined)),
  companyName: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((v) => (v ? v : undefined)),
  country: z.nativeEnum(Country),
  preferredCurrency: z
    .string()
    .trim()
    .toUpperCase()
    .min(3)
    .max(3)
    .default("USD"),
});

export const PropertyInput = z.object({
  clientId: z.string().min(1),
  name: z.string().trim().min(2).max(120),
  unitNumber: optionalString,
  city: z.string().trim().min(2).max(80),
  neighbourhood: optionalString,
  address: z.string().trim().min(3).max(240),
  description: optionalString,
  bedrooms: optionalInt,
  bathrooms: optionalInt,
  sizeSqm: optionalInt,
  status: z.nativeEnum(PropertyStatus).default("ONBOARDING"),
  propertyType: z.nativeEnum(PropertyType).default("LONG_TERM"),
  // Capacity the client signs the management agreement in. Defaults to
  // REGISTERED_OWNER so existing forms and CSV imports keep working;
  // the admin property form makes it an explicit choice.
  signingCapacity: z.nativeEnum(SigningCapacity).default("REGISTERED_OWNER"),
  // Schedule 1 terms for the short-let agreement. All optional: the
  // Schedule expressly allows an operational selection to be
  // "confirmed through the agreed GoldStay onboarding workflow", and
  // the contract prints "to be confirmed" rather than a wrong number
  // when one is blank. Requiring them would block property creation on
  // figures nobody has yet at that point.
  maxOccupancy: optionalInt,
  startupCostsBudget: optionalDecimal,
  operatingReserve: optionalDecimal,
  // Null leaves the property on the standard turnover rate.
  cleaningFeePerStay: optionalDecimal,
  // The owner's own cleaner does the turnovers, so nothing is
  // charged for them regardless of the rate above.
  ownCleaner: z.boolean().default(false),
  // Clause 1.4 "Launch Date" — when the listing first went live. The
  // three-month Initial Commitment Period runs from it, so it is set
  // deliberately by an operator rather than inferred.
  launchedAt: optionalDate,
  hostawayListingId: optionalString,
});

export const BookingInput = z.object({
  propertyId: z.string().min(1),
  source: z.nativeEnum(BookingSource),
  externalId: optionalString,
  guestName: z.string().trim().min(1).max(120),
  guestEmail: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().email().optional(),
    )
    .optional(),
  checkIn: requiredDate,
  checkOut: requiredDate,
  grossAmount: requiredAmount,
  otaCommission: optionalDecimal,
  cleaningFee: optionalDecimal,
  netPayout: requiredAmount,
  currency: z.string().trim().toUpperCase().min(3).max(3).default("KES"),
  status: z.nativeEnum(BookingStatus).default("CONFIRMED"),
  notes: optionalString,
});

export const UnitInput = z.object({
  propertyId: z.string().min(1),
  label: z.string().trim().min(1).max(60),
  bedrooms: optionalInt,
  bathrooms: optionalInt,
  sizeSqm: optionalInt,
  status: z.nativeEnum(UnitStatus).default("VACANT"),
});

export const LeaseInput = z.object({
  unitId: z.string().min(1),
  tenantName: z.string().trim().min(2).max(120),
  tenantEmail: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().email().optional(),
    )
    .optional(),
  tenantPhone: optionalString,
  startDate: requiredDate,
  endDate: optionalDate,
  monthlyRent: requiredAmount,
  currency: z.string().trim().toUpperCase().min(3).max(3).default("KES"),
  depositAmount: optionalDecimal,
  status: z.nativeEnum(LeaseStatus).default("ACTIVE"),
  notes: optionalString,
});

export const TransactionInput = z.object({
  propertyId: z.string().min(1),
  leaseId: optionalString,
  bookingId: optionalString,
  occurredOn: requiredDate,
  type: z.nativeEnum(TransactionType),
  direction: z.nativeEnum(TransactionDirection),
  amount: requiredAmount,
  currency: z.string().trim().toUpperCase().min(3).max(3).default("KES"),
  description: optionalString,
  reference: optionalString,
});

// Public-form lead intake. Email is optional because some inbound
// channels genuinely don't have one (a WhatsApp-only landlord),
// but `phone` is mandatory because we need a callback path. Source
// defaults to WEBSITE so the legacy /api/lead body keeps working
// without explicitly setting it.
export const LeadInput = z.object({
  source: z.nativeEnum(LeadSource).default("WEBSITE"),
  fullName: personFullName,
  email: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().email().optional(),
    )
    .optional(),
  phone: z.string().trim().min(4, "Phone number is too short").max(40),
  residenceCountry: optionalString,
  country: z.nativeEnum(Country).optional(),
  city: optionalString,
  neighbourhood: optionalString,
  propertyType: optionalString,
  bedrooms: optionalString,
  furnished: optionalString,
  serviceInterest: optionalString,
  availability: optionalString,
  notes: optionalString,
});

// Client payout method capture. The conditional fields
// (wiseEmail vs accountNumber vs mpesaPhone) are validated by the
// helper layer because the rules are kind-dependent and zod's
// discriminated unions get loud quickly with optional siblings.
export const PayoutMethodInput = z.object({
  clientId: z.string().min(1),
  kind: z.nativeEnum(PayoutMethodKind),
  label: z.string().trim().min(2).max(80),
  currency: z.string().trim().toUpperCase().min(3).max(3),
  beneficiaryName: z.string().trim().min(2).max(120),
  bankName: optionalString,
  bankCountry: optionalString,
  branchCode: optionalString,
  accountNumber: optionalString,
  iban: optionalString,
  swift: optionalString,
  wiseEmail: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.string().email().optional(),
    )
    .optional(),
  mpesaPhone: optionalString,
  beneficiaryAddress: optionalString,
  internalNotes: optionalString,
  isDefault: z
    .preprocess(
      (v) => v === "on" || v === "true" || v === true,
      z.boolean(),
    )
    .optional(),
});
