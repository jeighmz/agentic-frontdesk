import { randomUUID } from "node:crypto";
import { Temporal } from "@js-temporal/polyfill";
import { availabilityWindows, type AppointmentSlot, type AvailabilityPreference, type AvailabilityWindow } from "./availability.ts";
import type { BookingRequest, BookingResult } from "./booking.ts";
import type { Reply, VoiceHandler } from "./domain.ts";
import { CLINIC_TIME_ZONE, isSchedulableReferral, normalizePatientFullName, type Patient, type Referral } from "./referral-models.ts";
import {
  referralIntentSchema, type IdentifyPatientArgs, type ProposeBookingArgs,
  type ReferralAgentTools, type ReferralIntent, type ReferralInterpreter,
} from "./referral-interpreter.ts";
import { ModelUsageLimitError } from "./model-guard.ts";
import { errorDetails, log } from "./logging.ts";
import type { ReferralStore } from "./referral-store.ts";
import type { RescheduleRequest, RescheduleResult } from "./rescheduling.ts";

export type CallContext = { patient: string | null; clinicId: string | null; service: string | null };

type PendingBooking = {
  slot: AppointmentSlot; clinicName: string; submitted: boolean;
} & ({ kind: "book"; request: BookingRequest } | { kind: "reschedule"; request: RescheduleRequest });
type SelectedAppointment = {
  referralId: string; appointmentAt: string; bookingId: string | null; slotId: string | null;
};
type Session = {
  turn: number;
  patientId: string | null;
  patientFirstName: string | null;
  referralIds: string[];
  selectedReferralId: string | null;
  offered: { referralId: string; clinicName: string; slots: AppointmentSlot[] } | null;
  pending: PendingBooking | null;
  awaitingMoreHelp: boolean;
  expectingPatientNumber: boolean;
  noSchedulableReferrals: boolean;
  rescheduleRequested: boolean;
  appointmentIds: string[];
  selectedAppointment: SelectedAppointment | null;
  preference: AvailabilityPreference;
  context: CallContext;
  reply: Reply;
  updatedAt: number;
};

function say(message: string, transfer = false, end = false): Reply {
  return { message, transfer, end };
}

const smallNumbers = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
  "seventeen", "eighteen", "nineteen",
];
const tens = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
function numberWords(number: number): string {
  if (number === 100) return "one hundred";
  if (number < 20) return smallNumbers[number] ?? "";
  return `${tens[Math.floor(number / 10)]}${number % 10 ? ` ${smallNumbers[number % 10]}` : ""}`;
}

function selection(speech: string, prefix: string, max: number): number | null {
  const normalized = speech.toLowerCase().replace(/[_-]/g, " ").replace(/[.!?]/g, "").trim().replace(/\s+/g, " ");
  if (!normalized.startsWith(`${prefix} `)) return null;
  const value = normalized.slice(prefix.length + 1);
  for (let number = 1; number <= max; number += 1) {
    const digits = String(number).padStart(3, "0");
    const digitWords = [...digits].map((digit) => smallNumbers[Number(digit)]).join(" ");
    if ([String(number), digits, numberWords(number), digitWords].includes(value)) return number;
  }
  return null;
}

function fullNameFromSpeech(speech: string): string | null {
  if (/^(availability|available|appointments?|repeat)\b|^referral\b/i.test(speech)) return null;
  const name = speech.replace(/[.!?]+$/, "").trim()
    .replace(/^(?:my name is|i am|i'm|full name(?: is)?|name(?: is)?|patient)\s+/i, "");
  return normalizePatientFullName(name);
}

export class ReferralFrontdesk implements VoiceHandler {
  private store: ReferralStore;
  private now: () => number;
  private calls = new Map<string, Session>();
  private locks = new Map<string, Promise<void>>();
  private interpreter: ReferralInterpreter | undefined;
  private conversationContextEnabled: boolean;

  constructor(
    store: ReferralStore, now: () => number = Date.now, interpreter?: ReferralInterpreter,
    conversationContextEnabled = false,
  ) {
    this.store = store;
    this.now = now;
    this.interpreter = interpreter;
    this.conversationContextEnabled = conversationContextEnabled;
  }

  async handle(callId: string, turn: number, speech: string) {
    const previous = this.locks.get(callId);
    const barrier = Promise.withResolvers<void>();
    this.locks.set(callId, barrier.promise);
    try {
      if (previous) await previous;
      return await this.handleTurn(callId, turn, speech);
    } finally {
      barrier.resolve();
      if (this.locks.get(callId) === barrier.promise) this.locks.delete(callId);
    }
  }

  context(callId: string): CallContext | null {
    const session = this.calls.get(callId);
    return session ? { ...session.context } : null;
  }

  private async handleTurn(callId: string, turn: number, speech: string) {
    const now = this.now();
    for (const [id, session] of this.calls) {
      if (now - session.updatedAt > 30 * 60_000) this.calls.delete(id);
    }
    const session = this.calls.get(callId);
    if (!session) {
      if (turn !== 0) return { reply: say("This demo session expired. Please call again.", false, true), turn };
      if (this.calls.size >= 100) return { reply: say("The demo is at capacity. Please call again later.", false, true), turn };
      const created: Session = {
        turn: 1, patientId: null, patientFirstName: null, referralIds: [], selectedReferralId: null,
        offered: null, pending: null, awaitingMoreHelp: false, expectingPatientNumber: true,
        noSchedulableReferrals: false, rescheduleRequested: false, appointmentIds: [], selectedAppointment: null,
        preference: { date: null, period: null }, updatedAt: now,
        context: { patient: null, clinicId: null, service: null },
        reply: say([
          "This is a fictional referral scheduling demo. Do not share personal or medical information.",
          "You can book a demo appointment after choosing a time and confirming. These are not real appointments.",
          "For emergencies, hang up and call your local emergency number.",
          "Say a fictional patient's first and last name, a demo patient number such as patient one, or staff. Never give a real person's name.",
        ].join(" ")),
      };
      this.calls.set(callId, created);
      return { reply: created.reply, turn: created.turn };
    }
    if (turn < session.turn || session.reply.end || session.reply.transfer) {
      return { reply: session.reply, turn: session.turn };
    }
    if (turn !== session.turn) throw new Error("Unexpected referral voice turn");
    const next = structuredClone(session);
    try {
      next.reply = turn >= 20
        ? say("The demo conversation limit has been reached. I will try to connect you to staff.", true)
        : await this.respond(next, speech.trim(), now);
    } catch (error) {
      // Retain the same request after an uncertain write; "no" must not imply it was undone.
      if (next.pending?.submitted) this.calls.set(callId, next);
      throw error;
    }
    const latest = this.calls.get(callId);
    if (latest && latest !== session) return { reply: latest.reply, turn: latest.turn };
    next.turn += 1;
    next.updatedAt = now;
    this.calls.set(callId, next);
    return { reply: next.reply, turn: next.turn };
  }

  private async respond(session: Session, speech: string, now: number): Promise<Reply> {
    if (/\b(staff|human|operator|emergency)\b/i.test(speech)) {
      return this.handoff(session);
    }
    if (session.pending) {
      const answer = speech.toLowerCase().replace(/[.!?,]/g, "").trim().replace(/\s+/g, " ");
      const needsClarification = /\b(if|unless|maybe|perhaps|but|instead)\b|\bnot\s+sure\b/i.test(speech)
        || /[?"“”]/.test(speech) || /(?:^|\s)'(?:yes|confirm|book it|go ahead)'(?:\s|$)/i.test(speech)
        || /^(?:what|when|where|why|how|can|could|would|is|do|does|did|will)\b/i.test(speech);
      const moveApproval = session.pending.kind === "reschedule" && [
        "yes", "yes please", "yeah", "yep", "sure", "confirm", "book it", "go ahead",
        "yes go ahead", "yes that works", "yes that works for me", "yes that time works for me",
        "yes please reschedule it", "reschedule it", "sounds good", "sounds good go ahead",
      ].includes(answer);
      let action: "confirm_booking" | "decline_booking" | "clarify" = "clarify";
      if (!needsClarification && (moveApproval || ["yes", "yes please", "confirm", "book it"].includes(answer))) action = "confirm_booking";
      else if (!needsClarification && ["no", "no thanks", "no thank you", "cancel", "never mind"].includes(answer)) action = "decline_booking";
      else if (speech && !needsClarification && this.interpreter) {
        const intent = await this.tryInterpret(session, speech, now);
        if (intent?.action === "handoff") return this.handoff(session);
        if (intent?.action === "decline_booking"
          || (intent?.action === "confirm_booking" && session.pending.kind === "book")) action = intent.action;
      }
      if (action === "confirm_booking") {
        session.pending.submitted = true;
        return session.pending.kind === "reschedule"
          ? this.reschedulingReply(session, await this.store.reschedule(session.pending.request))
          : this.bookingReply(session, await this.store.book(session.pending.request));
      }
      if (session.pending.submitted) {
        return say(session.pending.kind === "reschedule"
          ? "Your earlier confirmation may already have moved the appointment. I cannot discard it until its result is verified. Say yes to check the same change, or staff."
          : "Your earlier confirmation may already have booked the slot. I cannot discard it until its result is verified. Say yes to check the same booking, or staff.");
      }
      if (action === "decline_booking") {
        const rescheduling = session.pending.kind === "reschedule";
        session.pending = null;
        if (rescheduling) return say("The proposed change was discarded. Your original demo appointment was not changed. Say availability to choose another time, or staff.");
        return say("The proposed booking was discarded. No appointment was booked. Say availability to refresh or choose another offered option.");
      }
      return say(this.confirmation(session.pending));
    }
    if (session.awaitingMoreHelp) {
      const answer = speech.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[.!?,]/g, "")
        .replace(/\b(?:thank you|thanks)\b/g, "").trim().replace(/\s+/g, " ");
      if ([
        "no", "no that's all", "no that is all", "that's all", "that is all", "nothing else",
        "i'm all set", "i am all set", "all set", "goodbye", "bye", "bye bye",
      ].includes(answer)) {
        session.awaitingMoreHelp = false;
        return say(`Thank you for calling the demo front desk${this.patientAddress(session)}. Have a wonderful day. Goodbye!`, false, true);
      }
      if (["yes", "yes please"].includes(answer)) {
        session.awaitingMoreHelp = false;
        session.expectingPatientNumber = true;
        return say(`Of course${this.patientAddress(session)}. Say a demo patient number or fictional full name to check other referrals, or say staff.`);
      }
      if (!answer || answer === "maybe") return say(this.moreHelpPrompt(session));
    }
    if (this.conversationContextEnabled) {
      if (/^(?:can you tell me |tell me )?who (?:am i|i am)[.!?]*$/i.test(speech)) {
        if (session.context.patient) {
          const next = session.expectingPatientNumber
            ? " Say another demo patient number or fictional full name, or staff." : "";
          return say(`The selected demo patient is ${session.context.patient}. This is not identity verification.${next}`);
        }
        session.expectingPatientNumber = true;
        return say("No demo patient is selected. Say a demo patient number or fictional full name.");
      }
      const bareNumber = selection(`patient ${speech}`, "patient", 100);
      if (bareNumber !== null) {
        if (session.expectingPatientNumber && !session.offered && session.referralIds.length === 0) {
          speech = `patient ${bareNumber}`;
        } else {
          const address = this.patientAddress(session);
          return say(`${address ? `I'm not sure what that number refers to${address}. ` : ""}Please say patient followed by the demo patient number, or specify an offered referral or appointment option.`);
        }
      }
      session.expectingPatientNumber = false;
    }
    if (/^(yes|yes please|confirm)[.!?]*$/i.test(speech)) {
      return say("There is no appointment awaiting confirmation. Choose an offered option first, for example book option one.");
    }
    if (/\b(?:don't|do not|not|never)\s+reschedule\b/i.test(speech)) {
      return say("No appointment was changed. Say availability or staff.");
    }
    if (/\bcancel\b/i.test(speech)) {
      return say(`Appointment cancellation is not enabled yet${this.patientAddress(session)}. No appointment was changed. Say reschedule or staff.`);
    }
    if (/\breschedule\b/i.test(speech) && !/\b(?:don't|do not|not|never)\s+reschedule\b/i.test(speech)) {
      return this.startRescheduling(session, now);
    }
    const directCommand = !speech || selection(speech, "patient", 100) !== null
      || selection(speech, "referral", 3) !== null || selection(speech, "appointment", 3) !== null || selection(speech, "option", 3) !== null
      || selection(speech, "slot", 3) !== null || selection(speech, "book", 3) !== null
      || selection(speech.replace(/^(book|reserve)\s+/i, ""), "option", 3) !== null
      || /^(availability|available|appointments?|repeat)[.!?]*$/i.test(speech);
    let spokenReply: string | undefined;
    if (this.interpreter && !directCommand) {
      const intent = await this.tryInterpret(session, speech, now);
      if (!intent) {
        return say(`Sorry${this.patientAddress(session)}, I did not catch that. You can say a demo patient number such as patient one, a fictional full name, availability, book option one, or staff.`);
      }
      switch (intent.action) {
        case "confirm_booking":
        case "decline_booking":
          return say("There is no appointment awaiting confirmation. Choose an offered option first, for example book option one.");
        case "booking_proposed":
          // The propose_booking tool staged session.pending during the agent
          // loop. The server speaks the confirmation prompt itself and the
          // deterministic yes/no gate above owns the next utterance.
          if (session.pending) return say(this.confirmation(session.pending));
          return say("There is no appointment awaiting confirmation. Choose an offered option first, for example book option one.");
        case "patient_number":
          spokenReply = intent.spokenReply;
          speech = `patient ${intent.patientNumber}`;
          break;
        case "patient_name": {
          spokenReply = intent.spokenReply;
          const fullName = intent.fullName ? normalizePatientFullName(intent.fullName) : null;
          if (!fullName) {
            session.expectingPatientNumber = true;
            return say("Please say the fictional patient's complete first and last name, or a demo patient number.");
          }
          speech = `my name is ${fullName}`;
          break;
        }
        case "referral":
          spokenReply = intent.spokenReply;
          speech = `referral ${intent.choice}`;
          break;
        case "appointment":
          speech = `appointment ${intent.choice}`;
          break;
        case "choose_slot":
          speech = `book option ${intent.choice}`;
          break;
        case "availability":
          spokenReply = intent.spokenReply;
          session.offered = null;
          try {
            availabilityWindows(intent, now);
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            return say("I can search dates from today through the next 30 days. Please choose a date in that range.");
          }
          session.preference = { date: intent.date, period: intent.period };
          speech = "availability";
          break;
        case "handoff":
          return this.handoff(session);
        case "reschedule":
          return this.startRescheduling(session, now);
        case "unsupported":
          return say(`I cannot help with that request in this demo${this.patientAddress(session)}. No appointment was changed. Say availability or staff.`);
        case "clarify":
          return say(`I can look up a fictional patient, search by date and morning or afternoon, or propose an offered appointment${this.patientAddress(session)}. Please give one request at a time, or say staff.`);
      }
    }
    if (/^(book|reserve|option|slot)\b/i.test(speech)) {
      const optionSpeech = speech.replace(/^(book|reserve)\s+/i, "");
      const option = selection(optionSpeech, "option", 3)
        ?? selection(optionSpeech, "slot", 3) ?? selection(speech, "book", 3);
      if (!session.patientId || !session.selectedReferralId || !session.offered) {
        return say("First identify a demo patient, choose an active referral, and ask for availability before booking.");
      }
      const slot = option === null ? undefined : session.offered.slots[option - 1];
      if (!slot || session.offered.referralId !== session.selectedReferralId) {
        return say("Choose one of the offered options, for example book option one, or say availability to refresh.");
      }
      session.pending = this.createPending(session, slot, session.offered.clinicName);
      return say(this.confirmation(session.pending));
    }
    const appointmentNumber = selection(speech, "appointment", 3);
    if (appointmentNumber !== null && session.appointmentIds.length) {
      const id = session.appointmentIds[appointmentNumber - 1];
      if (!id) return say("That appointment was not offered. Say one of the offered appointment numbers.");
      return this.selectAppointment(session, id, now);
    }
    const patientNumber = selection(speech, "patient", 100);
    const fullName = patientNumber === null ? fullNameFromSpeech(speech) : null;
    if (patientNumber !== null || fullName !== null) {
      const resumeReschedule = session.rescheduleRequested && !session.patientId;
      session.patientId = null;
      session.patientFirstName = null;
      session.referralIds = [];
      session.selectedReferralId = null;
      session.offered = null;
      session.pending = null;
      session.awaitingMoreHelp = false;
      session.noSchedulableReferrals = false;
      session.rescheduleRequested = resumeReschedule;
      session.appointmentIds = [];
      session.selectedAppointment = null;
      session.preference = { date: null, period: null };
      session.context = { patient: null, clinicId: null, service: null };
      let patient: Patient | null;
      if (patientNumber !== null) {
        patient = await this.store.patient(`patient_${String(patientNumber).padStart(3, "0")}`);
      } else {
        if (!fullName) throw new Error("Full-name lookup is missing its name");
        const matches = await this.store.patientsByFullName(fullName);
        if (matches.length > 1) {
          session.expectingPatientNumber = true;
          return say("More than one demo patient matches that full name. Say the demo patient number, for example patient one, or staff. No patient was selected.");
        }
        patient = matches[0] ?? null;
      }
      if (!patient) {
        session.expectingPatientNumber = true;
        return say("That demo patient was not found. Say their fictional first and last name again, a demo patient number, or staff.");
      }
      const response = await this.selectPatient(session, patient, now);
      const firstName = patient.first_name.trim().replace(/^Demo\s+(?=\S)/i, "");
      const reply = this.withSpokenReply(
        { ...response, message: `Welcome, ${firstName}. ${response.message}` }, spokenReply,
      );
      if (this.conversationContextEnabled) {
        const greeting = new RegExp(
          `^(?:(?:welcome|hello|hi)[,\\s]+)?${firstName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[,!.\\s])`, "iu",
        );
        if (!greeting.test(reply.message)) return { ...reply, message: `Welcome, ${firstName}. ${reply.message}` };
      }
      return reply;
    }
    if (!session.patientId) {
      session.expectingPatientNumber = true;
      return say("Say a demo patient number, for example patient one, or the fictional patient's first and last name. Do not give real personal information.");
    }
    if (session.selectedAppointment && /^(availability|available|appointments?|repeat)[.!?]*$/i.test(speech)) {
      return this.describeRescheduling(session, now);
    }
    const referralNumber = selection(speech, "referral", 3);
    if (referralNumber !== null) {
      const id = session.referralIds[referralNumber - 1];
      if (!id) return say("That referral choice was not offered. Say one of the offered referral numbers or another patient number.");
      session.selectedAppointment = null;
      session.appointmentIds = [];
      session.rescheduleRequested = false;
      session.selectedReferralId = id;
      session.offered = null;
      session.preference = { date: null, period: null };
    } else if (!/^(availability|available|appointments?|repeat)[.!?]*$/i.test(speech)) {
      return say("Say availability, an offered referral number such as referral one, another patient number, or staff.");
    }
    if (!session.selectedReferralId) {
      if (this.conversationContextEnabled && session.noSchedulableReferrals) {
        session.expectingPatientNumber = true;
        return say(`This demo patient has no active referrals awaiting scheduling${this.patientAddress(session)}. Say another patient number or fictional full name, or staff.`);
      }
      return say("Choose an offered referral first, for example referral one.");
    }
    const patient = await this.store.patient(session.patientId);
    const referral = patient?.referrals.find((item) => item.referral_id === session.selectedReferralId && isSchedulableReferral(item));
    if (!referral) {
      session.selectedReferralId = null;
      session.referralIds = [];
      session.offered = null;
      return say("That referral is no longer active or available. Say the patient number again to refresh the referral list.");
    }
    return this.withSpokenReply(await this.describeReferral(session, referral, now), spokenReply);
  }

  private withSpokenReply(reply: Reply, spokenReply: string | undefined): Reply {
    if (!spokenReply || reply.transfer || reply.end
      || (!reply.message.startsWith("Welcome,") && !/\bOption \d+:/.test(reply.message))) {
      return reply;
    }
    const optionFacts = [...reply.message.matchAll(/\bOption (\d+): (.+?), 30 minutes\./g)];
    const referralFacts = [...reply.message.matchAll(/\bReferral (\d+): ([^,]+) at (.+?), from (.+?)\./g)];
    const clinic = / at (.+?), from .+?:/.exec(reply.message)?.[1];
    const missingOption = optionFacts.some(([, option, time]) =>
      !option || !time || !new RegExp(`\\bOption\\s+${option}\\b`, "i").test(spokenReply)
      || !spokenReply.toLocaleLowerCase().includes(time.toLocaleLowerCase()));
    const missingReferral = referralFacts.some(([, option, service, name, source]) =>
      !option || !service || !name || !source
      || !new RegExp(`\\bReferral\\s+${option}\\b`, "i").test(spokenReply)
      || ![service, name, source].every((fact) => spokenReply.toLocaleLowerCase().includes(fact.toLocaleLowerCase())));
    if ((!optionFacts.length && !referralFacts.length)
      || missingOption || missingReferral
      || (clinic && !spokenReply.toLocaleLowerCase().includes(clinic.toLocaleLowerCase()))) {
      log("warn", "agent_spoken_reply_rejected", { reason: "missing_grounded_detail" });
      return reply;
    }
    return { ...reply, message: spokenReply };
  }

  private patientAddress(session: Session): string {
    return this.conversationContextEnabled && session.patientFirstName ? `, ${session.patientFirstName}` : "";
  }

  private moreHelpPrompt(session: Session): string {
    return `Is there anything else I can help you with${this.patientAddress(session)}? Say yes or no.`;
  }

  private createPending(session: Session, slot: AppointmentSlot, clinicName: string): PendingBooking {
    if (!session.patientId || !session.selectedReferralId) throw new Error("Cannot propose without a patient and referral");
    const appointment = session.selectedAppointment;
    if (appointment) {
      if (appointment.referralId !== session.selectedReferralId) throw new Error("Rescheduling referral changed");
      return {
        kind: "reschedule", slot, clinicName, submitted: false,
        request: {
          rescheduleId: randomUUID(), patientId: session.patientId, referralId: appointment.referralId,
          clinicId: slot.clinic_id, slotId: slot.id, originalAppointmentAt: appointment.appointmentAt,
          originalBookingId: appointment.bookingId, originalSlotId: appointment.slotId,
        },
      };
    }
    return {
      kind: "book", slot, clinicName, submitted: false,
      request: {
        bookingId: randomUUID(), patientId: session.patientId, referralId: session.selectedReferralId,
        clinicId: slot.clinic_id, slotId: slot.id,
      },
    };
  }

  private isSelectedAppointment(session: Session, referral: Referral, now: number): boolean {
    const selected = session.selectedAppointment;
    const booking = referral.scheduling.booking;
    return Boolean(selected && selected.referralId === referral.referral_id
      && referral.status === "scheduled" && referral.scheduling.status === "scheduled"
      && referral.scheduling.appointment_at === selected.appointmentAt
      && Date.parse(selected.appointmentAt) > now && !referral.scheduling.rescheduling
      && (booking?.id ?? null) === selected.bookingId && (booking?.slot_id ?? null) === selected.slotId
      && (!booking || (booking.state === "confirmed" && booking.clinic_id === referral.destination_clinic_id)));
  }

  private async startRescheduling(session: Session, now: number): Promise<Reply> {
    session.rescheduleRequested = true;
    session.awaitingMoreHelp = false;
    session.offered = null;
    session.selectedAppointment = null;
    session.appointmentIds = [];
    if (!session.patientId) {
      session.expectingPatientNumber = true;
      return say("To reschedule, first say a demo patient number or fictional full name.");
    }
    const patient = await this.store.patient(session.patientId);
    if (!patient) return say("The selected demo patient is no longer available. Say the patient number again, or staff.");
    const appointments = patient.referrals.filter((referral) => referral.status === "scheduled"
      && referral.scheduling.status === "scheduled" && referral.scheduling.appointment_at
      && (Date.parse(referral.scheduling.appointment_at) > now || referral.scheduling.rescheduling));
    if (!appointments.length) {
      session.rescheduleRequested = false;
      return say("This demo patient has no upcoming scheduled appointments to reschedule. Say another patient number or staff.");
    }
    session.appointmentIds = appointments.map((referral) => referral.referral_id);
    if (appointments.length === 1 && appointments[0]) {
      return this.selectAppointment(session, appointments[0].referral_id, now);
    }
    const choices = await Promise.all(appointments.map(async (referral, index) => {
      const clinic = await this.store.clinic(referral.destination_clinic_id);
      if (!referral.scheduling.appointment_at) throw new Error("Scheduled appointment has no time");
      return `Appointment ${index + 1}: ${referral.service.replaceAll("_", " ")} at ${clinic.name}, ${this.describeTime(referral.scheduling.appointment_at)}.`;
    }));
    return say(`${choices.join(" ")} Say an offered appointment number to reschedule, or staff.`);
  }

  private async selectAppointment(session: Session, referralId: string, now: number): Promise<Reply> {
    if (!session.patientId || !session.appointmentIds.includes(referralId)) {
      return say("Choose an offered appointment before rescheduling.");
    }
    const patient = await this.store.patient(session.patientId);
    const referral = patient?.referrals.find((item) => item.referral_id === referralId);
    const move = referral?.scheduling.rescheduling;
    if (referral && move) {
      session.selectedReferralId = referralId;
      session.selectedAppointment = {
        referralId, appointmentAt: move.original_appointment_at,
        bookingId: move.original_booking?.id ?? null, slotId: move.original_booking?.slot_id ?? null,
      };
      return this.reschedulingReply(session, await this.store.reschedule({
        rescheduleId: move.id, patientId: session.patientId, referralId,
        clinicId: move.clinic_id, slotId: move.slot_id, originalAppointmentAt: move.original_appointment_at,
        originalBookingId: move.original_booking?.id ?? null, originalSlotId: move.original_booking?.slot_id ?? null,
      }));
    }
    const appointmentAt = referral?.scheduling.appointment_at;
    const booking = referral?.scheduling.booking;
    if (!referral || referral.status !== "scheduled" || referral.scheduling.status !== "scheduled"
      || !appointmentAt || Date.parse(appointmentAt) <= now
      || (booking && (booking.state !== "confirmed" || booking.clinic_id !== referral.destination_clinic_id))) {
      session.appointmentIds = [];
      return say("That appointment changed or cannot be rescheduled. Say reschedule to refresh, or staff.");
    }
    session.selectedAppointment = {
      referralId, appointmentAt, bookingId: booking?.id ?? null, slotId: booking?.slot_id ?? null,
    };
    session.selectedReferralId = referralId;
    session.appointmentIds = [];
    session.preference = { date: null, period: null };
    return this.describeRescheduling(session, now);
  }

  private async describeRescheduling(session: Session, now: number): Promise<Reply> {
    const appointment = session.selectedAppointment;
    if (!session.patientId || !appointment) throw new Error("No appointment selected for rescheduling");
    const patient = await this.store.patient(session.patientId);
    const referral = patient?.referrals.find((item) => item.referral_id === appointment.referralId);
    if (!referral || !this.isSelectedAppointment(session, referral, now)) {
      session.selectedAppointment = null;
      session.offered = null;
      return say("That appointment changed or cannot be rescheduled. Say reschedule to refresh, or staff.");
    }
    let windows: AvailabilityWindow[];
    try {
      windows = availabilityWindows(session.preference, now);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      session.offered = null;
      return say("The requested date is no longer in the search range. Ask for a date within the next 30 days.");
    }
    const clinic = await this.store.clinic(referral.destination_clinic_id);
    const slots = (await this.store.availability(clinic.id, referral.service, now, windows))
      .filter((slot) => Date.parse(slot.starts_at) !== Date.parse(appointment.appointmentAt));
    session.offered = { referralId: referral.referral_id, clinicName: clinic.name, slots };
    session.context = { ...session.context, clinicId: clinic.id, service: referral.service };
    const current = `Your current demo appointment is ${referral.service.replaceAll("_", " ")} at ${clinic.name} on ${this.describeTime(appointment.appointmentAt)}.`;
    if (!slots.length) return say(`${current} No replacement times are available. Your appointment has not changed. Say availability or staff.`);
    const descriptions = slots.map((slot, index) => `Option ${index + 1}: ${this.describeSlot(slot)}, 30 minutes.`);
    return say(`${current} ${descriptions.join(" ")} Say book option one, two, or three as offered. I will ask you to confirm before changing the appointment.`);
  }

  private handoff(session: Session): Reply {
    session.pending = null;
    session.offered = null;
    return say("I will try to connect you to staff. For an emergency, call your local emergency number.", true);
  }

  // Interpretation never writes to the store — at most propose_booking stages
  // a session-only PendingBooking — so a failed or invalid model response can
  // safely become a reprompt; a staged proposal simply lands on the
  // deterministic confirmation gate next turn. Model-guard limits stay
  // terminal by design.
  private async tryInterpret(session: Session, speech: string, now: number): Promise<ReferralIntent | null> {
    try {
      return await this.interpret(session, speech, now);
    } catch (error) {
      if (error instanceof ModelUsageLimitError) throw error;
      return null;
    }
  }

  private async interpret(session: Session, speech: string, now: number): Promise<ReferralIntent> {
    if (!this.interpreter) throw new Error("Natural-language interpretation is not configured");
    return referralIntentSchema.parse(await this.interpreter.interpret({
      speech,
      localDate: Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(CLINIC_TIME_ZONE).toPlainDate().toString(),
      timeZone: CLINIC_TIME_ZONE,
      patientSelected: session.patientId !== null,
      referralSelected: session.selectedReferralId !== null,
      referralCount: session.referralIds.length,
      appointmentCount: session.appointmentIds.length,
      rescheduling: session.selectedAppointment !== null,
      preference: { ...session.preference },
      pendingConfirmation: session.pending ? {
        localTime: this.describeSlot(session.pending.slot), submitted: session.pending.submitted,
      } : null,
      slots: session.offered?.slots.map((slot, index) => ({ option: index + 1, slotId: slot.id, localTime: this.describeSlot(slot) })) ?? [],
    }, this.agentTools(session, now)));
  }

  // Agent-loop tools. identify_patient and search_availability are phase-1
  // read-only observers. propose_booking stages at most one booking or
  // rescheduling proposal in the session and never touches the store. A
  // separate confirmation in respond() is required before either write. Proposals
  // accept only slot ids the server issued during this call (the offered slots
  // or a search_availability observation), so invented ids are structurally
  // inert. Each call is logged by tool name, outcome and duration only; speech
  // and arguments are never logged.
  private agentTools(session: Session, now: number): ReferralAgentTools {
    const observed = <Args, T extends { outcome: string }>(
      tool: "identify_patient" | "search_availability" | "propose_booking",
      work: (args: Args) => Promise<T>,
    ) => async (args: Args): Promise<T> => {
      const start = performance.now();
      try {
        const result = await work(args);
        log("info", "agent_tool_observed", {
          tool, outcome: result.outcome, durationMs: Math.round(performance.now() - start),
        });
        return result;
      } catch (error) {
        log("error", "agent_tool_failed", {
          tool, durationMs: Math.round(performance.now() - start), error: errorDetails(error),
        });
        throw error;
      }
    };
    // Slot ids the model may propose: server-issued within this call only.
    const knownSlots = new Map<string, { slot: AppointmentSlot; clinicName: string }>();
    if (session.offered && session.offered.referralId === session.selectedReferralId) {
      for (const slot of session.offered.slots) knownSlots.set(slot.id, { slot, clinicName: session.offered.clinicName });
    }
    return {
      identifyPatient: observed("identify_patient", async (args: IdentifyPatientArgs) => {
        let patient: Patient | null = null;
        if (args.patientNumber !== null) {
          patient = await this.store.patient(`patient_${String(args.patientNumber).padStart(3, "0")}`);
        } else if (args.fullName !== null) {
          const fullName = normalizePatientFullName(args.fullName);
          if (!fullName) return { outcome: "not_found" as const };
          const matches = await this.store.patientsByFullName(fullName);
          if (matches.length > 1) return { outcome: "ambiguous" as const };
          patient = matches[0] ?? null;
        }
        if (!patient) return { outcome: "not_found" as const };
        const schedulableReferrals = await Promise.all(patient.referrals.filter(isSchedulableReferral)
          .map(async (referral, index) => ({
            option: index + 1,
            service: referral.service,
            clinicName: (await this.store.clinic(referral.destination_clinic_id)).name,
            sourceHospital: referral.source_hospital,
          })));
        return {
          outcome: "found" as const,
          firstName: patient.first_name.trim().replace(/^Demo\s+(?=\S)/i, ""),
          schedulableReferrals,
        };
      }),
      searchAvailability: observed("search_availability", async (preference: AvailabilityPreference) => {
        if (!session.patientId || !session.selectedReferralId) {
          return { outcome: "no_referral_selected" as const };
        }
        const patient = await this.store.patient(session.patientId);
        const referral = patient?.referrals.find((item) =>
          item.referral_id === session.selectedReferralId
          && (session.selectedAppointment ? this.isSelectedAppointment(session, item, now) : isSchedulableReferral(item)));
        if (!referral) return { outcome: "no_referral_selected" as const };
        let windows: AvailabilityWindow[];
        try {
          windows = availabilityWindows(preference, now);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          return { outcome: "date_out_of_range" as const };
        }
        const clinic = await this.store.clinic(referral.destination_clinic_id);
        const slots = (await this.store.availability(clinic.id, referral.service, now, windows))
          .filter((slot) => !session.selectedAppointment
            || Date.parse(slot.starts_at) !== Date.parse(session.selectedAppointment.appointmentAt));
        for (const slot of slots) knownSlots.set(slot.id, { slot, clinicName: clinic.name });
        return {
          outcome: "ok" as const, clinicName: clinic.name, service: referral.service,
          slots: slots.map((slot, index) => ({ option: index + 1, slotId: slot.id, localTime: this.describeSlot(slot) })),
        };
      }),
      proposeBooking: observed("propose_booking", async ({ slotId }: ProposeBookingArgs) => {
        if (session.pending) return { outcome: "confirmation_pending" as const };
        if (!session.patientId || !session.selectedReferralId) {
          return { outcome: "no_referral_selected" as const };
        }
        const known = knownSlots.get(slotId);
        if (!known) return { outcome: "unknown_slot" as const };
        const patient = await this.store.patient(session.patientId);
        const referral = patient?.referrals.find((item) =>
          item.referral_id === session.selectedReferralId
          && (session.selectedAppointment ? this.isSelectedAppointment(session, item, now) : isSchedulableReferral(item)));
        if (!referral || referral.destination_clinic_id !== known.slot.clinic_id || referral.service !== known.slot.service) {
          return { outcome: "no_referral_selected" as const };
        }
        session.pending = this.createPending(session, known.slot, known.clinicName);
        return {
          outcome: "proposed" as const, clinicName: known.clinicName,
          service: known.slot.service, localTime: this.describeSlot(known.slot),
        };
      }),
    };
  }

  private async selectPatient(session: Session, patient: Patient, now: number): Promise<Reply> {
    session.patientId = patient.id;
    session.patientFirstName = patient.first_name.trim().replace(/^Demo\s+(?=\S)/i, "");
    session.context = {
      patient: `${patient.first_name.trim().replace(/^Demo\s+(?=\S)/i, "")} ${patient.last_name.trim()}`,
      clinicId: null, service: null,
    };
    const referrals = patient.referrals.filter(isSchedulableReferral);
    session.referralIds = referrals.map((referral) => referral.referral_id);
    session.noSchedulableReferrals = referrals.length === 0;
    if (session.rescheduleRequested) return this.startRescheduling(session, now);
    const hasAppointments = patient.referrals.some((referral) => referral.status === "scheduled"
      && referral.scheduling.status === "scheduled" && referral.scheduling.appointment_at
      && (Date.parse(referral.scheduling.appointment_at) > now || referral.scheduling.rescheduling));
    if (!referrals.length) {
      session.expectingPatientNumber = true;
      return say(`This demo patient has no active referrals awaiting scheduling. ${hasAppointments ? "Say reschedule for an existing demo appointment, or " : "Say "}another patient number or fictional full name, or staff.`);
    }
    if (referrals.length === 1 && referrals[0]) {
      session.selectedReferralId = referrals[0].referral_id;
      const reply = await this.describeReferral(session, referrals[0], now);
      return hasAppointments ? { ...reply, message: `${reply.message} Say reschedule for an existing demo appointment.` } : reply;
    }
    const choices = await Promise.all(referrals.map(async (referral, index) => {
      const clinic = await this.store.clinic(referral.destination_clinic_id);
      return `Referral ${index + 1}: ${referral.service.replaceAll("_", " ")} at ${clinic.name}, from ${referral.source_hospital}.`;
    }));
    return say(`${choices.join(" ")} Say referral one, referral two, or referral three as applicable.${hasAppointments ? " Say reschedule for an existing demo appointment." : ""}`);
  }

  private async describeReferral(session: Session, referral: Referral, now: number): Promise<Reply> {
    session.context = {
      ...session.context, clinicId: referral.destination_clinic_id, service: referral.service,
    };
    const intent = referral.scheduling.booking;
    if (intent?.state === "pending") {
      if (!session.patientId) throw new Error("Cannot resume a booking without a selected patient");
      return this.bookingReply(session, await this.store.book({
        bookingId: intent.id, patientId: session.patientId, referralId: referral.referral_id,
        clinicId: intent.clinic_id, slotId: intent.slot_id,
      }));
    }
    const clinic = await this.store.clinic(referral.destination_clinic_id);
    if (!clinic.services.includes(referral.service)) throw new Error("Referral service is not supported by its clinic");
    let windows: AvailabilityWindow[];
    try {
      windows = availabilityWindows(session.preference, now);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      session.offered = null;
      session.preference = { date: null, period: null };
      return say("The requested date is no longer in the search range. Say availability to start a new search, or give a date within the next 30 days.");
    }
    const slots = await this.store.availability(clinic.id, referral.service, now, windows);
    session.offered = { referralId: referral.referral_id, clinicName: clinic.name, slots };
    const preference = [session.preference.date, session.preference.period].filter(Boolean).join(" ");
    const context = `For ${referral.service.replaceAll("_", " ")} at ${clinic.name}, from ${referral.source_hospital}${preference ? `, requested ${preference}` : ""}:`;
    if (!slots.length) return say(`${context} no future demo slots are listed. Ask staff for help, or say another patient number.`);
    const descriptions = slots.map((slot, index) => {
      return `Option ${index + 1}: ${this.describeSlot(slot)}, 30 minutes.`;
    });
    return say(`${context} ${descriptions.join(" ")} To book, say book option one, two, or three as offered. I will ask you to confirm before reserving it. Or say availability to refresh, another patient number, or staff.`);
  }

  private describeSlot(slot: AppointmentSlot): string {
    return this.describeTime(slot.starts_at, slot.time_zone);
  }

  private describeTime(instant: string, timeZone: string = CLINIC_TIME_ZONE): string {
    return new Intl.DateTimeFormat("en-US", {
      timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "short",
    }).format(new Date(instant));
  }

  private confirmation(pending: PendingBooking): string {
    if (pending.kind === "reschedule") {
      return `Shall I move your demo appointment from ${this.describeTime(pending.request.originalAppointmentAt)} to ${pending.slot.service.replaceAll("_", " ")} at ${pending.clinicName} on ${this.describeSlot(pending.slot)}, for 30 minutes? Say yes to confirm or no to discard this change.`;
    }
    return `Shall I book ${pending.slot.service.replaceAll("_", " ")} at ${pending.clinicName} on ${this.describeSlot(pending.slot)}, for 30 minutes? Say yes to confirm or no to discard this demo booking.`;
  }

  private reschedulingReply(session: Session, result: RescheduleResult): Reply {
    session.pending = null;
    session.offered = null;
    session.appointmentIds = [];
    if (result.status === "rescheduled") {
      session.selectedAppointment = null;
      session.selectedReferralId = null;
      session.rescheduleRequested = false;
      session.awaitingMoreHelp = true;
      return say(`Your demo appointment is rescheduled at ${result.clinicName} on ${this.describeSlot(result.slot)}, for 30 minutes. This is not a real appointment. ${this.moreHelpPrompt(session)}`);
    }
    if (result.status === "slot_unavailable") {
      return say("That replacement time is no longer available. Your original demo appointment was not changed. Say availability to choose another time, or staff.");
    }
    session.selectedAppointment = null;
    session.selectedReferralId = null;
    session.rescheduleRequested = false;
    if (result.status === "reschedule_in_progress") {
      return say("An earlier change is still being checked. No additional change was made. Say reschedule to check it, or staff.");
    }
    return say("That appointment changed or cannot be rescheduled. No additional change was made. Say reschedule to refresh, or staff.");
  }

  private bookingReply(session: Session, result: BookingResult): Reply {
    session.pending = null;
    session.offered = null;
    session.awaitingMoreHelp = false;
    if (result.status === "booked") {
      session.selectedReferralId = null;
      session.referralIds = [];
      session.awaitingMoreHelp = true;
      return say(`Your demo appointment is booked at ${result.clinicName} on ${this.describeSlot(result.slot)}, for 30 minutes. This is not a real appointment. ${this.moreHelpPrompt(session)}`);
    }
    if (result.status === "slot_unavailable") {
      return say("That slot is no longer available. No appointment was booked. Say availability to choose another time.");
    }
    session.selectedReferralId = null;
    session.referralIds = [];
    if (result.status === "booking_in_progress") {
      return say("An earlier booking for this referral is still being checked. No additional booking was made. Say the patient number again to check it, or staff.");
    }
    if (result.status === "already_scheduled") {
      return say("This referral already has an appointment. No additional booking was made. Say another patient number or staff.");
    }
    return say("That referral changed or is no longer available for scheduling. No appointment was booked. Say the patient number again to refresh, or staff.");
  }
}
