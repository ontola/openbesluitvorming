import type { MeetingAgendaItem } from "../src/types.ts";

export interface DocumentAgendaItem {
  id: string;
  number?: string;
  title?: string;
}

/** The agenda items of a meeting that list a document (#424). More than one is
 * possible, and none when a register names a meeting that does not list it. */
export function agendaItemsOfDocument(
  agenda: readonly MeetingAgendaItem[] | undefined,
  documentId: string,
): DocumentAgendaItem[] {
  return (agenda ?? []).flatMap((item) => [
    ...(item.documents?.some((document) => document.id === documentId)
      ? [{ id: item.id, number: item.number, title: item.title }]
      : []),
    ...agendaItemsOfDocument(item.agenda_items, documentId),
  ]);
}
