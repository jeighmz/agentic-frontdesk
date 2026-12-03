import { z } from "zod";
import { slotFitsClinic, slotSchema, type AppointmentSlot } from "./availability.ts";
import { blockUnclaimedSlot, etag, isConflict, readPatient, type BookingDocuments } from "./booking.ts";
import { StateConflict } from "./domain.ts";
import { clinicSchema } from "./referral-models.ts";

const requestSchema = z.object({
  rescheduleId: z.uuid(),
  patientId: z.string().regex(/^patient_\d{3}$/),
  referralId: z.string().regex(/^ref_\d{4}$/),
  clinicId: z.string().regex(/^clinic_\d{3}$/),
  slotId: z.string().min(1),
  originalAppointmentAt: z.iso.datetime(),
  originalBookingId: z.uuid().nullable(),
  originalSlotId: z.string().min(1).nullable(),
}).strict().refine((value) => (value.originalBookingId === null) === (value.originalSlotId === null),
  "Original booking ID and slot ID must be supplied together");

export type RescheduleRequest = z.infer<typeof requestSchema>;
export type RescheduleResult =
  | { status: "rescheduled"; slot: AppointmentSlot; clinicName: string }
  | { status: "slot_unavailable" | "appointment_changed" | "reschedule_in_progress" };

function ownsNewSlot(slot: AppointmentSlot, request: RescheduleRequest): boolean {
  return slot.status === "booked" && slot.booking?.id === request.rescheduleId
    && slot.booking.patient_id === request.patientId && slot.booking.referral_id === request.referralId;
}

function ownsOriginalSlot(slot: AppointmentSlot, request: RescheduleRequest): boolean {
  return slot.status === "booked" && slot.booking?.id === request.originalBookingId
    && slot.booking.patient_id === request.patientId && slot.booking.referral_id === request.referralId;
}

export async function rescheduleReferral(
  documents: BookingDocuments, input: RescheduleRequest, now: () => number = Date.now,
): Promise<RescheduleResult> {
  const request = requestSchema.parse(input);
  if (request.slotId === request.originalSlotId) return { status: "slot_unavailable" };
  const patientItem = documents.patients.item(request.patientId, request.patientId);
  const newSlotItem = documents.slots.item(request.slotId, request.clinicId);
  const oldSlotItem = request.originalSlotId
    ? documents.slots.item(request.originalSlotId, request.clinicId) : null;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const current = await readPatient(patientItem);
    if (!current) throw new StateConflict("Rescheduling patient is missing; the outcome needs staff review");
    const index = current.patient.referrals.findIndex((referral) => referral.referral_id === request.referralId);
    const referral = current.patient.referrals[index];
    if (!referral) throw new StateConflict("Rescheduling referral is missing; the outcome needs staff review");
    const move = referral.scheduling.rescheduling;
    if (move && move.id !== request.rescheduleId) return { status: "reschedule_in_progress" };
    if (move && (move.slot_id !== request.slotId || move.clinic_id !== request.clinicId
      || move.original_appointment_at !== request.originalAppointmentAt
      || (move.original_booking?.id ?? null) !== request.originalBookingId
      || (move.original_booking?.slot_id ?? null) !== request.originalSlotId)) {
      throw new StateConflict("Rescheduling retry does not match the saved intent");
    }
    const clinic = clinicSchema.parse((await documents.clinics.item(request.clinicId, request.clinicId).read()).resource);
    if (!clinic.services.includes(referral.service)) throw new StateConflict("Rescheduling clinic no longer supports the referral");
    const response = await newSlotItem.read();
    if (response.statusCode === 404) {
      if (move) throw new StateConflict("Rescheduling slot is missing; the outcome needs staff review");
      return { status: "slot_unavailable" };
    }
    let slot = slotSchema.parse(response.resource);
    if (slot.id !== request.slotId || slot.clinic_id !== request.clinicId || slot.service !== referral.service) {
      throw new StateConflict("Rescheduling slot does not match the referral");
    }
    if (!move && referral.scheduling.booking?.id === request.rescheduleId) {
      if (!ownsNewSlot(slot, request) || referral.scheduling.appointment_at !== slot.starts_at
        || referral.scheduling.booking.state !== "confirmed") {
        throw new StateConflict("Completed rescheduling is inconsistent");
      }
      return { status: "rescheduled", slot, clinicName: clinic.name };
    }
    if (!move || move.state === "pending") {
      const booking = referral.scheduling.booking;
      if (referral.status !== "scheduled" || referral.scheduling.status !== "scheduled"
        || referral.destination_clinic_id !== request.clinicId
        || referral.scheduling.appointment_at !== request.originalAppointmentAt
        || (booking?.id ?? null) !== request.originalBookingId
        || (booking?.slot_id ?? null) !== request.originalSlotId
        || (booking && (booking.state !== "confirmed" || booking.clinic_id !== request.clinicId))
        || (!move && Date.parse(request.originalAppointmentAt) <= now())) {
        if (move) throw new StateConflict("Original appointment changed during rescheduling");
        return { status: "appointment_changed" };
      }
      if (Date.parse(slot.starts_at) === Date.parse(request.originalAppointmentAt)) {
        if (move) throw new StateConflict("Rescheduling replacement matches the original appointment");
        return { status: "slot_unavailable" };
      }
      if (oldSlotItem) {
        const oldResponse = await oldSlotItem.read();
        if (oldResponse.statusCode === 404) throw new StateConflict("Original appointment slot is missing");
        const oldSlot = slotSchema.parse(oldResponse.resource);
        if (oldSlot.id !== request.originalSlotId || oldSlot.clinic_id !== request.clinicId
          || oldSlot.service !== referral.service || !ownsOriginalSlot(oldSlot, request)
          || Date.parse(oldSlot.starts_at) !== Date.parse(request.originalAppointmentAt)) {
          const latest = await readPatient(patientItem);
          if (latest && latest.version !== current.version) continue;
          throw new StateConflict("Original appointment slot ownership changed");
        }
      }
      if (!ownsNewSlot(slot, request)
        && (slot.status !== "available" || Date.parse(slot.starts_at) <= now() || !slotFitsClinic(slot, clinic))) {
        if (!move) return { status: "slot_unavailable" };
        slot = await blockUnclaimedSlot(newSlotItem, slot, etag(response));
        if (!ownsNewSlot(slot, request)) {
          try {
            await patientItem.patch([{ op: "remove", path: `/referrals/${index}/scheduling/rescheduling` }],
              { accessCondition: { type: "IfMatch", condition: current.version } });
          } catch (error) {
            if (isConflict(error)) continue;
            throw error;
          }
          return { status: "slot_unavailable" };
        }
      }
      if (!move) {
        try {
          await patientItem.patch([{
            op: "add", path: `/referrals/${index}/scheduling/rescheduling`,
            value: {
              id: request.rescheduleId, slot_id: request.slotId, clinic_id: request.clinicId,
              requested_at: new Date(now()).toISOString(), original_appointment_at: request.originalAppointmentAt,
              original_booking: booking ?? null, state: "pending",
            },
          }], { accessCondition: { type: "IfMatch", condition: current.version } });
        } catch (error) {
          if (isConflict(error)) continue;
          throw error;
        }
        continue;
      }
      if (!ownsNewSlot(slot, request)) {
        try {
          await newSlotItem.patch([
            { op: "replace", path: "/status", value: "booked" },
            { op: "add", path: "/booking", value: {
              id: request.rescheduleId, patient_id: request.patientId, referral_id: request.referralId,
              booked_at: new Date(now()).toISOString(),
            } },
          ], { accessCondition: { type: "IfMatch", condition: etag(response) } });
        } catch (error) {
          if (isConflict(error)) continue;
          throw error;
        }
        continue;
      }
      try {
        await patientItem.patch([
          { op: "replace", path: `/referrals/${index}/scheduling/appointment_at`, value: slot.starts_at },
          { op: "add", path: `/referrals/${index}/scheduling/booking`, value: {
            id: request.rescheduleId, slot_id: request.slotId, clinic_id: request.clinicId,
            requested_at: move.requested_at, state: "confirmed",
          } },
          { op: "replace", path: `/referrals/${index}/scheduling/rescheduling/state`, value: "committed" },
        ], { accessCondition: { type: "IfMatch", condition: current.version } });
      } catch (error) {
        if (isConflict(error)) continue;
        throw error;
      }
      continue;
    }
    if (!ownsNewSlot(slot, request) || referral.scheduling.booking?.id !== request.rescheduleId
      || referral.scheduling.booking.state !== "confirmed" || referral.scheduling.appointment_at !== slot.starts_at) {
      throw new StateConflict("Committed rescheduling is inconsistent");
    }
    if (oldSlotItem) {
      const oldResponse = await oldSlotItem.read();
      if (oldResponse.statusCode === 404) throw new StateConflict("Original appointment slot is missing");
      const oldSlot = slotSchema.parse(oldResponse.resource);
      if (oldSlot.id !== request.originalSlotId || oldSlot.clinic_id !== request.clinicId
        || oldSlot.service !== referral.service) throw new StateConflict("Original appointment slot changed");
      if (ownsOriginalSlot(oldSlot, request)) {
        try {
          await oldSlotItem.patch([
            { op: "replace", path: "/status", value: "available" },
            { op: "remove", path: "/booking" },
          ], { accessCondition: { type: "IfMatch", condition: etag(oldResponse) } });
        } catch (error) {
          if (isConflict(error)) continue;
          throw error;
        }
      }
    }
    try {
      await patientItem.patch([{ op: "remove", path: `/referrals/${index}/scheduling/rescheduling` }],
        { accessCondition: { type: "IfMatch", condition: current.version } });
    } catch (error) {
      if (isConflict(error)) continue;
      throw error;
    }
    return { status: "rescheduled", slot, clinicName: clinic.name };
  }
  throw new StateConflict("Rescheduling conflicted repeatedly; the outcome needs staff review");
}
