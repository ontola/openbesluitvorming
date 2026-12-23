import {
  canonicalAgendaItemId,
  canonicalDocumentId,
  canonicalMotionId,
  canonicalOrganizationId,
} from "../ids.ts";
import {
  type MeetingIndex,
  normalizeMotionResult,
  parseMotionDate,
  tallyVotes,
} from "../motions/normalize.ts";
import { motionKeyOfItem, type NotubizVotingIndex } from "./votings.ts";
import { normalizeDateTime } from "./normalize.ts";
import type {
  DocumentEntity,
  MotionEntity,
  NotubizAttachmentDocument,
  NotubizModule,
  NotubizModuleItem,
  NotubizModuleItemAttribute,
  NotubizSourceDefinition,
} from "../types.ts";

/** Notubiz module-item field ids.
 *
 * Municipalities rename the *labels* freely ("Uitslag", "Stemming", "Status",
 * "uitslag" all appear for the same field) but the numeric ids are stable
 * across organisations, so map on the id and treat the label as a hint. */
const FIELD = {
  title: 1,
  mainDocument: 2,
  date: 15,
  answerDate: 17,
  linkedEvent: 22,
  /** "Nummer" in Zuid-Holland, where the motion number is not in the title;
   * elsewhere a case code. */
  caseCode: 24,
  explanation: 35,
  initiator: 36,
  parties: 37,
  type: 45,
  agendaItem: 54,
  remarks: 61,
  outcome: 62,
  status: 71,
  coSigners: 87,
} as const;

/** Notubiz's own module name for the moties registry. `custom_name` is the
 * municipality's rename of it and is often something else entirely. */
const MOTION_MODULE_PATTERN = /^moties$|^amendementen$/i;

export function isMotionModule(module: NotubizModule): boolean {
  return MOTION_MODULE_PATTERN.test(module.name?.trim() ?? "");
}

/** Every other module is a register: Ingekomen stukken, Raadsvoorstellen,
 * Schriftelijke vragen, Toezeggingen, Bestuursdocumenten, and whatever an
 * organisation adds. Their items are not projected as entities of their own;
 * their attachments are, as Documents classified by the module's name.
 *
 * Measured 2026-09-04 (#258): of 40 Ermelo documents from 2025 that the old
 * ORI held and we did not, 24 sat in "Ingekomen stukken", 11 in
 * "Raadsvoorstellen" and 1 in "Moties" -- none under an agenda item any more.
 * Notubiz organisations moved their publishing into these registers during
 * 2025, so a meeting-only harvest keeps the history and misses the present. */
export function isRegisterModule(module: NotubizModule): boolean {
  return !isMotionModule(module) && (module.name?.trim().length ?? 0) > 0;
}

function attributesById(item: NotubizModuleItem): Map<number, NotubizModuleItemAttribute> {
  const map = new Map<number, NotubizModuleItemAttribute>();
  for (const attribute of item.attributes ?? []) {
    map.set(attribute.id, attribute);
  }
  return map;
}

function textOf(attribute?: NotubizModuleItemAttribute): string | undefined {
  const content = attribute?.values?.[0]?.content;
  if (typeof content === "string" && content.trim().length > 0) {
    return content.trim();
  }
  if (typeof content === "number") {
    return String(content);
  }
  return undefined;
}

function labelsOf(attribute?: NotubizModuleItemAttribute): string[] {
  return (attribute?.values ?? [])
    .map((value) => value.meta_data?.label?.trim())
    .filter((label): label is string => Boolean(label));
}

function referenceIds(
  attribute: NotubizModuleItemAttribute | undefined,
  referenceModel: string,
): string[] {
  return (attribute?.values ?? [])
    .filter((value) => value.meta_data?.reference_model === referenceModel)
    .map((value) =>
      value.content === null || value.content === undefined ? undefined : String(value.content),
    )
    .filter((id): id is string => Boolean(id));
}

/** Turn the supplier's HTML vote breakdown into plain text.
 *
 * Stored as published rather than parsed into counts — the phrasing differs
 * per municipality ("Stemmen voor: 23 CDA, AL, SGP…", "Stemmen voor: 27 -
 * overige fracties") and a misread vote count is worse than an unparsed
 * sentence. Tags are stripped because this ends up in the web UI, where
 * rendering supplier HTML would be an injection risk. */
export function htmlToText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** Pick the outcome field.
 *
 * Field 62 holds it in 17 of 18 sampled organisations, but a few put it in 71
 * and some leave 62 holding prose ("gelijke stemming - wordt opnieuw in
 * stemming gebracht"). Prefer whichever candidate maps onto a real outcome,
 * and fall back to field 62 verbatim so nothing is silently dropped. */
function pickStatus(attributes: Map<number, NotubizModuleItemAttribute>): string | undefined {
  const candidates = [
    textOf(attributes.get(FIELD.outcome)),
    textOf(attributes.get(FIELD.status)),
  ].filter((value): value is string => Boolean(value));

  const decisive = candidates.find((value) => normalizeMotionResult(value) !== "overig");
  return decisive ?? candidates[0];
}

/** Find a free-text vote breakdown.
 *
 * Field 61 is "Opmerkingen" in most organisations but "Stemmingsuitslag" or
 * "Uitslag stemming" in others, so the label decides. A value that maps onto a
 * plain outcome is the outcome field, not a breakdown. */
function pickVoteSummary(attributes: Map<number, NotubizModuleItemAttribute>): string | undefined {
  for (const attribute of attributes.values()) {
    if (!/stem/i.test(attribute.label ?? "")) {
      continue;
    }
    const value = textOf(attribute);
    if (!value || normalizeMotionResult(value) !== "overig") {
      continue;
    }
    const text = htmlToText(value);
    if (text.length > 0) {
      return text;
    }
  }
  return undefined;
}

export function normalizeNotubizMotion(
  source: NotubizSourceDefinition,
  module: NotubizModule,
  item: NotubizModuleItem,
  meetings?: MeetingIndex,
  votings?: NotubizVotingIndex,
): MotionEntity {
  const attributes = attributesById(item);
  const name = textOf(attributes.get(FIELD.title)) ?? `${module.name} ${item.id}`;
  const status = pickStatus(attributes);
  const motionType = textOf(attributes.get(FIELD.type)) ?? module.name;

  // Notubiz references the agenda item by id, so the link is exact — no need
  // for the free-text matching iBabs forces on us.
  const agendaItemIds = [
    ...referenceIds(attributes.get(FIELD.agendaItem), "agenda_item"),
    ...referenceIds(attributes.get(FIELD.linkedEvent), "agenda_item"),
  ].map((id) => canonicalAgendaItemId(source, id));

  let agendaItem: string | undefined;
  let meeting: string | undefined;
  let meetingStart: string | undefined;
  for (const candidate of agendaItemIds) {
    const owner = meetings?.findByAgendaItem(candidate);
    if (owner) {
      agendaItem = candidate;
      meeting = owner.id;
      meetingStart = owner.start_date;
      break;
    }
  }
  // A motion can be submitted in one meeting and re-tabled in another; when we
  // can't place any of them, keep the first reference so the link survives.
  agendaItem ??= agendaItemIds[0];

  const parties = labelsOf(attributes.get(FIELD.parties));
  const proposers = labelsOf(attributes.get(FIELD.initiator));
  const coProposers = labelsOf(attributes.get(FIELD.coSigners));
  const date = parseMotionDate(textOf(attributes.get(FIELD.date)));

  const documentIds = referenceIds(attributes.get(FIELD.mainDocument), "document").map((id) =>
    canonicalDocumentId(source, id),
  );

  // Digital votes come from the meeting, not the module item (#452). They are
  // matched on the motion number; the registry's own status stays the
  // primary outcome, the vote's result only fills an empty or unmapped one.
  const voting = votings?.find({
    key: motionKeyOfItem(name, motionType, textOf(attributes.get(FIELD.caseCode))),
    meeting,
    agendaItems: agendaItemIds,
  });
  const statusResult = normalizeMotionResult(status);
  const result =
    voting?.result && (statusResult === undefined || statusResult === "overig")
      ? voting.result
      : statusResult;

  return {
    id: canonicalMotionId(source, item.id),
    type: "Motion",
    name,
    classification: [module.name],
    motion_type: motionType,
    status,
    result,
    date,
    description: textOf(attributes.get(FIELD.explanation)),
    proposers: proposers.length > 0 ? proposers : undefined,
    co_proposers: coProposers.length > 0 ? coProposers : undefined,
    parties: parties.length > 0 ? parties : undefined,
    // Where a municipality records a breakdown as prose in a text field, it is
    // carried in vote_summary; digital votes come from the meeting below.
    vote_summary: pickVoteSummary(attributes),
    votes: voting && voting.votes.length > 0 ? voting.votes : undefined,
    tally: voting ? tallyVotes(voting.votes) : undefined,
    meeting,
    agenda_item: agendaItem,
    agenda_item_hint: meeting
      ? undefined
      : (labelsOf(attributes.get(FIELD.agendaItem))[0] ??
        labelsOf(attributes.get(FIELD.linkedEvent))[0]),
    attachment: documentIds.length > 0 ? documentIds : undefined,
    organization: canonicalOrganizationId(source),
    last_discussed_at: meetingStart ?? date,
    source_info: {
      supplier: source.supplier,
      source: source.key,
      organization_type: source.organizationType,
      canonical_id: String(item.id),
      canonical_iri: `https://api.notubiz.nl/modules/${module.id}/items/${item.id}`,
    },
    raw: item,
  };
}

/** The documents a module item carries, from `attachments.document`.
 *
 * This used to read only the main document (field 2) and match it on
 * `meta_data.reference_model === "document"`. Real items put the document
 * under `value.document` with `meta_data: null`, so that filter matched
 * nothing and Notubiz motions shipped without a single attachment (both
 * fixtures reproduce it). `attachments.document` is the list Notubiz itself
 * maintains and it carries what the cache key and the download need: file
 * name, size, mime type, version and modification time. Confidential
 * attachments are skipped; the item itself is already public. */
function attachmentDocuments(item: NotubizModuleItem): NotubizAttachmentDocument[] {
  const list = item.attachments?.document;
  if (!Array.isArray(list)) {
    return [];
  }
  return list.filter(
    (document): document is NotubizAttachmentDocument =>
      Boolean(document && typeof document === "object" && typeof document.id === "number") &&
      !(document as NotubizAttachmentDocument).confidential,
  );
}

function normalizeAttachmentDocument(
  source: NotubizSourceDefinition,
  document: NotubizAttachmentDocument,
  context: {
    name: string;
    classification: string[];
    referencedBy: string;
    lastDiscussedAt?: string;
    sourceIri?: string;
  },
  item: NotubizModuleItem,
): DocumentEntity {
  const documentId = String(document.id);
  const version = document.version ?? 1;
  const file =
    document.versions?.find((candidate) => candidate.id === version) ?? document.versions?.[0];
  const dateModified = normalizeDateTime(document.last_modified);
  return {
    id: canonicalDocumentId(source, documentId),
    type: "Document",
    name: document.title?.trim() || file?.file_name || context.name,
    classification: context.classification,
    original_url: document.url ?? `https://api.notubiz.nl/document/${documentId}/${version}`,
    identifier_url: `https://api.notubiz.nl/document/${documentId}`,
    file_name: file?.file_name,
    content_type: file?.mime_type,
    size_in_bytes: file?.file_size,
    date_modified: dateModified,
    last_discussed_at: context.lastDiscussedAt,
    is_referenced_by: context.referencedBy,
    organization: canonicalOrganizationId(source),
    source_info: {
      supplier: source.supplier,
      source: source.key,
      organization_type: source.organizationType,
      canonical_id: documentId,
      canonical_iri: `https://api.notubiz.nl/document/${documentId}`,
      source_iri: context.sourceIri,
    },
    // `version` and `last_modified` feed the cache key (see cacheVersionToken
    // in src/documents/process.ts), so a re-published document is fetched
    // again instead of served from the copy of its first version.
    raw: {
      id: documentId,
      version,
      last_modified: document.last_modified,
      module_item: item.id,
    },
  };
}

/** Documents attached to a Notubiz motion. */
export function normalizeNotubizMotionDocuments(
  source: NotubizSourceDefinition,
  motion: MotionEntity,
  item: NotubizModuleItem,
): DocumentEntity[] {
  return attachmentDocuments(item).map((document) =>
    normalizeAttachmentDocument(
      source,
      document,
      {
        name: motion.name,
        classification: [motion.motion_type ?? "Motie"],
        referencedBy: motion.id,
        lastDiscussedAt: motion.last_discussed_at,
        sourceIri: motion.source_info.canonical_iri,
      },
      item,
    ),
  );
}

/** Documents of a register item (any non-motion module).
 *
 * The item is dated by its own date field, or by the meeting its agenda
 * reference resolves to; it is referenced by that meeting when there is one
 * and by the organisation otherwise, so a reader can still see which council
 * published it. The item's title is the name of a document that has none. */
export function normalizeNotubizRegisterDocuments(
  source: NotubizSourceDefinition,
  module: NotubizModule,
  item: NotubizModuleItem,
  meetings?: MeetingIndex,
): DocumentEntity[] {
  const attributes = attributesById(item);
  const title = textOf(attributes.get(FIELD.title)) ?? `${module.name} ${item.id}`;
  const date = parseMotionDate(textOf(attributes.get(FIELD.date)));

  const agendaItemIds = [
    ...referenceIds(attributes.get(FIELD.agendaItem), "agenda_item"),
    ...referenceIds(attributes.get(FIELD.linkedEvent), "agenda_item"),
  ].map((id) => canonicalAgendaItemId(source, id));
  let referencedBy = canonicalOrganizationId(source);
  let meetingStart: string | undefined;
  for (const candidate of agendaItemIds) {
    const owner = meetings?.findByAgendaItem(candidate);
    if (owner) {
      referencedBy = owner.id;
      meetingStart = owner.start_date;
      break;
    }
  }

  return attachmentDocuments(item).map((document) =>
    normalizeAttachmentDocument(
      source,
      document,
      {
        name: title,
        classification: [module.name],
        referencedBy,
        lastDiscussedAt:
          meetingStart ??
          date ??
          (document.publication_date ? parseMotionDate(document.publication_date) : undefined),
        sourceIri: `https://api.notubiz.nl/modules/${module.id}/items/${item.id}`,
      },
      item,
    ),
  );
}

export const __test__ = { FIELD, pickStatus, pickVoteSummary, attributesById };
