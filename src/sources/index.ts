import { getCatalogSourceByKey, getCatalogSourceByRef, listCatalogSources } from "./catalog.ts";
import type {
  AdminSourceOption,
  GemeenteOplossingenSourceDefinition,
  IbabsSourceDefinition,
  NotubizSourceDefinition,
  OdsSourceDefinition,
  ParlaeusSourceDefinition,
  Supplier,
  SourceCatalogEntry,
  SourceDefinition,
} from "../types.ts";

const RUNNABLE_SUPPLIERS = new Set<Supplier>([
  "notubiz",
  "ibabs",
  "gemeenteoplossingen",
  "parlaeus",
  "ods",
]);

/** The full ORI catalog, implemented or not. Callers that want only what we
 * actually import want listSources() or listRunnableCatalogSources(). */
export { listCatalogSources };

function isCatalogSourceRunnable(source: SourceCatalogEntry): boolean {
  return source.implemented;
}

function toRuntimeSourceDefinition(source: SourceCatalogEntry): SourceDefinition {
  if (source.supplier === "notubiz") {
    return {
      key: source.key,
      label: source.label,
      supplier: "notubiz",
      organizationType: source.organizationType,
      allmanakId: source.allmanakId,
      cbsId: source.cbsId,
      notubizOrganizationId: source.notubizOrganizationId!,
    } satisfies NotubizSourceDefinition;
  }

  if (source.supplier === "ibabs") {
    return {
      key: source.key,
      label: source.label,
      supplier: "ibabs",
      organizationType: source.organizationType,
      allmanakId: source.allmanakId,
      cbsId: source.cbsId,
      ibabsSitename: source.ibabsSitename!,
    } satisfies IbabsSourceDefinition;
  }

  if (source.supplier === "parlaeus") {
    return {
      key: source.key,
      label: source.label,
      supplier: "parlaeus",
      organizationType: source.organizationType,
      allmanakId: source.allmanakId,
      cbsId: source.cbsId,
      baseUrl: source.baseUrl!,
      sessionId: source.sessionId!,
    } satisfies ParlaeusSourceDefinition;
  }

  if (source.supplier === "ods") {
    return {
      key: source.key,
      label: source.label,
      supplier: "ods",
      organizationType: source.organizationType,
      allmanakId: source.allmanakId,
      cbsId: source.cbsId,
      serviceUrl: source.baseUrl!,
    } satisfies OdsSourceDefinition;
  }

  return {
    key: source.key,
    label: source.label,
    supplier: "gemeenteoplossingen",
    organizationType: source.organizationType,
    allmanakId: source.allmanakId,
    cbsId: source.cbsId,
    baseUrl: source.baseUrl!,
    apiVersion: "v1",
  } satisfies GemeenteOplossingenSourceDefinition;
}

function getImplementedCatalogSources(): SourceCatalogEntry[] {
  return listCatalogSources().filter(isCatalogSourceRunnable);
}

export function listRunnableCatalogSources(): SourceCatalogEntry[] {
  return getImplementedCatalogSources().filter((source) => RUNNABLE_SUPPLIERS.has(source.supplier));
}

export function listRunnableSourceRefs(): string[] {
  return listRunnableCatalogSources().map((source) => source.sourceRef);
}

export function listAggregateRunnableSourceRefs(supplier?: Supplier): string[] {
  return listRunnableCatalogSources()
    .filter((source) => (supplier ? source.supplier === supplier : true))
    .map((source) => source.sourceRef);
}

/** How each supplier writes its own name. */
export const SUPPLIER_LABELS: Record<Supplier, string> = {
  notubiz: "Notubiz",
  ibabs: "iBabs",
  gemeenteoplossingen: "GemeenteOplossingen",
  parlaeus: "Parlaeus",
  ods: "ODS-feed",
  allmanak: "Allmanak",
};

export function listAggregateAdminSourceOptions(): AdminSourceOption[] {
  const catalog = listCatalogSources();
  const suppliers = [...new Set(catalog.map((source) => source.supplier))];

  return suppliers
    .sort((left, right) => left.localeCompare(right, "nl"))
    .map((supplier) => ({
      key: `all_${supplier}`,
      sourceRef: `__supplier__:${supplier}`,
      label: `Alle ${SUPPLIER_LABELS[supplier]}-bronnen`,
      supplier,
      organizationType: "verzameling",
      implemented: catalog.some((source) => source.supplier === supplier && source.implemented),
      isAggregate: true,
    }));
}

export function getSource(sourceKeyOrRef: string): SourceDefinition {
  return resolveSource(sourceKeyOrRef, { requireRunnable: true });
}

/** A source as far as *reprojection* is concerned.
 *
 * `implemented: false` means "do not call this supplier again" -- it says
 * nothing about the data already imported. Dongen is the live example: Notubiz
 * reports the organisation as non-active so it was withdrawn from importing,
 * while its 9,197 entities sit in the export log and answer searches perfectly
 * well today.
 *
 * A reindex reads the export log and never touches a supplier API, so applying
 * the import gate to it is simply the wrong check. It was: enqueuing the v3
 * reindex rejected Dongen with "Unknown or unsupported source", which would
 * have dropped a whole municipality out of search the moment the new index
 * started serving -- with nothing failing and no warning anywhere
 * (2026-08-12). */
export function getProjectableSource(sourceKeyOrRef: string): SourceDefinition {
  return resolveSource(sourceKeyOrRef, { requireRunnable: false });
}

function resolveSource(
  sourceKeyOrRef: string,
  { requireRunnable }: { requireRunnable: boolean },
): SourceDefinition {
  const catalogSource = sourceKeyOrRef.includes(":")
    ? getCatalogSourceByRef(sourceKeyOrRef)
    : getCatalogSourceByKey(sourceKeyOrRef);

  if (requireRunnable && !isCatalogSourceRunnable(catalogSource)) {
    throw new Error(`Unknown or unsupported source "${sourceKeyOrRef}"`);
  }

  if (!RUNNABLE_SUPPLIERS.has(catalogSource.supplier)) {
    throw new Error(
      `Source "${sourceKeyOrRef}" is present in the ORI catalog but not yet implemented in Woozi.`,
    );
  }

  return toRuntimeSourceDefinition(catalogSource);
}

/** getSource narrowed to Notubiz, for callers (mostly tests) that need the
 * supplier-specific definition. The catalog is the single source of truth. */
export function getNotubizSource(key: string): NotubizSourceDefinition {
  const source = getSource(key);
  if (source.supplier !== "notubiz") {
    throw new Error(`Source "${key}" is not a Notubiz source`);
  }
  return source;
}

/** getSource narrowed to iBabs; see getNotubizSource. */
export function getIbabsSource(key: string): IbabsSourceDefinition {
  const source = getSource(key);
  if (source.supplier !== "ibabs") {
    throw new Error(`Source "${key}" is not an iBabs source`);
  }
  return source;
}

export function listSources(): SourceDefinition[] {
  return listRunnableCatalogSources().map((source) => toRuntimeSourceDefinition(source));
}

export function listAdminSourceOptions(): AdminSourceOption[] {
  const sourceOptions: AdminSourceOption[] = listCatalogSources().map((source) => ({
    key: source.key,
    sourceRef: source.sourceRef,
    label: source.label ?? source.key.replaceAll("_", " "),
    supplier: source.supplier,
    organizationType: source.organizationType,
    ...(source.municipalityPartOf ? { partOf: source.municipalityPartOf } : {}),
    implemented: isCatalogSourceRunnable(source),
  }));

  return [...listAggregateAdminSourceOptions(), ...sourceOptions].sort((left, right) => {
    if (!!left.isAggregate !== !!right.isAggregate) {
      return left.isAggregate ? -1 : 1;
    }
    if (left.implemented !== right.implemented) {
      return left.implemented ? -1 : 1;
    }
    return left.label.localeCompare(right.label, "nl");
  });
}
