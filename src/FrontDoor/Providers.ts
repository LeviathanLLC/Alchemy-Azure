import * as Layer from "effect/Layer";
import { CustomDomain, CustomDomainProvider } from "./CustomDomain.ts";
import { OriginGroup, OriginGroupProvider } from "./OriginGroup.ts";
import { Endpoint, EndpointProvider, Profile, ProfileProvider } from "./Profile.ts";
import { Route, RouteProvider } from "./Route.ts";

/** Resource classes of this service. */
export const resources = [Profile, Endpoint, OriginGroup, Route, CustomDomain] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(ProfileProvider(), EndpointProvider(), OriginGroupProvider(), RouteProvider(), CustomDomainProvider());
