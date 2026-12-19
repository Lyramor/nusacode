/**
 * "Sign in with NusaGate" as an ACP `authenticate` call. The PKCE flow itself is lib/login.ts,
 * the same one /login and /setup use; this file only decides how the consent page reaches the
 * user and where a pasted redirect can come from.
 *
 * The consent URL goes to the client as a URL elicitation when it supports one, so the client
 * opens it on the user's machine (T3 Code asks first). Otherwise this server opens the browser
 * itself, which is right when client and server share a machine, and logs the URL to stderr.
 *
 * The loopback callback only works when the browser runs on the same machine as this server.
 * For a remote server, NusaGate's doc asks for a paste fallback: the user copies the address
 * the browser ended up on (the failed 127.0.0.1 page) and hands it back. A client can do that
 * through a form elicitation, when it supports forms, or through `_nusacode/sign_in/redirect`.
 * Whichever arrives first, the loopback or a paste, wins; the state check in codeFrom applies
 * to both.
 */
import { randomUUID } from "node:crypto";
import type { CreateElicitationRequest, CreateElicitationResponse } from "@agentclientprotocol/sdk/unstable";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { openUrl, signInWithBrowser } from "../login.ts";
import { saveApiKey } from "../credentials.ts";
import { authRequired, trustApiKey } from "./nusacode.ts";

export const PASTE_METHOD = "_nusacode/sign_in/redirect";

/** Long enough to sign up for an account on the way; the listener must not outlive a forgotten attempt. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

type RequestOptions = { cancellationSignal?: AbortSignal; stopWaitingOnCancel?: boolean };

export type SignInClient = {
  createElicitation(params: CreateElicitationRequest, options?: RequestOptions): Promise<CreateElicitationResponse>;
  completeElicitation(params: { elicitationId: string }): Promise<void>;
};

/** Redirect URLs pasted through PASTE_METHOD, handed to the sign-in that is waiting for one. */
export class PastedRedirects {
  private waiting: ((url: string) => void) | null = null;

  wait(signal: AbortSignal): Promise<string> {
    return new Promise((resolve) => {
      const take = (url: string) => resolve(url);
      this.waiting = take;
      signal.addEventListener(
        "abort",
        () => {
          if (this.waiting === take) this.waiting = null;
        },
        { once: true },
      );
    });
  }

  /** False when no sign-in is waiting, so the client can say so. */
  give(url: string): boolean {
    const take = this.waiting;
    if (!take) return false;
    this.waiting = null;
    take(url);
    return true;
  }
}

export type SignInOptions = {
  client: SignInClient;
  /** The `authenticate` request, which the elicitations are scoped to. */
  requestId: string | number | null;
  /** Aborted when the client cancels `authenticate`. */
  signal?: AbortSignal;
  elicitation: { url: boolean; form: boolean };
  pasted: PastedRedirects;
  home: string;
  // Seams for tests.
  signIn?: typeof signInWithBrowser;
  open?: (url: string) => void;
  log?: (line: string) => void;
  timeoutMs?: number;
};

const CONSENT_MESSAGE = "Approve NusaCode on nusagate.com to sign in.";
const PASTE_MESSAGE =
  "Approve NusaCode in your browser. If the browser is on another computer, it ends on a page that won't load: paste that page's address here.";

export async function signInForAcp(opts: SignInOptions): Promise<void> {
  const signIn = opts.signIn ?? signInWithBrowser;
  const open = opts.open ?? openUrl;
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const declined = new AbortController();
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
  const signal = AbortSignal.any([declined.signal, timeout, ...(opts.signal ? [opts.signal] : [])]);
  // Ends whatever the client is still showing once the sign-in is over, one way or another.
  const finished = new AbortController();
  const request: RequestOptions = { cancellationSignal: finished.signal, stopWaitingOnCancel: true };
  const elicitationId = randomUUID();
  let urlSent = false;

  const show = (url: string) => {
    log(`nusacode: sign in with NusaGate at ${url}`);
    if (!opts.elicitation.url) {
      open(url);
      return;
    }
    urlSent = true;
    opts.client
      .createElicitation({ mode: "url", requestId: opts.requestId, elicitationId, url, message: CONSENT_MESSAGE } as CreateElicitationRequest, request)
      .then(
        // The user wouldn't open the page, so nothing is coming back from the browser.
        (answer) => {
          if (answer.action !== "accept") declined.abort();
        },
        // The client can't show it after all: open it here instead.
        () => {
          if (finished.signal.aborted) return;
          urlSent = false;
          open(url);
        },
      );
  };

  const manual = () =>
    new Promise<string>((resolve) => {
      opts.pasted.wait(finished.signal).then(resolve);
      if (!opts.elicitation.form) return;
      opts.client
        .createElicitation(
          {
            mode: "form",
            requestId: opts.requestId,
            message: PASTE_MESSAGE,
            requestedSchema: {
              type: "object",
              properties: { redirect: { type: "string", title: "Address the browser ended on" } },
              required: ["redirect"],
            },
          } as CreateElicitationRequest,
          request,
        )
        .then(
          (answer) => {
            const redirect = answer.action === "accept" ? (answer.content as { redirect?: unknown } | null | undefined)?.redirect : undefined;
            if (typeof redirect === "string" && redirect.trim()) resolve(redirect);
            // A dismissed form is not a cancelled sign-in: the browser may still come back.
          },
          () => {},
        );
    });

  try {
    const key = await signIn(show, { manual, signal });
    if (!saveApiKey(opts.home, key)) {
      throw RequestError.internalError(undefined, "auth.json could not be read, so the key was not saved. Fix or remove it, or set NUSAGATE_API_KEY.");
    }
    // NusaGate issued this key a moment ago, so the next session/new needn't ask about it.
    trustApiKey(key);
    if (urlSent) await opts.client.completeElicitation({ elicitationId }).catch(() => {});
  } catch (err) {
    if (err instanceof RequestError) throw err;
    if (timeout.aborted) throw authRequired("Sign-in took too long. Try again.");
    if (signal.aborted) throw authRequired("Sign-in was cancelled.");
    throw authRequired(err instanceof Error ? err.message : String(err));
  } finally {
    finished.abort();
  }
}
