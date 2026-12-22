import * as Layer from "effect/Layer";
import { SearchService, SearchServiceProvider } from "./SearchService.ts";

/** Resource classes of this service. */
export const resources = [SearchService] as const;

/** Provider layers of this service. */
export const layers = () => Layer.mergeAll(SearchServiceProvider());
