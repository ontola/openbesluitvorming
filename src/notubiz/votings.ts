import { canonicalAgendaItemId, canonicalMeetingId, canonicalPersonId } from "../ids.ts";
import type { MotionEntity, MotionVote, NotubizSourceDefinition } from "../types.ts";

/** One digital vote as Notubiz publishes it on a meeting.
 *
 * Since API version 1.20.0, `events/meetings/{id}` carries every vote of the
 * meeting as an agenda item of `type: "voting"`, a child of the agenda item it
 * was cast under (#452). Its `type_data` holds the vote's own title, which
 * starts with the motion or amendment number ("PS26-M115 Geen bos tegen wil
 * van gemeenten (FVD e.a.)"), the outcome and one entry per member:
 * `{ role_id, vote }`. Version 1.17.0 leaves these items out entirely.
 *
 * `role_id` is a membership (a person in a council term), not a person id, and
 * resolving it to a name or party needs an authenticated `roles` call. Until
 * we have a token the vote carries a stable voter id per role and no name. */
export interface NotubizVoting {
  votingId: string;
  title: string;
  /** The motion number at the start of the title, normalised for matching. */
  number?: string;
  result?: "aangenomen" | "verworpen";
  votes: MotionVote[];
  /** Canonical id of the agenda item the vote was cast under. */
  agendaItem?: string;
  meeting: string;
  /** Position in the meeting, so a later vote on the same motion wins. */
  order: number;
}

const VOTE_OPTION: Record<string, MotionVote["option"]> = {
  in_favor: "voor",
  in_favour: "voor",
  against: "tegen",
};

const VOTING_RESULT: Record<string, NotubizVoting["result"]> = {
  adopted: "aangenomen",
  rejected: "verworpen",
};

export function isNotubizVotingItem(record: Record<string, unknown>): boolean {
  return record.type === "voting";
}

/** The motion number a title starts with, or undefined.
 *
 * Votes and the Moties module use the same number ("PS26-M115", "PS26-A83",
 * "PS26-MV27"). Right after a meeting the module entry may still read
 * "PS26-M_ ... | AANGEKONDIGD": that placeholder is not a number, and must not
 * match every other placeholder of the year. A title without a number
 * ("Statenvoorstel Monitor 2026-II", an ordevoorstel) gives undefined. */
export function motionNumberOf(title: string | undefined): string | undefined {
  const token = title?.trim().split(/\s+/)[0];
  if (!token || token.length > 24 || token.includes("_")) {
    return undefined;
  }
  // A number has a digit, ends in a digit (optionally one suffix letter) and
  // carries a letter or separator, so a bare year or ordinal does not count.
  if (!/\d[a-z]?$/i.test(token) || !/[a-z]/i.test(token) || !/[-.]/.test(token)) {
    return undefined;
  }
  return token.toUpperCase().replace(/[.:,]+$/, "");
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

  const walk = (items: unknown, parentId?: string) => {
    if (!Array.isArray(items)) {
      return;
    }
    for (const item of items) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const agendaItem = item as Record<string, unknown>;
      const id = agendaItem.id;
      if (isNotubizVotingItem(agendaItem)) {
        const voting = normalizeVoting(source, agendaItem, meeting, parentId, result.length);
        if (voting) {
          result.push(voting);
        }
        continue;
      }
      walk(
        agendaItem.agenda_items,
        typeof id === "number" || typeof id === "string"
          ? canonicalAgendaItemId(source, id)
          : parentId,
      );
    }
  };
  walk(record.agenda_items);
  return result;
}

function normalizeVoting(
  source: NotubizSourceDefinition,
  item: Record<string, unknown>,
  meeting: string,
  parentId: string | undefined,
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
  const title = typeof typeData.title === "string" ? typeData.title.trim() : "";
  const parent =
    item.parent && typeof item.parent === "object"
      ? (item.parent as Record<string, unknown>).id
      : undefined;
  const votes = (Array.isArray(typeData.votes) ? typeData.votes : []).flatMap((entry) => {
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const { role_id: roleId, vote } = entry as Record<string, unknown>;
    const option = typeof vote === "string" ? VOTE_OPTION[vote] : undefined;
    // Only voor and tegen exist in MotionVote, as for iBabs. Any other value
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
    number: motionNumberOf(title),
    result:
      typeof typeData.voting_result === "string"
        ? VOTING_RESULT[typeData.voting_result]
        : undefined,
    votes,
    agendaItem:
      typeof parent === "number" || typeof parent === "string"
        ? canonicalAgendaItemId(source, parent)
        : parentId,
    meeting,
    order,
  };
}

/** Votes of one run, looked up by motion number.
 *
 * A motion is matched on its number, preferring a vote in the meeting the
 * motion itself links to. When a number was voted on more than once (a motion
 * re-tabled, an amended amendment), the last vote of the latest meeting wins:
 * that is the one that decided it. */
export class NotubizVotingIndex {
  private readonly byNumber = new Map<string, Array<NotubizVoting & { meetingStart: string }>>();

  add(votings: NotubizVoting[], meetingStart: string): void {
    for (const voting of votings) {
      if (!voting.number || voting.votes.length === 0) {
        continue;
      }
      const list = this.byNumber.get(voting.number) ?? [];
      list.push({ ...voting, meetingStart });
      this.byNumber.set(voting.number, list);
    }
  }

  get size(): number {
    return this.byNumber.size;
  }

  find(motion: Pick<MotionEntity, "name" | "meeting">): NotubizVoting | undefined {
    const number = motionNumberOf(motion.name);
    if (!number) {
      return undefined;
    }
    const candidates = this.byNumber.get(number);
    if (!candidates || candidates.length === 0) {
      return undefined;
    }
    const inMeeting = motion.meeting
      ? candidates.filter((candidate) => candidate.meeting === motion.meeting)
      : [];
    const pool = inMeeting.length > 0 ? inMeeting : candidates;
    return pool.reduce((latest, candidate) =>
      candidate.meetingStart > latest.meetingStart ||
      (candidate.meetingStart === latest.meetingStart && candidate.order > latest.order)
        ? candidate
        : latest,
    );
  }
}
