import * as Layer from "effect/Layer";
import { CommunicationService, CommunicationServiceProvider } from "./CommunicationService.ts";
import { EmailDomain, EmailDomainProvider } from "./EmailDomain.ts";
import { EmailService, EmailServiceProvider } from "./EmailService.ts";
import { SenderUsername, SenderUsernameProvider } from "./SenderUsername.ts";

/** Resource classes of this service. */
export const resources = [CommunicationService, EmailService, EmailDomain, SenderUsername] as const;

/** Provider layers of this service. */
export const layers = () =>
  Layer.mergeAll(
    CommunicationServiceProvider(),
    EmailServiceProvider(),
    EmailDomainProvider(),
    SenderUsernameProvider(),
  );
