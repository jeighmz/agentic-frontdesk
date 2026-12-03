import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { AzureOpenAI } from "openai";
import { readConfig } from "../src/config.ts";
import {
  AzureReferralInterpreter, type ProposeBookingResult, type ReferralAgentTools, type ReferralContext, type ReferralIntent,
} from "../src/referral-interpreter.ts";
import { AzurePlanner } from "../src/adapters.ts";
import { MODEL_REQUEST_LIMITS, ModelRequestGuard, ModelUsageLimitError } from "../src/model-guard.ts";

beforeEach(() => {
  mock.method(console, "log", () => {});
  mock.method(console, "error", () => {});
  mock.method(console, "warn", () => {});
});
afterEach(() => mock.restoreAll());

const config = {
  AZURE_OPENAI_ENDPOINT: "https://openai.example.com",
  AZURE_OPENAI_DEPLOYMENT: "test-deployment",
  AZURE_OPENAI_API_VERSION: "2024-10-21",
};
const cloudConfig = {
  ...config,
  AZURE_OPENAI_API_KEY: "synthetic-test-key",
  COSMOS_ENDPOINT: "https://cosmos.example.com", COSMOS_KEY: "synthetic-test-key",
  COSMOS_DATABASE: "test-db", COSMOS_CONTAINER: "test-container",
  ELASTICSEARCH_URL: "https://search.example.com", ELASTICSEARCH_API_KEY: "synthetic-test-key",
  ELASTICSEARCH_INDEX: "test-index",
};
const context: ReferralContext = {
  speech: "The second appointment works for me.",
  localDate: "2026-11-18", timeZone: "America/New_York",
  patientSelected: true, referralSelected: true, referralCount: 1,
  appointmentCount: 0, rescheduling: false,
  preference: { date: null, period: null },
  pendingConfirmation: null,
  slots: [
    { option: 1, slotId: "slot_demo_0900", localTime: "Thursday at 9 AM" },
    { option: 2, slotId: "slot_demo_0930", localTime: "Thursday at 9:30 AM" },
  ],
};
const intent: ReferralIntent = {
  action: "choose_slot", choice: 2,
};
const spokenIntent: ReferralIntent = { action: "availability", date: null, period: null };

function completion(value: unknown, finishReason = "tool_calls", name = "referral_intent", callCount = 1) {
  return {
    id: "synthetic-completion", object: "chat.completion", created: 0, model: "test-deployment",
    choices: [{
      index: 0, finish_reason: finishReason,
      message: {
        role: "assistant", content: null, refusal: null,
        tool_calls: Array.from({ length: callCount }, (_, index) => ({
          id: `synthetic-tool-${index}`, type: "function", function: { name, arguments: JSON.stringify({ intent: value }) },
        })),
      },
    }],
  };
}

function interpreter(response: unknown, status = 200, guard = new ModelRequestGuard()) {
  const requests: unknown[] = [];
  const sdk = new AzureOpenAI({
    endpoint: config.AZURE_OPENAI_ENDPOINT, apiVersion: config.AZURE_OPENAI_API_VERSION,
    apiKey: "synthetic-test-key", maxRetries: 0,
    fetch: async (_url, init) => {
      assert.equal(typeof init?.body, "string");
      requests.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });
    },
  });
  return { planner: new AzureReferralInterpreter(config, sdk, guard), requests, sdk };
}

function toolCall(name: string, args: unknown) {
  return {
    id: "synthetic-completion", object: "chat.completion", created: 0, model: "test-deployment",
    choices: [{
      index: 0, finish_reason: "tool_calls",
      message: {
        role: "assistant", content: null, refusal: null,
        tool_calls: [{ id: "synthetic-tool-0", type: "function", function: { name, arguments: JSON.stringify(args) } }],
      },
    }],
  };
}

function speakCall(message = "I found Pat and Demo Clinic. Option 1 is available.", decision = spokenIntent) {
  return toolCall("speak", { intent: decision, message });
}

type RequestBody = {
  tools: { function: { name: string } }[];
  tool_choice: unknown;
  messages: { role: string; content?: string | null }[];
  max_completion_tokens: number;
  parallel_tool_calls: boolean;
};

function agentInterpreter(responses: unknown[], guard = new ModelRequestGuard()) {
  const requests: RequestBody[] = [];
  const sdk = new AzureOpenAI({
    endpoint: config.AZURE_OPENAI_ENDPOINT, apiVersion: config.AZURE_OPENAI_API_VERSION,
    apiKey: "synthetic-test-key", maxRetries: 0,
    fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)) as RequestBody);
      const response = responses[requests.length - 1] ?? { error: { message: "No scripted response left" } };
      const status = requests.length <= responses.length ? 200 : 500;
      return new Response(JSON.stringify(response), { status, headers: { "content-type": "application/json" } });
    },
  });
  return { planner: new AzureReferralInterpreter(config, sdk, guard), requests };
}

function fakeTools(proposal: ProposeBookingResult = {
  outcome: "proposed", clinicName: "Demo Clinic", service: "physical_therapy", localTime: "Thursday at 9 AM",
}) {
  const calls: { tool: string; args: unknown }[] = [];
  const tools: ReferralAgentTools = {
    async identifyPatient(args) {
      calls.push({ tool: "identify_patient", args });
      return {
        outcome: "found", firstName: "Pat",
        schedulableReferrals: [{ option: 1, service: "physical_therapy", clinicName: "Demo Clinic", sourceHospital: "Demo Hospital" }],
      };
    },
    async searchAvailability(preference) {
      calls.push({ tool: "search_availability", args: preference });
      return {
        outcome: "ok", clinicName: "Demo Clinic", service: "physical_therapy",
        slots: [{ option: 1, slotId: "slot_demo_0900", localTime: "Thursday at 9 AM" }],
      };
    },
    async proposeBooking(args) {
      calls.push({ tool: "propose_booking", args });
      return proposal;
    },
  };
  return { tools, calls };
}

test("Azure routing without observation tools remains a bounded single function decision", async () => {
  const { planner, requests } = interpreter(completion(intent));
  assert.deepEqual(await planner.interpret(context), intent);
  assert.equal(requests.length, 1);
  const body = requests[0];
  assert.ok(typeof body === "object" && body !== null && "max_completion_tokens" in body);
  assert.ok(typeof body.max_completion_tokens === "number" && body.max_completion_tokens > 0 && body.max_completion_tokens <= 256);
  assert.ok("parallel_tool_calls" in body && body.parallel_tool_calls === false);
  assert.match(JSON.stringify(body), /referral_intent/);
  const azureStop = interpreter(completion(intent, "stop"));
  assert.deepEqual(await azureStop.planner.interpret(context), intent);
  assert.equal(azureStop.requests.length, 1);
});

test("malformed, truncated, fabricated and unknown tool decisions are rejected", async () => {
  for (const response of [
    completion({ ...intent, choice: 4 }),
    completion({ ...intent, action: "confirm" }),
    completion({ ...intent, slotId: "fabricated-slot" }),
    completion({ ...intent, patientNumber: 1 }),
    completion({ ...intent, choice: null }),
    completion(intent, "length"),
    completion(intent, "tool_calls", "book_appointment"),
    completion(intent, "tool_calls", "referral_intent", 2),
    { choices: [{ finish_reason: "stop", message: { content: "Your appointment is booked!" } }] },
  ]) {
    const { planner } = interpreter(response);
    await assert.rejects(planner.interpret(context));
  }
});

test("read-only observations feed a bounded agent loop that ends with a structured spoken response", async () => {
  const { tools, calls } = fakeTools();
  const { planner, requests } = agentInterpreter([
    toolCall("identify_patient", { patientNumber: 7, fullName: null }),
    speakCall(),
  ]);
  assert.deepEqual(await planner.interpret(context, tools), {
    ...spokenIntent, spokenReply: "I found Pat and Demo Clinic. Option 1 is available.",
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, [{ tool: "identify_patient", args: { patientNumber: 7, fullName: null } }]);
  const first = requests[0];
  assert.ok(first);
  assert.equal(first.tool_choice, "required");
  assert.deepEqual(first.tools.map((tool) => tool.function.name).sort(),
    ["identify_patient", "propose_booking", "search_availability", "speak"]);
  const second = requests[1];
  assert.ok(second);
  const observation = second.messages.find((message) => message.role === "tool");
  assert.ok(observation?.content?.includes('"outcome":"found"'));
  for (const body of requests) {
    assert.ok(body.max_completion_tokens > 0 && body.max_completion_tokens <= 256);
    assert.equal(body.parallel_tool_calls, false);
  }
  // Without tools the interpreter stays a forced single-shot classifier.
  const single = agentInterpreter([completion(intent)]);
  assert.deepEqual(await single.planner.interpret(context), intent);
  assert.equal(single.requests.length, 1);
  assert.deepEqual(single.requests[0]?.tools.map((tool) => tool.function.name), ["referral_intent"]);
  assert.deepEqual(single.requests[0]?.tool_choice, { type: "function", function: { name: "referral_intent" } });
});

test("speak requires observed data and rejects unsupported facts or booking claims", async () => {
  const { tools } = fakeTools();
  const ungrounded = agentInterpreter([speakCall()]);
  await assert.rejects(ungrounded.planner.interpret(context, tools), /requires non-empty observed tool evidence/);
  const overlong = agentInterpreter([
    toolCall("identify_patient", { patientNumber: 7, fullName: null }),
    speakCall("x".repeat(501)),
  ]);
  await assert.rejects(overlong.planner.interpret(context, tools));
  const fabricatedNumber = agentInterpreter([
    toolCall("identify_patient", { patientNumber: 7, fullName: null }),
    speakCall("Option 2 is available at Demo Clinic."),
  ]);
  await assert.rejects(fabricatedNumber.planner.interpret(context, tools), /number not present/);

  for (const message of [
    "I found Pat at Fictional Center. Option 9 is available.",
    "I booked your appointment.",
    "I found a booking_ref_fake for you.",
    "Your appointment is confirmed.",
  ]) {
    const invalid = agentInterpreter([
      toolCall("identify_patient", { patientNumber: 7, fullName: null }),
      speakCall(message),
    ]);
    await assert.rejects(invalid.planner.interpret(context, tools));
  }
});

test("the agent loop logs backend calls and decisions without caller or generated speech", async (t) => {
  const entries: string[] = [];
  t.mock.method(console, "log", (entry: string) => entries.push(String(entry)));
  const { planner } = agentInterpreter([
    toolCall("identify_patient", { patientNumber: 7, fullName: null }),
    speakCall(),
  ]);
  assert.deepEqual(await planner.interpret(context, fakeTools().tools), {
    ...spokenIntent, spokenReply: "I found Pat and Demo Clinic. Option 1 is available.",
  });
  const logged = entries.map((entry) => JSON.parse(entry));
  const modelCalls = logged.filter((entry) => entry.event === "agent_model_call_completed");
  assert.deepEqual(modelCalls.map((entry) => [entry.model, entry.attempt, entry.tool]), [
    ["test-deployment", 1, "identify_patient"],
    ["test-deployment", 2, "speak"],
  ]);
  assert.ok(modelCalls.every((entry) => entry.durationMs >= 0));
  const decided = logged.find((entry) => entry.event === "agent_intent_decided");
  assert.equal(decided?.model, "test-deployment");
  assert.equal(decided?.intentAction, "availability");
  assert.equal(decided?.toolCalls, 1);
  assert.ok(!entries.join().includes("second appointment"));
  assert.ok(!entries.join().includes("I found Pat"));
  assert.ok(!entries.join().includes("patientNumber"));
  // A successful proposal is also a logged decision ending the loop.
  entries.length = 0;
  const { planner: proposing } = agentInterpreter([toolCall("propose_booking", { slotId: "slot_demo_0900" })]);
  assert.deepEqual(await proposing.interpret(context, fakeTools().tools), { action: "booking_proposed" });
  const proposal = entries.map((entry) => JSON.parse(entry)).find((entry) => entry.event === "agent_intent_decided");
  assert.equal(proposal?.intentAction, "booking_proposed");
  assert.equal(proposal?.toolCalls, 1);
  // Caller speech and tool arguments never reach the logs.
  assert.ok(!entries.join().includes("second appointment"));
  assert.ok(!entries.join().includes("slot_demo_0900"));
});

test("the per-turn budget forces the final model call to the terminal speak tool", async () => {
  const observations = Array.from({ length: MODEL_REQUEST_LIMITS.perTurn - 1 }, () =>
    toolCall("search_availability", { date: null, period: null }));
  const { tools, calls } = fakeTools();
  const { planner, requests } = agentInterpreter([...observations, speakCall("I found 1 opening for Thursday at 9 AM.")]);
  assert.deepEqual(await planner.interpret(context, tools), {
    ...spokenIntent, spokenReply: "I found 1 opening for Thursday at 9 AM.",
  });
  assert.equal(requests.length, MODEL_REQUEST_LIMITS.perTurn);
  assert.equal(calls.length, MODEL_REQUEST_LIMITS.perTurn - 1);
  for (const body of requests.slice(0, -1)) assert.equal(body.tool_choice, "required");
  assert.deepEqual(requests.at(-1)?.tool_choice, { type: "function", function: { name: "speak" } });
  // A model that keeps observing past the budget is rejected, never retried.
  const defiant = agentInterpreter([...observations, toolCall("search_availability", { date: null, period: null })]);
  await assert.rejects(defiant.planner.interpret(context, fakeTools().tools), /forced terminal tool/);
  assert.equal(defiant.requests.length, MODEL_REQUEST_LIMITS.perTurn);
});

test("a successful proposal ends the agent loop at once with a server-synthesized outcome", async () => {
  const { tools, calls } = fakeTools();
  const { planner, requests } = agentInterpreter([
    toolCall("propose_booking", { slotId: "slot_demo_0930" }),
  ]);
  assert.deepEqual(await planner.interpret(context, tools), { action: "booking_proposed" });
  // The loop exits on the staged proposal: no further model call observes it.
  assert.equal(requests.length, 1);
  assert.deepEqual(calls, [{ tool: "propose_booking", args: { slotId: "slot_demo_0930" } }]);
  // A failed proposal is just an observation; the loop continues to an intent.
  const declined = fakeTools({ outcome: "unknown_slot" });
  const retry = agentInterpreter([
    toolCall("propose_booking", { slotId: "slot_invented" }),
    speakCall("I could not match that slot."),
  ]);
  assert.equal((await retry.planner.interpret(context, declined.tools)).action, spokenIntent.action);
  assert.equal(retry.requests.length, 2);
  const observation = retry.requests[1]?.messages.find((message) => message.role === "tool");
  assert.ok(observation?.content?.includes('"outcome":"unknown_slot"'));
  // The model can never claim booking_proposed itself through referral_intent.
  const forged = interpreter(completion({ action: "booking_proposed" }));
  await assert.rejects(forged.planner.interpret(context, fakeTools().tools));
});

test("invalid or unknown observation calls are rejected before any tool executes", async () => {
  for (const response of [
    toolCall("identify_patient", { patientNumber: null, fullName: null }),
    toolCall("identify_patient", { patientNumber: 3, fullName: "Pat Doe" }),
    toolCall("identify_patient", { patientNumber: 101, fullName: null }),
    toolCall("identify_patient", { patientNumber: 3, fullName: null, extra: true }),
    toolCall("search_availability", { date: "tomorrow", period: null }),
    toolCall("search_availability", { date: null, period: "midnight" }),
    toolCall("propose_booking", { slotId: "" }),
    toolCall("propose_booking", {}),
    toolCall("propose_booking", { slotId: "slot_demo_0900", extra: true }),
    toolCall("answer_faq", { query: "parking" }),
  ]) {
    const { tools, calls } = fakeTools();
    const { planner } = agentInterpreter([response, speakCall()]);
    await assert.rejects(planner.interpret(context, tools));
    assert.equal(calls.length, 0);
  }
});

test("every loop call consumes the shared model request guard budget", async () => {
  let now = 0;
  const guard = new ModelRequestGuard(() => now);
  for (let index = 0; index < MODEL_REQUEST_LIMITS.perMinute - 2; index += 1) await guard.run(async () => {});
  const { tools } = fakeTools();
  const { planner, requests } = agentInterpreter([
    toolCall("search_availability", { date: null, period: null }),
    toolCall("search_availability", { date: null, period: null }),
    speakCall("I found 1 opening for Thursday at 9 AM."),
  ], guard);
  await assert.rejects(planner.interpret(context, tools),
    (error) => error instanceof ModelUsageLimitError && error.limit === "rate");
  assert.equal(requests.length, 2);
});

test("Azure adapter accepts natural confirmation decisions with pending appointment context", async () => {
  for (const action of ["confirm_booking", "decline_booking", "clarify"] as const) {
    const { planner } = interpreter(completion({ action }));
    assert.deepEqual(await planner.interpret({
      ...context,
      speech: action === "confirm_booking" ? "Yes, that time works for me"
        : action === "decline_booking" ? "Please do not book that" : "Maybe, can it be later?",
      pendingConfirmation: { localTime: "Thursday at 9:30 AM", submitted: false },
    }), { action });
  }
});

test("Azure failures are surfaced once with sanitized status metadata, not success-shaped fallbacks", async (t) => {
  const entries: string[] = [];
  t.mock.method(console, "error", (entry: string) => entries.push(entry));
  const privateMessage = "synthetic-sensitive-provider-error";
  const { planner, requests } = interpreter({ error: { message: privateMessage } }, 503);
  await assert.rejects(planner.interpret(context));
  assert.equal(requests.length, 1);
  assert.match(entries.join(), /"statusCode":503/);
  assert.ok(!entries.join().includes(privateMessage));
  assert.ok(!entries.join().includes(context.speech));
});

test("both Azure adapters reject overlapping requests before sending HTTP", async () => {
  const guard = new ModelRequestGuard();
  const release = Promise.withResolvers<void>();
  const pending = guard.run(() => release.promise);
  const { planner, requests, sdk } = interpreter(completion(intent), 200, guard);
  const cloud = new AzurePlanner(cloudConfig, sdk, guard);
  try {
    await assert.rejects(planner.interpret(context), ModelUsageLimitError);
    await assert.rejects(cloud.decide({
      speech: "availability", previousPrompt: "", slots: [], appointments: [], faqs: [],
    }), ModelUsageLimitError);
    assert.equal(requests.length, 0);
  } finally {
    release.resolve();
    await pending;
  }
  assert.deepEqual(await planner.interpret(context), intent);
  assert.equal(requests.length, 1);
});

test("cloud planner requests also have a bounded output size", async () => {
  const decision = { action: "availability", slotId: null, appointmentId: null, faqId: null };
  const response = completion(decision, "tool_calls", "frontdesk_decision");
  const tool = response.choices[0]?.message.tool_calls[0];
  assert.ok(tool);
  tool.function.arguments = JSON.stringify(decision);
  const guard = new ModelRequestGuard();
  const { sdk, requests } = interpreter(response, 200, guard);
  const planner = new AzurePlanner(cloudConfig, sdk, guard);
  assert.deepEqual(await planner.decide({
    speech: "availability", previousPrompt: "", slots: [], appointments: [], faqs: [],
  }), decision);
  const body = requests[0];
  assert.ok(typeof body === "object" && body !== null && "max_completion_tokens" in body);
  assert.ok(typeof body.max_completion_tokens === "number" && body.max_completion_tokens > 0 && body.max_completion_tokens <= 256);
});

test("a failing provider loop sends at most one hundred HTTP requests per guard lifetime", async () => {
  let now = 0;
  const guard = new ModelRequestGuard(() => now);
  const { planner, requests } = interpreter({ error: { message: "Synthetic provider failure" } }, 503, guard);
  for (let index = 0; index < 100; index += 1) {
    now = index * 6_000;
    await assert.rejects(planner.interpret(context), { status: 503 });
  }
  now += 60 * 60_000;
  await assert.rejects(planner.interpret(context),
    (error) => error instanceof ModelUsageLimitError && error.limit === "process");
  assert.equal(requests.length, 100);
});

test("referral AI is opt-in and uses Azure configuration without requiring search or a key", () => {
  const base = {
    MODE: "referrals", PUBLIC_BASE_URL: "https://voice.example.com",
    TWILIO_AUTH_TOKEN: "synthetic-test-token", COSMOS_ENDPOINT: "https://cosmos.example.com",
  };
  const disabled = readConfig(base);
  assert.equal(disabled.MODE, "referrals");
  if (disabled.MODE !== "referrals") throw new Error("Unexpected mode");
  assert.equal(disabled.referrals.openai, null);
  assert.throws(() => readConfig({ ...base, REFERRAL_AI_ENABLED: "true" }));
  assert.throws(() => readConfig({ ...base, REFERRAL_AI_ENABLED: "not-a-boolean" }));
  const enabled = readConfig({ ...base, ...config, REFERRAL_AI_ENABLED: "true" });
  if (enabled.MODE !== "referrals") throw new Error("Unexpected mode");
  assert.ok(enabled.referrals.openai);
  assert.equal(enabled.referrals.openai.AZURE_OPENAI_DEPLOYMENT, config.AZURE_OPENAI_DEPLOYMENT);
});
