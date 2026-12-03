import { Temporal } from "@js-temporal/polyfill";
import type { AvailabilityPreference } from "./availability.ts";
import type {
  ReferralAgentTools, ReferralContext, ReferralIntent, ReferralInterpreter,
} from "./referral-interpreter.ts";
import { log } from "./logging.ts";

const smallNumbers: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

function normalize(speech: string): string {
  return speech.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[.!?,]/g, " ").replace(/\s+/g, " ").trim();
}

function preferenceFrom(speech: string, context: ReferralContext): AvailabilityPreference {
  if (/\bany ?time\b|\bany day\b|\bwhenever\b/.test(speech)) return { date: null, period: null };
  const local = Temporal.PlainDate.from(context.localDate);
  let date = context.preference.date;
  if (/\btomorrow\b/.test(speech)) date = local.add({ days: 1 }).toString();
  else if (/\btoday\b|\btonight\b/.test(speech)) date = local.toString();
  let period = context.preference.period;
  if (/\bmorning\b/.test(speech)) period = "morning";
  else if (/\bafternoon\b/.test(speech)) period = "afternoon";
  else if (/\bevening\b|\btonight\b/.test(speech)) period = "evening";
  return { date, period };
}

/**
 * Deterministic, LLM-free agent for the synthetic showcase (MODE=referrals-demo).
 * It plays the same role as the Azure interpreter — observe through the
 * read-only tools, stage slot choices through propose_booking, then commit to
 * exactly one structured intent — so the agentic loop, tool traces and the
 * deterministic confirmation gate can be demonstrated and tested without any
 * model calls. Phrasing support is intentionally modest; unknown speech ends
 * in clarify, never a guess.
 */
export class DemoReferralAgent implements ReferralInterpreter {
  async interpret(context: ReferralContext, tools?: ReferralAgentTools): Promise<ReferralIntent> {
    if (!tools) throw new Error("The demo referral agent requires observation tools");
    const start = performance.now();
    const intent = await this.decide(context, tools);
    // Same trace shape as the Azure interpreter so demo mode shows the agentic
    // decision; "deterministic-demo" marks that no backend model was called.
    log("info", "agent_intent_decided", {
      model: "deterministic-demo", intentAction: intent.action,
      durationMs: Math.round(performance.now() - start),
    });
    return intent;
  }

  private async decide(context: ReferralContext, tools: ReferralAgentTools): Promise<ReferralIntent> {
    const speech = normalize(context.speech);
    if (context.pendingConfirmation) {
      if (/[?"“”]/.test(context.speech) || /(?:^|\s)'(?:yes|confirm|book it|go ahead)'(?:\s|$)/i.test(context.speech)) {
        return { action: "clarify" };
      }
      if (/\b(if|unless|maybe|perhaps|but|instead|later|not sure|other|another|change)\b/.test(speech)) {
        return { action: "clarify" };
      }
      if (/^(?:yes|yeah|yep|sure|confirm|go ahead|book it|reschedule it|sounds good|that works|perfect|yes please|yes that works|yes that works for me|yes that time works for me|yes please book it|yes please reschedule it|sounds good go ahead|sounds good please book it|go ahead and book it)$/.test(speech)) {
        return { action: "confirm_booking" };
      }
      if (/\b(no|nope|don't|do not|decline|never mind)\b/.test(speech)) return { action: "decline_booking" };
      return { action: "clarify" };
    }
    if (/\bcancel\b/.test(speech)) return { action: "unsupported" };
    if (/\b(reschedule|move my appointment)\b/.test(speech)) return { action: "reschedule" };
    if (/\b(staff|human|operator|emergency|doctor|nurse|medical|medication|pain|hurt)\b/.test(speech)) {
      return { action: "handoff" };
    }
    if (context.appointmentCount > 0 && !context.rescheduling) {
      const ordinal = /\b(first|second|third)\b/.exec(speech)?.[1];
      const numbered = /\bappointment (one|two|three|1|2|3)\b/.exec(speech)?.[1];
      const choice = ordinal ? { first: 1, second: 2, third: 3 }[ordinal]
        : numbered ? smallNumbers[numbered] ?? Number(numbered) : null;
      if (choice && choice <= context.appointmentCount) return { action: "appointment", choice };
    }
    if (context.slots.length > 0) {
      const ordinal = /\b(first|second|third)\b/.exec(speech)?.[1];
      const numbered = /\b(?:option|number|choice) (one|two|three|1|2|3)\b/.exec(speech)?.[1];
      const choice = ordinal ? { first: 1, second: 2, third: 3 }[ordinal]
        : numbered ? smallNumbers[numbered] ?? Number(numbered) : null;
      if (choice) {
        const slot = choice >= 1 ? context.slots[choice - 1] : undefined;
        if (!slot) return { action: "clarify" };
        // Phase 2: propose the chosen server-issued slot through the tool belt.
        // The server stages the pending booking and reads the confirmation
        // prompt; booking still requires the caller's deterministic "yes".
        const proposal = await tools.proposeBooking({ slotId: slot.slotId });
        return proposal.outcome === "proposed" ? { action: "booking_proposed" } : { action: "clarify" };
      }
    }
    const spokenNumber = /\bpatient (?:number )?(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten)\b/.exec(speech)?.[1];
    if (spokenNumber) {
      const patientNumber = smallNumbers[spokenNumber] ?? Number(spokenNumber);
      if (!Number.isInteger(patientNumber) || patientNumber < 1 || patientNumber > 100) return { action: "clarify" };
      const observed = await tools.identifyPatient({ patientNumber, fullName: null });
      return observed.outcome === "found" ? { action: "patient_number", patientNumber } : { action: "clarify" };
    }
    const spokenName = /(?:my name is|i am|i'm|this is|name is|calling for|looking up)\s+([a-z][a-z' -]+)/
      .exec(speech)?.[1]?.trim();
    if (spokenName && spokenName.split(" ").length >= 2) {
      const observed = await tools.identifyPatient({ patientNumber: null, fullName: spokenName });
      return observed.outcome === "found"
        ? { action: "patient_name", fullName: spokenName }
        : { action: "clarify" };
    }
    if (/\b(availability|available|appointments?|schedule|slots?|openings?|times?|book|see)\b/.test(speech)
      || /\b(tomorrow|today|tonight|morning|afternoon|evening|any ?time)\b/.test(speech)) {
      const preference = preferenceFrom(speech, context);
      const observed = await tools.searchAvailability(preference);
      if (observed.outcome === "date_out_of_range") return { action: "clarify" };
      return { action: "availability", ...preference };
    }
    return { action: "clarify" };
  }
}
