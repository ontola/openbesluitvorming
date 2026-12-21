import type {
  DocumentEntity,
  MeetingAgendaDocumentLink,
  MeetingAgendaItem,
  MeetingEntity,
  NotubizOrganizationAttributes,
  NotubizSourceDefinition,
} from "../types.ts";
import {
  canonicalAgendaItemId,
  canonicalCommitteeId,
  canonicalDocumentId,
  canonicalMeetingId,
  canonicalOrganizationId,
} from "../ids.ts";
import { supplierDateTimeToUtc } from "../util/local_time.ts";
import { isNotubizVotingItem } from "./votings.ts";

function collectAttachmentIds(
  source: NotubizSourceDefinition,
  meeting: Record<string, unknown>,
): string[] {
  const result: string[] = [];

  const topLevelDocuments = Array.isArray(meeting.documents) ? meeting.documents : [];
  for (const doc of topLevelDocuments) {
    if (!doc || typeof doc !== "object") continue;
    const id = (doc as Record<string, unknown>).id;
    if (typeof id === "number" || typeof id === "string") {
      result.push(canonicalDocumentId(source, id));
    }
  }

  const agendaItems = Array.isArray(meeting.agenda_items) ? meeting.agenda_items : [];
  for (const item of agendaItems) {
    if (!item || typeof item !== "object") continue;
    const docs = Array.isArray((item as Record<string, unknown>).documents)
      ? ((item as Record<string, unknown>).documents as unknown[])
      : [];
    for (const doc of docs) {
      if (!doc || typeof doc !== "object") continue;
      const id = (doc as Record<string, unknown>).id;
      if (typeof id === "number" || typeof id === "string") {
        result.push(canonicalDocumentId(source, id));
      }
    }
  }

  return [...new Set(result)];
}

/** The download URL of the document's current version.
 *
 * Notubiz keeps every uploaded version under `document/{id}/{n}`. When a
 * municipality uploads a new one -- typically an anonymised copy -- the
 * earlier versions go behind a token and answer 400 "U moet een token
 * doorgeven", while the new one is public. This always pointed at `/1`, so
 * for every document revised after publication we handed re-users a dead
 * link and kept the pre-anonymisation text (#269: 75 of 156 sampled recent
 * documents). The payload names the current version twice: `url` carries
 * the full download URL and `version` the number; the first is used when it
 * is an API download URL, the second otherwise, `/1` only when the payload
 * says nothing. The version is part of the cache key, so a revised document
 * is downloaded and extracted again. */
function canonicalDocumentDownloadUrl(
  documentId: string,
  document: Record<string, unknown> = {},
): string {
  if (
    typeof document.url === "string" &&
    /^https?:\/\/api\.notubiz\.nl\/document\/\d+\/\d+$/.test(document.url.trim())
  ) {
    return document.url.trim().replace(/^http:/, "https:");
  }
  const version =
    typeof document.version === "number" &&
    Number.isInteger(document.version) &&
    document.version > 0
      ? document.version
      : typeof document.version === "string" && /^\d+$/.test(document.version)
        ? Number(document.version)
        : 1;
  return `https://api.notubiz.nl/document/${documentId}/${version}`;
}

function agendaAttributeValue(
  typeData: Record<string, unknown> | undefined,
  id: number,
): string | undefined {
  const attributes = Array.isArray(typeData?.attributes) ? typeData.attributes : [];
  for (const attribute of attributes) {
    if (!attribute || typeof attribute !== "object") {
      continue;
    }
    const record = attribute as Record<string, unknown>;
    if (record.id === id && typeof record.value === "string" && record.value.trim()) {
      return record.value;
    }
  }
  return undefined;
}

function normalizeAgendaDocumentLink(
  source: NotubizSourceDefinition,
  document: Record<string, unknown>,
): MeetingAgendaDocumentLink | undefined {
  const id = document.id;
  if (typeof id !== "number" && typeof id !== "string") {
    return undefined;
  }

  const documentId = String(id);
  return {
    id: canonicalDocumentId(source, documentId),
    name:
      typeof document.title === "string" && document.title.trim().length > 0
        ? document.title
        : (normalizeFileName(document) ?? `Document ${documentId}`),
    file_name: normalizeFileName(document),
    content_type: normalizeContentType(document),
    original_url: canonicalDocumentDownloadUrl(documentId, document),
  };
}

export function normalizeNotubizAgendaItems(
  source: NotubizSourceDefinition,
  agendaItems: unknown[],
  parentId?: string,
): MeetingAgendaItem[] {
  return agendaItems
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    // A vote is an agenda item of its own since API 1.20.0. It is not a point
    // of the agenda: it belongs to the motion it decided (see votings.ts).
    .filter((record) => !isNotubizVotingItem(record))
    .flatMap((record) => {
      const id = record.id;
      if (typeof id !== "number" && typeof id !== "string") {
        return [];
      }

      const typeData =
        record.type_data && typeof record.type_data === "object"
          ? (record.type_data as Record<string, unknown>)
          : undefined;
      const agendaId = canonicalAgendaItemId(source, id);
      const documents = (Array.isArray(record.documents) ? record.documents : [])
        .filter((document): document is Record<string, unknown> =>
          Boolean(document && typeof document === "object"),
        )
        .map((document) => normalizeAgendaDocumentLink(source, document))
        .filter((document): document is MeetingAgendaDocumentLink => Boolean(document));
      const children = normalizeNotubizAgendaItems(
        source,
        Array.isArray(record.agenda_items) ? record.agenda_items : [],
        agendaId,
      );

      return [
        {
          id: agendaId,
          parent: parentId,
          title: agendaAttributeValue(typeData, 1),
          description: agendaAttributeValue(typeData, 3),
          number: typeof typeData?.title_prefix === "string" ? typeData.title_prefix : undefined,
          order: typeof record.order === "number" ? record.order : undefined,
          classification: typeof record.type === "string" ? record.type : undefined,
          is_heading: typeData?.heading === true,
          start_date: normalizeDateTime(record.start_date),
          end_date: normalizeDateTime(record.end_date),
          documents: documents.length > 0 ? documents : undefined,
          agenda_items: children.length > 0 ? children : undefined,
        },
      ];
    });
}

function collectAgendaDocuments(agendaItems: unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];

  function walk(items: unknown[]) {
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      const documents = Array.isArray(record.documents) ? record.documents : [];
      for (const document of documents) {
        if (document && typeof document === "object") {
          result.push(document as Record<string, unknown>);
        }
      }

      const children = Array.isArray(record.agenda_items) ? record.agenda_items : [];
      walk(children);
    }
  }

  walk(agendaItems);
  return result;
}

function normalizeContentType(document: Record<string, unknown>): string | undefined {
  const versions = Array.isArray(document.versions) ? document.versions : [];
  const firstVersion =
    versions[0] && typeof versions[0] === "object"
      ? (versions[0] as Record<string, unknown>)
      : null;
  return typeof firstVersion?.mime_type === "string" ? firstVersion.mime_type : undefined;
}

function normalizeFileName(document: Record<string, unknown>): string | undefined {
  const versions = Array.isArray(document.versions) ? document.versions : [];
  const firstVersion =
    versions[0] && typeof versions[0] === "object"
      ? (versions[0] as Record<string, unknown>)
      : null;
  return typeof firstVersion?.file_name === "string" ? firstVersion.file_name : undefined;
}

function normalizeFileSize(document: Record<string, unknown>): number | undefined {
  const versions = Array.isArray(document.versions) ? document.versions : [];
  const firstVersion =
    versions[0] && typeof versions[0] === "object"
      ? (versions[0] as Record<string, unknown>)
      : null;
  return typeof firstVersion?.file_size === "number" ? firstVersion.file_size : undefined;
}

function documentClassification(document: Record<string, unknown>): string[] | undefined {
  const types = Array.isArray(document.types) ? document.types : [];
  const values = types
    .map((item) => {
      if (!item || typeof item !== "object") return undefined;
      return typeof (item as Record<string, unknown>).value === "string"
        ? ((item as Record<string, unknown>).value as string)
        : undefined;
    })
    .filter((value): value is string => Boolean(value));

  return values.length > 0 ? values : undefined;
}

export function normalizeDateTime(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }

  // This used to append `Z` to anything not already ending in one, which
  // turned Notubiz's own `2025-01-14T19:30:00+01:00` into
  // `2025-01-14T19:30:00+01:00Z` — not a date at all.
  return supplierDateTimeToUtc(value);
}

export function normalizeNotubizMeeting(
  source: NotubizSourceDefinition,
  attributes: NotubizOrganizationAttributes,
  meeting: unknown,
): MeetingEntity {
  if (!meeting || typeof meeting !== "object") {
    throw new Error("Meeting payload is not an object");
  }

  const record = meeting as Record<string, unknown>;
  const id = record.id;
  if (typeof id !== "number" && typeof id !== "string") {
    throw new Error("Meeting payload has no id");
  }

  const plannings = Array.isArray(record.plannings) ? record.plannings : [];
  const firstPlanning = (plannings[0] ?? {}) as Record<string, unknown>;
  const startDate = firstPlanning.start_date;
  const endDate = firstPlanning.end_date;
  if (typeof startDate !== "string") {
    throw new Error(`Meeting ${String(id)} has no planning start_date`);
  }

  // Notubiz is not consistent about this: some organisations send
  // `2025-01-14T19:30:00+01:00`, others a bare `2026-08-19 19:30:00` that is
  // Dutch wall clock. Only the first was ever a real instant.
  const startInstant = supplierDateTimeToUtc(startDate) ?? startDate;

  const rawAttributes = Array.isArray(record.attributes) ? record.attributes : [];
  const mappedAttributes: Record<string, string> = {};
  for (const item of rawAttributes) {
    if (!item || typeof item !== "object") continue;
    const attr = item as Record<string, unknown>;
    const attrId = attr.id;
    const value = attr.value;
    if (typeof attrId === "string" && typeof value === "string") {
      const label = attributes.attributes[attrId];
      if (label) {
        mappedAttributes[label] = value;
      }
    }
  }

  const gremium =
    record.gremium && typeof record.gremium === "object"
      ? (record.gremium as Record<string, unknown>)
      : undefined;
  const gremiumId = gremium?.id;
  const meetingId = String(id);

  const name = mappedAttributes.Titel || `Vergadering ${startDate}`;
  const status =
    record.canceled === true
      ? "EventCancelled"
      : record.inactive === true
        ? "EventConfirmed"
        : "EventUnconfirmed";

  return {
    id: canonicalMeetingId(source, meetingId),
    type: "Meeting",
    name,
    classification: ["Agenda"],
    status,
    location: mappedAttributes.Locatie,
    start_date: startInstant,
    end_date: typeof endDate === "string" ? (supplierDateTimeToUtc(endDate) ?? endDate) : undefined,
    last_discussed_at: startInstant,
    organization: canonicalOrganizationId(source),
    committee:
      typeof gremiumId === "number" || typeof gremiumId === "string"
        ? canonicalCommitteeId(source, gremiumId)
        : undefined,
    agenda: normalizeNotubizAgendaItems(
      source,
      Array.isArray(record.agenda_items) ? record.agenda_items : [],
    ),
    attachment: collectAttachmentIds(source, record),
    // The portal page, e.g. https://gemeentebestuur-haarlem.notubiz.nl/vergadering/1542987/...;
    // the recording's player_url is the same field.
    source_url:
      typeof record.url === "string" && /^https?:\/\//.test(record.url) ? record.url : undefined,
    source_info: {
      supplier: "notubiz",
      source: source.key,
      organization_type: source.organizationType,
      canonical_id: meetingId,
      canonical_iri: `https://api.notubiz.nl/events/meetings/${meetingId}`,
    },
    raw: meeting,
  };
}

export function normalizeNotubizDocuments(
  source: NotubizSourceDefinition,
  meeting: MeetingEntity,
): DocumentEntity[] {
  if (!meeting.raw || typeof meeting.raw !== "object") {
    return [];
  }

  const record = meeting.raw as Record<string, unknown>;
  const directDocuments = Array.isArray(record.documents)
    ? record.documents.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object"),
      )
    : [];
  const agendaDocuments = collectAgendaDocuments(
    Array.isArray(record.agenda_items) ? record.agenda_items : [],
  );

  const documentsById = new Map<string, Record<string, unknown>>();
  for (const document of [...directDocuments, ...agendaDocuments]) {
    const id = document.id;
    if (typeof id === "number" || typeof id === "string") {
      documentsById.set(String(id), document);
    }
  }

  return [...documentsById.entries()].map(([documentId, document]) => ({
    id: canonicalDocumentId(source, documentId),
    type: "Document",
    name:
      typeof document.title === "string" && document.title.length > 0
        ? document.title
        : (normalizeFileName(document) ?? `Document ${documentId}`),
    classification: documentClassification(document),
    // The supplier payload sometimes includes municipality-hosted document URLs that return 4xx
    // even though the document metadata itself is valid. Use the stable API download endpoint
    // for retrieval and keep the original source URL only as metadata.
    original_url: canonicalDocumentDownloadUrl(documentId, document),
    identifier_url:
      typeof document.self === "string"
        ? `https://${document.self.replace(/^https?:\/\//, "")}`
        : undefined,
    file_name: normalizeFileName(document),
    content_type: normalizeContentType(document),
    size_in_bytes: normalizeFileSize(document),
    date_modified: normalizeDateTime(document.last_modified),
    last_discussed_at: meeting.last_discussed_at,
    is_referenced_by: meeting.id,
    organization: meeting.organization,
    source_info: {
      supplier: "notubiz",
      source: source.key,
      organization_type: source.organizationType,
      canonical_id: documentId,
      canonical_iri: canonicalDocumentDownloadUrl(documentId),
      source_iri: meeting.source_info.canonical_iri,
    },
    raw: document,
  }));
}
