import { CosmosClient, type Container, type SqlQuerySpec } from "@azure/cosmos";
import { DefaultAzureCredential } from "@azure/identity";
import { observeOperation } from "./logging.ts";
import { bookReferral, type BookingRequest, type BookingResult } from "./booking.ts";
import { rescheduleReferral, type RescheduleRequest, type RescheduleResult } from "./rescheduling.ts";
import {
  AVAILABILITY_DATASET, availabilityWindowsSchema, slotSchema, type AppointmentSlot, type AvailabilityWindow,
} from "./availability.ts";
import {
  CLINICS_CONTAINER, DATASET, PATIENTS_CONTAINER, REFERRALS_DATABASE, SLOTS_CONTAINER,
  clinicSchema, normalizePatientFullName, patientSchema, type Clinic, type Patient, type Service,
} from "./referral-models.ts";

export interface ReferralStore {
  patient(id: string): Promise<Patient | null>;
  patientsByFullName(fullName: string): Promise<Patient[]>;
  clinic(id: string): Promise<Clinic>;
  availability(clinicId: string, service: Service, now: number, windows?: AvailabilityWindow[]): Promise<AppointmentSlot[]>;
  book(request: BookingRequest): Promise<BookingResult>;
  reschedule(request: RescheduleRequest): Promise<RescheduleResult>;
}

export type UpcomingAppointment = {
  referralId: string;
  patient: string;
  clinicId: string;
  service: Service;
  startsAt: string;
};

export function upcomingAppointments(patients: Patient[], now: number): UpcomingAppointment[] {
  return patients.flatMap((patient) => patient.referrals.flatMap((referral) => {
    const time = referral.scheduling.appointment_at;
    if (referral.status !== "scheduled" || referral.scheduling.status !== "scheduled"
      || !time || Date.parse(time) <= now) return [];
    return [{
      referralId: referral.referral_id,
      patient: `${patient.first_name.trim().replace(/^Demo\s+(?=\S)/i, "")} ${patient.last_name.trim()}`,
      clinicId: referral.destination_clinic_id, service: referral.service, startsAt: time,
    }];
  })).sort((left, right) => left.startsAt.localeCompare(right.startsAt));
}

type PatientNameReader = {
  items: {
    query(query: SqlQuerySpec): { fetchAll(): Promise<{ resources: unknown[] }> };
  };
};

export async function readUpcomingAppointments(container: PatientNameReader, now: number): Promise<UpcomingAppointment[]> {
  const result = await container.items.query({
    query: `SELECT * FROM c WHERE c.is_demo = true AND c.demo_dataset = @dataset
      AND EXISTS (SELECT VALUE r FROM r IN c.referrals
        WHERE r.status = "scheduled" AND r.scheduling.status = "scheduled" AND r.scheduling.appointment_at > @now)`,
    parameters: [{ name: "@dataset", value: DATASET }, { name: "@now", value: new Date(now).toISOString() }],
  }).fetchAll();
  return upcomingAppointments(result.resources.map((document) => patientSchema.parse(document)), now);
}

export async function readPatientsByFullName(container: PatientNameReader, fullName: string): Promise<Patient[]> {
  const name = normalizePatientFullName(fullName);
  if (!name) throw new Error("Patient lookup requires a first and last name");
  const result = await container.items.query({
    query: `SELECT TOP 2 * FROM c WHERE c.is_demo = true AND c.demo_dataset = @dataset
      AND (STRINGEQUALS(CONCAT(TRIM(c.first_name), " ", TRIM(c.last_name)), @fullName, true)
      OR STRINGEQUALS(CONCAT(TRIM(c.first_name), " ", TRIM(c.last_name)), @demoFullName, true))`,
    parameters: [
      { name: "@dataset", value: DATASET },
      { name: "@fullName", value: name },
      { name: "@demoFullName", value: `demo ${name}` },
    ],
  }).fetchAll();
  return result.resources.map((document) => {
    const patient = patientSchema.parse(document);
    if (normalizePatientFullName(`${patient.first_name} ${patient.last_name}`) !== name) {
      throw new Error("Cosmos returned a patient inconsistent with the full-name request");
    }
    return patient;
  });
}

export function availabilityQuery(service: Service, now: number, windows: AvailabilityWindow[] = []): SqlQuerySpec {
  availabilityWindowsSchema.parse(windows);
  const filter = windows.length
    ? ` AND (${windows.map((_, index) => `(c.starts_at >= @start${index} AND c.starts_at < @end${index})`).join(" OR ")})`
    : "";
  return {
    query: `SELECT TOP 3 * FROM c WHERE c.is_demo = true AND c.demo_dataset = @dataset
      AND c.service = @service AND c.status = "available" AND c.starts_at > @now${filter}
      ORDER BY c.starts_at ASC`,
    parameters: [
      { name: "@dataset", value: AVAILABILITY_DATASET },
      { name: "@service", value: service },
      { name: "@now", value: new Date(now).toISOString() },
      ...windows.flatMap((window, index) => [
        { name: `@start${index}`, value: window.start }, { name: `@end${index}`, value: window.end },
      ]),
    ],
  };
}

export function monitorSlotsQuery(now: number, limit: number): SqlQuerySpec {
  return {
    query: `SELECT TOP @limit * FROM c WHERE c.is_demo = true AND c.demo_dataset = @dataset
      AND c.starts_at > @now ORDER BY c.starts_at ASC`,
    parameters: [
      { name: "@limit", value: limit },
      { name: "@dataset", value: AVAILABILITY_DATASET },
      { name: "@now", value: new Date(now).toISOString() },
    ],
  };
}

export async function assertPartitionKey(container: Container, key: string): Promise<void> {
  const { resource } = await container.read();
  if (resource?.partitionKey?.paths.length !== 1 || resource.partitionKey.paths[0] !== key) {
    throw new Error(`Container ${container.id} must exist with partition key ${key}`);
  }
}

type SlotReader = {
  items: {
    query(query: SqlQuerySpec, options: { partitionKey: string }): {
      fetchAll(): Promise<{ resources: unknown[] }>;
    };
  };
};

export async function readAvailableSlots(
  container: SlotReader, clinicId: string, service: Service, now: number, windows: AvailabilityWindow[] = [],
): Promise<AppointmentSlot[]> {
  const result = await container.items.query(availabilityQuery(service, now, windows), {
    partitionKey: clinicId,
  }).fetchAll();
  return result.resources.map((document) => {
    const slot = slotSchema.parse(document);
    if (slot.clinic_id !== clinicId || slot.service !== service || slot.status !== "available"
      || Date.parse(slot.starts_at) <= now
      || (windows.length > 0 && !windows.some((window) => Date.parse(slot.starts_at) >= Date.parse(window.start)
        && Date.parse(slot.starts_at) < Date.parse(window.end)))) {
      throw new Error("Cosmos returned a slot inconsistent with the availability request");
    }
    return slot;
  });
}

export class CosmosReferralStore implements ReferralStore {
  private client: CosmosClient;
  private patients: Container;
  private clinics: Container;
  private slots: Container;

  constructor(endpoint: string) {
    this.client = new CosmosClient({
      endpoint,
      aadCredentials: new DefaultAzureCredential(),
      connectionPolicy: { requestTimeout: 2500, retryOptions: { maxRetryAttemptCount: 0 } },
    });
    const database = this.client.database(REFERRALS_DATABASE);
    this.patients = database.container(PATIENTS_CONTAINER);
    this.clinics = database.container(CLINICS_CONTAINER);
    this.slots = database.container(SLOTS_CONTAINER);
  }

  async checkContainers() {
    await observeOperation("cosmos.containers.check", () => Promise.all([
      assertPartitionKey(this.patients, "/id"),
      assertPartitionKey(this.clinics, "/id"),
      assertPartitionKey(this.slots, "/clinic_id"),
    ]));
  }

  async patient(id: string): Promise<Patient | null> {
    return observeOperation("cosmos.patient.read", async () => {
      const result = await this.patients.item(id, id).read();
      if (result.statusCode === 404) return null;
      return patientSchema.parse(result.resource);
    });
  }

  async patientsByFullName(fullName: string): Promise<Patient[]> {
    return observeOperation("cosmos.patient.name_query", () => readPatientsByFullName(this.patients, fullName));
  }

  async clinic(id: string): Promise<Clinic> {
    return observeOperation("cosmos.clinic.read", async () => {
      const result = await this.clinics.item(id, id).read();
      return clinicSchema.parse(result.resource);
    });
  }

  async availability(clinicId: string, service: Service, now: number, windows: AvailabilityWindow[] = []): Promise<AppointmentSlot[]> {
    return observeOperation("cosmos.slots.query", () => readAvailableSlots(this.slots, clinicId, service, now, windows));
  }

  // Monitor-only reads: not wrapped in observeOperation so dashboard polling
  // does not flood the operational log. Failures are logged by the monitor router.
  async upcomingSlots(now: number, limit = 60): Promise<AppointmentSlot[]> {
    const result = await this.slots.items.query(monitorSlotsQuery(now, limit)).fetchAll();
    return result.resources.map((document) => slotSchema.parse(document));
  }

  async upcomingAppointments(now: number): Promise<UpcomingAppointment[]> {
    return readUpcomingAppointments(this.patients, now);
  }

  async listClinics(): Promise<Clinic[]> {
    const result = await this.clinics.items.query({
      query: "SELECT * FROM c WHERE c.is_demo = true AND c.demo_dataset = @dataset",
      parameters: [{ name: "@dataset", value: DATASET }],
    }).fetchAll();
    return result.resources.map((document) => clinicSchema.parse(document));
  }

  async book(request: BookingRequest): Promise<BookingResult> {
    return observeOperation("cosmos.referral.book", () => bookReferral({
      patients: this.patients, clinics: this.clinics, slots: this.slots,
    }, request));
  }

  async reschedule(request: RescheduleRequest): Promise<RescheduleResult> {
    return observeOperation("cosmos.referral.reschedule", () => rescheduleReferral({
      patients: this.patients, clinics: this.clinics, slots: this.slots,
    }, request));
  }

  close() {
    this.client.dispose();
  }
}
