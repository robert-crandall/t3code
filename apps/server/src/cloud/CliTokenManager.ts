// oxlint-disable effecttsgo/node-builtin-import -- The CLI loopback OAuth callback and cross-process refresh lock use Node HTTP/path boundaries.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Terminal from "effect/Terminal";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { cloudCliOAuthConfig, type CloudCliOAuthConfig } from "./publicConfig.ts";
import { renderLoopbackAuthorizationCompleteHtml } from "./cliAuthHtml.ts";
import { acquireServiceSelectionLock } from "./serviceSelectionLock.ts";

const CLOUD_CLI_OAUTH_TOKEN_SECRET = "cloud-cli-oauth-token";
const CLOUD_CLI_OAUTH_CALLBACK_TIMEOUT = Duration.minutes(10);
const CLOUD_CLI_OAUTH_REFRESH_EARLY_MS = Duration.toMillis(Duration.minutes(5));
const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
// RFC 8628 defaults, used only when the relay omits the field.
const DEVICE_AUTHORIZATION_DEFAULT_INTERVAL = Duration.seconds(5);
// RFC 8628 §3.5: a slow_down response means "add 5 seconds to the interval".
const DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT = Duration.seconds(5);
// A stalled OAuth request holds the semaphore and blocks all credential calls.
const OAUTH_REQUEST_TIMEOUT = Duration.seconds(10);
const OAUTH_REVOCATION_TIMEOUT = Duration.seconds(5);
const boldTerminalText = (value: string): string => `\u001b[1m${value}\u001b[22m`;

function buildRelayAuthorizeUrl(input: {
  readonly metadata: Pick<
    CloudCliOAuthConfig,
    "authorizeEndpoint" | "clientId" | "redirectUri" | "scopes"
  >;
  readonly state: string;
  readonly challenge: string;
}): string {
  const url = new URL(input.metadata.authorizeEndpoint);
  url.searchParams.set("client_id", input.metadata.clientId);
  url.searchParams.set("redirect_uri", input.metadata.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.metadata.scopes.join(" "));
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function formatLoopbackAuthorizationPrompt(authorizationUrl: string): string {
  return [
    "Open this URL to authorize T3 Connect:",
    `  ${authorizationUrl}`,
    "",
    `Press ${boldTerminalText("Enter")} to open it in your browser.`,
    `No browser on this device? Press ${boldTerminalText("H")} to switch to headless mode.`,
  ].join("\n");
}

export type LoopbackAuthorizationResult =
  | { readonly _tag: "AuthorizationCode"; readonly code: string }
  | { readonly _tag: "HeadlessRequested" };

const readLoopbackAuthorizationAction = Effect.fn(
  "cloud.cli_token.read_loopback_authorization_action",
)(function* (input: Queue.Dequeue<Terminal.UserInput, Cause.Done>) {
  while (true) {
    // oxlint-disable-next-line t3code/require-error-cause -- Queue's Done only says the input closed; the library QuitError takes no cause
    const event = yield* Queue.take(input).pipe(Effect.mapError(() => new Terminal.QuitError({})));
    const keyName = event.key.name.toLowerCase();
    if (!event.key.ctrl && !event.key.meta && keyName === "h") {
      return "headless" as const;
    }
    if (keyName === "enter" || keyName === "return") {
      return "open-browser" as const;
    }
  }
});

const waitForLoopbackAuthorization = Effect.fn("cloud.cli_token.wait_for_loopback_authorization")(
  function* <E, R>(input: {
    readonly authorizationUrl: string;
    readonly callback: Effect.Effect<string, E, R>;
    readonly terminal: Terminal.Terminal;
    readonly launchBrowser: (
      url: string,
    ) => Effect.Effect<void, ExternalLauncher.ExternalLauncherError>;
  }) {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const terminalInput = yield* input.terminal.readInput;
        while (true) {
          const result = yield* Effect.raceFirst(
            input.callback.pipe(
              Effect.map((code): LoopbackAuthorizationResult => ({
                _tag: "AuthorizationCode",
                code,
              })),
            ),
            readLoopbackAuthorizationAction(terminalInput),
          );
          if (typeof result !== "string") {
            return result;
          }
          if (result === "headless") {
            return { _tag: "HeadlessRequested" } as const;
          }
          yield* input
            .launchBrowser(input.authorizationUrl)
            .pipe(
              Effect.catch(() =>
                Console.warn(
                  `Could not open a browser on this device. Open the URL above manually, or press ${boldTerminalText("H")} to switch to headless mode.`,
                ),
              ),
            );
        }
      }),
    );
  },
);

const PersistedToken = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  identity: Schema.optional(Schema.String),
  issuer: Schema.optional(Schema.String),
});
export type PersistedToken = typeof PersistedToken.Type;

function relayIssuerFromEndpoint(endpoint: string): string {
  return new URL(endpoint).origin;
}

const PersistedTokenJson = Schema.fromJsonString(PersistedToken);
const decodePersistedToken = Schema.decodeUnknownEffect(PersistedTokenJson);
const encodePersistedToken = Schema.encodeEffect(PersistedTokenJson);

const OAuthTokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optional(Schema.String),
  id_token: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  token_type: Schema.String,
});

const OAuthErrorResponse = Schema.Struct({
  error: Schema.String,
  error_description: Schema.optional(Schema.String),
});
const OAuthRefreshErrorCode = Schema.Literals([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_request",
  "invalid_scope",
  "access_denied",
]);
const decodeOAuthRefreshErrorResponse = Schema.decodeUnknownOption(
  Schema.Struct({ error: OAuthRefreshErrorCode }),
);

const isPermanentRefreshStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

const DeviceAuthorizationResponse = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optional(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optional(Schema.Number),
});

const OidcIdentityClaimsJson = Schema.fromJsonString(
  Schema.Struct({
    email: Schema.optional(Schema.String),
    preferred_username: Schema.optional(Schema.String),
    sub: Schema.optional(Schema.String),
  }),
);
const decodeOidcIdentityClaimsJson = Schema.decodeUnknownOption(OidcIdentityClaimsJson);

function idTokenIdentity(idToken: string | undefined): string | null {
  if (!idToken) return null;
  const payload = idToken.split(".")[1];
  if (!payload) return null;
  const decoded = Base64Url.decodeString(payload);
  if (decoded._tag !== "Success") return null;
  const claims = decodeOidcIdentityClaimsJson(decoded.success);
  if (Option.isNone(claims)) return null;
  for (const value of [claims.value.email, claims.value.preferred_username, claims.value.sub]) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

export class CloudCliCredentialRemovalError extends Schema.TaggedError<CloudCliCredentialRemovalError>()(
  "CloudCliCredentialRemovalError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not remove the stored T3 Connect CLI credential.";
  }
}

export class CloudCliCredentialRefreshError extends Schema.TaggedError<CloudCliCredentialRefreshError>()(
  "CloudCliCredentialRefreshError",
  {
    cause: Schema.Defect(),
    status: Schema.optional(Schema.Number),
    oauthErrorCode: Schema.optional(OAuthRefreshErrorCode),
  },
) {
  get requiresLogin(): boolean {
    return this.status !== undefined && isPermanentRefreshStatus(this.status);
  }

  override get message(): string {
    return this.requiresLogin
      ? `Could not refresh the T3 Connect CLI credential${
          this.oauthErrorCode === undefined ? "" : ` (OAuth error: ${this.oauthErrorCode})`
        }. Run \`t3 connect login\` to authorize again.`
      : "Could not refresh the T3 Connect CLI credential.";
  }
}

export const isCloudCliCredentialRefreshError = Schema.is(CloudCliCredentialRefreshError);

export class CloudCliCredentialReadError extends Schema.TaggedError<CloudCliCredentialReadError>()(
  "CloudCliCredentialReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the stored T3 Connect CLI credential.";
  }
}

export class CloudCliAuthorizationError extends Schema.TaggedError<CloudCliAuthorizationError>()(
  "CloudCliAuthorizationError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not authorize the T3 Connect CLI.";
  }
}

export class CloudCliAuthorizationTimeoutError extends Schema.TaggedError<CloudCliAuthorizationTimeoutError>()(
  "CloudCliAuthorizationTimeoutError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Timed out waiting for T3 Connect authorization.";
  }
}

export class CloudCliAuthorizationDeniedError extends Schema.TaggedError<CloudCliAuthorizationDeniedError>()(
  "CloudCliAuthorizationDeniedError",
  {},
) {
  override get message(): string {
    return "T3 Connect authorization was denied in the browser.";
  }
}

export const CloudCliTokenManagerError = Schema.Union([
  CloudCliCredentialRemovalError,
  CloudCliCredentialRefreshError,
  CloudCliCredentialReadError,
  CloudCliAuthorizationError,
  CloudCliAuthorizationTimeoutError,
  CloudCliAuthorizationDeniedError,
]);
export type CloudCliTokenManagerError = typeof CloudCliTokenManagerError.Type;
export const isCloudCliTokenManagerError = Schema.is(CloudCliTokenManagerError);

export class CloudCliTokenManager extends Context.Service<
  CloudCliTokenManager,
  {
    readonly get: Effect.Effect<
      | { readonly _tag: "Authorized"; readonly token: PersistedToken }
      | { readonly _tag: "HeadlessRequested" },
      CloudCliTokenManagerError | Terminal.QuitError
    >;
    readonly getExisting: Effect.Effect<Option.Option<PersistedToken>, CloudCliTokenManagerError>;
    readonly hasCredential: Effect.Effect<boolean, CloudCliTokenManagerError>;
    readonly store: (token: PersistedToken) => Effect.Effect<void, CloudCliTokenManagerError>;
    readonly clear: Effect.Effect<void, CloudCliTokenManagerError>;
  }
>()("t3/cloud/CliTokenManager/CloudCliTokenManager") {}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function bytesToString(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

const readTokenResponse = Effect.fn("cloud.cli_token.read_token_response")(function* (
  response: HttpClientResponse.HttpClientResponse,
  params: Record<string, string>,
  issuer: string,
) {
  const body = yield* HttpClientResponse.schemaBodyJson(OAuthTokenResponse)(response);
  const now = yield* Clock.currentTimeMillis;
  const identity = idTokenIdentity(body.id_token);
  return {
    token: {
      accessToken: body.access_token,
      refreshToken: body.refresh_token ?? params.refresh_token ?? "",
      expiresAtEpochMs: now + body.expires_in * 1_000,
      ...(identity === null ? {} : { identity }),
      issuer,
    } satisfies PersistedToken,
    identity,
  };
});

const exchangeToken = Effect.fn("cloud.cli_token.exchange")(function* (
  metadata: Pick<CloudCliOAuthConfig, "tokenEndpoint">,
  params: Record<string, string>,
) {
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const startedAt = yield* Clock.monotonicTimeNanos;
  const issuer = relayIssuerFromEndpoint(metadata.tokenEndpoint);
  return yield* HttpClientRequest.post(metadata.tokenEndpoint).pipe(
    HttpClientRequest.bodyUrlParams(params),
    httpClient.execute,
    Effect.flatMap((response) => readTokenResponse(response, params, issuer)),
    Effect.timeout(OAUTH_REQUEST_TIMEOUT),
    Effect.catchTags({
      // The enclosing operation owns the span for this inline handler.
      HttpClientError: Effect.fnUntraced(function* (cause) {
        const reason = cause.reason;
        if (
          params.grant_type !== "refresh_token" ||
          reason._tag !== "StatusCodeError" ||
          !isPermanentRefreshStatus(reason.response.status)
        ) {
          return yield* cause;
        }
        // Reading a rejection body shares the exchange budget without losing
        // the known status when the body stalls or cannot be decoded.
        const elapsed = Duration.toMillis(
          Duration.nanos((yield* Clock.monotonicTimeNanos) - startedAt),
        );
        const body = yield* reason.response.json.pipe(
          Effect.timeout(Math.max(0, Duration.toMillis(OAUTH_REQUEST_TIMEOUT) - elapsed)),
          Effect.mapError(
            (cause) =>
              new CloudCliCredentialRefreshError({
                status: reason.response.status,
                cause: new HttpClientError.HttpClientError({
                  reason: new HttpClientError.StatusCodeError({
                    request: reason.request,
                    response: reason.response,
                    cause,
                  }),
                }),
              }),
          ),
        );
        const diagnostic = decodeOAuthRefreshErrorResponse(body);
        return yield* new CloudCliCredentialRefreshError({
          cause,
          status: reason.response.status,
          ...(Option.isSome(diagnostic) ? { oauthErrorCode: diagnostic.value.error } : {}),
        });
      }),
    }),
  );
});

const makePkceRequest = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const verifier = Base64Url.encode(yield* random.randomBytes(32));
  const challenge = Base64Url.encode(
    yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
  );
  const state = Base64Url.encode(yield* random.randomBytes(16));
  return { verifier, challenge, state };
});

export interface DeviceAuthorizationPrompt {
  readonly verificationUri: string;
  readonly verificationUriComplete: string | undefined;
  readonly userCode: string;
  readonly expiresIn: Duration.Duration;
}

const isTransportError = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError";

const pollDeviceToken = Effect.fn("cloud.cli_token.poll_device_token")(function* (
  metadata: Pick<CloudCliOAuthConfig, "tokenEndpoint" | "clientId">,
  deviceCode: string,
  initialInterval: Duration.Duration,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const params = {
    grant_type: DEVICE_CODE_GRANT_TYPE,
    device_code: deviceCode,
    client_id: metadata.clientId,
  };
  let interval = initialInterval;
  while (true) {
    yield* Effect.sleep(interval);
    const response = yield* HttpClientRequest.post(metadata.tokenEndpoint).pipe(
      HttpClientRequest.bodyUrlParams(params),
      httpClient.execute,
      Effect.timeoutOption(OAUTH_REQUEST_TIMEOUT),
      Effect.catchIf(isTransportError, () => Effect.succeedNone),
    );
    // Retry transport errors, timeouts and 5xx while the device code is valid, backing off per RFC 8628 §3.5. Drain bodies to reuse connections.
    if (Option.isNone(response) || response.value.status >= 500) {
      if (Option.isSome(response)) yield* Effect.ignore(response.value.text);
      interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
      continue;
    }
    if (response.value.status >= 200 && response.value.status < 300) {
      return yield* readTokenResponse(
        response.value,
        params,
        relayIssuerFromEndpoint(metadata.tokenEndpoint),
      );
    }
    const failure = yield* HttpClientResponse.schemaBodyJson(OAuthErrorResponse)(response.value);
    switch (failure.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        interval = Duration.sum(interval, DEVICE_AUTHORIZATION_SLOW_DOWN_INCREMENT);
        continue;
      case "expired_token":
        return yield* new CloudCliAuthorizationTimeoutError({ cause: failure });
      case "access_denied":
        return yield* new CloudCliAuthorizationDeniedError();
      default:
        return yield* new CloudCliAuthorizationError({
          cause: failure.error_description ?? failure.error,
        });
    }
  }
});

export const deviceAuthorizationLogin = Effect.fn("cloud.cli_token.device_authorization_login")(
  function* <E, R>(showPrompt: (prompt: DeviceAuthorizationPrompt) => Effect.Effect<void, E, R>) {
    const metadata = yield* cloudCliOAuthConfig;
    const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const authorization = yield* HttpClientRequest.post(metadata.deviceAuthorizationEndpoint).pipe(
      HttpClientRequest.bodyUrlParams({
        client_id: metadata.clientId,
        scope: metadata.scopes.join(" "),
      }),
      httpClient.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(DeviceAuthorizationResponse)),
      Effect.timeout(OAUTH_REQUEST_TIMEOUT),
    );
    const expiresIn = Duration.seconds(authorization.expires_in);
    const interval =
      authorization.interval === undefined
        ? DEVICE_AUTHORIZATION_DEFAULT_INTERVAL
        : Duration.seconds(authorization.interval);
    yield* showPrompt({
      verificationUri: authorization.verification_uri,
      verificationUriComplete: authorization.verification_uri_complete,
      userCode: authorization.user_code,
      expiresIn,
    });
    return yield* pollDeviceToken(metadata, authorization.device_code, interval).pipe(
      Effect.timeout(expiresIn),
      Effect.catchTags({
        TimeoutError: (cause) => Effect.fail(new CloudCliAuthorizationTimeoutError({ cause })),
      }),
    );
  },
);

/** @public */
export const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const services = Context.make(SecureRandom.SecureRandom, random).pipe(
    Context.add(Digest.Digest, digest),
    Context.add(HttpClient.HttpClient, httpClient),
  );
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const terminal = yield* Terminal.Terminal;
  const externalLauncher = yield* ExternalLauncher.ExternalLauncher;
  const semaphore = yield* Semaphore.make(1);
  const persist = Effect.fn("cloud.cli_token.persist")(function* (token: PersistedToken) {
    const issuer =
      token.issuer ?? relayIssuerFromEndpoint((yield* cloudCliOAuthConfig).tokenEndpoint);
    const stamped: PersistedToken = { ...token, issuer };
    const encoded = yield* encodePersistedToken(stamped);
    yield* secrets.set(CLOUD_CLI_OAUTH_TOKEN_SECRET, stringToBytes(encoded));
    return stamped;
  });

  const read = Effect.fn("cloud.cli_token.read")(function* () {
    const encoded = yield* secrets.get(CLOUD_CLI_OAUTH_TOKEN_SECRET);
    if (Option.isNone(encoded)) return Option.none<PersistedToken>();
    const decoded = yield* decodePersistedToken(bytesToString(encoded.value));
    const metadata = yield* cloudCliOAuthConfig.pipe(Effect.option);
    if (Option.isNone(metadata)) return Option.none<PersistedToken>();
    const expectedIssuer = relayIssuerFromEndpoint(metadata.value.tokenEndpoint);
    if (decoded.issuer !== expectedIssuer) {
      return Option.none<PersistedToken>();
    }
    return Option.some(decoded);
  });

  const revokeStoredRefreshToken = Effect.fn("cloud.cli_token.revoke_stored")(function* () {
    const stored = yield* read().pipe(Effect.catchCause(() => Effect.succeedNone));
    if (Option.isNone(stored) || !stored.value.refreshToken) return;
    const metadata = yield* cloudCliOAuthConfig.pipe(Effect.option);
    if (Option.isNone(metadata)) return;
    yield* HttpClientRequest.post(metadata.value.revocationEndpoint).pipe(
      HttpClientRequest.bodyUrlParams({
        token: stored.value.refreshToken,
        token_type_hint: "refresh_token",
        client_id: metadata.value.clientId,
      }),
      httpClient.execute,
      Effect.flatMap((response) => Effect.ignore(response.text)),
      Effect.timeout(OAUTH_REVOCATION_TIMEOUT),
      Effect.ignoreCause,
    );
  });

  const withCrossProcessTokenLock = <A, E, E2, R>(
    mapLockError: (cause: unknown) => E2,
    run: (lockedCrossProcess: boolean) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | E2, R> => {
    const secretsDirectory = secrets.directory;
    if (typeof secretsDirectory !== "string" || secretsDirectory.length === 0) {
      return run(false);
    }
    const lockTarget = NodePath.join(secretsDirectory, CLOUD_CLI_OAUTH_TOKEN_SECRET);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let acquiredRelease: (() => void) | undefined;
        let interrupted = false;
        const release = yield* restore(
          Effect.tryPromise({
            try: (signal) =>
              acquireServiceSelectionLock(lockTarget, { signal }).then((unlock) => {
                if (signal.aborted || interrupted) {
                  unlock();
                  throw new DOMException("The operation was aborted.", "AbortError");
                }
                acquiredRelease = unlock;
                return unlock;
              }),
            catch: mapLockError,
          }),
        ).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
              const unlock = acquiredRelease;
              acquiredRelease = undefined;
              unlock?.();
            }).pipe(Effect.ignoreCause),
          ),
        );
        return yield* restore(run(true)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              acquiredRelease = undefined;
              release();
            }).pipe(Effect.ignoreCause),
          ),
        );
      }),
    );
  };

  const clear = semaphore.withPermits(1)(
    withCrossProcessTokenLock(
      (cause) => new CloudCliCredentialRemovalError({ cause }),
      () =>
        revokeStoredRefreshToken().pipe(
          Effect.flatMap(() => secrets.remove(CLOUD_CLI_OAUTH_TOKEN_SECRET)),
          Effect.mapError((cause) => new CloudCliCredentialRemovalError({ cause })),
        ),
    ).pipe(Effect.provide(services)),
  );

  const withCrossProcessRefreshLock = <A, E, R>(
    run: (lockedCrossProcess: boolean) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | CloudCliCredentialRefreshError, R> =>
    withCrossProcessTokenLock((cause) => new CloudCliCredentialRefreshError({ cause }), run);

  const refresh = Effect.fn("cloud.cli_token.refresh")(function* (token: PersistedToken) {
    const metadata = yield* cloudCliOAuthConfig;
    const { token: refreshed } = yield* exchangeToken(metadata, {
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: metadata.clientId,
    });
    return refreshed.identity === undefined && token.identity !== undefined
      ? { ...refreshed, identity: token.identity }
      : refreshed;
  });

  const login = Effect.fn("cloud.cli_token.login")(function* () {
    const metadata = yield* cloudCliOAuthConfig;
    const { verifier, challenge, state } = yield* makePkceRequest;
    const callback = yield* Deferred.make<
      string,
      CloudCliAuthorizationDeniedError | CloudCliAuthorizationError
    >();
    const layerCallbackRoute = HttpRouter.add(
      "GET",
      "/callback",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.originalUrl, metadata.redirectUri);
        if (url.searchParams.get("state") !== state) {
          return HttpServerResponse.text("Invalid T3 Connect authorization callback.", {
            status: 400,
          });
        }
        const oauthError = url.searchParams.get("error");
        if (oauthError) {
          const description = url.searchParams.get("error_description");
          yield* Deferred.fail(
            callback,
            oauthError === "access_denied"
              ? new CloudCliAuthorizationDeniedError()
              : new CloudCliAuthorizationError({ cause: description ?? oauthError }),
          );
          return HttpServerResponse.text(
            description
              ? `T3 Connect authorization failed: ${description}`
              : `T3 Connect authorization failed (${oauthError}).`,
            { status: 400 },
          );
        }
        const code = url.searchParams.get("code");
        if (!code) {
          return HttpServerResponse.text("Invalid T3 Connect authorization callback.", {
            status: 400,
          });
        }
        yield* Deferred.succeed(callback, code);
        return HttpServerResponse.html(renderLoopbackAuthorizationCompleteHtml());
      }),
    );
    yield* HttpRouter.serve(layerCallbackRoute, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(NodeHttp.createServer, {
          host: "127.0.0.1",
          port: metadata.loopbackPort,
          disablePreemptiveShutdown: true,
        }),
      ),
      Layer.build,
    );
    const authorizationUrl = buildRelayAuthorizeUrl({
      metadata,
      state,
      challenge,
    });
    yield* Console.log(formatLoopbackAuthorizationPrompt(authorizationUrl));
    const authorization = yield* waitForLoopbackAuthorization({
      authorizationUrl,
      callback: Deferred.await(callback).pipe(
        Effect.timeout(CLOUD_CLI_OAUTH_CALLBACK_TIMEOUT),
        Effect.catchTags({
          TimeoutError: (cause) => Effect.fail(new CloudCliAuthorizationTimeoutError({ cause })),
        }),
      ),
      terminal,
      launchBrowser: externalLauncher.launchBrowser,
    });
    if (authorization._tag === "HeadlessRequested") {
      return authorization;
    }
    const { token } = yield* exchangeToken(metadata, {
      grant_type: "authorization_code",
      code: authorization.code,
      redirect_uri: metadata.redirectUri,
      client_id: metadata.clientId,
      code_verifier: verifier,
    });
    return { _tag: "Authorized", token } as const;
  });

  const getExistingNoLock = Effect.fn("cloud.cli_token.get_existing_no_lock")(function* () {
    const token = yield* read();
    if (Option.isNone(token)) return token;
    const now = yield* Clock.currentTimeMillis;
    if (token.value.expiresAtEpochMs - CLOUD_CLI_OAUTH_REFRESH_EARLY_MS > now) {
      return token;
    }
    return yield* withCrossProcessRefreshLock((lockedCrossProcess) =>
      Effect.gen(function* () {
        let current = token.value;
        if (lockedCrossProcess) {
          // Re-read under the cross-process lock: another CLI/daemon process may have
          // already rotated the refresh token, and replaying the old one revokes the session.
          const latest = yield* read();
          if (Option.isNone(latest)) return latest;
          const currentNow = yield* Clock.currentTimeMillis;
          if (latest.value.expiresAtEpochMs - CLOUD_CLI_OAUTH_REFRESH_EARLY_MS > currentNow) {
            return latest;
          }
          current = latest.value;
        }
        return Option.some(
          // The endpoint can rotate the refresh token before shutdown interrupts us.
          // Keep the lock through persistence; the exchange still times out internally.
          yield* refresh(current).pipe(Effect.flatMap(persist), Effect.uninterruptible),
        );
      }),
    );
  });

  const getExisting = semaphore.withPermits(1)(
    getExistingNoLock().pipe(
      Effect.mapError((cause) =>
        isCloudCliCredentialRefreshError(cause)
          ? cause
          : new CloudCliCredentialRefreshError({
              cause,
              ...(HttpClientError.isHttpClientError(cause) &&
              cause.reason._tag === "StatusCodeError"
                ? { status: cause.reason.response.status }
                : {}),
            }),
      ),
      Effect.provide(services),
    ),
  );
  const hasCredential = semaphore.withPermits(1)(
    read().pipe(
      Effect.map(Option.isSome),
      Effect.mapError((cause) => new CloudCliCredentialReadError({ cause })),
    ),
  );
  const get = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const token = yield* getExistingNoLock().pipe(
        Effect.orElseSucceed(() => Option.none<PersistedToken>()),
      );
      if (Option.isSome(token)) {
        return { _tag: "Authorized", token: token.value } as const;
      }
      const authorization = yield* Effect.scoped(login());
      return authorization._tag === "Authorized"
        ? ({ _tag: "Authorized", token: yield* persist(authorization.token) } as const)
        : authorization;
    }).pipe(
      Effect.mapError((cause) =>
        Terminal.isQuitError(cause) || isCloudCliTokenManagerError(cause)
          ? cause
          : new CloudCliAuthorizationError({ cause }),
      ),
      Effect.provide(services),
    ),
  );
  const store = Effect.fn("cloud.cli_token.store")(function* (token: PersistedToken) {
    yield* semaphore.withPermits(1)(
      persist(token).pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new CloudCliAuthorizationError({ cause })),
      ),
    );
  });

  return CloudCliTokenManager.of({ get, getExisting, hasCredential, store, clear });
});

export const layer = Layer.effect(CloudCliTokenManager, make);
