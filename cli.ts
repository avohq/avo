#!/usr/bin/env node
import ora from 'ora';
import chalk from 'chalk';
import { Minimatch } from 'minimatch';
import dateFns from 'date-fns';
import fs from 'fs';
import http from 'http';
import inquirer from 'inquirer';
import jwt from 'jsonwebtoken';
import { loadJsonFile } from 'load-json-file';
import logSymbols from 'log-symbols';
import open from 'open';
import path from 'path';
import pify from 'pify';
import portfinder from 'portfinder';
import querystring from 'querystring';
import got from 'got'; // eslint-disable-line import/no-unresolved
import semver from 'semver';
import updateNotifier from 'update-notifier';
import url from 'url';
import util from 'util';
import { v4 as uuidv4 } from 'uuid';
import walk from 'ignore-walk';
import writeFile from 'write';
import { writeJsonFile } from 'write-json-file';
import Configstore from 'configstore';
import { AvoInspector, AvoInspectorEnv } from 'node-avo-inspector';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { HttpProxyAgent, HttpsProxyAgent } from 'hpagent';
import httpShutdown from 'http-shutdown';
import fuzzypath from 'inquirer-fuzzy-path';

import * as report from './reporter.js';
import Avo from './Avo.js';

declare global {
  namespace NodeJS {
    interface ImportMeta {
      url: string;
    }
  }
}

const pkg = JSON.parse(
  fs.readFileSync(new URL('package.json', import.meta.url), 'utf-8'),
);

/// //////////////////////////////////////////////////////////////////////
// LOGGING
const { cyan, gray, red, bold, underline } = chalk;

function cmd(command) {
  return `${gray('`')}${cyan(command)}${gray('`')}`;
}

function link(text) {
  return underline(text);
}

function file(text) {
  return underline(text);
}

function email(text) {
  return underline(text);
}

// to cancel spinners globally
let _cancel = null;

let cancelWait = () => {
  if (_cancel !== null) {
    _cancel();
    _cancel = null;
  }
};

function wait(message, timeOut = 300) {
  cancelWait();
  let running = false;
  let spinner;
  let stopped = false;

  setTimeout(() => {
    if (stopped) return;

    spinner = ora(gray(message));
    spinner.color = 'gray';
    spinner.start();

    running = true;
  }, timeOut);

  const cancel = () => {
    stopped = true;
    if (running) {
      spinner.stop();
      running = false;
    }
    process.removeListener('nowExit', cancel);
  };

  process.on('nowExit', cancel);
  cancelWait = cancel;
}

// register inquirer-file-path
inquirer.registerPrompt('fuzzypath', fuzzypath);

updateNotifier({ pkg }).notify();

const conf = new Configstore(pkg.name);

if (!conf.has('avo_install_id')) {
  conf.set('avo_install_id', uuidv4());
}

const FIFTEEN_MINUTES_IN_MS = 15 * 60 * 1000;

const nonce = (1 + Math.random() * (2 << 29)).toString();

function isString(str) {
  if (str != null && typeof str.valueOf() === 'string') {
    return true;
  }
  return false;
}

const sum = (base, value) => base + value;

portfinder.basePort = 9005;
const _getPort = portfinder.getPortPromise;

type ErrorOptions = {
  status?: number;
  exit?: number;
  original?: Error;
  context?: Object;
};

function AvoError(message, options: ErrorOptions = {}) {
  this.name = 'AvoError';
  this.message = message;
  this.status = options.status ?? 500;
  this.exit = options.exit ?? 1;
  this.stack = new Error().stack;
  this.original = options.original;
  this.context = options.context;
}
AvoError.prototype = Object.create(Error.prototype);

const INVALID_CREDENTIAL_ERROR = new AvoError(
  `Authentication Error: Your credentials are no longer valid. Please run ${cmd(
    'avo logout; avo login',
  )}`,
  { exit: 1 },
);

type ApiTokenResult = {
  idToken?: string;
  refreshToken?: string;
  expiresIn: number;
};

// in-memory cache, so we have it for successive calls
type LastAccessToken = {
  expiresAt?: number;
  refreshToken?: string;
  idToken?: string;
};

let lastAccessToken: LastAccessToken = {};
let accessToken;
let refreshToken;

/// //////////////////////////////////////////////////////////////////////
// REQUEST HANDLING

function responseToError(response, error) {
  if (!response) {
    return new AvoError(error, {});
  }

  let { body } = response;
  if (typeof body === 'string' && response.statusCode === 404) {
    body = {
      error: {
        message: 'Not Found',
      },
    };
  }

  if (response.statusCode < 400) {
    return null;
  }

  if (typeof body !== 'object') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = {};
    }
  }

  if (!body.error) {
    const getMessage = (statusCode) => {
      switch (statusCode) {
        case 401:
          return 'Unauthorized';
        case 403:
          return 'Forbidden. Do you have the required permissions? Some commands require editor or admin access.';
        case 404:
          return 'Not Found';
        default:
          return 'Unknown Error';
      }
    };
    body.error = {
      message: getMessage(response.statusCode),
    };
  }

  const message = `HTTP Error: ${response.statusCode}, ${
    body.error.message ?? body.error
  }`;

  let exitCode;
  if (response.statusCode >= 500) {
    // 5xx errors are unexpected
    exitCode = 2;
  } else {
    // 4xx errors happen sometimes
    exitCode = 1;
  }

  delete response.request.headers;

  return new AvoError(message, {
    context: {
      body,
      response,
    },
    exit: exitCode,
  });
}

/// //////////////////////////////////////////////////////////////////////
// PROXY

type ProxyEnv = Record<string, string | undefined>;

function _envValue(env: ProxyEnv, name: string): string | undefined {
  return [env[name.toLowerCase()], env[name.toUpperCase()]]
    .map((value) => value?.trim())
    .find((value) => value != null && value !== '');
}

// Whether NO_PROXY exempts this host: `*`, an exact host, or a domain suffix
// (`example.com`, `.example.com` and `*.example.com` all cover sub.example.com).
// An entry with a port only matches that port.
function _bypassesProxy(target: URL, env: ProxyEnv): boolean {
  const noProxy = _envValue(env, 'no_proxy');
  if (noProxy == null) {
    return false;
  }
  const hostname = target.hostname.toLowerCase();
  const defaultPort = target.protocol === 'https:' ? '443' : '80';
  const port = target.port !== '' ? target.port : defaultPort;
  return noProxy
    .split(/[\s,]+/)
    .filter((entry) => entry !== '')
    .some((rawEntry) => {
      if (rawEntry === '*') {
        return true;
      }
      const [entryHost, entryPort] = rawEntry.toLowerCase().split(':');
      if (entryPort != null && entryPort !== port) {
        return false;
      }
      const domain = entryHost.replace(/^\*?\./, '');
      return hostname === domain || hostname.endsWith(`.${domain}`);
    });
}

// The proxy to send a request for targetUrl through, from the usual
// HTTPS_PROXY / HTTP_PROXY / ALL_PROXY / NO_PROXY variables (either case), or
// undefined to connect directly. got doesn't read these by itself, so without
// this the CLI can't reach Avo from networks that only allow traffic through a
// proxy.
// A proxy URL as it's safe to print: without any user name or password.
function _redactProxyUrl(proxy: string): string {
  try {
    const parsed = new URL(proxy);
    if (parsed.username === '' && parsed.password === '') {
      return proxy;
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '(the proxy in HTTPS_PROXY)';
  }
}

export function proxyUrlFor(
  targetUrl: string,
  env: ProxyEnv = process.env,
): string | undefined {
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return undefined;
  }
  const proxy =
    target.protocol === 'https:'
      ? (_envValue(env, 'https_proxy') ?? _envValue(env, 'all_proxy'))
      : (_envValue(env, 'http_proxy') ?? _envValue(env, 'all_proxy'));
  if (proxy == null || _bypassesProxy(target, env)) {
    return undefined;
  }
  return proxy;
}

const _proxyAgents = new Map<
  string,
  { http: HttpProxyAgent; https: HttpsProxyAgent }
>();

function _proxyAgentsFor(targetUrl: string) {
  const proxy = proxyUrlFor(targetUrl);
  if (proxy == null) {
    return undefined;
  }
  if (!_proxyAgents.has(proxy)) {
    _proxyAgents.set(proxy, {
      http: new HttpProxyAgent({ proxy }),
      https: new HttpsProxyAgent({ proxy }),
    });
  }
  return _proxyAgents.get(proxy);
}

function _request(options) {
  const agent = options.url != null ? _proxyAgentsFor(options.url) : undefined;
  return new Promise((resolve, reject) => {
    got(agent != null ? { ...options, agent } : options)
      .then((response) => {
        if (response.statusCode >= 400) {
          return reject(responseToError(response, null));
        }
        return resolve(JSON.parse(response.body));
      })
      .catch((err) => {
        const responseError = responseToError(err.response, err);
        if (responseError != null) {
          reject(responseError);
        } else {
          reject(
            new AvoError(`Server Error. ${err.message}`, {
              original: err,
              exit: 2,
            }),
          );
        }
      });
  });
}

const _appendQueryData = (urlPath, data) => {
  let returnPath = urlPath;
  if (data && Object.keys(data).length > 0) {
    returnPath += returnPath.includes('?') ? '&' : '?';
    returnPath += querystring.stringify(data);
  }
  return returnPath;
};

function _refreshAccessToken(refreshToken) {
  return api // eslint-disable-line
    .request('POST', '/auth/refresh', {
      origin: api.apiOrigin, // eslint-disable-line
      json: {
        token: refreshToken,
      },
    })
    .then(
      (data: ApiTokenResult) => {
        if (!isString(data.idToken)) {
          throw INVALID_CREDENTIAL_ERROR;
        }
        lastAccessToken = {
          expiresAt: Date.now() + data.expiresIn * 1000,
          refreshToken,
          ...data,
        };

        const currentRefreshToken = conf.get('tokens').refreshToken;
        if (refreshToken === currentRefreshToken) {
          conf.set('tokens', lastAccessToken);
        }

        return lastAccessToken;
      },
      () => {
        throw INVALID_CREDENTIAL_ERROR;
      },
    );
}

function _haveValidAccessToken(refreshToken) {
  if (Object.keys(lastAccessToken).length === 0) {
    const tokens = conf.get('tokens');
    if (refreshToken === tokens.refreshToken) {
      lastAccessToken = tokens;
    }
  }

  return (
    lastAccessToken.idToken &&
    lastAccessToken.refreshToken === refreshToken &&
    lastAccessToken.expiresAt &&
    lastAccessToken.expiresAt > Date.now() + FIFTEEN_MINUTES_IN_MS
  );
}

function getAccessToken(refreshToken) {
  if (_haveValidAccessToken(refreshToken)) {
    return Promise.resolve(lastAccessToken);
  }

  return _refreshAccessToken(refreshToken);
}

type ReqOptions = {
  method: string;
  decompress: boolean;
  headers: object; // Should be stricter
  json?: object;
  form?: object; // Is it?
  url?: string;
};

const api = {
  authOrigin: 'https://www.avo.app',

  // Override to run against a local emulator. The reverse proxy in
  // infrastructure/api-reverse-proxy listens on 3333 and forwards /c/v1/* to the
  // functions emulator on 5001, so AVO_API_ORIGIN=http://127.0.0.1:3333 is the
  // whole local setup. Auth still goes to authOrigin above, on purpose: tokens
  // are issued by production and the emulator verifies them.
  apiOrigin: process.env.AVO_API_ORIGIN ?? 'https://api.avo.app',

  setRefreshToken(token) {
    refreshToken = token;
  },
  setAccessToken(token) {
    accessToken = token;
  },
  getAccessToken() {
    return accessToken
      ? Promise.resolve({ idToken: accessToken })
      : getAccessToken(refreshToken);
  },
  addRequestHeaders(reqOptions) {
    // Runtime fetch of Auth singleton to prevent circular module dependencies
    return api.getAccessToken().then((result) => ({
      ...reqOptions,
      headers: {
        ...reqOptions.headers,
        'User-Agent': `AvoCLI/${pkg.version}`,
        'X-Client-Version': `AvoCLI/${pkg.version}`,
        authorization: `Bearer ${result.idToken}`,
      },
    }));
  },
  request(method, resource, options) {
    const validMethods = ['GET', 'PUT', 'POST', 'DELETE', 'PATCH'];

    const reqOptions: ReqOptions = {
      method: validMethods.includes(method) ? method : 'GET',
      decompress: true,
      headers: options.headers ?? {},
    };

    let urlPath = resource;
    if (options.query) {
      urlPath = _appendQueryData(urlPath, options.query);
    }

    if (reqOptions.method === 'GET') {
      urlPath = _appendQueryData(urlPath, options.json);
    } else if (Object.keys(options.json).length > 0) {
      reqOptions.json = options.json;
    } else if (Object.keys(options.form).length > 0) {
      reqOptions.form = options.form;
    }

    reqOptions.url = options.origin + urlPath;

    let requestFunction = () => _request(reqOptions);

    if (options.auth === true) {
      requestFunction = () =>
        api
          .addRequestHeaders(reqOptions)
          .then((reqOptionsWithToken) => _request(reqOptionsWithToken));
    }

    return requestFunction().catch((err) => {
      if (
        options.retryCodes &&
        options.retryCodes.includes(err.context.response.statusCode)
      ) {
        return new Promise((resolve) => {
          setTimeout(resolve, 1000);
        }).then(requestFunction);
      }
      return Promise.reject(err);
    });
  },
};

const customAnalyticsDestination = {
  make: function make(production) {
    this.production = production;
  },

  logEvent: (userId, eventName, eventProperties) => {
    api
      .request('POST', '/c/v1/track', {
        origin: api.apiOrigin,
        json: {
          userId,
          eventName,
          eventProperties,
        },
      })
      .catch(() => {
        // don't crash on tracking errors
      });

    return undefined;
  },

  setUserProperties: () => undefined, // noop
};

// Set AVO_INSPECTOR_ENV=dev (or staging) to validate the CLI's own events
// against the tracking plan and send their property values, encrypted with the
// public key below, so value issues show up in the Inspector debugger. Prod,
// the default, skips both and sends schemas only. Any case works; anything else
// falls back to prod with a warning, so a typo doesn't silently turn this off.
type InspectorEnv = (typeof AvoInspectorEnv)[keyof typeof AvoInspectorEnv];

export function resolveInspectorEnv(value: string | undefined): {
  env: InspectorEnv;
  warning?: string;
} {
  const name = (value ?? '').trim().toLowerCase();
  const env = Object.values(AvoInspectorEnv).find((known) => known === name);
  if (env !== undefined) {
    return { env };
  }
  if (name === '') {
    return { env: AvoInspectorEnv.Prod };
  }
  return {
    env: AvoInspectorEnv.Prod,
    warning: `Unknown AVO_INSPECTOR_ENV '${value}' — must be one of ${Object.values(
      AvoInspectorEnv,
    ).join(', ')}; using prod`,
  };
}

const { env: inspectorEnv, warning: inspectorEnvWarning } = resolveInspectorEnv(
  process.env.AVO_INSPECTOR_ENV,
);
if (inspectorEnvWarning) {
  report.warn(inspectorEnvWarning);
}

const inspector = new AvoInspector({
  apiKey: '3UWtteG9HenZ825cYoYr',
  env: inspectorEnv,
  version: pkg.version,
  appName: 'Avo CLI',
  publicEncryptionKey:
    '02d964a2908b74edea5045d653cf409c300a402778010e85e17861a3716e92d6c1',
});
// Dev turns the SDK's logs on, which would land in the middle of the CLI's own
// output, raw property values included. --verbose turns them back on (see the
// middleware on the yargs setup).
inspector.enableLogging(false);

// setup Avo analytics
Avo.initAvo(
  { env: Avo.AvoEnv.Prod, inspector },
  { client: Avo.Client.CLI, version: pkg.version },
  {},
  customAnalyticsDestination,
);

// The SDK sends what's left of its batch on 'beforeExit', which process.exit()
// skips, so exits that can follow an event flush first. flush() never rejects;
// the timeout caps how long a slow network holds the exit.
function exitAfterInspectorFlush(code: number): Promise<never> {
  return inspector.flush(2000).then(() => process.exit(code));
}

// The process-wide 'unhandledRejection' handler, registered when cli.js runs as
// the avo command.
export function exitOnUnhandledRejection(err: unknown): Promise<never> {
  cancelWait();

  if (!(err instanceof Error) && !(err instanceof AvoError)) {
    report.error(
      new AvoError(`Promise rejected with value: ${util.inspect(err)}`),
    );
  } else {
    // @ts-ignore
    report.error(err.message);
  }
  // @ts-ignore
  // console.error(err.stack);

  return exitAfterInspectorFlush(1);
}

type Branch = {
  name: string;
  id: string;
};
type Schema = {
  id: string;
  name: string;
};
export const LIBRARY_INTERFACE_FILE_FILTER_VALUES = [
  'interface-only',
  'events-only',
  'all',
] as const;

type LibraryInterfaceFileFilter =
  (typeof LIBRARY_INTERFACE_FILE_FILTER_VALUES)[number];

type LibraryInterfaceSettings = {
  fileFilter?: LibraryInterfaceFileFilter;
  // The module this source's event files import the SHARED library interface from
  // — a Kotlin package or a TypeScript module specifier, consumed verbatim
  // server-side. Distinct from interfacePath, which names this source's own
  // classic-split base file.
  sharedModule?: string;
  // Names in the generated library-interface app file (e.g. 'AvoTypes.Platform',
  // 'initAvo') that stay public when the file is otherwise internal. Forwarded
  // raw; codegen resolves the names and warns about unknown ones.
  publicItems?: string[];
  // Supertypes of the generated AvoEvent (Kotlin and Swift library interface), as
  // 'Location.Type' strings: everything before the last '.' is the Kotlin package
  // or Swift module, the last segment is the type; a bare name needs no import.
  // Forwarded raw; codegen resolves them and warns when the setting has no effect.
  avoEventSupertypes?: string[];
};

type Source = {
  id: string;
  name: string;
  path: string;
  actionId: string;
  branchId: string;
  updatedAt: string;
  interfacePath?: string;
  // The 3.6.0 flat forms of libraryInterface.fileFilter / .sharedModule.
  libraryInterfaceFileFilter?: LibraryInterfaceFileFilter;
  libraryInterfaceSharedModule?: string;
  libraryInterface?: LibraryInterfaceSettings;
  analysis?: {
    glob: string;
    module?: string;
  };
  filenameHint?: string;
  canHaveInterfaceFile?: boolean;
};

type AvoJson = {
  avo: {
    version: number;
  };
  schema: Schema;
  branch: Branch;
  force?: boolean;
  forceFeatures?: string;
  libraryInterfaceFileFilter?: LibraryInterfaceFileFilter;
  libraryInterfaceSharedModule?: string;
  // publicItems and avoEventSupertypes shape one source's generated files, so they
  // are per source only.
  libraryInterface?: Omit<
    LibraryInterfaceSettings,
    'publicItems' | 'avoEventSupertypes'
  >;
  sources?: Source[];
};

// The library-interface settings, read from a source or from the top level of
// avo.json. Each level takes them either nested under `libraryInterface` or as
// the flat `libraryInterfaceFileFilter` / `libraryInterfaceSharedModule` keys
// released in 3.6.0, never both (validateAvoJson rejects that). The pull request
// body keeps the flat keys, so the server never sees which form a file used.
type LibraryInterfaceHolder = {
  libraryInterface?: LibraryInterfaceSettings;
  libraryInterfaceFileFilter?: LibraryInterfaceFileFilter;
  libraryInterfaceSharedModule?: string;
};

function libraryInterfaceSettingsOf(
  holder: LibraryInterfaceHolder,
): LibraryInterfaceSettings {
  return {
    fileFilter:
      holder.libraryInterface?.fileFilter ?? holder.libraryInterfaceFileFilter,
    sharedModule:
      holder.libraryInterface?.sharedModule ??
      holder.libraryInterfaceSharedModule,
    publicItems: holder.libraryInterface?.publicItems,
    avoEventSupertypes: holder.libraryInterface?.avoEventSupertypes,
  };
}

export function parseLibraryInterfaceFileFilter(
  value: unknown,
  context = '',
  settingName = 'libraryInterfaceFileFilter',
): LibraryInterfaceFileFilter {
  if (
    LIBRARY_INTERFACE_FILE_FILTER_VALUES.includes(
      value as LibraryInterfaceFileFilter,
    )
  ) {
    return value as LibraryInterfaceFileFilter;
  }
  throw new AvoError(
    `Invalid ${settingName} '${value}'${context} — must be one of ${LIBRARY_INTERFACE_FILE_FILTER_VALUES.join(
      ', ',
    )}`,
  );
}

// Matches the pull endpoint's cap, which rejects longer lists with a generic error.
const LIBRARY_INTERFACE_PUBLIC_ITEMS_MAX = 1000;

export function parseLibraryInterfacePublicItems(
  value: unknown,
  context = '',
): string[] {
  if (!Array.isArray(value)) {
    throw new AvoError(
      `Invalid libraryInterface.publicItems${context} — must be an array of non-empty strings`,
    );
  }
  if (value.length > LIBRARY_INTERFACE_PUBLIC_ITEMS_MAX) {
    throw new AvoError(
      `Invalid libraryInterface.publicItems${context} — lists ${value.length} entries; at most ${LIBRARY_INTERFACE_PUBLIC_ITEMS_MAX} are allowed`,
    );
  }
  // Names are matched exactly, so a padded entry would only come back as an
  // unknown-name warning after the pull; reject it here instead.
  const badIndex = value.findIndex(
    (item) => typeof item !== 'string' || item === '' || item.trim() !== item,
  );
  if (badIndex !== -1) {
    const bad = value[badIndex];
    throw new AvoError(
      `Invalid libraryInterface.publicItems${context} — must be an array of non-empty strings without surrounding whitespace; entry ${badIndex} is ${
        typeof bad === 'string' ? `'${bad}'` : JSON.stringify(bad)
      }`,
    );
  }
  return value;
}

// Matches the server's cap on the decoded list.
const LIBRARY_INTERFACE_AVO_EVENT_SUPERTYPES_MAX = 20;

// A dotted identifier path: `Type`, or `location.Type` where the location is a
// Kotlin package or a Swift module. Language-neutral; codegen applies the
// Swift-only single-segment module rule and skips a bad entry with a warning.
const AVO_EVENT_SUPERTYPE_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export function parseLibraryInterfaceAvoEventSupertypes(
  value: unknown,
  context = '',
): string[] {
  const name = `libraryInterface.avoEventSupertypes${context}`;
  if (!Array.isArray(value)) {
    throw new AvoError(
      `Invalid ${name} — must be an array of dotted identifiers such as 'com.acme.Bridge'`,
    );
  }
  if (value.length > LIBRARY_INTERFACE_AVO_EVENT_SUPERTYPES_MAX) {
    throw new AvoError(
      `Invalid ${name} — lists ${value.length} entries; at most ${LIBRARY_INTERFACE_AVO_EVENT_SUPERTYPES_MAX} are allowed`,
    );
  }
  const badIndex = value.findIndex(
    (item) =>
      typeof item !== 'string' || !AVO_EVENT_SUPERTYPE_PATTERN.test(item),
  );
  if (badIndex !== -1) {
    const bad = value[badIndex];
    throw new AvoError(
      `Invalid ${name} — each entry must be a dotted identifier such as 'com.acme.Bridge' or 'Bridge'; entry ${badIndex} is ${
        typeof bad === 'string' ? `'${bad}'` : JSON.stringify(bad)
      }`,
    );
  }
  // Two entries with one type name would make the generated imports or the
  // inheritance list conflict.
  const seen = new Map<string, number>();
  (value as string[]).forEach((entry, index) => {
    const typeName = entry.slice(entry.lastIndexOf('.') + 1);
    const first = seen.get(typeName);
    if (first !== undefined) {
      throw new AvoError(
        `Invalid ${name} — entries ${first} and ${index} both name the type '${typeName}'`,
      );
    }
    seen.set(typeName, index);
  });
  return value as string[];
}

export function resolveLibraryInterfaceFileFilter({
  flag,
  source,
  json,
}: {
  flag?: LibraryInterfaceFileFilter;
  source: LibraryInterfaceHolder;
  json: LibraryInterfaceHolder;
}): LibraryInterfaceFileFilter {
  return (
    flag ??
    libraryInterfaceSettingsOf(source).fileFilter ??
    libraryInterfaceSettingsOf(json).fileFilter ??
    'all'
  );
}

// No flag arm and no default: the handle is a value the server consumes verbatim,
// so "unset" has to stay distinguishable from every string a user could pick.
export function resolveLibraryInterfaceSharedModule({
  source,
  json,
}: {
  source: LibraryInterfaceHolder;
  json: LibraryInterfaceHolder;
}): string | undefined {
  return (
    libraryInterfaceSettingsOf(source).sharedModule ??
    libraryInterfaceSettingsOf(json).sharedModule
  );
}

function isLegacyAvoJson(json): boolean {
  // check if legacy avo.json or un-initialized project
  return json.types ?? !json.schema;
}

function avoNeedsUpdate(json: AvoJson): boolean {
  // if avo.json has version, and this binary has lower version number it needs updating
  return (
    json.avo && json.avo.version && semver.major(pkg.version) < json.avo.version
  );
}

const MERGE_CONFLICT_ANCESTOR = '|||||||';
const MERGE_CONFLICT_END = '>>>>>>>';
const MERGE_CONFLICT_SEP = '=======';
const MERGE_CONFLICT_START = '<<<<<<<';
function hasMergeConflicts(str: string): boolean {
  return (
    str.includes(MERGE_CONFLICT_START) &&
    str.includes(MERGE_CONFLICT_SEP) &&
    str.includes(MERGE_CONFLICT_END)
  );
}

export function extractConflictingFiles(str: string): [string, string] {
  const files = [[], []];
  const lines = str.split(/\r?\n/g);
  let skip = false;

  while (lines.length) {
    const line = lines.shift();
    if (line.startsWith(MERGE_CONFLICT_START)) {
      while (lines.length) {
        const conflictLine = lines.shift();
        if (conflictLine === MERGE_CONFLICT_SEP) {
          skip = false;
          break;
        } else if (skip || conflictLine.startsWith(MERGE_CONFLICT_ANCESTOR)) {
          skip = true;
        } else {
          files[0].push(conflictLine);
        }
      }

      while (lines.length) {
        const conflictLine = lines.shift();
        if (conflictLine.startsWith(MERGE_CONFLICT_END)) {
          break;
        } else {
          files[1].push(conflictLine);
        }
      }
    } else {
      files[0].push(line);
      files[1].push(line);
    }
  }

  return [files[0].join('\n'), files[1].join('\n')];
}

enum BranchStatus {
  BRANCH_UP_TO_DATE = 'branch-up-to-date',
  BRANCH_NOT_UP_TO_DATE = 'branch-not-up-to-date',
}

function getMasterStatus(json: AvoJson): Promise<BranchStatus> {
  if (json.branch.id === 'master') {
    return Promise.resolve(BranchStatus.BRANCH_UP_TO_DATE);
  }
  return api
    .request('POST', '/c/v1/master', {
      origin: api.apiOrigin,
      auth: true,
      json: {
        schemaId: json.schema.id,
        branchId: json.branch.id,
      },
    })
    .then(({ pullRequired }) =>
      pullRequired
        ? BranchStatus.BRANCH_NOT_UP_TO_DATE
        : BranchStatus.BRANCH_UP_TO_DATE,
    );
}

function pullMaster(json: AvoJson): Promise<AvoJson> {
  if (json.branch.name === 'main') {
    report.info('Your current branch is main');
    return Promise.resolve(json);
  }
  wait(
    json.force ? 'Force pulling main into branch' : 'Pulling main into branch',
  );
  return api
    .request('POST', '/c/v1/master/pull', {
      origin: api.apiOrigin,
      auth: true,
      json: {
        schemaId: json.schema.id,
        branchId: json.branch.id,
        force: json.force,
      },
    })
    .then(() => {
      cancelWait();
      report.success('Branch is up to date with main');
      return json;
    });
}

function promptPullMaster(json: AvoJson): Promise<AvoJson> {
  wait('Check if branch is up to date with main');
  return getMasterStatus(json)
    .then((branchStatus) => {
      cancelWait();
      if (branchStatus === BranchStatus.BRANCH_NOT_UP_TO_DATE) {
        return inquirer
          .prompt([
            {
              type: 'confirm',
              name: 'pull',
              default: true,
              message: `Your branch '${bold(
                json.branch.name,
              )}' is not up to date with the Avo main branch. Would you like to pull main into your branch?`,
            },
          ])
          .then((answer) => Promise.resolve([branchStatus, answer]));
      }

      // We're expecting branchStatus === BRANCH_UP_TO_DATE
      return Promise.resolve([branchStatus]);
    })
    .then(([branchStatus, answer]) => {
      if (branchStatus === BranchStatus.BRANCH_UP_TO_DATE) {
        report.success('Branch is up to date with main');
        return Promise.resolve(json);
      }
      if (answer.pull) {
        return pullMaster(json);
      }
      report.info('Did not pull main into branch');
      return Promise.resolve(json);
    });
}

const installIdOrUserId = (): string =>
  conf.get('user')?.user_id ?? conf.get('avo_install_id');

const invokedByCi = (): boolean => process.env.CI !== undefined;

function requireAuth<T>(
  argv: { token?: string; user?: string; tokens?: any },
  cb: () => T,
): T {
  const tokens = conf.get('tokens');
  const user = conf.get('user');

  const tokenOpt = argv.token ?? process.env.AVO_TOKEN;

  if (tokenOpt) {
    api.setRefreshToken(tokenOpt);
    return cb();
  }

  if (!user || !tokens) {
    report.error(`Command requires authentication. Run ${cmd('avo login')}`);
    // Never resolves, so callers' chains stop here until the process exits.
    return exitAfterInspectorFlush(1) as never;
  }

  argv.user = user; // eslint-disable-line no-param-reassign
  argv.tokens = tokens; // eslint-disable-line no-param-reassign
  api.setRefreshToken(tokens.refreshToken);
  return cb();
}

type ApiWorkspacesResult = {
  workspaces: [{ lastUsedAt: number; name: string; id: string }];
};

export function buildLibraryInterfaceFileFilterInfoLine(): string {
  return `Set ${bold('libraryInterface.fileFilter')} in ${file(
    'avo.json',
  )} to choose which files ${cmd(
    'avo pull',
  )} generates for sources using a library interface: ${LIBRARY_INTERFACE_FILE_FILTER_VALUES.join(
    ', ',
  )} (defaults to all). When it is not ${bold('all')}, set ${bold(
    'libraryInterface.sharedModule',
  )} to the module your event files import the shared interface from`;
}

type InitPromptAnswers = {
  schema?: { id: string; name: string };
};

type InitDeps = {
  fetchWorkspaces?: () => Promise<ApiWorkspacesResult>;
  promptFn?: (questions: unknown) => Promise<InitPromptAnswers>;
  reportInfo?: (text: string) => void;
};

// The libraryInterface settings are an advanced, rarely-used setup, so init does
// NOT prompt for them — that would tax every user for a feature few reach. init
// leaves them absent (absent means the default, 'all') and prints one
// discoverability line naming them; the way to enable the feature is to edit
// avo.json directly.
export function init(deps: InitDeps = {}): Promise<AvoJson> {
  const promptFn = deps.promptFn ?? inquirer.prompt;
  const fetchWorkspaces =
    deps.fetchWorkspaces ??
    (() =>
      api.request('GET', '/c/v1/workspaces', {
        origin: api.apiOrigin,
        auth: true,
      }));

  // Placed inside makeAvoJson so it fires on BOTH return paths — the
  // single-workspace branch never reaches the workspace picker.
  const reportInfo = deps.reportInfo ?? report.info;

  const makeAvoJson = (schema: {
    id: string;
    name: string;
  }): Promise<AvoJson> => {
    report.success(`Initialized for workspace ${cyan(schema.name)}`);
    reportInfo(buildLibraryInterfaceFileFilterInfoLine());

    return Promise.resolve({
      avo: {
        version: semver.major(pkg.version),
      },
      schema: {
        id: schema.id,
        name: schema.name,
      },
      branch: {
        id: 'master',
        name: 'main',
      },
    });
  };

  wait('Initializing');

  return fetchWorkspaces().then(({ workspaces }: ApiWorkspacesResult) => {
    cancelWait();
    const schemas = [...workspaces].sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    if (schemas.length > 1) {
      const choices = schemas.map((schema) => ({
        value: schema,
        name: schema.name,
      }));
      return promptFn([
        {
          type: 'list',
          name: 'schema',
          message: 'Select a workspace to initialize',
          choices,
        },
      ]).then((answer) => makeAvoJson(answer.schema));
    }
    if (schemas.length === 0) {
      throw new AvoError(
        `No workspaces to initialize. Go to ${link(
          'wwww.avo.app',
        )} to create one`,
      );
    } else {
      const schema = schemas[0];
      return makeAvoJson(schema);
    }
  });
}

const SOURCE_LIBRARY_INTERFACE_KEYS = [
  'fileFilter',
  'sharedModule',
  'publicItems',
  'avoEventSupertypes',
];
const TOP_LEVEL_LIBRARY_INTERFACE_KEYS = ['fileFilter', 'sharedModule'];
const FLAT_LIBRARY_INTERFACE_KEYS = [
  'libraryInterfaceFileFilter',
  'libraryInterfaceSharedModule',
] as const;

function joinWithOr(words: string[]): string {
  return words.length < 2
    ? words.join('')
    : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

// An empty handle would reach the generators verbatim, so it is rejected at load
// time in either form.
function validateSharedModule(
  value: unknown,
  context: string,
  settingName: string,
): void {
  if (value !== undefined && (typeof value !== 'string' || value === '')) {
    throw new AvoError(
      `Invalid ${settingName}${context} — must be a non-empty string`,
    );
  }
}

function validateNestedLibraryInterface(
  nested: unknown,
  holder: LibraryInterfaceHolder,
  context: string,
  allowedKeys: string[],
): void {
  if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) {
    throw new AvoError(
      `Invalid libraryInterface${context} — must be an object with ${joinWithOr(
        allowedKeys,
      )}`,
    );
  }
  if (
    'avoEventSupertypes' in nested &&
    !allowedKeys.includes('avoEventSupertypes')
  ) {
    throw new AvoError(
      `libraryInterface.avoEventSupertypes${context} is not supported here — set it on a source, under sources[].libraryInterface`,
    );
  }
  const unknownKey = Object.keys(nested).find(
    (key) => !allowedKeys.includes(key),
  );
  if (unknownKey !== undefined) {
    throw new AvoError(
      `Unknown key '${unknownKey}' in libraryInterface${context} — allowed keys are ${allowedKeys.join(
        ', ',
      )}`,
    );
  }
  const flatKey = FLAT_LIBRARY_INTERFACE_KEYS.find(
    (key) => holder[key] !== undefined,
  );
  if (flatKey !== undefined) {
    throw new AvoError(
      `Set either libraryInterface or ${flatKey}${context}, not both`,
    );
  }
  const { fileFilter, sharedModule, publicItems, avoEventSupertypes } =
    nested as Record<string, unknown>;
  if (fileFilter !== undefined) {
    parseLibraryInterfaceFileFilter(
      fileFilter,
      context,
      'libraryInterface.fileFilter',
    );
  }
  validateSharedModule(sharedModule, context, 'libraryInterface.sharedModule');
  if (publicItems !== undefined) {
    parseLibraryInterfacePublicItems(publicItems, context);
  }
  if (avoEventSupertypes !== undefined) {
    parseLibraryInterfaceAvoEventSupertypes(avoEventSupertypes, context);
  }
}

function validateLibraryInterfaceSettings(
  holder: LibraryInterfaceHolder,
  context: string,
  allowedKeys: string[],
): void {
  // publicItems never shipped as a flat key; reading one as absent would silently
  // make every item internal.
  if ('libraryInterfacePublicItems' in holder) {
    throw new AvoError(
      `libraryInterfacePublicItems${context} is not supported — set libraryInterface.publicItems instead`,
    );
  }
  if ('libraryInterfaceAvoEventSupertypes' in holder) {
    throw new AvoError(
      `libraryInterfaceAvoEventSupertypes${context} is not supported — set libraryInterface.avoEventSupertypes instead`,
    );
  }
  if (holder.libraryInterface !== undefined) {
    validateNestedLibraryInterface(
      holder.libraryInterface,
      holder,
      context,
      allowedKeys,
    );
  }
  if (holder.libraryInterfaceFileFilter !== undefined) {
    parseLibraryInterfaceFileFilter(holder.libraryInterfaceFileFilter, context);
  }
  validateSharedModule(
    holder.libraryInterfaceSharedModule,
    context,
    'libraryInterfaceSharedModule',
  );
}

export function validateAvoJson(json: AvoJson): Promise<AvoJson> {
  if (avoNeedsUpdate(json)) {
    throw new AvoError('Your avo CLI is outdated, please update');
  }

  if (isLegacyAvoJson(json)) {
    return init();
  }

  // Validated here rather than on the pull path so a malformed persisted value is
  // reported by every command that loads avo.json, not only by 'avo pull'.
  validateLibraryInterfaceSettings(
    json,
    ` in ${file('avo.json')}`,
    TOP_LEVEL_LIBRARY_INTERFACE_KEYS,
  );
  (json.sources ?? []).forEach((source) => {
    validateLibraryInterfaceSettings(
      source,
      ` on source '${source.name}' in ${file('avo.json')}`,
      SOURCE_LIBRARY_INTERFACE_KEYS,
    );
  });

  // augment the latest major version into avo.json
  return Promise.resolve({
    ...json,
    avo: { ...json.avo, version: semver.major(pkg.version) },
  });
}

type ApiBranchesResult = {
  branches: [{ name: string; id: string }];
};

function fetchBranches(json: AvoJson): Promise<Branch[]> {
  wait('Fetching open branches');
  const payload = {
    origin: api.apiOrigin,
    auth: true,
    json: {
      schemaId: json.schema.id,
    },
  };
  return api
    .request('POST', '/c/v1/branches', payload)
    .then((data: ApiBranchesResult) => {
      cancelWait();
      const branches = [...data.branches].sort((a, b) => {
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        return 0;
      });
      // The api still returns master for backwards comparability so we manually
      // update the branch name to main
      return branches.map((branch) =>
        branch.name === 'master' ? { ...branch, name: 'main' } : branch,
      );
    });
}

// Spreads the whole json so top-level state the CLI does not know about — the
// persisted libraryInterface settings among it — survives a branch switch.
export function applyBranchToAvoJson(json: AvoJson, branch: Branch): AvoJson {
  return {
    ...json,
    branch: {
      id: branch.id,
      name: branch.name,
    },
  };
}

function checkout(branchToCheckout: string, json: AvoJson): Promise<AvoJson> {
  return fetchBranches(json).then((branches) => {
    if (!branchToCheckout) {
      const choices = branches.map((branch) => ({
        value: branch,
        name: branch.name,
      }));
      const currentBranch = branches.find(({ id }) => id === json.branch.id);
      return inquirer
        .prompt([
          {
            type: 'list',
            name: 'branch',
            message: 'Select a branch',
            default:
              currentBranch ?? branches.find(({ id }) => id === 'master'),
            choices,
            pageSize: 15,
          },
        ])
        .then((answer) => {
          if (answer.branch === currentBranch) {
            report.info(`Already on '${currentBranch.name}'`);
            return json;
          }
          const { branch } = answer;
          report.success(`Switched to branch '${branch.name}'`);
          return applyBranchToAvoJson(json, branch);
        });
    }
    if (branchToCheckout === 'master') {
      report.info(
        "The master branch has been renamed to main. Continuing checkout with main branch...'",
      );
    }
    const adjustedBranchToCheckout =
      branchToCheckout === 'master' ? 'main' : branchToCheckout;
    if (adjustedBranchToCheckout === json.branch.name) {
      // XXX should check here if json.branch.id === branch.id from server
      // if not, it indicates branch delete, same branch re-created and client is out of sync
      report.info(`Already on '${adjustedBranchToCheckout}'`);
      return json;
    }
    const branch = branches.find(
      ({ name }) => name === adjustedBranchToCheckout,
    );

    if (!branch) {
      report.error(
        `Branch '${adjustedBranchToCheckout}' does not exist. Run ${cmd(
          'avo checkout',
        )} to list available branches`,
      );
    }

    report.success(`Switched to branch '${branch.name}'`);
    return applyBranchToAvoJson(json, branch);
  });
}

// Spreads HEAD before the explicit keys so top-level avo.json state this CLI does not
// know about survives conflict resolution — the result is written straight to disk, so
// rebuilding from a fixed key list drops the unknown keys permanently.
//
// force/forceFeatures are excluded because they are per-invocation flags, not
// settings: loadAvoJsonOrInit stamps them into the in-memory json and codegen
// persists it, so any repo that has ever run `avo pull -f` carries `"force": true`
// in git. Spreading that back out of conflict resolution would hand it to the
// follow-up main-pull, which force-merges past merge warnings and discards
// changes to items archived on main — without ever prompting.
export function buildResolvedAvoJson(head: AvoJson): AvoJson {
  const { force, forceFeatures, ...rest } = head;
  return {
    ...rest,
    avo: head.avo,
    schema: head.schema,
    branch: head.branch,
    sources: head.sources,
  };
}

// HEAD wins for libraryInterfaceFileFilter (buildResolvedAvoJson takes it from
// head), so a silent divergence would leave the user on their own branch's value
// with no signal the incoming side wanted another. This is a generation-scope
// setting, not a structural conflict — it warns, and must NEVER reach
// findUnresolvableAvoJsonConflict, which hard-blocks the pull.
export function buildAvoJsonFilterMismatchWarning(
  head: LibraryInterfaceHolder,
  incoming: LibraryInterfaceHolder,
): string | null {
  const headFilter = libraryInterfaceSettingsOf(head).fileFilter;
  const incomingFilter = libraryInterfaceSettingsOf(incoming).fileFilter;
  if (headFilter === incomingFilter) {
    return null;
  }
  // Named as the user's file writes it, so the message points at a key they have.
  const namedSide = headFilter === undefined ? incoming : head;
  const settingName =
    namedSide.libraryInterface?.fileFilter === undefined
      ? 'libraryInterfaceFileFilter'
      : 'libraryInterface.fileFilter';
  return `avo.json conflict: kept ${settingName} '${
    headFilter ?? 'all'
  }' from your branch (incoming had '${incomingFilter ?? 'all'}')`;
}

export function findUnresolvableAvoJsonConflict(
  head: AvoJson,
  incoming: AvoJson,
): string | null {
  if (
    head.avo.version !== incoming.avo.version ||
    head.schema.id !== incoming.schema.id
  ) {
    return "Could not automatically resolve merge conflicts in avo.json. Resolve merge conflicts in avo.json before running 'avo pull' again.";
  }

  // sources is optional on AvoJson: an initialised repo that has not added a source
  // yet has no key at all, and mapping over it directly throws instead of resolving.
  if (
    JSON.stringify((head.sources ?? []).map((s) => s.id)) !==
    JSON.stringify((incoming.sources ?? []).map((s) => s.id))
  ) {
    return "Could not automatically resolve merge conflicts in avo.json. Resolve merge conflicts in sources list in avo.json before running 'avo pull' again.";
  }

  return null;
}

function resolveAvoJsonConflicts(
  avoFile: string,
  { argv, skipPullMaster }: { argv: any; skipPullMaster: boolean },
): Promise<AvoJson> {
  report.info('Resolving Avo merge conflicts');
  const files = extractConflictingFiles(avoFile);
  const head = JSON.parse(files[0]);
  const incoming = JSON.parse(files[1]);

  Avo.cliConflictResolveAttempted({
    userId_: installIdOrUserId(),
    cliInvokedByCi: invokedByCi(),
    schemaId: head.schema.id,
    schemaName: head.schema.name,
    branchId: head.branch.id,
    branchName: head.branch.name,
  });

  const unresolvableConflict = findUnresolvableAvoJsonConflict(head, incoming);
  if (unresolvableConflict !== null) {
    Avo.cliConflictResolveFailed({
      userId_: installIdOrUserId(),
      cliInvokedByCi: invokedByCi(),
      schemaId: head.schema.id,
      schemaName: head.schema.name,
      branchId: head.branch.id,
      branchName: head.branch.name,
    });
    throw new Error(unresolvableConflict);
  }

  const filterMismatchWarning = buildAvoJsonFilterMismatchWarning(
    head,
    incoming,
  );
  if (filterMismatchWarning !== null) {
    report.warn(filterMismatchWarning);
  }

  const nextAvoJson = buildResolvedAvoJson(head);

  return requireAuth(argv, () =>
    fetchBranches(nextAvoJson).then((branches) => {
      const isHeadBranchOpen = branches.find(
        (branch) => branch.id === nextAvoJson.branch.id,
      );

      const isIncomingBranchOpen = branches.find(
        (branch) => branch.id === incoming.branch.id,
      );

      function switchBranchIfRequired(json) {
        if (isHeadBranchOpen) {
          return Promise.resolve(json);
        }
        report.info(
          `Your current branch '${json.branch.name}' has been closed or merged. Go to another branch:`,
        );
        return checkout(null, json);
      }

      return switchBranchIfRequired(nextAvoJson)
        .then((json) => {
          if (
            head.branch.id === incoming.branch.id ||
            incoming.branch.id === 'master'
          ) {
            return Promise.resolve([true, json]);
          }
          return Promise.resolve([false, json]);
        })
        .then(([isDone, json]) => {
          if (!isDone && isIncomingBranchOpen && argv.force) {
            report.warn(
              `Incoming branch, ${
                incoming.branch.name
              }, has not been merged to Avo main. To review and merge go to: ${link(
                `https://www.avo.app/schemas/${nextAvoJson.schema.id}/branches/${incoming.branch.id}/diff`,
              )}`,
            );
            return Promise.resolve(json);
          }
          if (!isDone && isIncomingBranchOpen) {
            Avo.cliConflictResolveFailed({
              userId_: installIdOrUserId(),
              cliInvokedByCi: invokedByCi(),
              schemaId: head.schema.id,
              schemaName: head.schema.name,
              branchId: head.branch.id,
              branchName: head.branch.name,
            });
            throw new Error(
              `Incoming branch, ${
                incoming.branch.name
              }, has not been merged to Avo main.\n\nTo review and merge go to:\n${link(
                `https://www.avo.app/schemas/${nextAvoJson.schema.id}/branches/${incoming.branch.id}/diff`,
              )}\n\nOnce merged, run 'avo pull'. To skip this check use the --force flag.`,
            );
          } else {
            return Promise.resolve(json);
          }
        })
        .then((json) => {
          if (skipPullMaster) {
            return Promise.resolve(json);
          }
          return promptPullMaster(json);
        })
        .then((json) => {
          Avo.cliConflictResolveSucceeded({
            userId_: installIdOrUserId(),
            cliInvokedByCi: invokedByCi(),
            schemaId: head.schema.id,
            schemaName: head.schema.name,
            branchId: head.branch.id,
            branchName: head.branch.name,
          });
          report.success('Successfully resolved Avo merge conflicts');
          return validateAvoJson(json);
        });
    }),
  );
}

export function loadAvoJson(): Promise<AvoJson> {
  return loadJsonFile('avo.json')
    .then(validateAvoJson)
    .catch((err) => {
      if (err.code === 'ENOENT') {
        throw new AvoError(
          `File ${file('avo.json')} does not exist. Run ${cmd('avo init')}`,
        );
      } else {
        throw err;
      }
    });
}

export function loadAvoJsonOrInit({
  argv,
  skipPullMaster,
  skipInit,
  initFn = init,
}): Promise<AvoJson> {
  return pify(fs.readFile)('avo.json', 'utf8')
    .then((avoFile) => {
      if (hasMergeConflicts(avoFile)) {
        return resolveAvoJsonConflicts(avoFile, {
          argv,
          skipPullMaster,
        });
      }
      return Promise.resolve(JSON.parse(avoFile));
    })
    .then((json) =>
      Promise.resolve({
        ...json,
        force: argv.f === true,
        forceFeatures: argv.forceFeatures,
      }),
    )
    .then(validateAvoJson)
    .catch((error) => {
      if (error.code === 'ENOENT' && skipInit) {
        return Promise.resolve();
      }

      if (error.code === 'ENOENT') {
        report.info('Avo not initialized');
        return requireAuth(argv, initFn);
      }

      throw error;
    });
}

function writeAvoJson(json: AvoJson): Promise<AvoJson> {
  return writeJsonFile('avo.json', json, {
    indent: 2,
  }).then(() => json);
}

type ApiPullTarget = {
  id: string;
  actionId: string;
  name: string;
  branchId: string;
  updatedAt: string;
  code: { path: string; content: string }[];
  // Paths codegen filtered out for this source. Optional in both directions: an
  // older codegen simply sends none and the CLI warns about nothing.
  suppressedPaths?: string[];
};

// Helper function to map targets to sources and filter out nulls
function mapTargetsToSources<
  T extends { id: string },
  S extends { id: string },
>(targets: T[], sources: S[]): Array<{ target: T; source: S }> {
  return targets
    .map((target) => {
      const source = sources.find(({ id }) => id === target.id);
      return source ? { target, source } : null;
    })
    .filter(
      (
        item,
      ): item is {
        target: T;
        source: S;
      } => item !== null,
    );
}

// Warn, never delete: this feature exists to stop codegen touching files it does
// not own, and removing a file the CLI did not create is the same mistake with the
// sign flipped. The paths come from the response — the CLI derives none of them.
export function collectStaleSuppressedFiles(
  suppressedPaths: string[] | undefined,
  exists: (suppressedPath: string) => boolean,
): string[] {
  return (suppressedPaths ?? []).filter((suppressedPath) =>
    exists(suppressedPath),
  );
}

export function buildStaleSuppressedFileWarning(
  suppressedPath: string,
): string {
  // Deliberately mode-neutral: under events-only the suppressed path is the shared
  // interface, but under interface-only it is an app/event file. Naming the wrong
  // one would talk a user into deleting the wrong file.
  return `[avo] Warning: ${file(
    suppressedPath,
  )} is no longer generated here because of the current libraryInterfaceFileFilter. It is now stale and may shadow the generated code; remove it.`;
}

export function codegen(
  json: AvoJson,
  {
    schema,
    sources: targets,
    warnings,
    success,
    errors,
  }: {
    schema: Schema;
    sources: ApiPullTarget[];
    warnings?: unknown;
    success?: unknown;
    errors?: unknown;
  },
) {
  const newJson: AvoJson = { ...JSON.parse(JSON.stringify(json)), schema };

  newJson.sources = newJson.sources.map((source) => {
    const target = targets.find(({ id }) => id === source.id);
    if (target) {
      return {
        ...source,
        actionId: target.actionId,
        name: target.name,
        id: target.id,
        path: source.path,
        interfacePath: source.interfacePath,
        branchId: target.branchId,
        updatedAt: target.updatedAt,
      };
    }
    return source;
  });

  // Before writing files: detect file-per-event mode and store old event lists
  const oldEventMaps: Map<string, { moduleName: string; events: string[] }> =
    new Map();

  mapTargetsToSources(targets, json.sources).forEach(({ source }) => {
    try {
      // Read existing main file to check for file-per-event mode
      if (fs.existsSync(source.path)) {
        const existingContent = fs.readFileSync(source.path, 'utf8');
        // eslint-disable-next-line no-use-before-define
        const moduleMap = getModuleMap(existingContent, false);
        if (moduleMap) {
          // getModuleMap returns a string (the module name), not an array
          // The type annotation is incorrect, but the actual value is a string
          // Handle both string and array types for safety
          let moduleName: string | null = null;
          if (typeof moduleMap === 'string') {
            moduleName = moduleMap;
          } else if (Array.isArray(moduleMap) && moduleMap.length > 0) {
            [moduleName] = moduleMap;
          }
          // eslint-disable-next-line no-use-before-define
          if (moduleName && isFilePerEventMode(source.path, moduleName)) {
            // eslint-disable-next-line no-use-before-define
            const oldEvents = getEventMap(existingContent, false);
            if (oldEvents) {
              oldEventMaps.set(source.id, {
                moduleName,
                events: oldEvents,
              });
            }
          }
        }
      }
    } catch (err) {
      // If we can't read the file, skip cleanup for this source
      if (err instanceof Error && 'code' in err && err.code !== 'ENOENT') {
        // Only log non-ENOENT errors
        report.warn(
          `Failed to read existing file for cleanup check: ${err.message}`,
        );
      }
    }
  });

  const sourceTasks = targets.map((target) =>
    Promise.all(target.code.map((code) => writeFile(code.path, code.content))),
  );

  const avoJsonTask = writeAvoJson(newJson);

  return Promise.all([avoJsonTask].concat(sourceTasks)).then(() => {
    // After writing files: cleanup obsolete event files
    mapTargetsToSources(targets, newJson.sources)
      .map(({ target, source }) => {
        const oldEventMap = oldEventMaps.get(source.id);
        return oldEventMap ? { target, source, oldEventMap } : null;
      })
      .filter(
        (
          item,
        ): item is {
          target: (typeof targets)[0];
          source: (typeof newJson.sources)[0];
          oldEventMap: { moduleName: string; events: string[] };
        } => item !== null,
      )
      .forEach(({ target, source, oldEventMap }) => {
        // Find the main file in target.code that matches source.path
        const mainFile = target.code.find((code) => code.path === source.path);
        if (mainFile) {
          // Parse AVOEVENTMAP from the newly written main file
          // eslint-disable-next-line no-use-before-define
          const newEvents = getEventMap(mainFile.content, false);
          if (newEvents) {
            // eslint-disable-next-line no-use-before-define
            const eventsDir = getEventsDirectoryPath(
              source.path,
              oldEventMap.moduleName,
            );
            // Extract file extension from source path (e.g., .ts, .kt, .swift)
            const sourceExtension = path.extname(source.path);
            // eslint-disable-next-line no-use-before-define
            cleanupObsoleteEventFiles(
              eventsDir,
              oldEventMap.events,
              newEvents,
              sourceExtension,
            );
          }
        }
      });

    // Driven entirely by the response. Re-resolving the filter locally would be a
    // second source of truth that can disagree with the server's actual decision —
    // and it gets the one-run override case wrong the moment the two drift.
    // suppressedPaths is non-empty only where codegen really withheld something.
    // Dedupe within one pull: two sources can share a shell path (multi-source
    // client repos), and a target may repeat a path if the server ever does. The
    // point of the warning is to tell the user to delete the file — telling them
    // three times per pull adds noise. Warn again on the next invocation, since
    // the user may not have acted yet.
    const warnedThisRun = new Set<string>();
    targets.forEach((target) => {
      collectStaleSuppressedFiles(target.suppressedPaths, (suppressedPath) =>
        fs.existsSync(suppressedPath),
      ).forEach((suppressedPath) => {
        if (warnedThisRun.has(suppressedPath)) return;
        warnedThisRun.add(suppressedPath);
        report.warn(buildStaleSuppressedFileWarning(suppressedPath));
      });
    });

    if (errors !== undefined && errors !== null && errors !== '') {
      report.warn(`${errors}\n`);
    }

    if (
      warnings !== undefined &&
      warnings !== null &&
      Array.isArray(warnings)
    ) {
      warnings.forEach((warning) => {
        report.warn(warning);
      });
    }
    if (success !== undefined && success !== null && Array.isArray(success)) {
      success.forEach((success) => {
        report.success(success);
      });
    }

    report.success(
      `Analytics ${
        targets.length > 1 ? 'wrappers' : 'wrapper'
      } successfully updated`,
    );
    targets.forEach((target) => {
      const source = newJson.sources.find(({ id }) => id === target.id);
      report.tree('sources', [
        {
          name: source.name,
          children: target.code.map((code) => ({ name: code.path })),
        },
      ]);
    });
  });
}

function matchesSource(source, filter) {
  return source.name.toLowerCase() === filter.toLowerCase();
}

type ApiSourcesResult = {
  sources: [
    {
      id: string;
      name: string;
      filenameHint: string;
      interfaceFilenameHint?: string;
      canHaveInterfaceFile: boolean;
      language: string;
      platform: string;
      outputDirExample?: string;
    },
  ];
};

// Prompt message helpers — exported for testing
export function buildFolderMessage(source: {
  outputDirExample?: string;
}): string {
  const examplePath = source.outputDirExample ?? 'src/analytics';
  const folderDescription =
    'Generated telemetry code — place it inside your source tree';
  return `${folderDescription}\n(e.g. ${examplePath})`;
}

export function buildFilenameMessage(): string {
  return "This file is regenerated on every 'avo pull' — do not edit it manually";
}

export function buildInterfaceFilenameMessage(): string {
  return "This file is regenerated on every 'avo pull' — do not edit it manually";
}

// A source that splits into an events file and an interface file still gets one
// folder: both files are generated side by side in it, and only the filenames
// differ. Asking for a second folder implied the two could be separated, which
// the generator does not support.
export function buildSourcePaths(
  answer: { folder: string; filename: string },
  moreAnswers: { interfaceFilename?: string },
  cwd: string = process.cwd(),
): { path: string; interfacePath: string } {
  const folder = path.resolve(cwd, answer.folder);
  const relativeMainPath = path.relative(
    cwd,
    path.join(folder, answer.filename),
  );
  // Sources that cannot split have no interface filename, so both keys point at
  // the single generated file.
  if (moreAnswers.interfaceFilename == null) {
    return { path: relativeMainPath, interfacePath: relativeMainPath };
  }
  return {
    path: relativeMainPath,
    interfacePath: path.relative(
      cwd,
      path.join(folder, moreAnswers.interfaceFilename),
    ),
  };
}

function selectSource(sourceToAdd: string, json: AvoJson) {
  wait('Fetching sources');
  return api
    .request('POST', '/c/v1/sources', {
      origin: api.apiOrigin,
      auth: true,
      json: {
        schemaId: json.schema.id,
        branchId: json.branch.id,
      },
    })
    .then((data: ApiSourcesResult) => {
      cancelWait();
      const existingSources = json.sources ?? [];
      const sources = data.sources
        .filter((source) => !existingSources.find(({ id }) => source.id === id))
        .sort((a, b) => {
          if (a.name < b.name) return -1;
          if (a.name > b.name) return 1;
          return 0;
        });

      // Resolve source early when sourceToAdd is provided, so the folder
      // prompt can show a platform-specific example path
      const resolvedSource = sourceToAdd
        ? sources.find((s) => matchesSource(s, sourceToAdd))
        : null;
      if (sourceToAdd && !resolvedSource) {
        throw new AvoError(`Source ${sourceToAdd} does not exist`);
      }

      const prompts: any[] = [
        {
          type: 'fuzzypath',
          name: 'folder',
          excludePath: (maybeExcludePath) =>
            maybeExcludePath.startsWith('node_modules') ||
            maybeExcludePath.startsWith('.git'),
          itemType: 'directory',
          rootPath: '.',
          // @ts-ignore — message is a callback to access selected source's outputDirExample
          message: (answers) =>
            buildFolderMessage(answers.source ?? resolvedSource ?? {}),
          default: '.',
          suggestOnly: false,
          depthLimit: 10,
        },
      ];

      if (!sourceToAdd) {
        const choices = sources.map((source) => ({
          value: source,
          name: source.name,
        }));

        prompts.unshift({
          type: 'list',
          name: 'source',
          message:
            'In Avo, a source represents one platform/language target for codegen.\nSelect a source to set up',
          // @ts-ignore
          choices,
          pageSize: 15,
        });
        prompts.push({
          type: 'input',
          name: 'filename',
          message: buildFilenameMessage(),
          // @ts-ignore
          default(answers) {
            return answers.source.filenameHint;
          },
        });
      } else {
        const source = resolvedSource!;
        prompts.push({
          type: 'input',
          name: 'filename',
          message: buildFilenameMessage(),
          // @ts-ignore
          default() {
            return source.filenameHint;
          },
        });
      }

      return inquirer.prompt(prompts).then(async (answer) => {
        let answerSource: any;
        if (sourceToAdd) {
          answerSource = sources.find((soruceToFind) =>
            matchesSource(soruceToFind, sourceToAdd),
          );
        } else {
          answerSource = answer.source;
        }
        const moreAnswers = await inquirer.prompt(
          answerSource.canHaveInterfaceFile === true
            ? [
                {
                  type: 'input',
                  name: 'interfaceFilename',
                  message: buildInterfaceFilenameMessage(),
                  // @ts-ignore
                  default() {
                    return (
                      answerSource.interfaceFilenameHint ??
                      answerSource.filenameHint
                    );
                  },
                },
              ]
            : [],
        );
        const { path: relativeMainPath, interfacePath: relativeInterfacePath } =
          buildSourcePaths(answer, moreAnswers);
        let source;
        if (sourceToAdd) {
          source = sources.find((sourceToFind) =>
            matchesSource(sourceToFind, sourceToAdd),
          );
          source = {
            id: source.id,
            name: source.name,
            path: relativeMainPath,
            interfacePath: relativeInterfacePath,
          };
        } else {
          source = {
            id: answer.source.id,
            name: answer.source.name,
            path: relativeMainPath,
            interfacePath: relativeInterfacePath,
          };
        }

        const newJson = { ...json, sources: [...(json.sources ?? []), source] };
        report.info(`Added source ${source.name} to the project`);
        report.info(
          `Run 'avo pull "${source.name}"' to pull the latest analytics wrapper for this source`,
        );
        return newJson;
      });
    });
}

type ApiPullResult = {
  ok: boolean;
  branchName: string;
  reason: string;
  closedAt: string; // Datestring
  sources: ApiPullTarget[];
  warnings: object;
  success: object;
  errors: object;
  schema: Schema;
};

export function buildPullRequestBody(
  json: AvoJson,
  sources: Source[],
  libraryInterfaceFileFilterOverride?: LibraryInterfaceFileFilter,
) {
  return {
    schemaId: json.schema.id,
    branchId: json.branch.id,
    sources: sources.map((source) => {
      // Forwarded raw. The CLI has no language field, so it cannot know whether
      // this is a Kotlin package or a TS specifier — deriving anything from it
      // here would be guessing. Omitted rather than sent as "", because the
      // server reads the key's presence and an empty handle would reach the
      // generators verbatim.
      const libraryInterfaceSharedModule = resolveLibraryInterfaceSharedModule({
        source,
        json,
      });
      const { publicItems, avoEventSupertypes } =
        libraryInterfaceSettingsOf(source);
      return {
        id: source.id,
        path: source.path,
        interfacePath: source.interfacePath,
        libraryInterfaceFileFilter: resolveLibraryInterfaceFileFilter({
          flag: libraryInterfaceFileFilterOverride,
          source,
          json,
        }),
        ...(libraryInterfaceSharedModule === undefined
          ? {}
          : { libraryInterfaceSharedModule }),
        ...(publicItems === undefined
          ? {}
          : { libraryInterfacePublicItems: publicItems }),
        // Omitted when unset or empty, so an older server never sees the key.
        ...(avoEventSupertypes === undefined || avoEventSupertypes.length === 0
          ? {}
          : { libraryInterfaceAvoEventSupertypes: avoEventSupertypes }),
      };
    }),
    force: json.force ?? false,
    forceFeatures: json.forceFeatures,
  };
}

// Writing anything at all is gated on result.ok here: a closed branch must leave
// avo.json and every generated file exactly as they were.
// runCodegen and retry are typed to return `Promise<void> | void` because both
// implementations are async — codegen resolves only once avo.json and every
// generated file are on disk, and the retry chains checkout → pull. Discarding
// either promise would let pull() resolve before its own writes finished, and
// hide a codegen rejection from the pull command's own .catch analytics path
// (rejections still surface via the unhandledRejection handler with a bare
// process.exit(1), which loses the per-command context).
export function applyPullResult(
  sourceFilter,
  json: AvoJson,
  result: ApiPullResult,
  libraryInterfaceFileFilterOverride?: LibraryInterfaceFileFilter,
  deps: {
    runCodegen?: (
      avoJson: AvoJson,
      pullResult: ApiPullResult,
    ) => Promise<void> | void;
    retry?: (
      filter,
      avoJson: AvoJson,
      override?: LibraryInterfaceFileFilter,
    ) => Promise<void> | void;
  } = {},
): Promise<void> {
  const runCodegen = deps.runCodegen ?? codegen;
  const retry =
    deps.retry ??
    ((filter, data: AvoJson, override?: LibraryInterfaceFileFilter) =>
      // eslint-disable-next-line no-use-before-define
      checkout(null, data).then((next) => pull(filter, next, override)));

  if (result.ok) {
    return Promise.resolve(runCodegen(json, result)).then(() => undefined);
  }

  report.error(
    `Branch ${result.branchName} was ${result.reason} ${dateFns.formatDistance(
      new Date(),
      new Date(result.closedAt),
    )} ago. Pick another branch.`,
  );
  return Promise.resolve(
    retry(sourceFilter, json, libraryInterfaceFileFilterOverride),
  ).then(() => undefined);
}

// The per-run override is an argument rather than a field on `json` on purpose:
// codegen() deep-copies the json and writes it back to avo.json, so anything
// merged into it becomes a permanent setting (see `force`).
function pull(
  sourceFilter,
  json: AvoJson,
  libraryInterfaceFileFilterOverride?: LibraryInterfaceFileFilter,
): Promise<void> {
  const sources = sourceFilter
    ? [json.sources.find((source) => matchesSource(source, sourceFilter))]
    : json.sources;
  const sourceNames = sources.map((source) => source.name);
  wait(`Pulling ${sourceNames.join(', ')}\n`);

  return getMasterStatus(json)
    .then((masterStatus) => {
      if (masterStatus === BranchStatus.BRANCH_NOT_UP_TO_DATE) {
        report.warn(
          `Your branch '${json.branch.name}' is not up to date with Avo main. To merge latest Avo main into the branch, run 'avo merge main'.`,
        );
      }
      return Promise.resolve();
    })
    .then(() =>
      api.request('POST', '/c/v1/pull', {
        origin: api.apiOrigin,
        auth: true,
        json: buildPullRequestBody(
          json,
          sources,
          libraryInterfaceFileFilterOverride,
        ),
      }),
    )
    .then((result: ApiPullResult) => {
      cancelWait();
      return applyPullResult(
        sourceFilter,
        json,
        result,
        libraryInterfaceFileFilterOverride,
      );
    });
}

type FileMatch = {
  line: number;
  start: number;
  end: number;
  lineContents: string;
};
function findMatches(data: string, regex: RegExp): FileMatch[] {
  const isGlobal = regex.global;
  const lines = data.split('\n');
  const fileMatches = [];
  let lastIndex = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const lineContents = lines[index];
    const line = lastIndex + index;
    let match;

    while (true) {
      match = regex.exec(lineContents);
      if (!match) break;

      const start = match.index;
      const end = match.index + match[0].length;

      fileMatches.push({
        line,
        start,
        end,
        lineContents,
      });

      if (!isGlobal) break;
    }
  }

  lastIndex += lines.length;

  return fileMatches;
}

function getEventMap(data: string, verbose: boolean): string[] | null {
  const searchFor = 'AVOEVENTMAP:';
  const lines = data.split('\n').filter((line) => line.indexOf(searchFor) > -1);
  if (lines.length === 1) {
    let line = lines[0].substring(
      lines[0].indexOf(searchFor) + searchFor.length,
    );
    line = line.substring(line.indexOf('['), line.indexOf(']') + 1);
    const eventMap = JSON.parse(line);
    return eventMap;
  }
  if (verbose) {
    report.error('No event map found');
  }
  return null;
}

function getModuleMap(data: string, verbose: boolean): string[] | null {
  const searchFor = 'AVOMODULEMAP:';
  const lines = data.split('\n').filter((line) => line.indexOf(searchFor) > -1);
  if (lines.length === 1) {
    let line = lines[0].substring(
      lines[0].indexOf(searchFor) + searchFor.length,
    );
    line = line.substring(line.indexOf('"'), line.lastIndexOf('"') + 1);
    const moduleMap = JSON.parse(line);
    return moduleMap;
  }
  if (verbose) {
    report.error('No module map found');
  }
  return null;
}

// Get events directory path from source path and module name
// e.g., source.path="./Avo.ts", moduleName="Avo" -> "./AvoEvents"
export function getEventsDirectoryPath(
  sourcePath: string,
  moduleName: string,
): string {
  const parsed = path.parse(sourcePath);
  return path.join(parsed.dir, `${moduleName}Events`);
}

// Check if file-per-event mode is active by checking for events directory
export function isFilePerEventMode(
  sourcePath: string,
  moduleName: string,
): boolean {
  const eventsDir = getEventsDirectoryPath(sourcePath, moduleName);
  try {
    if (!fs.existsSync(eventsDir)) {
      return false;
    }
    return fs.statSync(eventsDir).isDirectory();
  } catch (error) {
    // Treat any error (permission, transient FS errors, etc.) as "not a directory"
    // Log the error for debugging purposes
    if (error instanceof Error) {
      report.warn(
        `Error checking file-per-event mode for ${eventsDir}: ${error.message}`,
      );
    }
    return false;
  }
}

// Convert event name to file name (camelCase convention from codegen)
export function eventNameToFileName(
  eventName: string,
  extension: string,
): string {
  const camelCase = eventName.charAt(0).toLowerCase() + eventName.slice(1);
  return `${camelCase}${extension}`;
}

// Cleanup obsolete event files
export function cleanupObsoleteEventFiles(
  eventsDir: string,
  oldEvents: string[],
  newEvents: string[],
  extension: string,
): void {
  const removedEvents = oldEvents.filter((e) => !newEvents.includes(e));
  removedEvents.forEach((eventName) => {
    const filePath = path.join(
      eventsDir,
      eventNameToFileName(eventName, extension),
    );
    if (fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
        report.info(`Removed obsolete event file: ${filePath}`);
      } catch (error) {
        report.error(
          `Failed to remove obsolete event file: ${filePath} - ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });
}

function getSource(argv, json: AvoJson): Promise<[string, AvoJson]> {
  if (!json.sources || !json.sources.length) {
    report.info('No sources configured.');
    return requireAuth(argv, () => {
      if (argv.source) {
        report.info(`Setting up source "${argv.source}"`);
      }
      return selectSource(argv.source, json).then((sourceJson) => [
        argv.source,
        sourceJson,
      ]);
    });
  }
  if (
    argv.source &&
    !json.sources.find((source) => matchesSource(source, argv.source))
  ) {
    report.error(`Source ${argv.source} not found`);
    return requireAuth(argv, () =>
      selectSource(argv.source, json).then((sourceJson) => [
        argv.source,
        sourceJson,
      ]),
    );
  }
  return Promise.resolve([argv.source, json]);
}

export function status(source: string, json, argv: any): void {
  let sources = source
    ? json.sources.filter((s) => matchesSource(s, source))
    : json.sources;

  sources = sources.filter(({ analysis }) => analysis !== false);
  const fileCache = walk({
    ignoreFiles: ['.gitignore'],
    follow: false,
  }).then((results) =>
    Promise.all(
      results
        .filter((result) => !result.startsWith('.git'))
        .map((resultPath) =>
          pify(fs.lstat)(resultPath)
            .then((stats) => {
              if (stats.isSymbolicLink()) {
                return null;
              }
              return pify(fs.readFile)(resultPath, 'utf8')
                .then((data) => [resultPath, data])
                .catch(() => {
                  if (argv.verbose) {
                    report.warn(`Failed to parse file: ${resultPath}`);
                  }
                  return null;
                });
            })
            .catch(() => {
              if (argv.verbose) {
                report.warn(`Failed to read file stats: ${resultPath}`);
              }
              return null;
            }),
        ),
    ).then((cachePairs) =>
      // Filter out null values and create object from valid pairs
      Object.fromEntries(cachePairs.filter((pair) => pair != null)),
    ),
  );

  fileCache
    .then((cache) => {
      sources = Promise.all(
        sources.map((source) =>
          pify(fs.readFile)(source.path, 'utf8').then((data) => {
            const eventMap = getEventMap(data, argv.verbose);
            if (eventMap !== null) {
              const moduleMap = getModuleMap(data, argv.verbose);
              const sourcePath = path.parse(source.path);
              const moduleName =
                source.analysis?.module ??
                moduleMap ??
                sourcePath.name ??
                'Avo';

              const sourcePathExts = [];

              if (sourcePath.ext === '.js' || sourcePath.ext === '.ts') {
                sourcePathExts.push('js');
                sourcePathExts.push('jsx');
                sourcePathExts.push('ts');
                sourcePathExts.push('tsx');
              } else if (
                sourcePath.ext === '.java' ||
                sourcePath.ext === '.kt'
              ) {
                sourcePathExts.push('java');
                sourcePathExts.push('kt');
              } else if (
                sourcePath.ext === '.m' ||
                sourcePath.ext === '.swift'
              ) {
                sourcePathExts.push('m');
                sourcePathExts.push('swift');
              } else if (sourcePath.ext === '.re') {
                sourcePathExts.push('re');
                sourcePathExts.push('res');
              } else {
                sourcePathExts.push(sourcePath.ext.substring(1));
              }

              if (argv.verbose) {
                console.log(
                  'Looking in files with extensions:',
                  sourcePathExts,
                );
              }

              const eventsDir = getEventsDirectoryPath(source.path, moduleName);
              const globs: Minimatch[] = [
                new Minimatch(
                  source.analysis?.glob ??
                    `**/*.+(${sourcePathExts.join('|')})`,
                  {},
                ),
                new Minimatch(`!${source.path}`, {}),
                new Minimatch(`!${eventsDir}/**`, {}),
              ];

              const lookup: { [key: string]: string } = {};
              Object.entries(cache).forEach(([cachePath, value]) => {
                if (globs.every((mm) => mm.match(cachePath))) {
                  lookup[cachePath] = value;
                }
              });

              if (argv.verbose) {
                const combinedPaths: string[] = [];

                Object.entries(lookup).forEach(([path, _data]) => {
                  combinedPaths.push(path);
                });

                report.info(`Looking for events: ${eventMap.join('\n')}`);
                report.info(`Looking in module: ${moduleName}`);
                report.info(`Looking in files: ${combinedPaths.join('\n')}`);
              }

              // Check if file-per-event mode is active
              const isFilePerEvent = isFilePerEventMode(
                source.path,
                moduleName,
              );

              return Promise.all(
                eventMap.map((eventName) => {
                  // Build regex pattern based on mode
                  // In file-per-event mode, events can be called without module prefix
                  let pattern: string;
                  if (isFilePerEvent) {
                    // File-per-event mode: support both with and without module prefix
                    // Pattern matches: Module.eventName, [Module eventName, eventName(, [eventName
                    pattern = `(${moduleName}\\.${eventName}|\\[${moduleName} ${eventName}|${eventName}\\(|\\[${eventName})`;
                  } else {
                    // Legacy mode: only match with module prefix
                    pattern = `(${moduleName}\\.${eventName}|\\[${moduleName} ${eventName})`;
                  }
                  const re = new RegExp(pattern);
                  const results = Object.entries(lookup)
                    .map(([path, data]) => {
                      const results = findMatches(data, re);
                      return results.length ? [[path, results]] : [];
                    })
                    .flat();
                  return [eventName, Object.fromEntries(results)];
                }),
              ).then((results) => ({
                ...source,
                results: Object.fromEntries(results),
              }));
            }
            return source;
          }),
        ),
      );

      return sources.then((sources) => {
        report.tree(
          'sources',
          sources.map((source) => ({
            name: `${source.name} (${source.path})`,
            children: Object.entries(source.results).map(
              ([eventName, results]) => ({
                name: eventName,
                children:
                  Object.keys(results).length > 0
                    ? Object.entries(results).map(([matchFile, result]) => ({
                        name: `used in ${matchFile}: ${result.length}${
                          result.length === 1 ? ' time' : ' times'
                        }`,
                      }))
                    : [
                        {
                          name: `${logSymbols.error} no usage found`,
                        },
                      ],
              }),
            ),
          })),
        );

        const totalEvents = sources
          .map(({ results }) => Object.keys(results).length)
          .reduce(sum, 0);

        const missingEvents = sources
          .map(
            ({ results }) =>
              Object.values(results).filter(
                (missing) => Object.keys(missing).length === 0,
              ).length,
          )
          .reduce(sum, 0);

        if (missingEvents === 0) {
          if (totalEvents === 0) {
            report.error(
              'no events found in the avo file - please run avo pull',
            );
          } else {
            report.info(`${totalEvents} events seen in code`);
          }
        } else {
          report.info(
            `${
              totalEvents - missingEvents
            } of ${totalEvents} events seen in code`,
          );
        }
        if (missingEvents > 0) {
          report.error(
            `${missingEvents} missing ${
              missingEvents > 1 ? 'events' : 'event'
            }`,
          );
          report.tree(
            'missingEvents',
            sources.map((source) => ({
              name: `${source.name} (${source.path})`,
              children: Object.entries(source.results)
                .map(([eventName, results]) =>
                  Object.keys(results).length === 0
                    ? [
                        {
                          name: `${red(eventName)}: no usage found`,
                        },
                      ]
                    : [],
                )
                .flat(),
            })),
          );
          exitAfterInspectorFlush(1);
        }
      });
    })
    .catch((error) => {
      if (error.code === 'ENOENT') {
        report.error(
          "Avo file not found. Run 'avo pull' to pull latest Avo files.",
        );
      } else {
        throw error;
      }
    });
}

/// //////////////////////////////////////////////////////////////////////
// AUTH

function _getLoginUrl(callbackUrl: string): string {
  return `${api.authOrigin}/auth/cli?state=${encodeURIComponent(
    nonce,
  )}&redirect_uri=${encodeURIComponent(callbackUrl)}`;
}

function _getCallbackUrl(port?: number): string {
  if (port === undefined) {
    return 'urn:ietf:wg:oauth:2.0:oob';
  }
  return `http://localhost:${port}`;
}

// Errors Node raises when a VPN or proxy re-signs HTTPS traffic with a company
// root certificate that Node's own certificate list doesn't include.
const CERTIFICATE_ERROR_CODES = [
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
];

const NETWORK_ERROR_CODES = [
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
];

// What went wrong exchanging the browser's code for a login, in words the
// person can act on. The browser only ever shows "Could not authenticate the
// Avo CLI", so this is the one place the real reason is visible.
export function describeLoginFailure(err): string {
  // A request that got no response is rejected by responseToError as an
  // AvoError whose message is got's error object itself, so look there too.
  const cause =
    err?.original ?? (err?.message instanceof Error ? err.message : err);
  const code = cause?.code;
  const statusCode = err?.context?.response?.statusCode;
  const detail = cause?.message ?? String(cause);

  if (CERTIFICATE_ERROR_CODES.includes(code)) {
    return [
      `Could not finish logging in: the connection to ${api.apiOrigin} was not trusted (${code}).`,
      'This usually means a company VPN or proxy inspects HTTPS traffic. Try one of:',
      `  - log in off the VPN, or on another network`,
      `  - ${cmd('NODE_OPTIONS=--use-system-ca avo login')} (Node 22.15 or newer)`,
      `  - ${cmd('NODE_EXTRA_CA_CERTS=/path/to/company-root-ca.pem avo login')}`,
    ].join('\n');
  }
  if (NETWORK_ERROR_CODES.includes(code)) {
    const proxy = proxyUrlFor(api.apiOrigin);
    return [
      `Could not finish logging in: could not reach ${api.apiOrigin} (${code}).`,
      proxy != null
        ? `The request went through the proxy ${_redactProxyUrl(proxy)}. Check that it's reachable and allows ${api.apiOrigin}.`
        : `If your network only allows traffic through a proxy, set ${cmd(
            'HTTPS_PROXY',
          )} to its address and run ${cmd('avo login')} again.`,
    ].join('\n');
  }
  if (statusCode != null) {
    return `Could not finish logging in: Avo answered ${detail}. Run ${cmd(
      'avo login',
    )} again, and contact us if it keeps failing.`;
  }
  return `Could not finish logging in: ${detail}`;
}

function _getTokensFromAuthorizationCode(
  code: string | string[],
  callbackUrl: string,
): Promise<LastAccessToken> {
  return api
    .request('POST', '/auth/token', {
      origin: api.apiOrigin,
      json: {
        token: code,
        redirect_uri: callbackUrl,
      },
    })
    .then(
      (data: ApiTokenResult) => {
        if (!data.idToken && !data.refreshToken) {
          throw INVALID_CREDENTIAL_ERROR;
        }
        lastAccessToken = {
          expiresAt: Date.now() + data.expiresIn * 1000,
          ...data,
        };
        return lastAccessToken;
      },
      (err) => {
        throw new AvoError(describeLoginFailure(err), {
          original: err,
          exit: 1,
        });
      },
    );
}

function _respondWithRedirect(
  req: http.IncomingMessage,
  res: http.ServerResponse<http.IncomingMessage>,
  Location: string,
): Promise<void> {
  return new Promise<void>((resolve) => {
    res.writeHead(302, { Location });
    res.end();
    req.socket.destroy();
    resolve();
  });
}

function _extractAuthorizationCode(codeOrUrl: string): string {
  const input = codeOrUrl.trim();

  if (!input) {
    return input;
  }

  try {
    const parsedUrl = new URL(input);
    const code = parsedUrl.searchParams.get('code');
    if (code) {
      return code.trim();
    }
  } catch {
    // Not a full URL, fall back to parsing possible query-like input.
  }

  const query = input.includes('?')
    ? input.split('?').slice(1).join('?')
    : input;
  const code = new URLSearchParams(query).get('code');
  return code ? code.trim() : input;
}

function _loginWithoutLocalhost() {
  const callbackUrl = _getCallbackUrl();
  const authUrl = _getLoginUrl(callbackUrl);

  report.info(`Visit this URL on any device to login: ${new URL(authUrl)}`);

  open(authUrl);

  return inquirer
    .prompt([
      {
        type: 'input',
        name: 'codeOrUrl',
        message: 'Paste full redirect URL or code (value after code=):',
      },
    ])
    .then((answers) =>
      _getTokensFromAuthorizationCode(
        _extractAuthorizationCode(answers.codeOrUrl),
        callbackUrl,
      ).then((tokens) => ({
        user: jwt.decode(tokens.idToken),
        tokens,
      })),
    );
}

type FirebaseSignInProvider = 'custom' | 'google.com' | 'password';

type LoginResult = {
  user: {
    cli: boolean;
    iss: string;
    aud: string;
    auth_time: number;
    user_id: string;
    sub: string;
    iat: number;
    email: string;
    email_verified: boolean;
    firebase: {
      identities: object;
      sign_in_provider: FirebaseSignInProvider;
    };
  };
  tokens: {
    expiresAt: number;
    kind: string;
    idToken: string;
    refreshToken: string;
    expiresIn: string;
    isNewUser: boolean;
  };
};

function _loginWithLocalhost(port: number) {
  return new Promise((resolve, reject) => {
    const callbackUrl = _getCallbackUrl(port);
    const authUrl = _getLoginUrl(callbackUrl);

    let server = http.createServer((req, res) => {
      let tokens;
      const query = url.parse(req.url, true).query ?? {};

      if (query.state === nonce && isString(query.code)) {
        return _getTokensFromAuthorizationCode(query.code, callbackUrl)
          .then((result) => {
            tokens = result;
            return _respondWithRedirect(
              req,
              res,
              `${api.authOrigin}/auth/cli/success`,
            );
          })
          .then(() => {
            cancelWait();
            server.close();
            return resolve({
              user: jwt.decode(tokens.idToken),
              tokens,
            });
          })
          .catch((err) =>
            _respondWithRedirect(
              req,
              res,
              `${api.authOrigin}/auth/cli/error`,
            ).then(() => {
              // Stop waiting and say why: the browser page can't.
              cancelWait();
              server.close();
              reject(err);
            }),
          );
      }
      return _respondWithRedirect(req, res, `${api.authOrigin}/auth/cli/error`);
    });

    server = httpShutdown(server);

    server.listen(port, () => {
      report.info(`Visit this URL on any device to login: ${link(authUrl)}`);
      wait('Waiting for authentication...');

      open(authUrl);
    });

    server.on('error', () => {
      _loginWithoutLocalhost().then(resolve, reject);
    });
  });
}

function login(forceManual = false) {
  if (forceManual) {
    return _loginWithoutLocalhost();
  }
  return _getPort().then(_loginWithLocalhost, _loginWithoutLocalhost);
}

function logout(refreshToken: string): void {
  if (lastAccessToken.refreshToken === refreshToken) {
    lastAccessToken = {};
  }
  const tokens = conf.get('tokens');
  const currentToken = tokens.refreshToken;
  if (refreshToken === currentToken) {
    conf.delete('user');
    conf.delete('tokens');
  }
}

function parseForceFeaturesParam(forceFeatures: string | undefined): string[] {
  return forceFeatures?.split(',').map((it) => it.trim());
}

// Only execute yargs CLI if this file is run directly (not imported for testing)
// Skip execution if we're in a test environment
// Check multiple indicators that we're running under Jest
// When run via npm/yarn binary, process.argv[1] may point to a wrapper, so we check
// if cli.js is in the path or if we're not in a test environment
const isTestEnvironment =
  process.env.AVO_TEST_MODE ||
  process.env.JEST_WORKER_ID ||
  typeof jest !== 'undefined' ||
  process.argv.some((arg) => arg.includes('jest')) ||
  process.argv.some((arg) => arg.includes('jest.js'));

const isMainModule =
  !isTestEnvironment &&
  (process.argv[1]?.includes('cli.js') ||
    process.argv[1]?.includes('/avo') ||
    process.argv[1]?.endsWith('avo'));

if (isMainModule) {
  try {
    yargs(hideBin(process.argv)) // eslint-disable-line no-unused-expressions
      .usage('$0 command')
      .scriptName('avo')
      .version(pkg.version)
      .option('v', {
        alias: 'verbose',
        default: false,
        describe: 'make output more verbose',
        type: 'boolean',
      })
      .middleware((argv) => {
        // Not in prod: there the SDK logs say nothing useful to a user, and they
        // print raw property values.
        if (argv.verbose && inspectorEnv !== AvoInspectorEnv.Prod) {
          inspector.enableLogging(true);
        }
      })
      .command({
        command: 'track-install',
        describe: false,
        handler: async (argv) => {
          try {
            Avo.cliInstalled({
              userId_: installIdOrUserId(),
              cliInvokedByCi: invokedByCi(),
            }).catch((error) => {
              if (argv.verbose) {
                console.error('Request to track cli installed failed', error);
              }
            });
          } catch (error) {
            console.error(
              'Unexpected error failed to track cli installed',
              error,
            );
          }
        },
      })
      .command({
        command: 'init',
        describe: 'Initialize an Avo workspace in the current folder',
        handler: (argv) => {
          loadAvoJsonOrInit({ argv, skipPullMaster: false, skipInit: true })
            .then((json) => {
              if (json) {
                Avo.cliInvoked({
                  schemaId: json.schema.id,
                  schemaName: json.schema.name,
                  branchId: json.branch.id,
                  branchName: json.branch.name,
                  userId_: installIdOrUserId(),
                  cliAction: Avo.CliAction.INIT,
                  cliInvokedByCi: invokedByCi(),
                  force: undefined,
                  forceFeatures: undefined,
                });
                report.info(
                  `Avo is already initialized for workspace ${cyan(
                    json.schema.name,
                  )} (${file('avo.json')} exists)`,
                );
                if (libraryInterfaceSettingsOf(json).fileFilter === undefined) {
                  report.info(buildLibraryInterfaceFileFilterInfoLine());
                }
                return Promise.resolve();
              }

              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.INIT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              return requireAuth(argv as any, () =>
                init()
                  .then(writeAvoJson)
                  .then(() => {
                    report.info(
                      "Run 'avo pull' to pull analytics wrappers from Avo",
                    );
                  }),
              );
            })
            .catch(() => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.INIT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
            });
        },
      })
      .command({
        command: 'pull [source]',
        describe: 'Pull analytics wrappers from Avo workspace',
        builder: (yargs) =>
          yargs
            .option('branch', {
              describe: 'Name of Avo branch to pull from',
              type: 'string',
            })
            .option('f', {
              alias: 'force',
              describe:
                'Proceed ignoring the unsupported features for given source',
              default: false,
              type: 'boolean',
            })
            .option('forceFeatures', {
              describe:
                'Optional comma separated list of features to force enable, pass unsupported name to get the list of available features',
              default: undefined,
              type: 'string',
            })
            .option('libraryInterfaceFileFilter', {
              describe:
                'Which files codegen should emit for sources using a library interface, for this run only. Overrides the avo.json setting without changing it',
              choices: LIBRARY_INTERFACE_FILE_FILTER_VALUES,
              default: undefined,
              type: 'string',
            }),
        handler: (argv) => {
          const libraryInterfaceFileFilterOverride =
            argv.libraryInterfaceFileFilter === undefined
              ? undefined
              : parseLibraryInterfaceFileFilter(
                  argv.libraryInterfaceFileFilter,
                );
          loadAvoJsonOrInit({ argv, skipInit: false, skipPullMaster: false })
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.PULL,
                cliInvokedByCi: invokedByCi(),
                force: argv.f === true,
                forceFeatures: parseForceFeaturesParam(argv.forceFeatures),
              });
              requireAuth(argv as any, () => {
                if (argv.branch && json.branch.name !== argv.branch) {
                  return checkout(argv.branch, json)
                    .then((data) => getSource(argv, data))
                    .then(([source, data]) =>
                      pull(source, data, libraryInterfaceFileFilterOverride),
                    );
                }
                report.info(`Pulling from branch '${json.branch.name}'`);
                return getSource(argv, json).then(([source, data]) =>
                  pull(source, data, libraryInterfaceFileFilterOverride),
                );
              });
            })
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.PULL,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            });
        },
      })
      .command({
        command: 'checkout [branch]',
        aliases: ['branch'],
        describe: 'Switch branches',
        handler: (argv) =>
          loadAvoJsonOrInit({ argv, skipInit: false, skipPullMaster: false })
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.CHECKOUT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              report.info(`Currently on branch '${json.branch.name}'`);
              requireAuth(argv as any, () =>
                checkout(argv.branch, json).then(writeAvoJson),
              );
            })
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.CHECKOUT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            }),
      })
      .command({
        command: 'source <command>',
        describe: 'Manage sources for the current project',
        builder: (yargs) =>
          yargs
            .command({
              command: '$0',
              describe: 'List sources in this project',
              handler: (argv) => {
                loadAvoJsonOrInit({
                  argv,
                  skipInit: false,
                  skipPullMaster: false,
                })
                  .then((json) => {
                    Avo.cliInvoked({
                      schemaId: json.schema.id,
                      schemaName: json.schema.name,
                      branchId: json.branch.id,
                      branchName: json.branch.name,
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });

                    if (!json.sources || !json.sources.length) {
                      report.info(
                        `No sources defined in ${file('avo.json')}. Run ${cmd(
                          'avo source add',
                        )} to add sources`,
                      );
                      return;
                    }

                    report.info('Sources in this project:');
                    report.tree(
                      'sources',
                      json.sources.map((source) => ({
                        name: source.name,
                        children: [{ name: source.path }],
                      })),
                    );
                  })
                  .catch((error) => {
                    Avo.cliInvoked({
                      schemaId: 'N/A',
                      schemaName: 'N/A',
                      branchId: 'N/A',
                      branchName: 'N/A',
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });
                    throw error;
                  });
              },
            })
            .command({
              command: 'add [source]',
              describe: 'Add a source to this project',
              handler: (argv) => {
                loadAvoJsonOrInit({
                  argv,
                  skipInit: false,
                  skipPullMaster: false,
                })
                  .then((json) => {
                    Avo.cliInvoked({
                      schemaId: json.schema.id,
                      schemaName: json.schema.name,
                      branchId: json.branch.id,
                      branchName: json.branch.name,
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE_ADD,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });

                    requireAuth(argv as any, () => {
                      selectSource(argv.source, json).then(writeAvoJson);
                    });
                  })
                  .catch((error) => {
                    Avo.cliInvoked({
                      schemaId: 'N/A',
                      schemaName: 'N/A',
                      branchId: 'N/A',
                      branchName: 'N/A',
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE_ADD,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });
                    throw error;
                  });
              },
            })
            .command({
              command: 'remove [source]',
              aliases: ['rm'],
              describe: 'Remove a source from this project',
              handler: (argv) => {
                loadAvoJsonOrInit({
                  argv,
                  skipInit: false,
                  skipPullMaster: false,
                })
                  .then((json) => {
                    Avo.cliInvoked({
                      schemaId: json.schema.id,
                      schemaName: json.schema.name,
                      branchId: json.branch.id,
                      branchName: json.branch.name,
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE_REMOVE,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });

                    if (!json.sources || !json.sources.length) {
                      report.warn(
                        `No sources defined in ${file('avo.json')}. Run ${cmd(
                          'avo source add',
                        )} to add sources`,
                      );
                      return;
                    }

                    const getSourceToRemove = (argv, json) => {
                      if (argv.source) {
                        return Promise.resolve(
                          json.sources.find((source) =>
                            matchesSource(source, argv.source),
                          ),
                        );
                      }

                      const choices = json.sources.map((source) => ({
                        value: source,
                        name: source.name,
                      }));

                      return inquirer
                        .prompt({
                          type: 'list',
                          name: 'source',
                          message: 'Select a source to remove',
                          choices,
                          pageSize: 15,
                        })
                        .then((answer) => answer.source);
                    };

                    getSourceToRemove(argv, json).then((targetSource) => {
                      if (!targetSource) {
                        report.error(
                          `Source ${argv.source} not found in project.`,
                        );
                        return Promise.resolve();
                      }

                      return inquirer
                        .prompt([
                          {
                            type: 'confirm',
                            name: 'remove',
                            default: true,
                            message: `Are you sure you want to remove source ${targetSource.name} from project`,
                          },
                        ])
                        .then((answer) => {
                          if (answer.remove) {
                            const sources = (json.sources ?? []).filter(
                              (source) => source.id !== targetSource.id,
                            );
                            const newJson = { ...json, sources };
                            return writeAvoJson(newJson).then(() => {
                              // XXX ask to remove file as well?
                              report.info(
                                `Removed source ${targetSource.name} from project`,
                              );
                            });
                          }

                          report.info(
                            `Did not remove source ${targetSource.name} from project`,
                          );
                          return Promise.resolve();
                        });
                    });
                  })
                  .catch((error) => {
                    Avo.cliInvoked({
                      schemaId: 'N/A',
                      schemaName: 'N/A',
                      branchId: 'N/A',
                      branchName: 'N/A',
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.SOURCE_REMOVE,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });
                    throw error;
                  });
              },
            }),
        handler: () => {
          // Parent command - subcommands handle the actual logic
        },
      })
      .command({
        command: 'status [source]',
        describe: 'Show the status of the Avo implementation',
        handler: (argv) => {
          loadAvoJsonOrInit({ argv, skipInit: false, skipPullMaster: false })
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.STATUS,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              report.info(`Currently on branch '${json.branch.name}'`);
              return getSource(argv, json);
            })
            .then(([source, json]) => status(source, json, argv))
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.STATUS,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            });
        },
      })
      .command({
        command: 'merge main',
        aliases: ['merge master'],
        describe: 'Pull the Avo main branch into your current branch',
        builder: (yargs) =>
          yargs.option('f', {
            alias: 'force',
            describe: 'Proceed with merge when incoming branch is open',
            default: false,
            type: 'boolean',
          }),
        handler: (argv) => {
          loadAvoJsonOrInit({ argv, skipPullMaster: true, skipInit: false })
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.MERGE,
                cliInvokedByCi: invokedByCi(),
                force: json.force,
                forceFeatures: undefined,
              });

              return requireAuth(argv as any, () =>
                pullMaster(json).then(writeAvoJson),
              );
            })
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.MERGE,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            });
        },
      })
      .command({
        command: 'conflict',
        aliases: ['resolve', 'conflicts'],
        describe: 'Resolve git conflicts in Avo files',
        handler: (argv) =>
          pify(fs.readFile)('avo.json', 'utf8')
            .then((avoFile) => {
              if (hasMergeConflicts(avoFile)) {
                return requireAuth(argv as any, () =>
                  resolveAvoJsonConflicts(avoFile, {
                    argv,
                    skipPullMaster: false,
                  }).then((json) => {
                    Avo.cliInvoked({
                      schemaId: json.schema.id,
                      schemaName: json.schema.name,
                      branchId: json.branch.id,
                      branchName: json.branch.name,
                      userId_: installIdOrUserId(),
                      cliAction: Avo.CliAction.CONFLICT,
                      cliInvokedByCi: invokedByCi(),
                      force: undefined,
                      forceFeatures: undefined,
                    });
                    pull(null, json);
                  }),
                );
              }
              report.info(
                "No git conflicts found in avo.json. Run 'avo pull' to resolve git conflicts in other Avo files.",
              );
              const json = JSON.parse(avoFile);
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.CONFLICT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              return Promise.resolve(json);
            })
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.CONFLICT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            }),
      })
      .command({
        command: 'edit',
        describe: 'Open the Avo workspace in your browser',
        handler: (argv) => {
          loadAvoJsonOrInit({ argv, skipInit: false, skipPullMaster: false })
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.EDIT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });

              const { schema } = json;
              const schemaUrl = `https://www.avo.app/schemas/${schema.id}`;
              report.info(
                `Opening ${cyan(schema.name)} workspace in Avo: ${link(schemaUrl)}`,
              );
              open(schemaUrl);
            })
            .catch((error) => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.EDIT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              throw error;
            });
        },
      })
      .command({
        command: 'login',
        describe: 'Log into the Avo platform',
        builder: (yargs) =>
          yargs.option('force-manual', {
            alias: 'm',
            describe: 'Force manual login (copy-paste code)',
            type: 'boolean',
            default: false,
          }),
        handler: (argv) => {
          const command = () => {
            const user = conf.get('user');
            if (user) {
              report.info(`Already logged in as ${email(user.email)}`);
              return;
            }
            login(argv.forceManual)
              .then((result: LoginResult) => {
                conf.set('user', result.user);
                conf.set('tokens', result.tokens);

                Avo.signedIn({
                  userId_: result.user.user_id,
                  email: result.user.email,
                  authenticationMethod: Avo.AuthenticationMethod.CLI,
                });

                report.success(`Logged in as ${email(result.user.email)}`);
              })
              .catch((err) => {
                cancelWait();
                report.error(err?.message ?? String(err));
                process.exitCode = err?.exit ?? 1;
                Avo.signInFailed({
                  userId_: conf.get('avo_install_id'),
                  emailInput: '', // XXX this is not passed back here
                  signInError: Avo.SignInError.UNKNOWN,
                });
              });
          };

          loadAvoJson()
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.LOGIN,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            })
            .catch(() => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.LOGIN,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            });
        },
      })
      .command({
        command: 'logout',
        describe: 'Log out from the Avo platform',
        handler: () => {
          const command = () => {
            const user = conf.get('user');
            const tokens = conf.get('tokens');
            const currentToken = tokens.refreshToken;
            const token = currentToken;
            api.setRefreshToken(token);
            if (token) {
              logout(token);
            }
            if (token || user || tokens) {
              let msg = 'Logged out';
              if (token === currentToken) {
                if (user) {
                  msg += ` from ${bold(user.email)}`;
                }
              } else {
                msg += ` token "${bold(token)}"`;
              }
              report.log(msg);
            } else {
              report.log("No need to logout, you're not logged in");
            }
          };

          loadAvoJson()
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.LOGOUT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            })
            .catch(() => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.LOGOUT,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            });
        },
      })
      .command({
        command: 'whoami',
        describe: 'Shows the currently logged in username',
        handler: (argv) => {
          const command = () => {
            requireAuth(argv as any, () => {
              if (conf.has('user')) {
                const user = conf.get('user');
                report.info(`Logged in as ${email(user.email)}`);
              } else {
                report.warn('Not logged in');
              }
            });
          };

          loadAvoJson()
            .then((json) => {
              Avo.cliInvoked({
                schemaId: json.schema.id,
                schemaName: json.schema.name,
                branchId: json.branch.id,
                branchName: json.branch.name,
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.WHOAMI,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            })
            .catch(() => {
              Avo.cliInvoked({
                schemaId: 'N/A',
                schemaName: 'N/A',
                branchId: 'N/A',
                branchName: 'N/A',
                userId_: installIdOrUserId(),
                cliAction: Avo.CliAction.WHOAMI,
                cliInvokedByCi: invokedByCi(),
                force: undefined,
                forceFeatures: undefined,
              });
              command();
            });
        },
      })

      .demandCommand(1, 'must provide a valid command')
      .recommendCommands()
      .help().argv;
  } catch (err) {
    // Always log yargs errors for visibility (e.g., in tests)
    report.error(
      `yargs error: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Only exit if we're actually running as the main module
    if (isMainModule) {
      throw err;
    }
  }

  /// ///////////////// ////////
  // catch unhandled promises

  if (isMainModule) {
    process.on('unhandledRejection', exitOnUnhandledRejection);
  }
}
