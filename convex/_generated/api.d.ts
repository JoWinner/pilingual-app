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
import type * as billingHttp from "../billingHttp.js";
import type * as billingPolicy from "../billingPolicy.js";
import type * as billingSchema from "../billingSchema.js";
import type * as billingState from "../billingState.js";
import type * as billingStripe from "../billingStripe.js";
import type * as clones from "../clones.js";
import type * as credentials from "../credentials.js";
import type * as fish from "../fish.js";
import type * as http from "../http.js";
import type * as responses from "../responses.js";
import type * as speech from "../speech.js";
import type * as voicePolicy from "../voicePolicy.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  accounts: typeof accounts;
  billingHttp: typeof billingHttp;
  billingPolicy: typeof billingPolicy;
  billingSchema: typeof billingSchema;
  billingState: typeof billingState;
  billingStripe: typeof billingStripe;
  clones: typeof clones;
  credentials: typeof credentials;
  fish: typeof fish;
  http: typeof http;
  responses: typeof responses;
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
