import { canonicalAgendaItemId, canonicalMeetingId, canonicalPersonId } from "../ids.ts";
import type { MotionEntity, MotionVote, NotubizSourceDefinition } from "../types.ts";

/** One digital vote as Notubiz publishes it on a meeting.
 *
 * Since API version 1.20.0, `events/meetings/{id}` carries every vote of the
 * meeting as an agenda item of `type: "voting"`, a child of the agenda item it
 * was cast under (#452). Version 1.17.0 leaves these items out and is
 * otherwise identical: compared field by field on four Provinciale Staten
 * meetings (Overijssel, Zuid-Holland, Fryslân) on 2026-12-21. Its `type_data`
 * holds the vote's own title, which names the motion or amendment, the outcome
 * and one entry per member: `{ role_id, vote }`.
 *
 * `role_id` is a membership (a person in a council term), not a person id, and
 * resolving it to a name or party needs an authenticated `roles` call. Until
 * we have a token the vote carries a stable voter id per role and no name. */
export interface NotubizVoting {
  votingId: string;
  title: string;
  /** Which motion the title names, when it names one. */
  key?: MotionKey;
  result?: MotionEntity["result"];
  votes: MotionVote[];
  meeting: string;
  /** Canonical ids of the agenda items above the vote, nearest first. */
  ancestors: string[];
  /** Position in the meeting, so a later vote on the same motion wins. */
  order: number;
}

/** A motion's kind and number: `M:115`, `A:83`, `MV:27`. */
export type MotionKey = string;

const VOTE_OPTION: Record<string, MotionVote["option"]> = {
  in_favor: "voor",
  in_favour: "voor",
  against: "tegen",
};

/** `equal` is a tie, which is `overig` like a tied status (#357). */
const VOTING_RESULT: Record<string, MotionEntity["result"]> = {
  adopted: "aangenomen",
  rejected: "verworpen",
  withdrawn: "ingetrokken",
  equal: "overig",
};

export function isNotubizVotingItem(record: Record<string, unknown>): boolean {
  return record.type === "voting";
}

function kindOf(word: string): "M" | "A" | undefined {
  const text = word.toLowerCase();
  if (/^(amendement|amendemint)$/.test(text)) return "A";
  if (/^(motie|moasje)$/.test(text)) return "M";
  return undefined;
}

/** Normalise a type field ("Motie", "Amendement", "Motie vreemd aan de
 * orde") to a kind. A worded vote title says "motie" for a motie vreemd too,
 * so only the first word counts; Overijssel's MV lives in the prefix. */
function kindOfType(type: string | undefined): "M" | "A" | undefined {
  return kindOf(type?.trim().split(/\s+/)[0] ?? "");
}

/** The motion a title names, as kind and number.
 *
 * The three provinces that vote digitally each number differently, measured
 * on 2026-12-21 (#452):
 * - Overijssel prefixes both the vote and the module item: "PS26-M115 Geen
 *   bos ...", "PS26-A83 ...", "PS26-MV27 ..."; before April 2026 it wrote
 *   "M3 ...", "MV2 ...", numbered per meeting.
 * - Zuid-Holland writes "motie 1874 - Witte (CU) - ..." or "amendement 950 -
 *   ..." on the vote; the module item carries the number in field 24 only.
 * - Fryslân writes "Moasje 1 (BBB): ...", "Moasje (13): ..." or "Amendemint
 *   2 (...)" on the vote and "06 Moasje 01 - ..." on the item, with numbers
 *   that restart per agenda item.
 * A vote on a proposal ("Statenvoorstel ...", "7779 Statenvoorstel ...") or an
 * ordevoorstel names no motion and gives undefined. */
export function motionKeyOf(title: string | undefined): MotionKey | undefined {
  const text = title?.replace(/\s+/g, " ").trim();
  if (!text) {
    return undefined;
  }
  const prefixed = text.match(/^[A-Z]{1,4}\d{2,4}-(MV|M|A)0*(\d+)\b/i);
  if (prefixed) {
    return `${prefixed[1].toUpperCase()}:${Number(prefixed[2])}`;
  }
  // Overijssel before April 2026: "M3 Realistischer begroten (JA21)", "MV2
  // ...", numbered per meeting. Upper case only, so a sentence never counts;
  // a road such as "A28 ..." could, but only matches a motion titled the same
  // way in the same meeting.
  const bare = text.match(/^(MV|M|A)0*(\d{1,4}) /);
  if (bare) {
    return `${bare[1]}:${Number(bare[2])}`;
  }
  // An optional agenda number in front ("06 Moasje 01"), then the word, then
  // the number, bare or in parentheses.
  const worded = text.match(
    /^(?:\d{1,3}\s+)?(motie|moasje|amendement|amendemint)\s*\(?\s*(MV|M|A)?0*(\d{1,5})\s*\)?(?=$|[\s:,.\-–(])/i,
  );
  if (worded) {
    // Overijssel 2023 to 2025 names the code in the vote: "Motie (M1): ...",
    // "Motie M1: ...", "Motie (MV1) ...", "Amendement (A1): ...". The code
    // decides the kind there, so a motie vreemd matches its "MV1" item.
    const code = worded[2]?.toUpperCase();
    const kind = code === "MV" || code === "M" || code === "A" ? code : kindOf(worded[1]);
    return kind ? `${kind}:${Number(worded[3])}` : undefined;
  }
  return undefined;
}

/** The key of a module item: its title, else its type and number field. */
export function motionKeyOfItem(
  name: string,
  type: string | undefined,
  number: string | undefined,
): MotionKey | undefined {
  const fromTitle = motionKeyOf(name);
  if (fromTitle) {
    return fromTitle;
  }
  const kind = kindOfType(type);
  const digits = number?.trim().match(/^0*(\d{1,5})$/);
  return kind && digits ? `${kind}:${Number(digits[1])}` : undefined;
}

/** Every voting item of a raw meeting, depth first in agenda order. */
export function extractNotubizVotings(
  source: NotubizSourceDefinition,
  rawMeeting: unknown,
): NotubizVoting[] {
  const record =
    rawMeeting && typeof rawMeeting === "object" ? (rawMeeting as Record<string, unknown>) : {};
  const meetingId = record.id;
  if (typeof meetingId !== "number" && typeof meetingId !== "string") {
    return [];
  }
  const meeting = canonicalMeetingId(source, meetingId);
  const result: NotubizVoting[] = [];

  const walk = (items: unknown, ancestors: string[]) => {
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const agendaItem = item as Record<string, unknown>;
      if (isNotubizVotingItem(agendaItem)) {
        const voting = normalizeVoting(source, agendaItem, meeting, ancestors, result.length);
        if (voting) {
          result.push(voting);
        }
        continue;
      }
      const id = agendaItem.id;
      walk(
        agendaItem.agenda_items,
        typeof id === "number" || typeof id === "string"
          ? [canonicalAgendaItemId(source, id), ...ancestors]
          : ancestors,
      );
    }
  };
  walk(record.agenda_items, []);
  return result;
}

function normalizeVoting(
  source: NotubizSourceDefinition,
  item: Record<string, unknown>,
  meeting: string,
  ancestors: string[],
  order: number,
): NotubizVoting | undefined {
  const typeData =
    item.type_data && typeof item.type_data === "object"
      ? (item.type_data as Record<string, unknown>)
      : {};
  const votingId = typeData.voting_id ?? item.id;
  if (typeof votingId !== "number" && typeof votingId !== "string") {
    return undefined;
  }
  const title =
    typeof typeData.title === "string" ? typeData.title.replace(/\s+/g, " ").trim() : "";
  const votes = (Array.isArray(typeData.votes) ? typeData.votes : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const { role_id: roleId, vote } = entry as Record<string, unknown>;
    const option = typeof vote === "string" ? VOTE_OPTION[vote] : undefined;
    // MotionVote knows only voor and tegen, as for iBabs. Any other value
    // (none seen so far) is left out rather than guessed.
    if (!option) {
      return [];
    }
    return [
      {
        option,
        voter:
          typeof roleId === "number" || typeof roleId === "string"
            ? canonicalPersonId(source, `role-${roleId}`)
            : undefined,
      } satisfies MotionVote,
    ];
  });

  return {
    votingId: String(votingId),
    title,
    key: motionKeyOf(title),
    result:
      typeof typeData.voting_result === "string"
        ? VOTING_RESULT[typeData.voting_result]
        : undefined,
    votes,
    meeting,
    ancestors,
    order,
  };
}

/** The votes of one run, for finding the one that decided a motion.
 *
 * A motion is only matched to a vote in the meeting it links to itself, on
 * kind and number. Fryslân numbers motions per agenda item, so when a number
 * occurs more than once in the meeting, only votes under the motion's own
 * agenda item count; Zuid-Holland hangs its votes one level below it
 * ("stemming moties"), which is why every ancestor counts and not only the
 * parent. A vote with no outcome and no votes (Zuid-Holland repeats some as
 * empty duplicates) never wins over a real one, and of several real ones the
 * last in the meeting decided. Anything still ambiguous is left unmatched. */
export class NotubizVotingIndex {
  private readonly byMeeting = new Map<string, NotubizVoting[]>();

  add(votings: NotubizVoting[]): void {
    for (const voting of votings) {
      if (!voting.key) {
        continue;
      }
      const list = this.byMeeting.get(voting.meeting) ?? [];
      list.push(voting);
      this.byMeeting.set(voting.meeting, list);
    }
  }

  find(motion: {
    key?: MotionKey;
    meeting?: string;
    agendaItems: string[];
  }): NotubizVoting | undefined {
    if (!motion.key || !motion.meeting) {
      return undefined;
    }
    let candidates = (this.byMeeting.get(motion.meeting) ?? []).filter(
      (voting) => voting.key === motion.key,
    );
    const real = candidates.filter((voting) => voting.votes.length > 0 || voting.result);
    if (real.length > 0) {
      candidates = real;
    }
    const under = candidates.filter((voting) =>
      voting.ancestors.some((ancestor) => motion.agendaItems.includes(ancestor)),
    );
    if (under.length > 0) {
      candidates = under;
    }
    if (candidates.length === 0) {
      return undefined;
    }
    // Several votes on one number under different agenda items, none of them
    // the motion's own: that is the Fryslân case without a way to tell.
    const parents = new Set(candidates.map((voting) => voting.ancestors[0]));
    if (under.length === 0 && parents.size > 1) {
      return undefined;
    }
    return candidates.reduce((latest, voting) => (voting.order > latest.order ? voting : latest));
  }
}
