import type { LinksFunction, MetaFunction } from '@remix-run/node';
import { Link } from '@remix-run/react';
import { useEffect, useRef, useState } from 'react';

import {
  ERROR_FIELDS,
  FIRST_MESSAGE_PAIR,
  GUARD_PAIR,
  HANDOFF_PAIR,
  INSTALL_PAIR,
  MAINTAINER_WHEEL,
  QUICKSTART_PAIR,
  RECOVERY_PAIR,
  REFERENCE_ROWS,
  STATUS_CODES,
  VERIFY_PAGE_PAIR,
  type CodePair,
  type CodeSample,
} from '../lib/conversations-docs/content';

import docsStylesUrl from '../styles/conversations-docs.css?url';

export const meta: MetaFunction = () => [
  { title: 'Conversations API & SDKs · teekirol' },
  {
    name: 'description',
    content:
      'Install and use the preview Teekirol Conversations API and SDKs for Node.js and Python against a separately provisioned local Conversations API or a mocked transport: authentication, verification, paging, durable recovery, the CLI journal and the eight-operation reference.',
  },
];

export const links: LinksFunction = () => [{ rel: 'stylesheet', href: docsStylesUrl }];

/** Section order, used by the contents navigation and the heading anchors. */
const CONTENTS = [
  { id: 'install', label: 'Install' },
  { id: 'authenticate', label: 'Authenticate and send' },
  { id: 'verify', label: 'Verify and page' },
  { id: 'handoff', label: 'Ask for an adviser' },
  { id: 'recover', label: 'Recover durable writes' },
  { id: 'quickstart', label: 'Resume the quickstart' },
  { id: 'reference', label: 'API reference' },
] as const;

type Language = 'node' | 'python';

/**
 * The Conversations SDK preview docs.
 *
 * The whole article is static: no loader, no action, no SDK import and no
 * request. Interactivity is limited to two enhancements that only run after
 * hydration — the language control and the per-sample copy buttons — so a
 * reader without JavaScript still gets both languages and every command.
 */
export default function ConversationsDocs() {
  const [hydrated, setHydrated] = useState(false);
  const [language, setLanguage] = useState<Language>('node');

  useEffect(() => {
    setHydrated(true);
  }, []);

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <div className="app-frame app-header-inner">
          <Link className="wordmark" to="/">
            <img src="/teekirol-mark.png" width={32} height={32} alt="" />
            teekirol
          </Link>
          <nav className="app-nav" aria-label="Primary">
            <Link className="app-nav-link" to="/">
              Home
            </Link>
            <Link className="app-nav-link" to="/docs/conversations" aria-current="page">
              Developer docs
            </Link>
          </nav>
        </div>
      </header>
      <main className="app-frame docs" id="main" tabIndex={-1}>
        <div className="docs-layout">
          <div className="docs-intro">
            <p className="docs-kicker">Preview</p>
            <h1 id="docs-title">Conversations API &amp; SDKs</h1>
            <p className="docs-lede">
              Start a support conversation, send one message, verify the customer, read the transcript and ask
              for an adviser from Node.js or Python. Both previews expose these same eight operations.
            </p>
            <p className="docs-note">
              These preview SDKs install from local artifacts, and the samples run against a separately
              provisioned local Conversations API or a mocked transport. Keep the credential on your backend.
              This page serves the documentation at a separate origin from that API.
            </p>
            <div className="docs-destinations">
              <a className="docs-destination" href="#reference">
                <span className="docs-destination-label">API reference</span>
                <span className="docs-destination-detail">
                  Eight operations with request rules, statuses and error fields
                </span>
              </a>
              <a className="docs-destination" href="#install">
                <span className="docs-destination-label">SDK quickstart</span>
                <span className="docs-destination-detail">Node.js 22 or newer · Python 3.12 or newer</span>
              </a>
            </div>
            <fieldset
              className="docs-language"
              disabled={!hydrated}
              aria-describedby="docs-language-hint"
            >
              <legend>Code language</legend>
              <div className="docs-language-options">
                <label className="docs-language-option">
                  <input
                    type="radio"
                    name="docs-language"
                    value="node"
                    checked={language === 'node'}
                    onChange={() => setLanguage('node')}
                  />
                  Node.js
                </label>
                <label className="docs-language-option">
                  <input
                    type="radio"
                    name="docs-language"
                    value="python"
                    checked={language === 'python'}
                    onChange={() => setLanguage('python')}
                  />
                  Python
                </label>
              </div>
            </fieldset>
            <p className="docs-language-hint" id="docs-language-hint">
              {hydrated ? 'Switches the paired samples.' : 'Both languages are shown, in full.'}
            </p>
          </div>

          <nav className="docs-contents" aria-labelledby="contents-heading">
            <h2 id="contents-heading">Contents</h2>
            <ol>
              {CONTENTS.map((item) => (
                <li key={item.id}>
                  <a href={`#${item.id}`}>{item.label}</a>
                </li>
              ))}
            </ol>
          </nav>

          <article className="docs-article" aria-labelledby="docs-title">
            <Heading id="install">Install</Heading>
            <p>
              The Node.js package is <code>@teekirol/conversations</code>, an ESM-only client for Node.js 22 or
              newer with no runtime dependencies. The Python distribution is{' '}
              <code>teekirol-conversations</code>, imported as <code>teekirol_conversations</code>, for Python
              3.12 or newer. It is async-only, and its one direct runtime requirement is{' '}
              <code>httpx&gt;=0.28.1,&lt;0.29</code>, locked to <code>httpx==0.28.1</code>.
            </p>
            <p>
              Install from a local artifact a maintainer packed, then run your own consumer against a fixture
              you control. Neither SDK ships a server, route, fixture or deployment.
            </p>
            <Samples pair={INSTALL_PAIR} language={language} hydrated={hydrated} />

            <Heading id="install-inputs" level={3}>
              Where the install inputs come from
            </Heading>
            <p>
              The Node.js tarball comes from a maintainer, who packs it from the SDK checkout. The Python inputs
              are reviewed files in that package: <code>locks/runtime.lock</code> is the hashed runtime closure
              and <code>locks/wheels-py312-runtime.sha256</code> (or the <code>py314</code> inventory) is the
              exact allowed wheel filename and digest set for your lane. <code>$SDK_INSTALL_LOCK</code> is the
              external direct-file requirement that pins the SDK wheel itself, and <code>$WHEELHOUSE</code> is
              the directory you populated once from the reviewed index. Never install Python packages from the
              checkout: a wheel built straight from it has no contract resource.
            </p>
            <div className="docs-samples">
              <CodeBlock sample={MAINTAINER_WHEEL} hidden={false} hydrated={hydrated} />
            </div>

            <Heading id="authenticate">Authenticate and send</Heading>
            <p>
              Three variables configure one identity. <code>TEEKIROL_URL</code> is the API origin only — no
              path, query or fragment — and must be HTTPS unless it is an explicit loopback address.{' '}
              <code>TEEKIROL_TOKEN</code> is the bearer credential <code>tkc_&lt;kid&gt;.&lt;secret&gt;</code>.{' '}
              <code>TEEKIROL_SUBJECT</code> is a stable pseudonym your backend derives from its own signed-in
              session; it is never an email, phone number or booking reference.
            </p>
            <p>
              Build one client per credential and subject: both are immutable, and neither SDK ever sends a
              request to another origin.
            </p>
            <Samples pair={FIRST_MESSAGE_PAIR} language={language} hydrated={hydrated} />
            <p>
              <code>startConversation</code> sends exactly <code>{'{}'}</code> with the{' '}
              <code>Idempotency-Key</code> you kept, and returns 201 with the <code>conversationId</code>.{' '}
              <code>sendMessage</code> sends exactly <code>clientMessageId</code> and <code>text</code>, and
              returns 202 with a <code>messageId</code> and <code>acceptedAt</code>. A 202 is durable,
              recoverable intake: it is not verification, a model reply, an adviser or a delivery. The message
              text above is synthetic.
            </p>

            <Heading id="verify">Verify and page</Heading>
            <p>
              Read state before anything protected. <code>getConversation</code> reports <code>access</code> (
              <code>empty</code>, <code>locked</code> or <code>verified</code>),{' '}
              <code>verificationState</code> and the public <code>challenge</code> only while one is
              answerable. Submit proof only for a current, non-null challenge: send its{' '}
              <code>challengeId</code> with a submission ID you create and keep, and read the{' '}
              <code>outcome</code> (<code>verified</code>, <code>mismatched</code>, <code>locked</code> or{' '}
              <code>expired</code>).
            </p>
            <p>
              A verdict can change authorization, so read state again and require{' '}
              <code>access: verified</code> before listing. Listing takes an optional <code>limit</code> from 1
              to 100 (server default 50) and the opaque <code>nextCursor</code> from the previous page: pass
              the same limit or omit it, and continue until <code>nextCursor</code> is null. Never parse,
              build, extend or compare a cursor: it is authenticated and encrypted, and it expires 15 minutes
              after the first page.
            </p>
            <p>
              Supply a function that reads the proof code from protected input, such as a hidden terminal
              prompt or a server-side input handler. Keep the code out of command-line arguments, environment
              variables, logs and journals.
            </p>
            <Samples pair={VERIFY_PAGE_PAIR} language={language} hydrated={hydrated} />
            <p>
              Pass the conversation ID returned by start and your two callbacks to <code>verifyAndRead</code>{' '}
              in Node.js or <code>verify_and_read</code> in Python. If the proof response is lost, recover with
              the original conversation, challenge and submission IDs using the bodyless method below. The
              installed quickstart reads proof from standard input and hides it in an interactive terminal.
            </p>

            <Heading id="handoff">Ask for an adviser</Heading>
            <p>
              <code>requestHandoff</code> is explicit: it sends exactly <code>{'{}'}</code>, requires both{' '}
              <code>conversations:read</code> and <code>conversations:send</code>, and no model reply ever
              creates a handoff. An <code>empty</code> or <code>locked</code> conversation returns 403{' '}
              <code>verification_required</code>, a terminal case or handoff returns 409{' '}
              <code>handoff_closed</code>, and a repeated authorized request returns the same open row rather
              than a second transfer. Report the returned <code>status</code> instead of assuming an operator
              picked the case up.
            </p>
            <Samples pair={HANDOFF_PAIR} language={language} hydrated={hydrated} />

            <Heading id="recover">Recover durable writes</Heading>
            <p>
              Persist every identifier before the call that consumes it: the start key K, the conversation C,
              the client message M, the challenge H and the submission S. Neither SDK retries, replays a body,
              or stores text, a code, a token or a subject. Recovery is explicit and exact.
            </p>
            <ul>
              <li>Ambiguous start: repeat <code>startConversation</code> with the identical start key.</li>
              <li>
                Ambiguous send: call only <code>retryMessage</code>; it is bodyless and never carries the text.
              </li>
              <li>
                Ambiguous proof: call only <code>retryVerification</code>; it performs no second provider
                attempt and never carries the code.
              </li>
              <li>
                409 <code>intake_not_committed</code> or 422 <code>content_refused</code>: a definitive refusal.
                Re-read state, retire M, then ask for fresh text under a fresh M.
              </li>
              <li>
                409 <code>verification_unavailable</code>: unknown, expired, retired or locked H, or a binding
                that no longer matches. Re-read state, retire H and S, and take a fresh code under a fresh S
                only while the challenge is still answerable.
              </li>
              <li>
                409 <code>replay_unavailable</code> on start: the key is retired or spent, and it cannot return
                a conversation. A fresh key is only for a genuinely new customer session, never for recovery of
                an ambiguous start. On send or a bodyless message retry, the original conversation and message
                pair has no recoverable replay, because the preview replay window expired or, on send, replay
                evidence is unusable. Stop automatic recovery for those IDs and keep them for investigation: do
                not resend the text under either the same or a new message ID, and do not open a replacement
                conversation.
              </li>
              <li>
                429 <code>rate_limited</code> and 503 <code>temporarily_unavailable</code>: honor the
                server&rsquo;s integer <code>Retry-After</code> when it supplies one before any retry, and
                never retransmit a body to recover.
              </li>
            </ul>
            <p>
              A request that already committed keeps its answer. The same K returns an identical 201 body and{' '}
              <code>Location</code>. A bodyless <code>retryMessage</code> returns the preserved receipt and{' '}
              <code>acceptedAt</code> for the same authorized read-plus-send identity, and can finish that M
              once. A bodyless <code>retryVerification</code> returns the persisted verdict only within its
              effective deadline, for the current H and the same authorized tuple; a spent start key, a
              submission past its deadline or a binding that no longer matches is a 409, not a new answer.
              Recovery never invents an identifier, and it never resends a body.
            </p>
            <Samples pair={RECOVERY_PAIR} language={language} hydrated={hydrated} />
            <p>
              Both SDKs report one typed failure with the same fields, and both set{' '}
              <code>commitUnknown</code> only when a dispatched write may have landed. That flag, not the status
              alone, tells you whether an exact recovery is the right next call — after any server-supplied
              delay, and without a resent body.
            </p>
            <Samples pair={GUARD_PAIR} language={language} hydrated={hydrated} />

            <Heading id="quickstart">Resume the quickstart</Heading>
            <p>
              The installed <code>teekirol-conversations-quickstart</code> drives one attempt through the same
              flow and journals its position, so a resume replays the writes it already retained — the
              identical start key, or a bodyless message or proof retry — instead of retyping them.{' '}
              <code>--state PATH</code> starts new work and creates the journal exclusively;{' '}
              <code>--resume PATH</code> continues an existing journal with the same origin, credential and
              subject.
            </p>
            <p>
              Give every attempt its own directory you own with mode 0700, and let exactly one process and one
              SDK own it. The journal is mode 0600 and holds the canonical origin, the phase and the opaque
              identifiers it has learned — never text, a proof code, a token or a subject — and a resume against
              a different origin is refused. The Python quickstart locks the attempt directory for the whole
              invocation; the Node quickstart relies on your single-process discipline.
            </p>
            <Samples pair={QUICKSTART_PAIR} language={language} hydrated={hydrated} />
            <ul>
              <li>
                <code>0</code> — a verified page was read, a durable adviser request was already open (
                <code>requested</code> or <code>accepted</code>), or <code>--help</code> was asked for.
              </li>
              <li>
                <code>2</code> — fresh input or assisted recovery is required.
              </li>
              <li>
                <code>75</code> — the response was ambiguous or the invocation budget ran out; the saved state
                is resumable.
              </li>
              <li>
                <code>1</code> — configuration, journal, authorization or unexpected failure.
              </li>
            </ul>

            <Heading id="reference">API reference</Heading>
            <p>
              Every path below is complete, with the <code>/v1/conversations</code> prefix expanded. The Node.js
              method name is also the contract <code>operationId</code>. Each request sends{' '}
              <code>Authorization: Bearer tkc_&lt;kid&gt;.&lt;secret&gt;</code>, <code>X-Teekirol-Subject</code>{' '}
              and <code>Accept: application/json</code>; each answer is JSON with{' '}
              <code>Cache-Control: no-store</code> and an <code>X-Request-Id</code>. Request bodies are closed:
              unknown fields are a 400 <code>invalid_request</code>.
            </p>
            <div
              className="docs-table-scroll"
              role="region"
              aria-label="Eight Conversations operations"
              tabIndex={0}
            >
              <table aria-labelledby="reference">
                <thead>
                  <tr>
                    <th scope="col">Node.js</th>
                    <th scope="col">Python</th>
                    <th scope="col">Method</th>
                    <th scope="col">Path</th>
                    <th scope="col">Success</th>
                    <th scope="col">Request body</th>
                    <th scope="col">Scope</th>
                  </tr>
                </thead>
                <tbody>
                  {REFERENCE_ROWS.map((row) => (
                    <tr key={row.node}>
                      <th scope="row">
                        <code>{row.node}</code>
                      </th>
                      <td>
                        <code>{row.python}</code>
                      </td>
                      <td>{row.method}</td>
                      <td>
                        <code>{row.path}</code>
                      </td>
                      <td>{row.success}</td>
                      <td>{row.body}</td>
                      <td>
                        <code>{row.scopes}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Heading id="error-fields" level={3}>
              Error fields
            </Heading>
            <p>
              Both SDKs raise the same failure shape. Python spells the last three attributes{' '}
              <code>request_id</code>, <code>retry_after_seconds</code> and <code>commit_unknown</code>, and
              reports <code>operation</code> as the wire <code>operationId</code>, so a Python failure names{' '}
              <code>sendMessage</code> rather than <code>send_message</code>. A status of <code>0</code> means no
              usable response arrived: local input, an abort or a transport failure. For an out-of-contract HTTP
              response, both clients report <code>invalid_response</code> with the actual HTTP status. A code
              that arrives with an unexpected status, an envelope that is not exactly{' '}
              <code>{'{error:{code,requestId}}'}</code>, or a request ID that disagrees with{' '}
              <code>X-Request-Id</code> is reported as <code>invalid_response</code> and is never treated as a
              trusted verdict. Messages never contain the token, the text or the proof.
            </p>
            <div
              className="docs-table-scroll"
              role="region"
              aria-label="Error fields"
              tabIndex={0}
            >
              <table aria-labelledby="error-fields">
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Type</th>
                    <th scope="col">Meaning</th>
                  </tr>
                </thead>
                <tbody>
                  {ERROR_FIELDS.map((row) => (
                    <tr key={row.field}>
                      <th scope="row">
                        <code>{row.field}</code>
                      </th>
                      <td>
                        <code>{row.type}</code>
                      </td>
                      <td>{row.meaning}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Heading id="error-codes" level={3}>
              Status and error codes
            </Heading>
            <p>
              Failures use exactly <code>{'{error:{code,requestId}}'}</code>, where <code>requestId</code>{' '}
              equals the <code>X-Request-Id</code> header. Client-side failures add{' '}
              <code>invalid_input</code>, <code>aborted</code>, <code>network_error</code> and{' '}
              <code>invalid_response</code>, which no server sends.
            </p>
            <div
              className="docs-table-scroll"
              role="region"
              aria-label="Statuses and error codes"
              tabIndex={0}
            >
              <table aria-labelledby="error-codes">
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">Codes</th>
                  </tr>
                </thead>
                <tbody>
                  {STATUS_CODES.map((row) => (
                    <tr key={row.status}>
                      <th scope="row">
                        <code>{row.status}</code>
                      </th>
                      <td>
                        <code>{row.codes}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <Heading id="wire-details" level={3}>
              Wire details
            </Heading>
            <ul>
              <li>
                <code>startConversation</code> and <code>requestHandoff</code> send exactly{' '}
                <code>{'{}'}</code>; start also sends <code>Idempotency-Key</code>. The two message and proof
                writes send exactly their named JSON fields.
              </li>
              <li>
                <code>retryMessage</code>, <code>retryVerification</code> and both GETs send zero body bytes.
                Any bytes, including <code>{'{}'}</code>, are a 400 <code>invalid_request</code>, and{' '}
                <code>Content-Type</code> is never required for them.
              </li>
              <li>
                Send-time error codes differ between the pinned previews. The newer Node and API revision also
                documents send-time 403 <code>verification_required</code> (the named case no longer proves
                current access) and send-time 409 <code>intake_not_committed</code> (a late send for a retired
                message ID); the provisional Python contract lists only <code>insufficient_scope</code> for 403
                there. Both SDKs report the typed code the server returns, so trust the code rather than the
                edition.
              </li>
              <li>
                Paging is the same in both: pass the opaque <code>cursor</code> from the previous page with the
                same limit or none, and never parse, build or re-encode either value. Both SDKs build the query
                and encode it for you.
              </li>
              <li>
                Every Node.js call accepts an optional <code>AbortSignal</code> through <code>signal</code> and
                reports an abort as <code>aborted</code>. Python's client <code>timeout</code> produces the typed{' '}
                <code>aborted</code> as well, while cancelling the task externally propagates{' '}
                <code>asyncio.CancelledError</code> after cleanup.
              </li>
              <li>
                429 and 503 responses carry an integer <code>Retry-After</code> in seconds when the server
                supplies one; each SDK parses only that integer, reports <code>null</code> otherwise, and
                never retries on its own.
              </li>
            </ul>
          </article>
        </div>
      </main>
    </>
  );
}

/**
 * A section or subsection heading with its own fragment link.
 *
 * The heading itself takes programmatic focus, so a document navigation to its
 * fragment lands the reading position on the target. The link is a real anchor
 * so it can be copied, bookmarked and reached by keyboard; its label names the
 * heading instead of reading as a lone `#`.
 */
function Heading({ id, level = 2, children }: { id: string; level?: 2 | 3; children: string }) {
  const Tag = level === 2 ? 'h2' : 'h3';
  return (
    <Tag id={id} tabIndex={-1}>
      {children}
      <a className="docs-anchor" href={`#${id}`} aria-label={`Link to ${children}`}>
        #
      </a>
    </Tag>
  );
}

/**
 * One paired sample. Both languages are server-rendered; after hydration the
 * control's value hides the other one, and focus stays on the radio.
 */
function Samples({
  pair,
  language,
  hydrated,
}: {
  pair: CodePair;
  language: Language;
  hydrated: boolean;
}) {
  return (
    <div className="docs-samples">
      <CodeBlock sample={pair.node} hidden={hydrated && language !== 'node'} hydrated={hydrated} />
      <CodeBlock
        sample={pair.python}
        hidden={hydrated && language !== 'python'}
        hydrated={hydrated}
      />
    </div>
  );
}

/**
 * One labeled, keyboard-scrollable code sample.
 *
 * The copy button is the only hydrated control here. It writes the exact static
 * string, not the rendered text, keeps focus on itself, and on failure selects
 * the code so a manual copy works while the instructions stay visible.
 */
function CodeBlock({
  sample,
  hidden,
  hydrated,
}: {
  sample: CodeSample;
  hidden: boolean;
  hydrated: boolean;
}) {
  const codeRef = useRef<HTMLElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  async function copy() {
    try {
      if (typeof navigator.clipboard?.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(sample.text);
      setCopyState('copied');
    } catch {
      const node = codeRef.current;
      if (node !== null) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setCopyState('failed');
    }
  }

  return (
    <div className="docs-sample" hidden={hidden}>
      <div className="docs-sample-head">
        <p className="docs-sample-title">{sample.label}</p>
        <p className="docs-sample-caption">{sample.caption}</p>
        {hydrated ? (
          <button
            type="button"
            className="docs-copy"
            onClick={copy}
            aria-label={`Copy the ${sample.label} sample`}
          >
            Copy
          </button>
        ) : null}
      </div>
      <div
        className="docs-code-scroll"
        role="region"
        aria-label={`${sample.label} sample`}
        tabIndex={0}
      >
        <pre>
          <code ref={codeRef}>{sample.text}</code>
        </pre>
      </div>
      <p className="docs-copy-status" role="status">
        {copyState === 'copied'
          ? 'Copied the sample text.'
          : copyState === 'failed'
            ? 'Copy failed. The code is selected: press Ctrl+C, or Command+C on macOS, to copy it.'
            : ''}
      </p>
    </div>
  );
}
