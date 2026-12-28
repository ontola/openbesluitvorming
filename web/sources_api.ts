import { listAdminSourceOptions } from "../src/sources/index.ts";
import type { AdminSourceOption } from "../src/types.ts";
import { organizationSourceKeys } from "./search_api.ts";

/** The list behind /api/sources. Leaves out the `all_*` collections, which only
 * serve the admin import screen, and names the other sources a search on an
 * organization includes: Amsterdam also returns Weesp (#370). */
export function listPublicSources(options: { implementedOnly: boolean }): AdminSourceOption[] {
  return listAdminSourceOptions()
    .filter((source) => !source.isAggregate && (!options.implementedOnly || source.implemented))
    .map((source) => {
      const included = organizationSourceKeys(source.key).slice(1);
      return included.length > 0 ? { ...source, includedSourceKeys: included } : source;
    });
}
