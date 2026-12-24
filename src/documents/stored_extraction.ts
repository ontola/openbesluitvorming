import type { DocumentEntity, ExportChangeRecord, WooziEntity } from "../types.ts";

/** What an extraction measured, next to the keys it stored its text under. */
const EXTRACTION_FIELDS = [
  "page_count",
  "source_page_count",
  "extraction_quality_score",
  "extraction_quality_status",
] as const;

/** Give a document that came from storage the extraction facts of the import
 * that extracted it.
 *
 * A cache hit only confirms that the stored text exists, it does not read it
 * back, so it knows the storage keys but not the page count or the quality
 * verdict. Without this the second import of an unchanged document dropped
 * those four fields from the export and the search index, and appended a
 * record that said nothing else (#455).
 *
 * Only facts about the same stored text are carried: a different
 * `markdown_key` is another file version or another extractor. A document
 * whose last record already lost the fields stays as it is; restoring those
 * takes a new extraction. */
export function carryStoredExtraction<TEntity extends WooziEntity>(
  entity: TEntity,
  previous: ExportChangeRecord | null,
): TEntity {
  if (entity.type !== "Document" || !isTextLeftInStorage(entity)) {
    return entity;
  }
  const stored =
    previous?.op === "upsert"
      ? (previous.payload as DocumentEntity | undefined)?.derived_content
      : undefined;
  if (!stored || stored.markdown_key !== entity.derived_content?.markdown_key) {
    return entity;
  }

  const carried = Object.fromEntries(
    EXTRACTION_FIELDS.filter((field) => stored[field] !== undefined).map((field) => [
      field,
      stored[field],
    ]),
  );
  return { ...entity, derived_content: { ...carried, ...entity.derived_content } };
}

/** True for a document whose text is in storage and was not read in this run. */
export function isTextLeftInStorage(entity: WooziEntity): boolean {
  return (
    entity.type === "Document" &&
    Boolean(entity.derived_content?.markdown_key) &&
    entity.md_text === undefined &&
    !entity.page_chunks?.length
  );
}
