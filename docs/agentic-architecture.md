# From intent routing to an agentic front desk

Status: **phases 1–3 implemented** for the referral flow (see §4); later phases
remain proposals.

For proposed conversational skills and follow-up improvements, see
[Conversational skills for the referral front desk](conversational-skills-proposal.md).
The referral flow also supports separately confirmed rescheduling of future
demo appointments. Its durable, recoverable move protocol and handling of
seeded appointments are described in [the booking safeguards](../README.md#booking-safeguards-and-interrupted-requests).
The model may stage a replacement but cannot submit it; the server's
confirmation gate authorizes the move using bounded explicit approval phrases.

This document assesses where the current architecture sits on the
assistant-vs-agent spectrum and specifies the refactor that would make the
system agentic while keeping every safety invariant the current design
provides.

## 1. Where the current architecture sits

As implemented today, the system is an **LLM-powered intent router** (an
NLU-backed IVR), not an agent:

- Exactly **one model call per caller utterance**. Both
  [`AzurePlanner.decide`](../src/adapters.ts) and
  [`AzureReferralInterpreter.interpret`](../src/referral-interpreter.ts) force a
  single function call (`tool_choice` pinned, `parallel_tool_calls: false`).
  The model never chooses *whether* or *which* tool to call.
- The model **never observes tool results**. Its output is parsed with Zod and
  consumed by server code; there is no observe → think → act loop.
- **Control flow is a deterministic server state machine.** The referral flow
  dispatches the classified intent through a hard-coded `switch` in
  [`ReferralFrontdesk.respond`](../src/referral-frontdesk.ts), and booking
  confirmation is matched by regex against the raw transcript before the model
  is consulted at all.
- Every sentence the caller hears is a **canned server string**; the model
  phrases nothing.
- [`ModelRequestGuard`](../src/model-guard.ts) structurally assumes the
  one-call-per-turn shape (no concurrency, 10 requests/minute).

| | Today (intent router) | Target (agentic) |
|---|---|---|
| Tool selection | Forced single function | Model picks among tools |
| Loop | 1 call per utterance | Model observes results, iterates |
| Control flow | Server `switch` state machine | Model-driven plan toward a goal |
| Replies | Server-templated strings | Model-phrased, gated |
| State/goals | Server-owned | Model reasons over goal state |

This shape is deliberate and safe. The refactor's job is to hand *sequencing*
to the model without handing it *authority*.

## 2. Target architecture

The core inversion: the model owns sequencing **within a turn**; the server
shrinks to a set of validated tools plus non-negotiable gates.

```text
Caller utterance
  -> hard pre-gates (unchanged, deterministic):
       staff/emergency regex -> handoff
       turn >= 20 -> handoff
       Twilio replay / stale turn -> cached reply, no writes
  -> agent loop (new, max ~4 model calls per turn):
       model + tool belt (tool_choice: "auto")
       -> tool call -> Zod-validate args -> execute against server state
       -> append structured result -> model again
       -> loop ends when the model returns a spoken reply
          (budget exhausted -> templated clarify or handoff)
  -> reply gate (deterministic):
       length cap; IDs, numbers and clinic facts must appear in tool results;
       FAQ answers must cite a retrieved passage
  -> TwiML / ConversationRelay
```

### 2.1 Tool belt

The `switch` cases in
[`ReferralFrontdesk.respond`](../src/referral-frontdesk.ts) map almost 1:1 onto
tools. The logic already exists; it moves from "server dispatches on a
classified intent" to "model invokes, server validates".

| Tool | Backed by (existing code) | Writes |
|---|---|---|
| `identify_patient({ patientNumber?, fullName? })` | `ReferralStore.patient` / `patientsByFullName`, ambiguity check | session only |
| `select_referral({ referralId })` | `isSchedulableReferral` revalidation | session only |
| `search_availability({ date?, period? })` | [`availabilityWindows`](../src/availability.ts) + `ReferralStore.availability`, ≤ 3 slots | none |
| `propose_booking({ slotId })` | builds a `PendingBooking` with a fresh `bookingId` | session only |
| `answer_faq({ query })` | `Knowledge.search`, returns passages with source titles | none |
| `transfer_to_staff({ reason })` | existing handoff path | terminal |
| `speak({ message })` (or final text) | ends the loop | terminal |

Required tool properties:

- Every tool **re-validates against server state** at call time (slot still
  available, referral still schedulable, patient unambiguous) and returns a
  structured result the model must observe. The model cannot assume success.
- Tool results only ever contain identifiers the server issued. "Never invent
  IDs" becomes enforceable by the reply gate instead of merely prompted.
- Tool argument schemas reuse the existing Zod schemas
  (`availabilityPreferenceSchema`, patient/referral ID formats).

### 2.2 What stays deterministic (the authorization layer)

These invariants are why the current design is safe. They survive unchanged,
only relocated:

- **Booking confirmation is not a tool.** When `propose_booking` succeeds, the
  server exits the agent loop and speaks the confirmation prompt itself. The
  *next* utterance is handled by the existing deterministic yes/no gate (with
  the interpreter fallback for free-form answers). The model can propose; only
  the caller's verified "yes" on the raw transcript triggers
  `ReferralStore.book`. This eliminates prompt-injected confirmation
  structurally — stronger than today's prompt-level rule in
  [`referral-interpreter.ts`](../src/referral-interpreter.ts).
- **Idempotency and atomicity**: `bookingId` plus ETag-conditional writes in
  [`booking.ts`](../src/booking.ts) and the stores, the `submitted` retry
  semantics after an uncertain write, and the Twilio replay cache in
  `handle()` are untouched.
- **Pre-gates**: the emergency/staff regex, 30-minute session expiry, call
  capacity cap, and 20-turn cap all run *before* any model call.
- **Grounded facts**: the model still cannot generate hospital facts. FAQ
  content comes exclusively from retrieved, approved passages, enforced by the
  reply gate rather than by templating.

### 2.3 Code changes

- [`domain.ts`](../src/domain.ts): replace `Planner.decide(context): Decision`
  with an `Agent.run(context, toolExecutor): Promise<AgentOutcome>` interface,
  where `AgentOutcome = { reply } | { proposedBooking } | { handoff }`. Each
  tool gets a Zod argument schema and a typed result.
- [`adapters.ts`](../src/adapters.ts): `AzureAgent` implements the loop —
  `tools: [...zodFunctions]`, `tool_choice: "auto"`, append `tool`-role
  messages, iterate until a final reply or budget exhaustion. The demo-mode
  planner becomes a scripted tool-sequence player so `MODE=demo` stays
  LLM-free and CI stays deterministic.
- `Session` in [`referral-frontdesk.ts`](../src/referral-frontdesk.ts) gains a
  bounded per-call message history (the model finally has memory of prior
  turns instead of the server reconstructing `ReferralContext` each turn). Cap
  it (about the last 10 turns) and reduce old turns to tool-call skeletons to
  control token growth.
- [`model-guard.ts`](../src/model-guard.ts): add a **per-turn budget** (about
  4 calls) alongside the per-process and per-minute limits; the `active`
  concurrency flag must become loop-aware so one turn's sequential calls are
  not blocked as concurrent.
- Tests: tools become individually unit-testable. The agent loop is tested
  with a fake model client that emits scripted tool-call sequences — the same
  pattern as the existing fake-client tests in
  [`referral-interpreter.test.ts`](../tests/referral-interpreter.test.ts).

## 3. Trade-offs

- **Latency is the binding constraint.** Today is one model call per turn; an
  agent loop is 2–4 sequential calls while a caller waits on the phone. Twilio
  `Gather` tolerates a few seconds, but this design should ride on
  [`conversation-relay.ts`](../src/conversation-relay.ts) (streaming
  WebSocket) rather than webhook TwiML, with filler audio ("let me check…")
  while tools run.
- **Model-phrased replies** are the point of going agentic, but they widen the
  grounding surface. The reply gate mitigates: facts require a cited retrieved
  passage; identifiers, dates and numbers must appear in tool results; length
  is capped.
- **Cost and nondeterminism** rise roughly 3–4× per turn. The scripted
  demo-mode player keeps local development and CI free of model calls.

## 4. Migration path

Each phase is independently shippable and reversible.

1. **Read-only agency.** ✅ Implemented for the referral flow. The model loops
   inside `AzureReferralInterpreter` over the read-only tools
   `identify_patient` and `search_availability` (`tool_choice: "required"`,
   one call at a time), observes their structured results, and must terminate
   with a `referral_intent` call — the final allowed call is forced to it. The
   per-turn budget lives in `MODEL_REQUEST_LIMITS.perTurn`, and every loop
   call consumes the shared request guard. `ReferralFrontdesk` supplies the
   tools as session-scoped, store-backed observers that never mutate session
   or stored records; all replies stay templated and the deterministic intent
   `switch` remains the only writer. The `answer_faq` tool is deferred: it
   belongs to the basic FAQ flow (`MODE=demo|cloud`), which has no agent loop
   yet. Without an interpreter configured the flow is unchanged.
   `MODE=referrals-demo` is the synthetic showcase: an in-memory referral
   store seeded from the demo-data generators plus `DemoReferralAgent`, the
   scripted LLM-free tool-sequence player that drives the same observation
   tools deterministically, with each observation logged as
   `agent_tool_observed` and each decision as `agent_intent_decided`
   (`model: "deterministic-demo"`). The Azure loop logs the same trace plus
   one `agent_model_call_completed` per round trip, carrying the deployment
   name, attempt number, chosen tool, and duration. The monitor works against
   the in-memory store exactly as it does against Cosmos.
2. **Model-proposed bookings.** ✅ Implemented. The agent loop gains
   `propose_booking({ slotId })`, the belt's only session writer: it stages at
   most one `PendingBooking` (fresh `bookingId`, `submitted: false`) and never
   touches the store. A proposal is accepted only for a `slotId` the server
   itself issued during that call — the offered context slots or a
   `search_availability` observation — so invented identifiers are
   structurally inert (`unknown_slot`), and it re-validates at call time that
   the selected referral is still schedulable and matches the slot's clinic
   and service. While a confirmation is pending, further proposals are
   refused (`confirmation_pending`). On success the server exits the loop
   immediately with the `booking_proposed` outcome — synthesized by the
   interpreter, structurally impossible for the model to claim through
   `referral_intent` — and speaks the confirmation prompt itself; the next
   utterance is owned by the existing deterministic yes/no gate, so only the
   caller's verified "yes" on the raw transcript triggers
   `ReferralStore.book`, exactly as §2.2 requires. `DemoReferralAgent`
   showcases the same path LLM-free: slot choices are staged through
   `propose_booking` and logged as `agent_tool_observed`.
3. **Model-phrased replies.** ✅ Implemented for the Azure referral agent.
   The bounded loop now ends with a `speak` tool carrying both a structured
   intent and a caller-facing message capped at 500 characters. The server
   requires at least one observation result, rejects numbers and capitalized
   names absent from tool results, and rejects claims that a booking or
   transfer occurred. The server also retains every offered option number and
   time plus its clinic/referral details before using the model wording.
   Phrasing is used only for successful informational replies; handoffs,
   booking proposals, confirmations and booking results remain
   server-authored. ConversationRelay support was already available, so this
   phase does not change voice transport. FAQ citations remain deferred with
   `answer_faq`, which is not yet part of the referral agent loop.
