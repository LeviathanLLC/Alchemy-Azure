import * as Layer from "effect/Layer";
import { Api, ApiProvider } from "./Api.ts";
import { Backend, BackendProvider } from "./Backend.ts";
import { NamedValue, NamedValueProvider } from "./NamedValue.ts";
import { Policy, PolicyProvider } from "./Policy.ts";
import { Product, ProductProvider } from "./Product.ts";
import { Service, ServiceProvider } from "./Service.ts";

/** Resource classes of this service. */
export const resources = [Service, Api, Policy, Product, NamedValue, Backend] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    ServiceProvider(),
    ApiProvider(),
    PolicyProvider(),
    ProductProvider(),
    NamedValueProvider(),
    BackendProvider(),
  );
