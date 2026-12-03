import type { PatchOperation, RequestOptions } from "@azure/cosmos";
import {
  availabilityWindowsSchema, generateAvailability, slotSchema,
  type AppointmentSlot, type AvailabilityWindow,
} from "./availability.ts";
import { bookReferral, type BookingDocuments, type BookingRequest, type BookingResult } from "./booking.ts";
import { rescheduleReferral, type RescheduleRequest, type RescheduleResult } from "./rescheduling.ts";
import {
  clinicSchema, normalizePatientFullName, patientSchema,
  type Clinic, type Patient, type Service,
} from "./referral-models.ts";
import { upcomingAppointments, type ReferralStore, type UpcomingAppointment } from "./referral-store.ts";
import { generateClinics, generatePatients, validateDemoData } from "./scripts/demo-data.ts";

type Stored = { value: unknown; version: number };

/**
 * In-memory referral store for the synthetic agentic showcase. It mirrors the
 * Cosmos store's semantics — TOP 2 full-name lookups, TOP 3 availability,
 * ETag-conditional booking writes through the shared bookReferral flow — so
 * the referral front desk, agent tools and monitor behave exactly as they do
 * in cloud mode, without any cloud dependency. Data resets on restart.
 */
export class MemoryReferralStore implements ReferralStore {
  private data = new Map<string, Stored>();
  private clinicIds: string[] = [];
  private now: () => number;

  constructor(clinics: Clinic[], patients: Patient[], slots: AppointmentSlot[], now: () => number = Date.now) {
    for (const clinic of clinics) this.set("clinics", clinic.id, clinic.id, clinic);
    for (const patient of patients) this.set("patients", patient.id, patient.id, patient);
    for (const slot of slots) this.set("slots", slot.id, slot.clinic_id, slot);
    this.clinicIds = clinics.map((clinic) => clinic.id);
    this.now = now;
  }

  private key(container: string, id: string, partition: string): string {
    return `${container}/${partition}/${id}`;
  }

  private set(container: string, id: string, partition: string, value: unknown): void {
    this.data.set(this.key(container, id, partition), { value: structuredClone(value), version: 1 });
  }

  private item(container: "patients" | "slots" | "clinics", id: string, partition: string) {
    return {
      read: async () => {
        const current = this.data.get(this.key(container, id, partition));
        return current
          ? { resource: structuredClone(current.value), etag: String(current.version), statusCode: 200 }
          : { statusCode: 404 };
      },
      patch: async (operations: PatchOperation[], options: RequestOptions) => {
        if (container === "clinics") throw new Error("Clinic writes are not supported");
        const current = this.data.get(this.key(container, id, partition));
        if (!current) throw Object.assign(new Error("Missing document"), { code: 404 });
        if (options.accessCondition?.type !== "IfMatch" || options.accessCondition.condition !== String(current.version)) {
          throw Object.assign(new Error("ETag changed"), { code: 412 });
        }
        const value = structuredClone(current.value);
        for (const operation of operations) {
          const segments = operation.path.split("/").slice(1);
          const field = segments.pop();
          if (!field) throw new Error("Invalid patch path");
          let parent: unknown = value;
          for (const segment of segments) {
            if (typeof parent !== "object" || parent === null) throw new Error("Missing patch parent");
            parent = Reflect.get(parent, segment);
          }
          if (typeof parent !== "object" || parent === null) throw new Error("Invalid patch parent");
          if (operation.op === "remove") {
            Reflect.deleteProperty(parent, field);
          } else if (operation.op === "add" || operation.op === "replace") {
            Reflect.set(parent, field, operation.value);
          } else {
            throw new Error("Unsupported memory store patch operation");
          }
        }
        this.data.set(this.key(container, id, partition), { value, version: current.version + 1 });
      },
    };
  }

  private documents(): BookingDocuments {
    return {
      patients: { item: (id, partition) => this.item("patients", id, partition) },
      slots: { item: (id, partition) => this.item("slots", id, partition) },
      clinics: { item: (id, partition) => this.item("clinics", id, partition) },
    };
  }

  async patient(id: string): Promise<Patient | null> {
    const stored = this.data.get(this.key("patients", id, id));
    return stored ? patientSchema.parse(structuredClone(stored.value)) : null;
  }

  async patientsByFullName(fullName: string): Promise<Patient[]> {
    const name = normalizePatientFullName(fullName);
    if (!name) throw new Error("Patient lookup requires a first and last name");
    const matches: Patient[] = [];
    for (const [key, stored] of this.data) {
      if (!key.startsWith("patients/")) continue;
      const patient = patientSchema.parse(structuredClone(stored.value));
      // normalizePatientFullName strips the legacy "Demo " marker on both sides.
      if (normalizePatientFullName(`${patient.first_name} ${patient.last_name}`) === name) matches.push(patient);
      if (matches.length === 2) break;
    }
    return matches;
  }

  async clinic(id: string): Promise<Clinic> {
    const stored = this.data.get(this.key("clinics", id, id));
    return clinicSchema.parse(structuredClone(stored?.value));
  }

  async availability(
    clinicId: string, service: Service, now: number, windows: AvailabilityWindow[] = [],
  ): Promise<AppointmentSlot[]> {
    availabilityWindowsSchema.parse(windows);
    return this.allSlots()
      .filter((slot) => slot.clinic_id === clinicId && slot.service === service
        && slot.status === "available" && Date.parse(slot.starts_at) > now
        && (!windows.length || windows.some((window) =>
          Date.parse(slot.starts_at) >= Date.parse(window.start) && Date.parse(slot.starts_at) < Date.parse(window.end))))
      .sort((left, right) => left.starts_at.localeCompare(right.starts_at))
      .slice(0, 3);
  }

  async book(request: BookingRequest): Promise<BookingResult> {
    return bookReferral(this.documents(), request, this.now);
  }

  async reschedule(request: RescheduleRequest): Promise<RescheduleResult> {
    return rescheduleReferral(this.documents(), request, this.now);
  }

  // Monitor views, mirroring CosmosReferralStore.
  async upcomingSlots(now: number, limit = 60): Promise<AppointmentSlot[]> {
    return this.allSlots()
      .filter((slot) => Date.parse(slot.starts_at) > now)
      .sort((left, right) => left.starts_at.localeCompare(right.starts_at))
      .slice(0, limit);
  }

  async upcomingAppointments(now: number): Promise<UpcomingAppointment[]> {
    const patients: Patient[] = [];
    for (const [key, stored] of this.data) {
      if (key.startsWith("patients/")) patients.push(patientSchema.parse(structuredClone(stored.value)));
    }
    return upcomingAppointments(patients, now);
  }

  async listClinics(): Promise<Clinic[]> {
    return Promise.all(this.clinicIds.map((id) => this.clinic(id)));
  }

  private allSlots(): AppointmentSlot[] {
    const slots: AppointmentSlot[] = [];
    for (const [key, stored] of this.data) {
      if (key.startsWith("slots/")) slots.push(slotSchema.parse(structuredClone(stored.value)));
    }
    return slots;
  }
}

/** Builds a validated, deterministic synthetic dataset anchored to asOf. */
export function seededMemoryReferralStore(asOf = new Date().toISOString(), seed = 42): MemoryReferralStore {
  const clinics = generateClinics();
  const patients = generatePatients(clinics, seed, asOf);
  validateDemoData(clinics, patients, asOf);
  return new MemoryReferralStore(clinics, patients, generateAvailability(clinics, asOf));
}
