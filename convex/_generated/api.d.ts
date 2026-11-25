/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as accounts from "../accounts.js";
import type * as admin from "../admin.js";
import type * as adminSchema from "../adminSchema.js";
import type * as affiliateAuth from "../affiliateAuth.js";
import type * as affiliateHttp from "../affiliateHttp.js";
import type * as affiliatePolicy from "../affiliatePolicy.js";
import type * as affiliateSchema from "../affiliateSchema.js";
import type * as affiliateState from "../affiliateState.js";
import type * as billingHttp from "../billingHttp.js";
import type * as billingPolicy from "../billingPolicy.js";
import type * as billingSchema from "../billingSchema.js";
import type * as billingState from "../billingState.js";
import type * as billingStripe from "../billingStripe.js";
import type * as clerkEmail from "../clerkEmail.js";
import type * as clones from "../clones.js";
import type * as credentials from "../credentials.js";
import type * as crons from "../crons.js";
import type * as desktop from "../desktop.js";
import type * as desktopSchema from "../desktopSchema.js";
import type * as fish from "../fish.js";
import type * as http from "../http.js";
import type * as ownerAuth from "../ownerAuth.js";
import type * as ownerMfa from "../ownerMfa.js";
import type * as ownerTestAccess from "../ownerTestAccess.js";
import type * as realtime from "../realtime.js";
import type * as requestBody from "../requestBody.js";
import type * as responses from "../responses.js";
import type * as settlement from "../settlement.js";
import type * as settlementLedger from "../settlementLedger.js";
import type * as settlementPolicy from "../settlementPolicy.js";
import type * as settlementSchema from "../settlementSchema.js";
import type * as speech from "../speech.js";
import type * as voicePolicy from "../voicePolicy.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  accounts: typeof accounts;
  admin: typeof admin;
  adminSchema: typeof adminSchema;
  affiliateAuth: typeof affiliateAuth;
  affiliateHttp: typeof affiliateHttp;
  affiliatePolicy: typeof affiliatePolicy;
  affiliateSchema: typeof affiliateSchema;
  affiliateState: typeof affiliateState;
  billingHttp: typeof billingHttp;
  billingPolicy: typeof billingPolicy;
  billingSchema: typeof billingSchema;
  billingState: typeof billingState;
  billingStripe: typeof billingStripe;
  clerkEmail: typeof clerkEmail;
  clones: typeof clones;
  credentials: typeof credentials;
  crons: typeof crons;
  desktop: typeof desktop;
  desktopSchema: typeof desktopSchema;
  fish: typeof fish;
  http: typeof http;
  ownerAuth: typeof ownerAuth;
  ownerMfa: typeof ownerMfa;
  ownerTestAccess: typeof ownerTestAccess;
  realtime: typeof realtime;
  requestBody: typeof requestBody;
  responses: typeof responses;
  settlement: typeof settlement;
  settlementLedger: typeof settlementLedger;
  settlementPolicy: typeof settlementPolicy;
  settlementSchema: typeof settlementSchema;
  speech: typeof speech;
  voicePolicy: typeof voicePolicy;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
