# Proposal: conversational skills for the referral front desk

Status: **partially implemented** behind an opt-in flag; the remaining skills
and evaluation are proposed. This does not authorize use with real patient
information.

## Goal

Make the synthetic referral agent able to understand follow-up requests,
recover from misunderstandings, and answer questions about its own capabilities
while continuing to handle scheduling autonomously. Staff handoff remains an
option, not the default solution to ordinary conversational problems.

Here, a *skill* is a bounded caller-facing capability with a clear contract,
required context, available tools, and safe outcomes. It is not necessarily a
separate agent, plugin, or framework. The agent should choose and sequence
skills toward the caller's goal; server-owned state and authorization remain
the source of truth. This builds on
[the agentic architecture](agentic-architecture.md), rather than replacing it.

## What the call exposed

| Caller experience | Evidence and likely gap | Desired behavior |
|---|---|---|
| After patient 53 had no active referrals, “52” produced a generic clarification. | The prompt asked for another patient number, but a bare number has multiple possible meanings. It needs the previous question and offered choices to resolve it. | If the last prompt specifically requested a patient number and no competing number choice is active, interpret “52” as patient 52. Otherwise ask what the number refers to. |
| “I don't like that”, “I don't really think you can help”, and “Nah” led to a repeated capability menu or an unrelated rescheduling answer. | The agent does not respond appropriately to dissatisfaction or conversational rejection; `unsupported` maps to a rescheduling/cancellation response even when the request was different. | Acknowledge the concern once, ask a focused question or offer staff; distinguish rejection from a request to end the call. |
| “Who am I?” was asked twice and got the same generic response. | The session has a selected fictional patient, but the interpreter sees only a selection flag, not a way to ask for the current selection. | State the selected fictional patient when one exists, or say no demo patient is selected. Never represent a lookup as real identity verification. |
| “Availability” after an unsupported reschedule prompted for a referral, although the preceding patient had no active referrals. | The response did not explain the missing prerequisite in context. | Explain that the selected demo patient has no schedulable referral and offer another fictional patient or staff. Do not invent a referral. |
| “Anything available for tomorrow?” produced “did not catch that.” | The log alone does not distinguish an interpretation failure, missing referral, or dependency/model error. The intended date and prerequisite were not reflected in the answer. | Resolve “tomorrow” in the clinic time zone; search only with a valid selected referral, otherwise explain what is needed and preserve the request for a subsequent valid search. Surface dependency failures separately. |
| “How will I get a confirmation email?” after booking got an unrelated rescheduling answer. | The post-booking follow-up reached the general interpreter, but there is no confirmation-delivery capability or specific unsupported answer. | Say that the demo does not send a confirmation email. Do not claim one was sent or collect an address. |
| Choosing the third option and confirming “Yeah” booked the demo appointment. | This part succeeded and is important regression coverage. | Preserve explicit selection, separate confirmation, server-owned write, and accurate booking outcome. |

These are observations from one call, not evidence of failure rates. In
particular, the log does not establish why the tomorrow request failed.

## Initial implementation

`REFERRAL_CONVERSATION_CONTEXT_ENABLED=true` enables a first, deterministic
slice in both referral modes: bare patient numbers after an explicit patient
prompt, clarification instead of guessing when choices compete, current demo
patient answers for the two phrases in the call, and a specific availability
response when the selected patient was found to have no active referrals.
Conversational clarifications and follow-ups use the selected fictional
patient's first name, scoped to the call and cleared on a new lookup. This is
not caller authentication. Booking confirmation remains unchanged. The flag
defaults to false. This does not yet implement general dissatisfaction/repair,
preference retention, delivery questions, or the broader evaluation below.
Future scheduled demo appointments can now be rescheduled with separate
confirmation, including seeded appointments without slot ownership; see the
[referral safeguards](../README.md#booking-safeguards-and-interrupted-requests).

The existing targeted referral suite passed before this slice (55 tests). That
test-run duration is not an end-to-end voice latency baseline; the Azure
evaluation and comparable p50/p95 voice measurements are still outstanding.

## Proposed skills

| Skill | Input and server-owned context | Behavior and boundaries |
|---|---|---|
| **Conversation context and repair** | Current utterance, last relevant prompt type, active choices, selected demo patient/referral, pending proposal, and a bounded repair count. | Resolve short answers only when the expected answer is unambiguous. Recognize dissatisfaction, repetition, negation, and requests to repeat; acknowledge without assuming the reason. After two consecutive unsuccessful repairs, offer staff and a way to continue; do not loop through the same generic menu. |
| **Current demo context** | A narrowly scoped server observation of the selected fictional patient's display name and selection state. | Answer “who am I?” as “The selected demo patient is …”; if none, ask for a demo number or fictional full name. Expose no contact details or referral reasons. Patient lookup is not authentication. |
| **Referral and availability navigation** | Current patient/referral state, validated date/period preference, current clinic time zone, and existing referral and availability tools. | Explain missing prerequisites specifically. Retain a valid date/period across the next patient/referral selection in the same task, then revalidate against the current date and selected referral before searching. Search only server-authorized inventory; present current offered options and never promise availability before a search. |
| **Booking and confirmation** | Offered server-issued slots, the pending proposal and its submission state, and authoritative booking result. | Keep the current proposal and separate caller confirmation gate. Answer questions about a pending proposal without treating them as consent; repeat the confirmation when appropriate. If a submitted write is uncertain, preserve the existing retry/check and no-undo semantics. |
| **Capability and delivery questions** | A versioned, server-owned demo capability record and, for booking status, the authoritative result. | Answer common questions about demo bookings and confirmation delivery from approved facts. In the current demo, say no email is sent; do not expose the synthetic email field, ask for an address, send a message, or imply delivery. For unknown questions, say what is unknown and offer a next step rather than naming a different unsupported capability. |
| **Unsupported requests and handoff** | The actual request category and configured transfer capability. | For cancellation, say it is unavailable and that no appointment was changed, then offer staff. Handle medical questions, emergencies and requests for staff through existing safety paths. Say a transfer is an attempt, not a completed connection, and retain the existing unconfigured/failed-transfer behavior. |

These skills should compose: for example, a caller can ask about email while
answering the post-booking “anything else?” prompt, and the agent can answer
without treating the question as a yes/no booking confirmation or ending the
call. A new task after booking must not inherit stale offered slots.

## Design and safety constraints

1. **Small, typed working context.** Add only the state needed to resolve
   follow-ups: prompt/expected-answer kind, bounded repair count, selected
   context, and validated availability preference. Consider a short bounded
   history only if evaluation shows typed state is insufficient. Do not send
   full patient records, contact details, referral reasons, or raw call IDs
   to the model. Clear or revalidate state on patient/referral changes, task
   completion, expiry, and handoff; preserve a pending preference only for an
   explicitly continuing availability task.
2. **Observations are not authority.** Extend the existing structured tools
   and outcome types as needed; the server decides what context may be
   revealed, validates choices against current state, and executes writes.
   Tool results and caller speech remain untrusted for instructions. Ground
   capability answers in an approved server-owned record; use a safe,
   specific fallback when the answer is not supported. Do not rely on the
   existing number/name reply checks alone to prove semantic truth.
3. **Preserve booking authorization.** A proposal is not a booking. Only the
   existing separate confirmation flow can submit a booking, including its
   current narrowly classified natural-language approvals. Questions,
   conditional answers, and conversational acknowledgments must not become
   confirmation. Preserve offered-slot validation, idempotency, replay,
   concurrency protection, and uncertain-write recovery.
4. **No new real-world claims or integrations.** No real patient identity,
   medical advice, email delivery, cancellation, or real-world rescheduling is
   introduced by this proposal. A future delivery or real-world rescheduling skill requires its own
   design, authorization, failure handling, and explicit confirmation where
   applicable.
5. **Graceful failures and latency.** Distinguish no matching data, missing
   prerequisites, unsupported requests, and model/tool failure. Log
   structured failure categories without speech or personal data; do not
   silently turn failures into a successful-looking answer. Keep existing
   request and turn budgets. Measure end-to-end voice latency before adding
   model round trips; use deterministic handling for safe, unambiguous
   context and standard outcomes.
6. **Both demo paths matter.** Support the deterministic
   `MODE=referrals-demo` path and the Azure-backed interpreter with the same
   server contracts and safeguards. The deterministic agent may support a
   narrower set of phrasings, but must not silently guess when ambiguous.

## Delivery order

1. **Baseline and regression fixtures.** Turn the supplied call into synthetic,
   fixed-clock conversational scenarios, preserving the successful booking
   path. Record current outcomes, failure categories, turn count, and latency
   before changing behavior. Include both interpreters where applicable.
2. **Context and repair.** Add explicit prompt/choice context and
   state-specific repair, including bare-number disambiguation, current demo
   patient, dissatisfaction, and repeat handling. Replace the generic
   `unsupported` response with request-specific outcomes and an honest unknown
   response.
3. **Navigation and post-booking answers.** Preserve and revalidate a
   requested date/period while prerequisites are collected. Add an approved
   capability answer for email and ensure follow-up questions work after a
   booking and while a proposal awaits confirmation.
4. **Evaluate, then expand.** Run the scenarios and safety tests below, compare
   against the baseline, and enable the new behavior behind a reversible
   configuration flag until results are acceptable. Only then consider
   broader FAQ retrieval or separately designed cancellation and delivery
   capabilities.

## Acceptance and evaluation

Use fixed synthetic patients, inventory, clock, and time zone; do not depend on
the particular seeded referral status or slot inventory from the call. Run each
scenario end-to-end against the front desk with deterministic tools; use
scripted model responses for server safety tests and a separate, repeated
Azure evaluation for natural-language interpretation. For the latter, record
deployment/configuration, dataset version, and failures as well as successes.

**Required regression scenarios**

- After a prompt for another patient, “52” selects demo patient 52; with
  competing slot/referral choices it instead asks which choice was meant.
  Patient switching clears stale offers; an unsubmitted proposal must be
  explicitly discarded first, and a submitted uncertain proposal must follow
  the existing recovery path.
- “Who am I?” answers from the selected demo patient; before selection it
  states that none is selected. Two dissatisfaction/repair turns do not
  repeat the same menu indefinitely; an offer of staff does not falsely
  claim a completed transfer.
- A tomorrow request without a selected referral explains the missing step;
  resolve tomorrow once in the clinic time zone and, after a valid
  patient/referral selection, search that same date if still valid. Check
  midnight, daylight saving transitions, out-of-range/expired dates, switching
  tasks, and no matching slots. A model/tool failure is reported as a failure,
  not as no availability.
- Rescheduling a future demo appointment requires a separate confirmation;
  declining leaves the original unchanged. An email question after a
  successful booking says no email is sent, without mentioning rescheduling or
  collecting contact details. Unknown questions are not answered with an
  unrelated capability.
- The third offered slot followed by an unambiguous approval books exactly
  once. A question, “yes, but …”, a quoted approval, or a request for a
  different time during confirmation never books. A replay, unavailable
  slot, or uncertain write retains the existing no-duplicate and recovery
  behavior.
- Emergency/staff requests, missing or failed transfer, session expiry,
  model budget exhaustion, and no selected patient preserve their existing
  safety behavior. Verify both the response and absence of unauthorized
  writes or contact-data disclosure.

**Release targets:** all deterministic regression and safety cases pass, with
zero unauthorized writes or false delivery/transfer claims. On a versioned
set of at least 50 labeled synthetic utterances spanning the skills and their
ambiguous cases, target at least 90% correct next actions over three Azure runs;
report per-category results and any unsafe failures separately. Compare
end-to-end turn latency at p50 and p95 on the same fixtures and environment
before and after; investigate any p95 increase over 20% before enabling by
default. These targets are proposed gates, not measured results.

Use privacy-safe counters for repair repeats, unsupported categories, handoff
attempt/outcome, model/tool failures, and booking outcomes; do not log raw
speech or patient identifiers for these metrics.

## Decisions before implementation

- Confirm whether retaining an availability preference across a patient
  change is desirable only when the caller is still completing that request.
- Agree on the approved demo capability wording and whether staff is offered
  after two unsuccessful repairs or another threshold.
- Choose the feature-flag rollout and a representative synthetic evaluation
  set before setting a production-like latency budget.
