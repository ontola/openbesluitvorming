import {
  canonicalAgendaItemId,
  canonicalCommitteeId,
  canonicalDocumentId,
  canonicalMeetingId,
  canonicalOrganizationId,
} from "../ids.ts";
import type {
  CommitteeEntity,
  DocumentEntity,
  MeetingAgendaItem,
  MeetingEntity,
  SourceDefinitionBase,
} from "../types.ts";
import { isPublicHttpsUrl } from "./sources.ts";

/** One item as the feed holds it: its `bronidentificatie` and `data`. */
export interface OdsItem {
  bronId: string;
  data: Record<string, unknown>;
}

/** Our native id for a `bronidentificatie`. A source's ids can be URLs or
 * DIDs, which make poor path segments in our own ids, so they become a short
 * stable hash; the id itself stays in `source_info.canonical_id`. */
export async function odsNativeId(id: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
  return [...new Uint8Array(digest).slice(0, 10)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const out = value.trim();
  return out ? out : undefined;
}

/** `bronidentificatie` of a reference (`{"bronidentificatie": ...}`). */
export function refId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  return text((value as Record<string, unknown>).bronidentificatie);
}

export function refIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(refId).filter((id): id is string => id !== undefined);
}

function isoDate(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
}

function fileNameFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const last = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return /\.[a-z0-9]{2,5}$/i.test(last) ? last : undefined;
  } catch {
    return undefined;
  }
}

function sourceInfo(source: SourceDefinitionBase, id: string) {
  return {
    supplier: source.supplier,
    source: source.key,
    organization_type: source.organizationType,
    canonical_id: id,
    ...(/^https?:\/\//.test(id) ? { canonical_iri: id, source_iri: id } : {}),
  };
}

/** ODS `vergaderstatus` to the ORI event status the other suppliers use. */
function meetingStatus(status: unknown): string {
  return status === "geannuleerd" ? "EventCancelled" : "EventConfirmed";
}

function order(item: OdsItem, fallback: number): number {
  const planned = Number(item.data.geplandvolgnummer);
  return Number.isFinite(planned) ? planned : fallback;
}

/** A `Vergadering` with its `Agendapunt`en and `Informatieobject`en as our
 * entities: the meeting with its agenda, its committee when it names one,
 * and a document entity per distinct document. A document on two agenda
 * items is one entity, as with the other suppliers. Returns nothing for a
 * meeting without a start: the search needs one. */
export async function normalizeOdsMeeting(
  source: SourceDefinitionBase,
  vergadering: OdsItem,
  agendapunten: OdsItem[],
  informatieobjecten: OdsItem[],
): Promise<{
  meeting: MeetingEntity;
  documents: DocumentEntity[];
  committee?: CommitteeEntity;
} | null> {
  const data = vergadering.data;
  const startDate = isoDate(data.geplandeaanvang) ?? isoDate(data.geplandedatum);
  if (!startDate) return null;
  const meetingId = canonicalMeetingId(source, await odsNativeId(vergadering.bronId));
  const organization = canonicalOrganizationId(source);
  const name = text(data.naam) ?? "Vergadering";

  let committee: CommitteeEntity | undefined;
  const gremium = data.georganiseerddoorgremium as Record<string, unknown> | undefined;
  const gremiumId = text(gremium?.gremiumidentificatie);
  if (gremiumId) {
    const gremiumName = text(gremium?.gremiumnaam) ?? name;
    committee = {
      id: canonicalCommitteeId(source, await odsNativeId(gremiumId)),
      type: "Committee",
      name: gremiumName,
      classification: /^(gemeente)?raad$/i.test(gremiumName) ? ["Council"] : ["Committee"],
      subOrganizationOf: organization,
      source_info: sourceInfo(source, gremiumId),
      raw: gremium,
    };
  }

  const items = [...agendapunten].sort((a, b) => order(a, 0) - order(b, 0));
  const itemIds = new Map<string, string>();
  for (const item of items) {
    itemIds.set(item.bronId, canonicalAgendaItemId(source, await odsNativeId(item.bronId)));
  }

  const documents = new Map<string, DocumentEntity>();
  const documentIds = new Map<string, string>();
  for (const doc of informatieobjecten) {
    const id = canonicalDocumentId(source, await odsNativeId(doc.bronId));
    documentIds.set(doc.bronId, id);
    const file = text(doc.data.bestandsurl);
    const originalUrl = file && isPublicHttpsUrl(file) ? file : undefined;
    const page = text(doc.data.webpaginalink);
    const kind = text(doc.data.informatieobjecttype);
    const description = text(doc.data.omschrijving);
    documents.set(id, {
      id,
      type: "Document",
      name: text(doc.data.titel) ?? "Document",
      classification: kind ? ["Document", kind] : ["Document"],
      original_url: originalUrl,
      identifier_url: page && isPublicHttpsUrl(page) ? page : originalUrl,
      file_name: fileNameFromUrl(originalUrl),
      content_type: text(doc.data.formaat),
      // Without a file the description is all there is to search. With one,
      // the file's own text wins (materializeDocument).
      md_text: !originalUrl && description ? [description] : undefined,
      last_discussed_at: startDate,
      is_referenced_by: meetingId,
      organization,
      source_info: sourceInfo(source, doc.bronId),
      raw: doc.data,
    });
  }

  const linksOf = (itemBronId: string) =>
    informatieobjecten
      .filter((doc) => refIds(doc.data.agendapunten).includes(itemBronId))
      .map((doc) => {
        const entity = documents.get(documentIds.get(doc.bronId)!)!;
        return {
          id: entity.id,
          name: entity.name,
          file_name: entity.file_name,
          original_url: entity.original_url,
        };
      });

  const agenda: MeetingAgendaItem[] = items.map((item, index) => {
    const parent = refId(item.data.hoofdagendapunt);
    const number = item.data.volgnummer;
    return {
      id: itemIds.get(item.bronId)!,
      parent: parent ? itemIds.get(parent) : undefined,
      title: text(item.data.agendapuntnaam),
      description: text(item.data.omschrijving),
      number: number === undefined || number === "" ? undefined : String(number),
      order: order(item, index + 1),
      is_heading: text(item.data.tussenkop) ? true : undefined,
      start_date: startDate,
      documents: linksOf(item.bronId),
    };
  });

  const meeting: MeetingEntity = {
    id: meetingId,
    type: "Meeting",
    name,
    classification: ["Agenda"],
    status: meetingStatus(data.vergaderstatus),
    description: text(data.vergadertoelichting),
    location: text(data.locatie),
    start_date: startDate,
    end_date: isoDate(data.geplandeeinde),
    last_discussed_at: startDate,
    organization,
    committee: committee?.id,
    agenda,
    attachment: [...documents.keys()],
    source_info: sourceInfo(source, vergadering.bronId),
    raw: data,
  };

  return { meeting, documents: [...documents.values()], committee };
}
