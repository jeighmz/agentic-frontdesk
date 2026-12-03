import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, mock, test } from "node:test";
import { readConfig } from "../src/config.ts";
import { MemoryReferralStore, seededMemoryReferralStore } from "../src/memory-referral-store.ts";
import { DemoReferralAgent } from "../src/referral-demo-agent.ts";
import { ReferralFrontdesk } from "../src/referral-frontdesk.ts";
import { generateClinics, generatePatients } from "../src/scripts/demo-data.ts";
import { generateAvailability } from "../src/availability.ts";
import { isSchedulableReferral } from "../src/referral-models.ts";
import type { ReferralAgentTools, ReferralContext } from "../src/referral-interpreter.ts";
import { bookReferral } from "../src/booking.ts";
import { rescheduleReferral } from "../src/rescheduling.ts";
import { memoryBookingDocuments } from "./test-support/booking-documents.ts";

const asOf = "2026-11-18T23:00:00.000Z";
const now = Date.parse(asOf);

beforeEach(() => {
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
  mock.method(console, "warn", () => {});
});
afterEach(() => mock.restoreAll());

const baseEnv = {
  MODE: "referrals-demo",
  PUBLIC_BASE_URL: "https://voice.example.com",
  TWILIO_AUTH_TOKEN: "synthetic-test-token",
};

test("referrals-demo mode needs no cloud configuration and AI stays opt-in", () => {
  const config = readConfig(baseEnv);
  assert.equal(config.MODE, "referrals-demo");
  if (config.MODE !== "referrals-demo") throw new Error("Unexpected mode");
  assert.equal(config.referrals.REFERRAL_AI_ENABLED, false);
  assert.equal(config.referrals.REFERRAL_CONVERSATION_CONTEXT_ENABLED, false);
  assert.equal(config.referrals.openai, null);
  assert.throws(() => readConfig({ ...baseEnv, REFERRAL_AI_ENABLED: "true" }));
  assert.throws(() => readConfig({ ...baseEnv, REFERRAL_CONVERSATION_CONTEXT_ENABLED: "yes" }));
  const enabled = readConfig({
    ...baseEnv, REFERRAL_AI_ENABLED: "true",
    AZURE_OPENAI_ENDPOINT: "https://openai.example.com", AZURE_OPENAI_DEPLOYMENT: "test-deployment",
  });
  if (enabled.MODE !== "referrals-demo") throw new Error("Unexpected mode");
  assert.ok(enabled.referrals.openai);
  const contextEnabled = readConfig({ ...baseEnv, REFERRAL_CONVERSATION_CONTEXT_ENABLED: "true" });
  if (contextEnabled.MODE !== "referrals-demo") throw new Error("Unexpected mode");
  assert.equal(contextEnabled.referrals.REFERRAL_CONVERSATION_CONTEXT_ENABLED, true);
});

test("the seeded memory store mirrors Cosmos lookup, availability and monitor semantics", async () => {
  const store = seededMemoryReferralStore(asOf);
  const patient = await store.patient("patient_001");
  assert.ok(patient);
  assert.equal(await store.patient("patient_999"), null);
  const byName = await store.patientsByFullName(`${patient.first_name} ${patient.last_name}`);
  assert.ok(byName.some((match) => match.id === patient.id));
  await assert.rejects(store.patientsByFullName("single"), /first and last name/);
  const clinics = await store.listClinics();
  assert.equal(clinics.length, generateClinics().length);
  const clinic = clinics[0];
  assert.ok(clinic);
  const service = clinic.services[0];
  assert.ok(service);
  const slots = await store.availability(clinic.id, service, now);
  assert.ok(slots.length >= 1 && slots.length <= 3);
  for (const slot of slots) {
    assert.equal(slot.clinic_id, clinic.id);
    assert.equal(slot.service, service);
    assert.equal(slot.status, "available");
    assert.ok(Date.parse(slot.starts_at) > now);
  }
  const first = slots[0];
  assert.ok(first);
  const window = [{ start: first.starts_at, end: first.ends_at }];
  assert.deepEqual(await store.availability(clinic.id, service, now, window), [first]);
  const upcoming = await store.upcomingSlots(now, 10);
  assert.equal(upcoming.length, 10);
  const sorted = [...upcoming].sort((left, right) => left.starts_at.localeCompare(right.starts_at));
  assert.deepEqual(upcoming, sorted);
});

test("memory store bookings share the real ETag booking flow and replay idempotently", async () => {
  const clinics = generateClinics();
  const patients = generatePatients(clinics, 42, asOf);
  const store = new MemoryReferralStore(clinics, patients, generateAvailability(clinics, asOf), () => now);
  const patient = patients.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(patient);
  const referral = patient.referrals[0];
  assert.ok(referral);
  const [slot] = await store.availability(referral.destination_clinic_id, referral.service, now);
  assert.ok(slot);
  const request = {
    bookingId: randomUUID(), patientId: patient.id, referralId: referral.referral_id,
    clinicId: referral.destination_clinic_id, slotId: slot.id,
  };
  const booked = await store.book(request);
  assert.equal(booked.status, "booked");
  const replay = await store.book(request);
  assert.equal(replay.status, "booked");
  const stored = await store.patient(patient.id);
  assert.equal(stored?.referrals[0]?.status, "scheduled");
  assert.equal(stored?.referrals[0]?.scheduling.appointment_at, slot.starts_at);
  const remaining = await store.availability(referral.destination_clinic_id, referral.service, now);
  assert.ok(!remaining.some((item) => item.id === slot.id));
  const competing = await store.book({ ...request, bookingId: randomUUID() });
  assert.equal(competing.status, "already_scheduled");
});

test("the demo agent observes through tools and never guesses an intent", async () => {
  const calls: { tool: string; args: unknown }[] = [];
  let identifyOutcome: "found" | "not_found" | "ambiguous" = "found";
  let proposeOutcome: "proposed" | "unknown_slot" = "proposed";
  const tools: ReferralAgentTools = {
    async identifyPatient(args) {
      calls.push({ tool: "identify_patient", args });
      return identifyOutcome === "found"
        ? { outcome: "found", firstName: "Jane", schedulableReferrals: [] }
        : { outcome: identifyOutcome };
    },
    async searchAvailability(preference) {
      calls.push({ tool: "search_availability", args: preference });
      return preference.date === "2026-12-25"
        ? { outcome: "date_out_of_range" }
        : { outcome: "ok", clinicName: "Demo Clinic", service: "physical_therapy", slots: [] };
    },
    async proposeBooking(args) {
      calls.push({ tool: "propose_booking", args });
      return proposeOutcome === "proposed"
        ? { outcome: "proposed", clinicName: "Demo Clinic", service: "physical_therapy", localTime: "9:30 AM" }
        : { outcome: proposeOutcome };
    },
  };
  const agent = new DemoReferralAgent();
  const context: ReferralContext = {
    speech: "", localDate: "2026-11-18", timeZone: "America/New_York",
    patientSelected: false, referralSelected: false, referralCount: 0,
    appointmentCount: 0, rescheduling: false,
    preference: { date: null, period: null }, pendingConfirmation: null, slots: [],
  };
  const interpret = (speech: string, overrides: Partial<ReferralContext> = {}) =>
    agent.interpret({ ...context, speech, ...overrides }, tools);

  assert.deepEqual(await interpret("Hi, my name is Jane Doe"), { action: "patient_name", fullName: "jane doe" });
  identifyOutcome = "ambiguous";
  assert.deepEqual(await interpret("my name is Jane Doe"), { action: "clarify" });
  identifyOutcome = "found";
  assert.deepEqual(await interpret("I am patient number seven"), { action: "patient_number", patientNumber: 7 });
  assert.deepEqual(await interpret("do you have anything tomorrow morning"),
    { action: "availability", date: "2026-11-19", period: "morning" });
  assert.deepEqual(await interpret("is there anything on christmas",
    { preference: { date: "2026-12-25", period: null } }), { action: "clarify" });
  const offeredSlots = [
    { option: 1, slotId: "slot_demo_0900", localTime: "9 AM" },
    { option: 2, slotId: "slot_demo_0930", localTime: "9:30 AM" },
  ];
  assert.deepEqual(await interpret("the second one works", { slots: offeredSlots }), { action: "booking_proposed" });
  assert.deepEqual(calls.at(-1), { tool: "propose_booking", args: { slotId: "slot_demo_0930" } });
  proposeOutcome = "unknown_slot";
  assert.deepEqual(await interpret("the second one works", { slots: offeredSlots }), { action: "clarify" });
  proposeOutcome = "proposed";
  const beforeOutOfRange = calls.length;
  assert.deepEqual(await interpret("the third one works",
    { slots: [offeredSlots[0]!] }), { action: "clarify" });
  assert.equal(calls.length, beforeOutOfRange);
  assert.deepEqual(await interpret("I need to reschedule"), { action: "reschedule" });
  assert.deepEqual(await interpret("I have a question about my medication"), { action: "handoff" });
  assert.deepEqual(await interpret("blue bicycle"), { action: "clarify" });
  const pending = { pendingConfirmation: { localTime: "Thursday at 9 AM", submitted: false } };
  assert.deepEqual(await interpret("sounds good go ahead", pending), { action: "confirm_booking" });
  assert.deepEqual(await interpret("no don't book that", pending), { action: "decline_booking" });
  assert.deepEqual(await interpret("yes but could it be later", pending), { action: "clarify" });
  assert.deepEqual(await interpret("maybe", pending), { action: "clarify" });
  await assert.rejects(agent.interpret({ ...context, speech: "hello" }), /requires observation tools/);
  assert.ok(calls.every((call) => ["identify_patient", "search_availability", "propose_booking"].includes(call.tool)));
});

test("an end-to-end synthetic showcase call books through observation, proposal and confirmation", async (t) => {
  const entries: string[] = [];
  t.mock.method(console, "log", (entry: string) => entries.push(String(entry)));
  const clinics = generateClinics();
  const patients = generatePatients(clinics, 42, asOf);
  const store = new MemoryReferralStore(clinics, patients, generateAvailability(clinics, asOf), () => now);
  const patient = patients.find((item) => item.referrals.length === 1
    && isSchedulableReferral(item.referrals[0]!)
    && /^[a-z' -]+$/i.test(`${item.first_name} ${item.last_name}`));
  assert.ok(patient);
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent());
  await handler.handle("call", 0, "");
  const welcomed = await handler.handle("call", 1, `My name is ${patient.first_name} ${patient.last_name}`);
  assert.match(welcomed.reply.message, /^Welcome, /);
  const offered = await handler.handle("call", 2, "Do you have anything tomorrow morning?");
  assert.match(offered.reply.message, /requested 2026-11-19 morning/);
  assert.match(offered.reply.message, /Option 1/);
  const proposed = await handler.handle("call", 3, "The first one works for me");
  assert.match(proposed.reply.message, /Say yes to confirm/);
  const confirmed = await handler.handle("call", 4, "Sounds good, go ahead");
  assert.match(confirmed.reply.message, /Your demo appointment is booked/);
  const stored = await store.patient(patient.id);
  assert.equal(stored?.referrals[0]?.status, "scheduled");
  // The agentic loop is observable: tool observations were logged without speech.
  const observations = entries.filter((entry) => entry.includes("agent_tool_observed"));
  assert.ok(observations.some((entry) => entry.includes('"tool":"identify_patient"')));
  assert.ok(observations.some((entry) => entry.includes('"tool":"search_availability"')));
  assert.ok(observations.some((entry) => entry.includes('"tool":"propose_booking"') && entry.includes('"outcome":"proposed"')));
  assert.ok(observations.map((entry) => JSON.parse(entry) as { durationMs: number })
    .every((entry) => entry.durationMs >= 0));
  assert.ok(!observations.join().toLowerCase().includes(patient.first_name.toLowerCase()));
  // Each turn's agentic decision is logged with the backend model identifier.
  const decisions = entries.filter((entry) => entry.includes("agent_intent_decided"))
    .map((entry) => JSON.parse(entry) as { model: string; intentAction: string });
  assert.ok(decisions.every((entry) => entry.model === "deterministic-demo"));
  assert.deepEqual(decisions.map((entry) => entry.intentAction),
    ["patient_name", "availability", "booking_proposed", "confirm_booking"]);
  assert.ok(!entries.filter((entry) => entry.includes("agent_intent_decided")).join()
    .toLowerCase().includes(patient.first_name.toLowerCase()));
});

test("opt-in context resolves a patient number after a patient prompt without guessing an offered choice", async (t) => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const active = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(active);
  const patient52 = { ...structuredClone(active), id: "patient_052", patient_id: "patient_052" };
  const patient53 = { ...structuredClone(active), id: "patient_053", patient_id: "patient_053" };
  patient53.referrals[0]!.status = "completed";
  const store = new MemoryReferralStore(clinics, [patient52, patient53], generateAvailability(clinics, asOf), () => now);
  const book = t.mock.method(store, "book");
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent(), true);

  await handler.handle("call", 0, "");
  assert.match((await handler.handle("call", 1, "Who am I?")).reply.message, /No demo patient is selected/);
  assert.match((await handler.handle("call", 2, "patient 53")).reply.message, /no active referrals/);
  const identity = await handler.handle("call", 3, "Can you tell me who I am?");
  assert.match(identity.reply.message, new RegExp(`selected demo patient is ${patient53.first_name} ${patient53.last_name}`));
  assert.match(identity.reply.message, /not identity verification/);
  assert.doesNotMatch(identity.reply.message, /@example\.com/);
  assert.match((await handler.handle("call", 4, "availability")).reply.message, /no active referrals/);
  const selected = await handler.handle("call", 5, "52");
  assert.match(selected.reply.message, /Option 3:/);
  assert.equal(handler.context("call")?.patient, `${patient52.first_name} ${patient52.last_name}`);
  const ambiguous = await handler.handle("call", 6, "3");
  assert.match(ambiguous.reply.message, /specify an offered referral or appointment option/);
  assert.equal(book.mock.callCount(), 0);
  assert.match((await handler.handle("call", 7, "the third option")).reply.message, /Say yes to confirm/);
  assert.match((await handler.handle("call", 8, "53")).reply.message, /Say yes to confirm/);
  assert.equal(handler.context("call")?.patient, `${patient52.first_name} ${patient52.last_name}`);
  assert.equal(book.mock.callCount(), 0);
  assert.match((await handler.handle("call", 9, "yes")).reply.message, /Your demo appointment is booked/);
  await handler.handle("call", 9, "yes");
  assert.equal(book.mock.callCount(), 1);
});

test("conversation context remains opt-in", async () => {
  const store = seededMemoryReferralStore(asOf);
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent());
  await handler.handle("call", 0, "");
  const reply = await handler.handle("call", 1, "52");
  assert.match(reply.reply.message, /Please give one request at a time/);
  assert.equal(handler.context("call")?.patient, null);
});

test("bare numbers cannot select a referral or slot even if an interpreter would guess", async (t) => {
  const clinics = generateClinics();
  const patients = generatePatients(clinics, 42, asOf);
  const active = patients.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(active);
  const patient = { ...structuredClone(active), id: "patient_052", patient_id: "patient_052" };
  patient.referrals.push({ ...structuredClone(patient.referrals[0]!), referral_id: "ref_9001" });
  const store = new MemoryReferralStore(clinics, [patient], generateAvailability(clinics, asOf), () => now);
  const interpreter = { async interpret() { return { action: "referral" as const, choice: 1 }; } };
  const interpret = t.mock.method(interpreter, "interpret");
  const book = t.mock.method(store, "book");
  const handler = new ReferralFrontdesk(store, () => now, interpreter, true);

  await handler.handle("call", 0, "");
  assert.match((await handler.handle("call", 1, "fifty two")).reply.message, /Referral 1:/);
  assert.match((await handler.handle("call", 2, "one")).reply.message, /specify an offered referral/);
  assert.equal(interpret.mock.callCount(), 0);
  assert.equal(book.mock.callCount(), 0);
  assert.match((await handler.handle("call", 3, "referral one")).reply.message, /Option 1:/);
});

test("conversational replies use the current demo patient's first name only within that call", async (t) => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const active = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(active);
  const terry = { ...structuredClone(active), id: "patient_052", patient_id: "patient_052", first_name: "Terry" };
  const clair = { ...structuredClone(active), id: "patient_053", patient_id: "patient_053", first_name: "Demo Clair" };
  clair.referrals[0]!.status = "completed";
  const store = new MemoryReferralStore(clinics, [terry, clair], generateAvailability(clinics, asOf), () => now);
  const book = t.mock.method(store, "book");
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent(), true);

  await handler.handle("one", 0, "");
  const before = await handler.handle("one", 1, "blue bicycle");
  assert.doesNotMatch(before.reply.message, /Terry|Clair/);
  assert.match((await handler.handle("one", 2, "patient 53")).reply.message, /^Welcome, Clair\./);
  assert.match((await handler.handle("one", 3, "I don't like that")).reply.message, /appointment, Clair\./);
  assert.match((await handler.handle("one", 4, "availability")).reply.message, /scheduling, Clair\./);
  assert.match((await handler.handle("one", 5, "52")).reply.message, /^Welcome, Terry\./);
  const clarify = await handler.handle("one", 6, "blue bicycle");
  assert.match(clarify.reply.message, /appointment, Terry\./);
  assert.doesNotMatch(clarify.reply.message, /Clair/);
  assert.match((await handler.handle("one", 7, "cancel")).reply.message, /yet, Terry\./);
  const proposal = await handler.handle("one", 8, "book option one");
  assert.match(proposal.reply.message, /^Shall I book .*Say yes to confirm/);
  assert.doesNotMatch(proposal.reply.message, /Terry/);
  assert.equal((await handler.handle("one", 9, "maybe")).reply.message, proposal.reply.message);
  assert.equal(book.mock.callCount(), 0);
  const booked = await handler.handle("one", 10, "yes");
  assert.match(booked.reply.message, /anything else I can help you with, Terry\?/);
  assert.equal(book.mock.callCount(), 1);
  assert.match((await handler.handle("one", 11, "no")).reply.message, /front desk, Terry\./);

  await handler.handle("two", 0, "");
  assert.doesNotMatch((await handler.handle("two", 1, "blue bicycle")).reply.message, /Terry|Clair/);
  await handler.handle("two", 2, "patient 53");
  assert.match((await handler.handle("two", 3, "blue bicycle")).reply.message, /appointment, Clair\./);
  assert.match((await handler.handle("two", 4, "patient 99")).reply.message, /not found/);
  assert.doesNotMatch((await handler.handle("two", 5, "blue bicycle")).reply.message, /Terry|Clair/);

  const disabled = new ReferralFrontdesk(store, () => now, new DemoReferralAgent());
  await disabled.handle("three", 0, "");
  await disabled.handle("three", 1, "patient 53");
  assert.doesNotMatch((await disabled.handle("three", 2, "blue bicycle")).reply.message, /Clair/);
});

test("a model-phrased welcome retains the selected patient's name", async () => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const active = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(active?.referrals[0]);
  const patient = { ...structuredClone(active), id: "patient_052", patient_id: "patient_052", first_name: "Al" };
  const referral = patient.referrals[0]!;
  const store = new MemoryReferralStore(clinics, [patient], generateAvailability(clinics, asOf), () => now);
  const clinic = await store.clinic(referral.destination_clinic_id);
  const slots = await store.availability(clinic.id, referral.service, now);
  const details = slots.map((slot, index) => {
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: slot.time_zone, weekday: "long", year: "numeric", month: "long", day: "numeric",
      hour: "numeric", minute: "2-digit", timeZoneName: "short",
    }).format(new Date(slot.starts_at));
    return `Option ${index + 1}: ${time}, 30 minutes.`;
  }).join(" ");
  const spokenReply = `For ${referral.service.replaceAll("_", " ")} at ${clinic.name}, from ${referral.source_hospital}: ${details}`;
  const interpreter = { async interpret() { return { action: "patient_number" as const, patientNumber: 52, spokenReply }; } };
  const handler = new ReferralFrontdesk(store, () => now, interpreter, true);
  await handler.handle("call", 0, "");
  const reply = await handler.handle("call", 1, "Please find patient fifty two");
  assert.equal(reply.reply.message, `Welcome, Al. ${spokenReply}`);
});

test("a later call can reschedule a confirmed demo booking with separate confirmation", async (t) => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const patient = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(patient?.referrals[0]);
  const store = new MemoryReferralStore(clinics, [patient], generateAvailability(clinics, asOf), () => now);
  const move = t.mock.method(store, "reschedule");
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent(), true);
  await handler.handle("first", 0, "");
  await handler.handle("first", 1, patient.id);
  await handler.handle("first", 2, "book option one");
  assert.match((await handler.handle("first", 3, "yes")).reply.message, /appointment is booked/);
  const original = (await store.patient(patient.id))?.referrals[0]?.scheduling.appointment_at;
  assert.ok(original);
  assert.equal((await store.upcomingAppointments(now)).some((item) => item.startsAt === original), true);

  await handler.handle("callback", 0, "");
  assert.match((await handler.handle("callback", 1, "I want to reschedule")).reply.message, /first say a demo patient number/);
  const options = await handler.handle("callback", 2, patient.id);
  assert.match(options.reply.message, /current demo appointment.*Option 1/);
  const proposal = await handler.handle("callback", 3, "the second option");
  assert.match(proposal.reply.message, /move your demo appointment from .*Say yes to confirm/);
  assert.equal(move.mock.callCount(), 0);
  assert.equal((await handler.handle("callback", 4, "Would you say yes")).reply.message, proposal.reply.message);
  assert.equal((await handler.handle("callback", 5, '"yes"')).reply.message, proposal.reply.message);
  assert.equal(move.mock.callCount(), 0);
  assert.match((await handler.handle("callback", 6, "no")).reply.message, /original demo appointment was not changed/);
  assert.equal((await store.patient(patient.id))?.referrals[0]?.scheduling.appointment_at, original);
  await handler.handle("callback", 7, "book option one");
  const confirmed = await handler.handle("callback", 8, "yes");
  assert.match(confirmed.reply.message, /demo appointment is rescheduled/);
  assert.equal(move.mock.callCount(), 1);
  assert.deepEqual(await handler.handle("callback", 8, "yes"), confirmed);
  assert.equal(move.mock.callCount(), 1);
  const updated = (await store.patient(patient.id))?.referrals[0]?.scheduling.appointment_at;
  assert.ok(updated && updated !== original);
  const appointments = await store.upcomingAppointments(now);
  assert.deepEqual(appointments.map((item) => item.startsAt), [updated]);
});

test("rescheduling lists multiple upcoming appointments and excludes past or completed referrals", async (t) => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const source = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(source?.referrals[0]);
  const patient = structuredClone(source);
  const base = patient.referrals[0]!;
  base.status = "scheduled";
  base.scheduling.status = "scheduled";
  base.scheduling.appointment_at = "2026-11-20T15:00:00.000Z";
  const second = structuredClone(base);
  second.referral_id = "ref_9001";
  second.scheduling.appointment_at = "2026-11-21T15:00:00.000Z";
  const past = structuredClone(base);
  past.referral_id = "ref_9002";
  past.scheduling.appointment_at = "2026-11-17T15:00:00.000Z";
  patient.referrals = [base, second, past];
  const store = new MemoryReferralStore(clinics, [patient], generateAvailability(clinics, asOf), () => now);
  const move = t.mock.method(store, "reschedule");
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent());
  await handler.handle("call", 0, "");
  await handler.handle("call", 1, patient.id);
  const choices = await handler.handle("call", 2, "reschedule");
  assert.match(choices.reply.message, /Appointment 1:.*Appointment 2:/);
  assert.doesNotMatch(choices.reply.message, /Appointment 3:/);
  const selected = await handler.handle("call", 3, "appointment two");
  assert.match(selected.reply.message, /current demo appointment.*Option 1/);
  const proposed = await handler.handle("call", 4, "book option one");
  assert.match(proposed.reply.message, /Say yes to confirm/);
  await handler.handle("call", 5, "yes");
  assert.equal(move.mock.calls[0]?.arguments[0].referralId, second.referral_id);
  assert.equal((await store.patient(patient.id))?.referrals[0]?.scheduling.appointment_at, base.scheduling.appointment_at);
  assert.equal((await store.upcomingAppointments(now)).length, 2);
});

test("a callback resumes a previously confirmed interrupted reschedule", async () => {
  const clinics = generateClinics();
  const generated = generatePatients(clinics, 42, asOf);
  const patient = generated.find((item) => item.referrals.length === 1 && isSchedulableReferral(item.referrals[0]!));
  assert.ok(patient?.referrals[0]);
  const referral = patient.referrals[0];
  const slots = generateAvailability(clinics, asOf);
  const choices = slots.filter((slot) => slot.clinic_id === referral.destination_clinic_id && slot.service === referral.service);
  const [original, replacement] = choices;
  assert.ok(original && replacement);
  const documents = memoryBookingDocuments(clinics, [patient], slots);
  const bookingId = randomUUID();
  await bookReferral(documents.documents, {
    bookingId, patientId: patient.id, referralId: referral.referral_id, clinicId: original.clinic_id, slotId: original.id,
  }, () => now);
  const request = {
    rescheduleId: randomUUID(), patientId: patient.id, referralId: referral.referral_id,
    clinicId: original.clinic_id, slotId: replacement.id, originalAppointmentAt: original.starts_at,
    originalBookingId: bookingId, originalSlotId: original.id,
  };
  documents.setHook((event) => {
    if (event.container === "slots" && event.id === replacement.id && event.phase === "after") {
      throw new Error("Interrupted after slot claim");
    }
  });
  await assert.rejects(rescheduleReferral(documents.documents, request, () => now), /Interrupted/);
  const storedSlots = slots.map((slot) => documents.storedSlot(slot.id, slot.clinic_id));
  const store = new MemoryReferralStore(clinics, [documents.storedPatient(patient.id)], storedSlots, () => now);
  const handler = new ReferralFrontdesk(store, () => now, new DemoReferralAgent());
  await handler.handle("callback", 0, "");
  await handler.handle("callback", 1, patient.id);
  const recovered = await handler.handle("callback", 2, "reschedule");
  assert.match(recovered.reply.message, /demo appointment is rescheduled/);
  assert.equal((await store.patient(patient.id))?.referrals[0]?.scheduling.appointment_at, replacement.starts_at);
  assert.ok((await store.availability(original.clinic_id, original.service, now)).some((slot) => slot.id === original.id));
});
