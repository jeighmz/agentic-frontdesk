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
  assert.equal(config.referrals.openai, null);
  assert.throws(() => readConfig({ ...baseEnv, REFERRAL_AI_ENABLED: "true" }));
  const enabled = readConfig({
    ...baseEnv, REFERRAL_AI_ENABLED: "true",
    AZURE_OPENAI_ENDPOINT: "https://openai.example.com", AZURE_OPENAI_DEPLOYMENT: "test-deployment",
  });
  if (enabled.MODE !== "referrals-demo") throw new Error("Unexpected mode");
  assert.ok(enabled.referrals.openai);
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
  assert.deepEqual(await interpret("I need to reschedule"), { action: "unsupported" });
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
