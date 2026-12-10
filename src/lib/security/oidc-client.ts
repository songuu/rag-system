import * as client from 'openid-client';
import type { OidcIdentity } from './principal';

export interface OidcSettings {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly publicUrl: string;
  readonly callbackUrl: string;
  readonly allowHttpLoopback: boolean;
}

export interface OidcFlowValues {
  readonly state: string;
  readonly nonce: string;
  readonly pkceVerifier: string;
}

export type OidcClientErrorCode =
  | 'OIDC_CONFIG_INVALID'
  | 'OIDC_FLOW_INVALID'
  | 'OIDC_PROVIDER_UNAVAILABLE'
  | 'OIDC_AUTHENTICATION_FAILED';

const ERROR_MESSAGES: Record<OidcClientErrorCode, string> = {
  OIDC_CONFIG_INVALID: 'OIDC settings are missing or invalid.',
  OIDC_FLOW_INVALID: 'OIDC login transaction is invalid.',
  OIDC_PROVIDER_UNAVAILABLE: 'Identity provider configuration is unavailable.',
  OIDC_AUTHENTICATION_FAILED: 'OIDC authentication could not be verified.',
};

export class OidcClientError extends Error {
  readonly code: OidcClientErrorCode;

  constructor(code: OidcClientErrorCode, cause?: unknown) {
    super(ERROR_MESSAGES[code], cause === undefined ? undefined : { cause });
    this.name = 'OidcClientError';
    this.code = code;
  }
}

export interface OidcProvider {
  begin(values: OidcFlowValues): Promise<string>;
  complete(callbackUrl: string, values: OidcFlowValues): Promise<OidcIdentity>;
}

export function readOidcSettings(env: NodeJS.ProcessEnv = process.env): OidcSettings {
  const configuredIssuer = env.RAG_OIDC_ISSUER?.trim() ?? '';
  const issuer = readConfigurationUrl(configuredIssuer, false);
  const publicUrl = readConfigurationUrl(env.RAG_AUTH_PUBLIC_URL, true);
  const clientId = env.RAG_OIDC_CLIENT_ID?.trim();
  const clientSecret = env.RAG_OIDC_CLIENT_SECRET;
  if (!clientId || clientId.length > 512 || !clientSecret?.trim() || clientSecret.length > 4096) {
    throw new OidcClientError('OIDC_CONFIG_INVALID');
  }
  const allowHttpLoopback = env.RAG_OIDC_ALLOW_HTTP_LOOPBACK === 'true';
  if (allowHttpLoopback && (
    env.NODE_ENV === 'production'
    || !isLoopback(issuer.hostname)
    || !isLoopback(publicUrl.hostname)
  )) throw new OidcClientError('OIDC_CONFIG_INVALID');
  if (
    (issuer.protocol !== 'https:' || publicUrl.protocol !== 'https:')
    && !allowHttpLoopback
  ) throw new OidcClientError('OIDC_CONFIG_INVALID');

  const callbackUrl = new URL(publicUrl.href);
  callbackUrl.pathname = publicUrl.pathname.replace(/\/$/, '') + '/api/auth/callback';
  return Object.freeze({
    issuer: configuredIssuer,
    clientId,
    clientSecret,
    publicUrl: publicUrl.href,
    callbackUrl: callbackUrl.href,
    allowHttpLoopback,
  });
}

export function createOidcProvider(settings: OidcSettings): OidcProvider {
  const issuerUrl = new URL(settings.issuer);
  let configuration: Promise<client.Configuration> | undefined;

  const providerFetch: client.CustomFetch = async (url, options) => {
    assertProviderEndpoint(url, issuerUrl, settings.allowHttpLoopback);
    // Discovery must not turn its local HTTP exception into arbitrary network
    // access, and redirects must not forward client authentication elsewhere.
    return fetch(url, {
      ...options,
      body: options.body instanceof Uint8Array ? new Uint8Array(options.body) : options.body,
      redirect: 'error',
      signal: options.signal ?? AbortSignal.timeout(5_000),
    });
  };

  const clientAuthentication: client.ClientAuth = (metadata, clientMetadata, body, headers) => {
    const supported = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
    if (supported.includes('client_secret_basic')) {
      return client.ClientSecretBasic(settings.clientSecret)(metadata, clientMetadata, body, headers);
    }
    if (supported.includes('client_secret_post')) {
      return client.ClientSecretPost(settings.clientSecret)(metadata, clientMetadata, body, headers);
    }
    throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE');
  };

  function getConfiguration(): Promise<client.Configuration> {
    configuration ??= client.discovery(
      issuerUrl,
      settings.clientId,
      settings.clientSecret,
      clientAuthentication,
      {
        timeout: 5,
        [client.customFetch]: providerFetch,
        execute: [
          client.enableNonRepudiationChecks,
          ...(settings.allowHttpLoopback ? [client.allowInsecureRequests] : []),
        ],
      }
    ).then(config => {
      const metadata = config.serverMetadata();
      if (metadata.issuer !== settings.issuer) throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE');
      const authenticationMethods = metadata.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
      if (!authenticationMethods.some(method => method === 'client_secret_basic' || method === 'client_secret_post')) {
        throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE');
      }
      for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
        if (!endpoint) throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE');
        assertProviderEndpoint(endpoint, issuerUrl, settings.allowHttpLoopback);
      }
      return config;
    }).catch(error => {
      // A transient failed discovery must not poison every subsequent login.
      configuration = undefined;
      throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE', error);
    });
    return configuration;
  }

  return {
    async begin(values) {
      assertFlowValues(values);
      const config = await getConfiguration();
      return client.buildAuthorizationUrl(config, {
        response_type: 'code',
        redirect_uri: settings.callbackUrl,
        scope: 'openid',
        state: values.state,
        nonce: values.nonce,
        code_challenge_method: 'S256',
        code_challenge: await client.calculatePKCECodeChallenge(values.pkceVerifier),
      }).href;
    },
    async complete(callbackUrl, values) {
      assertFlowValues(values);
      const callback = validateCallback(callbackUrl, settings.callbackUrl, values.state);
      const config = await getConfiguration();
      try {
        const tokens = await client.authorizationCodeGrant(config, callback, {
          expectedState: values.state,
          expectedNonce: values.nonce,
          pkceCodeVerifier: values.pkceVerifier,
          idTokenExpected: true,
        });
        const claims = tokens.claims();
        if (
          !claims
          || typeof claims.sub !== 'string'
          || !claims.sub.trim()
          || claims.sub.length > 255
          || /[\u0000-\u001f\u007f]/.test(claims.sub)
        ) throw new OidcClientError('OIDC_AUTHENTICATION_FAILED');
        const displayName = typeof claims.name === 'string' ? claims.name.trim().slice(0, 256) : undefined;
        // Provider tokens remain local to verification; the app issues its own
        // opaque, revocable session and keys access by exact issuer + subject.
        return {
          issuer: claims.iss,
          subject: claims.sub,
          ...(displayName ? { displayName } : {}),
        };
      } catch (error) {
        throw new OidcClientError('OIDC_AUTHENTICATION_FAILED', error);
      }
    },
  };
}

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function readConfigurationUrl(value: string | undefined, appBase: boolean): URL {
  const text = value?.trim();
  if (!text || /[\s\\?#]/.test(text)) throw new OidcClientError('OIDC_CONFIG_INVALID');
  let url: URL;
  try {
    url = new URL(text);
  } catch (error) {
    throw new OidcClientError('OIDC_CONFIG_INVALID', error);
  }
  if (
    !['https:', 'http:'].includes(url.protocol)
    || url.username || url.password || url.search || url.hash
    || url.pathname.includes('/.well-known/')
  ) throw new OidcClientError('OIDC_CONFIG_INVALID');
  if (appBase) {
    const rawPath = /^https?:\/\/[^/?#]+([^?#]*)/i.exec(text)?.[1] ?? '';
    if (
      rawPath.includes('%')
      || rawPath.includes('//')
      || rawPath.split('/').some(segment => segment === '.' || segment === '..')
    ) throw new OidcClientError('OIDC_CONFIG_INVALID');
  }
  if (url.protocol === 'http:') {
    const rawHostname = /^http:\/\/(\[[^\]]+\]|[^:/?#]+)(?::[0-9]+)?(?:\/|$)/i.exec(text)?.[1].toLowerCase();
    if (!rawHostname || !isLoopback(rawHostname)) throw new OidcClientError('OIDC_CONFIG_INVALID');
  }
  return url;
}

function assertProviderEndpoint(value: string, issuer: URL, allowHttpLoopback: boolean): void {
  const url = new URL(value);
  if (
    url.username || url.password || url.hash
    || (!allowHttpLoopback && url.protocol !== 'https:')
    || (allowHttpLoopback && (!isLoopback(url.hostname) || url.origin !== issuer.origin))
  ) throw new OidcClientError('OIDC_PROVIDER_UNAVAILABLE');
}

function assertFlowValues(values: OidcFlowValues): void {
  if (
    !values
    || typeof values.state !== 'string'
    || typeof values.nonce !== 'string'
    || typeof values.pkceVerifier !== 'string'
    || !/^[A-Za-z0-9_-]{32,128}$/.test(values.state)
    || !/^[A-Za-z0-9_-]{32,128}$/.test(values.nonce)
    || !/^[A-Za-z0-9._~-]{43,128}$/.test(values.pkceVerifier)
  ) throw new OidcClientError('OIDC_FLOW_INVALID');
}

function validateCallback(value: string, expected: string, state: string): URL {
  let callback: URL;
  try {
    callback = new URL(value);
  } catch (error) {
    throw new OidcClientError('OIDC_FLOW_INVALID', error);
  }
  const fixed = new URL(expected);
  if (
    callback.origin !== fixed.origin
    || callback.pathname !== fixed.pathname
    || callback.username || callback.password || callback.hash
    || callback.searchParams.getAll('state').length !== 1
    || callback.searchParams.get('state') !== state
    || callback.searchParams.getAll('code').length !== 1
    || !callback.searchParams.get('code')
  ) throw new OidcClientError('OIDC_FLOW_INVALID');
  return callback;
}
