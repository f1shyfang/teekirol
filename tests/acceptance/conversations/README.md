# Conversations acceptance entry point

`run.mjs` maps the thirteen acceptance groups of
[the approved plan](../../../docs/conversations-api-sdk-plan.md#acceptance-entry-points-and-independent-oracles)
to the checked-in local runners. It creates no fixture, opens no connection and installs nothing:
each group is a command this directory already ships, run one at a time, in the listed order, with
an explicit environment. Every unit is reported with one of five distinct standings:

| Standing | Meaning |
| --- | --- |
| **FULL** | every observation the plan asks of the group is mapped here and passed — the only group pass |
| **PARTIAL** | the wired commands cover the unit's declared subset only; the group is unfinished |
| **PAUSED** | the group's matrix needs checks that are stopped here; nothing is mapped and nothing is ever invoked |
| **MISSING** | no approved mapping exists here for the group's matrix; nothing is invoked |
| **SUBSET** | an ordinary local lane; it is never a group and never a group pass |

```sh
pnpm test:conversations                              # the full gate: all thirteen groups
pnpm test:conversations --group retention            # one named group
pnpm test:conversations --subset bootstrap           # one documented ordinary subset
pnpm test:conversations --list                       # groups, subsets and their exact variables
TSC=/abs/path/to/tsc pnpm test:conversations --subset fresh-sdk   # the standalone compiler, explicit
```

## What each group is worth here

| Group | Standing | Wired command | What it does not cover |
| --- | --- | --- | --- |
| `origin-cutover` | partial | `bash rehearse-cutover.sh` for the SQL half, plus `http-fixture-acceptance.mjs --mounted-origin-rollout` on its own fresh pair for the application half: one literal loopback port reused in order by the approved previous fence-aware tree flag off (`CONVERSATIONS_HTTP_COMPATIBLE_TREE`, read once at lane start — Git HEAD at the pinned commit, its compiled main present, and its artifact digest printed beside this checkout's), this checkout's enabled candidate, that previous tree flag off as a rollback, and this checkout's enabled candidate again, each of the four read from `/proc` (the interpreter it runs and the entry its own argv names) and required to be a distinct process before any scored legacy or SDK traffic goes through it — read after its own readiness answer, and for the handed-over writer after the predecessor Guardrails policy revision has published, with no claim made about the readiness and policy requests that reach a process before that check — with a real `SIGTERM` exit without escalation and an `ECONNREFUSED` on the port it bound as the hard prerequisite of starting the next writer — a missing prerequisite stops the lane on one fixed diagnostic and claims nothing after it, and this checkout's principal is provisioned with no listener of the lane alive, between the old termination and the enabled listener. Both flag-off processes are handed one private `CONCIERGE_CHAT_SESSION_FILE` of the lane's own, an input both revisions already read, so the legacy pilot surface is exercised where it lives — one ordinary web-chat session with its own conversation read back under the exact session header, resumed by the rollback process, and fresh legacy traffic beside it. The Conversations surface holds one admitted turn at its stable awaiting-verification state across the two process changes, replays its exact start key and bodyless receipt retry after re-enable without entering the provider, and then finishes it with one ordinary proof of the exact challenge that candidate issued: the reads after it are one verified verdict, one completion, one published reply, the released slot, the same single receipt and exactly one matched provider proof with no further issue | no process supervision, no live traffic move and no queued-workload replay in the SQL rehearsal, which stays untouched and separate; the mounted lane claims no principal revocation, no drained or NOLOGIN role, no quarantine, no writer-generation barrier, no in-flight drain, no stale-lease takeover, no pre-fence SQL writer and no reconciled queued operation, and the proof that finishes the held turn is pending verification recovery followed by an ordinary new proof of a challenge the lane's own candidate issued — never the reconciliation of a preexisting pending, in-flight or unknown legacy mutation |
| `booking-fence` | partial | `http-fixture-acceptance.mjs`: the ordinary held appointment and its follow-up, the change decline, the explicit handoff and the zero-booking observation — an absent file at a named private ledger path, reported unmeasured and skipped when no such path is named. The same command also measures an independently provisioned shared fixture when this group alone is given the five optional, all-or-none `CONVERSATIONS_HTTP_BOOKING_*` values below: authenticated `/readyz` with its recorder ready for this run's uuid, the authenticated ordinary booking read of the seeded booking, the fixture's own realized operations, charges and counters or the honestly observed absence of its snapshot, this run's rows of its insert-only invocation ledger on a separate read-only auditor connection, and the application's own proposal and operation counts, in one statement scoped to the company, the sampling step's own conversation and the case it is bound to — the SDK lane's case at the held booking reply and at its own adviser request with its replay, the `curl` lane's case at its verified read, its declined change and its explicit handoff with its replay — each required to be zero, with the run's invocation rows compared run-wide and never attributed to a case | the broader invocation, operator, recovery and legacy matrix stays owed: the manual-outcome route with an eligible operator, the engine paths that would propose and execute a change, the reconciliation of an operation this fixture never realized, the per-path invocation counts, the lookup-only lanes and the one legacy confirmed change with its matching provider reference and single charge after restart. The shared fixture measurement realizes no booking write, so it claims a zero delta and nothing about an applied change or a taken charge; legacy Pilot/Team/Coach commands are separate lanes and no external or production provider is provisioned |
| `scope-and-bootstrap` | **paused** | — (never invoked) | its matrix needs the interrupted session-namespace and cross-owner adversarial verification steps, which are stopped: guessed private session ids both ways, duplicate K/M/S across subjects, two tenants and endpoints, rotated/revoked/expired kids and their foreign SQL and audit effects. The ordinary startup journeys live in the `bootstrap` subset, never here |
| `intake-crashes` | partial | `durable-worker-acceptance.mjs`, plus `http-fixture-acceptance.mjs --mounted-intake` on its own fresh pair: the genuine admitted `202` dropped after its body with its committed receipt, immutable witness, checkpoint and occupied turn read back from the driver's own connection, the same `K` answered as an equal pair of concurrent replays and the same `M` as a second equal pair, one call per **real compiled listener** each, during held proof — replays of rows the lane had already committed, not first contentions on new rows (same conversation, same instant, same receipt, four distinct request ids, nothing added) — both old listeners proved closed before a fresh compiled process starts against the same fixture authority, the identical start key and the exact bodyless receipt retry, one proof with exactly one durable held publication and one completed continuation, and the ordinary read of that finalized transcript dropped and retried to the same message identities; provider counts on its own ledger connection — exactly one issue entry and one proof entry, one realized acceptance under one issue key and one matched result — and no booking write at a private run path that was named and really held none (reported unmeasured and skipped otherwise); plus `http-fixture-acceptance.mjs --mounted-first-writer` on a fresh pair of its own: the **first contentions of new rows** over two compiled listeners, each predetermined pair released only once both requests had reached their own Fetch — a tenant with no conversation at all, one start key presented twice at once (two `201`, one conversation and one created instant, exactly one committed start), that conversation's first message id presented twice at once (two `202`, one receipt and acceptance instant, one admission, one witness/checkpoint and the one occupied turn, nothing published), and a second first conversation whose own first turn is contended by two distinct valid first messages (one `202`, one contract-typed `409 turn_pending` with its own request id, one owned intake block, nothing at all for the refused `M`) — then both listeners closed and one ordinary process restarted, with both start keys replaying their own conversation and instant and both admitted messages recovered by the exact bodyless receipt retry, identities unchanged; one occupied turn, one issued prompt and no reply per conversation, one realized issuance per conversation and no proof entry | two different start keys racing for one new conversation, two unequal first messages racing where a committed predecessor already holds the turn, pretrim length, the equal-redaction conflict, a proof-in-text refusal, a checkpoint rollback and a killed intake transaction stay owed; a dropped answer proves a committed write is recoverable, not that an unfinished one rolls back, no final reply is lost, and the first-writer mode ends at each held first turn without a proof or a publication — its barrier measures one local pre-Fetch dispatch checkpoint and two real deliveries, not simultaneous socket arrival or an overlap inside the database transactions |
| `single-turn` | partial | `single-turn-acceptance.mjs`: two separate short-lived compiled processes, each on the preparation-only foundation, present two distinct valid `M` of one owner with no drain running — one `202`, one audited `409 turn_pending`, only the winner's receipt and exact occupied turn, no losing `M` rows and zero provider calls — then a fresh process replays the exact winner and changes no durable fact. Separately `http-fixture-acceptance.mjs --mounted-single-turn` on its own fresh pair: one ordinary turn held at its stable awaiting-verification state (challenge active, no proof sent), a distinct valid `M` and the exact winner replay delivered together — one ordinary receipt, the typed `409 turn_pending`, exactly one owned `turn_pending` audit, no receipt/turn/fingerprint for the refused `M`, winner still sole occupant — then a valid proof whose committed `200` is dropped, the persisted verdict/completion/slot read back before and after a real restart of the compiled listener, the exact bodyless proof retry twice, exactly one finalized reply with one completed grant and the slot released, and finally the previously refused `M` admitted exactly once, its receipt compared with that answer, its slot still its own or already released only with its publication committed in the same read, and its own ordinary publication under that receipt's message id; the provider's own ledger is read immediately after the verified `200` and again after both retries, and holds exactly one proof entry and one matched result throughout; and, separately, `fixture-read-acceptance.mjs --publication-interruption` on a fresh pair of its own: the ordinary admission, preparation, issuance, matching proof and completion settle one verified case whose continuation is queued and whose slot is held, one compiled maintenance child composed with that driver's own in-process held reply stops **inside its local model port** after exactly one dispatch and before any draft (one fixed `PUBLICATION_DISPATCHED` marker, its own clean process exit, no signal and no publication transaction entered), the independent readback before and after that stop shows the same queued continuation, the same held slot, no reply, the same receipt and the same one verdict, completion, identity audit and provider entry and match, a fresh normal child then publishes the one guarded reply and releases exactly that slot, and one repeated pass afterwards changes no member, reply, continuation, counter, invocation or effect | a process killed inside the proof transaction is **not** claimed: the only seam is a dropped committed answer, which proves recoverability of a committed verdict and says nothing about an unfinished settlement. The publication interruption is a **service-port** stop at a local model port, before any draft and outside the publication transaction: it is not a mounted HTTP lane, it claims no in-transaction publication and no lost final reply, and no rollback. A negative retry raced against a delayed original, cross-owner and malformed deliveries stay owed |
| `issue-and-proof` | partial | `fixture-issuance-acceptance.mjs`: the accepted-restart journey with its read-only unknown lookup, `--expiry` on its own pair for the contacting intent at its immutable deadline, and `--tightening` on a third fresh pair — two settings publications through the compiled service on the normal compiled port (a 600-second challenge lifetime, then the default 900 restored), the one accepted key recovered with a generation-two application recovery claim after generation-one contact, and a provider lookup scoped to company, verification and original issue key, with exactly one pending verification written under that earlier cutoff at 599 seconds while the intent's own immutable deadline stays as prepared, at exactly 600 seconds a settle `unavailable` rather than `expired` with one withholding and the exact turn released, and the readback after the restoring revision comparing the same stage and generation, the same immutable and persisted deadlines, the same one pending record, the same one prompt and the same occupied turn and held delivery under their exact keys, with the provider's own scoped counts still one invocation and one acceptance, so a relaxed policy revived nothing and lengthened nothing; and `--provider-refusal` on a fresh pair of its own, with a separate scratch application database whose relevant tables are counted with no tenant filter — every counted table zero before and after and every count unchanged — and no SDK consumer, for the compiled adapter's own typed `out_of_date` at the deadline it was handed — exactly one scoped invocation, no realized acceptance, its own read-only lookup then answering absent with both counts unchanged; separately `fixture-proof-acceptance.mjs --deadline-order` on its own pair — a deterministic proof service-port reservation and timeout, **not** a mounted socket timeout — and `http-fixture-acceptance.mjs --mounted-proof-bounds` on its own fresh pair for the ordinary attempt ceiling across one listener restart, whose post-lock refusals are one further submission and one further valid fresh message, each the route's declared `409 verification_unavailable`: the message adds no receipt, moves no admission, receipt identity, fingerprint, turn or transcript, records exactly one further `challenge_not_pending` guard decision and leaves the proof bounds exactly as the lock settled them | the application-side half of a definitive provider rejection — the audited withholding of a definitive issue response — has no approved stimulus in this composition and stays unmeasured, and the adapter's own `out_of_date` is not that case; a no-slot settlement, an earlier claim commit crash window, a late accept, a stale `H` and a wrong tuple stay open; renewal after an expiry is not observed here (the prepared-recovery lane observes it separately) and the mounted fresh message shows only that this lock renewed nothing; no controlled mounted pending-proof or provider timeout and no clock reaching a challenge deadline over HTTP, no delayed provider return, no process killed inside a proof transaction and no controlled publication or transaction, and the `proof-race` concurrent-arrival matrix stays unmapped |
| `proof-race` | **missing** | — (no mapped command) | the plan's full delayed S1/S2 matrix in both orders with concurrent arrival and inverted A/B identities is deliberately not run, and no approved scope records which part of it the existing standalone proof fixture would stand for here |
| `success-audit-and-authority` | partial | `fixture-proof-acceptance.mjs` (mapped independently of `proof-race`): matched settlement and its repaired completion, plus the `--pending`, `--expiry` and `--historical` lanes, each on its own app+ledger pair; and, on a fifth pair of its own, `fixture-read-acceptance.mjs --continuation-queue`: 33 ordinary valid completions on one owned synthetic subject, two distinct model-free pages of up to 16 persisted deferrals, one eligible persisted publication through two independently composed tick calls, an independent application and ledger attribution, a clean same-instant process repeat and one later bounded older page | no admitter revocation, no verify-only authority schedule, no read+send receipt retry and no kill-after-settlement, during-link/audit or after-commit repeat; the `proof-race` concurrent-arrival matrix is never claimed here, and the queue lane's two publishing calls impose no overlap of their transactions or scans — it is service ports, not mounted concurrency |
| `projection-and-pages` | partial | `fixture-read-acceptance.mjs`: the ordinary State and Page of one attached case — the pre-case and locked refusals that write nothing, and the size-one walk whose cursor captures the committed high water, excludes a reply published above it, repeats its position, inherits its bound size and expires at its own deadline; and, on a pair of its own, the membership lane — an already authorized case whose 236 repository-stamped members all carry one tied instant, walked in 37-member pages against an independent PostgreSQL readback of the same committed rows, one further valid member published above the captured high water and excluded from that walk, a fresh 239-member walk, then one ordinary held continuation publishing the product's own guarded reply at commit position 240, the last page cursor that walk issued used once more against its 239 bound, and a fresh 240-member walk held page by page against an independent readback. Separately attributable in that group's attached-read test, run by the api package's own `test` command and no command of this runner: the issued page cursor resumed after the composition's injected projection port is restored | no missing or foreign provenance, no controlled concurrent insert or late attach, no tampered or crossed cursor matrix, and no compiled or mounted projection outage — the dependency outage is that one port unit |
| `handoff-queue` | partial | `fixture-read-acceptance.mjs --text-first` and `--explicit-first`, each on its own pair and both drafting through the separately running trusted assistant (`CONVERSATIONS_LOCAL_ASSISTANT_PORT` and `CONVERSATIONS_LOCAL_ASSISTANT_TOKEN`, required by those two commands only); and, on a third pair of its own, `--operator-progression`, which drafts nothing and is given neither of those values — one case settled by the installed SDK's own admission and carried by the supported compiled customer services, then separately restarted authenticated operator sessions of the compiled case service: discovery of that exact case, the claim at the version discovery named, a fresh discovery-and-claim replay at the accepted current owner version, the release from a second restart and a later observation, with the customer's own later request as the contract's typed terminal refusal, the same case read back between the steps on the driver's own repeatable-read connection, its ordered handoff audit event ids compared as a prefix at each step, and the provider's one issue and one matched proof counted before and after | no shared-case race, no transactional fault, no empty/locked/foreign case; the progression command mounts no operator route, opens no listener, injects no fault and claims no same-case overlap, so mounted operator HTTP and a transactional outage stay owed |
| `retention` | partial | four lanes on seven stores: `retention-acceptance.mjs` on one application database and no ledger (the pre-case admission at 24 hours and 30 days), and on its own migrated app+ledger pair each of the other three, `retention-prepared-issuance-acceptance.mjs` (one never-contacted prepared issuance across its 24-hour deadline, the terminal compiled read and one refused fresh `M`), `fixture-read-acceptance.mjs --retention-bound` (130 due admissions against the compiled 128-candidate bound, one child at a time, with the provider's four record sets read whole and empty before and after) and `fixture-read-acceptance.mjs --retention-held` (one held continuation and its own cursor across the 30-day retirement cutoff, with the provider's four singleton records read whole, bound to that conversation's own verification, issue key and reservation, and equal before and after) and `fixture-read-acceptance.mjs --retention-active-hold` (one issued and still unverified challenge stated as it stands at its conversation's own cutoff, whose persisted instant is exactly the challenge's own prepared deadline — issuance is prepared as the earlier of that retirement and the receipt's recovery window — while the receipt is still strictly inside its own later window, with the held link, protected payload, pending record and one intended issuance, and with no proof scope at all because the pre-proof path writes none; one compiled tick then runs directly at that cutoff with no challenge-expiry pass before it, judging the tie `expired` — the intent and its record terminal there, one closed one-key `expired` withdrawal under the compiled service's own event id, the hold and payload gone and the receipt spent inside its own deadline — and a fresh repeat at the same clock changes nothing, with the whole issuance binding unchanged across the three reads and the proof-scope count still zero) | no cleanup raced with a retry or send, no `contacting` and no active intent at its own expiry, no stale cursor or alias after retirement, no mounted retention command — the group runs no compiled listener and no route — and no overlapping pass: each lane runs one child at a time held against the rows, and the held lane's later pass at the same clock is a repeat in a fresh process, so no lane measures concurrency |
| `parser-and-contract` | partial | `http-fixture-acceptance.mjs`, whose contract is the **installed** package's own `openapi/v1.yaml` (proved byte for byte the checked-in candidate before it is read) — including the declared wire bound under the established start key: the exact `{}` DTO padded to 65,536 bytes and streamed as ordinary HTTP chunks is the normal identical replay, and the same well-formed body at 65,537 is the declared `413 payload_too_large` refusal with no admission state, and the same bound on the concrete send of the conversation that journey already holds: its own `M` and text padded to 65,536 bytes replay that exact accepted receipt with its two distinct canonical ids, and one byte more is the same `413`, neither request moving a receipt, turn, checkpoint, transcript member, scoped intake decision, case refusal group or counter; the same two entity widths a second time on that one accepted receipt as one request whose `Content-Length` is the length its bytes actually have, measured by the trusted local helper from the entity it was handed rather than stated by a case, so 65,536 entity bytes are the same `202` replay and 65,537 the same declared `413 payload_too_large`, with neither request moving those same scoped intake decisions, receipt, turn, checkpoint, transcript, refusal-group or counter rows, every answer of either framing carrying its own canonical request id and no two of them sharing one, with neither case asserting anything the other does not — one declared bound on its two ordinary transport branches, never a wider gate or a group — `http-prepared-recovery-acceptance.mjs` on its own pair for the mounted pre-activation predecessor; `node --test packaging-artifact-parity.test.mjs` for that artifact's matching, missing, mismatched and escaped cases; `node --test contract-response-matcher.test.mjs` for the one shared body matcher — its benign in-memory type, constraint, composition and error-envelope units, and the same matcher against that installation's own schemas for `Page.nextCursor` and `State.challenge`/`retrySubmissionId`/`handoff`; the same driver's ordered refusals on the conversation it already owns — no credential and a live credential without the route's scope, each carrying the same malformed entity, against the artifact's own `401` (bare `Bearer`, no `Retry-After`) and `403` (no challenge, no `Retry-After`) answers, with the tenant's refusal audit counted before and after and the two owned shape refusals (a malformed entity on the write route, `{}` on the bodyless read with no media type) each separately counted as exactly one intake block over the scoped count read immediately before it, with no admission moved by either; and, opt-in with `--parser-contract` (passed by `run.mjs` for that one command, never selected by an environment variable and never combined with a mounted mode), one compact parser-only block after the proved SDK journey on the conversation, issued `H`, original `S`, `M` and `K` that journey already owns — nine answers over the eight operations, each a small harmless body the parser refuses before any service: the eight plain authorized shape refusals (`[]` on the start under the established `K`, `null` on the handoff, a send naming no text, a proof on the legitimate `H`/`S` whose `code` is not a string, `{}` on the exact receipt and proof retries, `{}` on the bodyless read and `limit=101` on the owned page), each its declared `400 invalid_request`, and one media discriminator ahead of its JSON twin: the same missing-field send entity declared `text/plain` is that route's own `415 unsupported_media_type`, while that entity as `application/json` is the `400` above it — every answer with a canonical request id no other answer of the block carried, `no-store`, no `Retry-After` and no challenge, each exactly one intake block over the count read immediately before it on the scope it owns: the case-less start under the blocks recorded before any case existed, the other eight under this conversation's exact owned case, the `415` on the encoding rule the media stage declares and the eight `400`s on the shape rule, each with the other rule's count unmoved; its admission, visibility and tenant conversation counts read unchanged around every request, and the conversation's receipt, turn, transcript, proof and case audit facts compared whole before and after the block, its handoff rows, turns and transcript compared by the run's own observation; no dispatch is traced, so what the block claims is the durable state such a call would have moved, never that a call was seen not to happen; `node --test wire-refusal-audit.test.mjs` for the scoped refusal audit's own outage on the **compiled policy's injected ports**, not mounted — one stable scoped fake writer and its own transaction, a trusted harmless missing-field DTO that needs no proof, the ordinary `400` recording exactly one decision attributed to that request's own reference, the bounded `503 temporarily_unavailable` with `Retry-After`, `no-store`, that request id and a closed envelope when the writer cannot record and again when its transaction throws (recording nothing and dispatching no admission either way), and the same policy and inputs with one fresh request id recording exactly the restored request's one decision; plus `openapi-lint.sh` for independent 3.1 lint and operation parity | no duplicate-credential lane and one terminal predecessor rather than positive and negative fixtures for all eight routes; the parser block is opt-in and claims the parser alone — nine answers over eight operations, with one media discriminator on the encoding rule — with no combined or adversarial scenario, no fresh durable content, namespace or cursor case and no dispatch trace; the audit outage has no approved mounted control — nothing supported makes the fixture's real store deny a refusal append without DDL, a permission change, a bypass or a corrupted fixture, all excluded — so it is staged on injected ports only, as a separate port fake, what that real store does under a denied append stays unproven, and the independent SQL reading of the refusal audit and of admission is made only on ordinary mounted responses; the flag-off process and the two startup refusals belong to the `bootstrap` subset |
| `offline-consumer` | partial | `bash offline-consumer.sh` on a freshly packed tarball — including the installed `openapi/v1.yaml` being the checked-in candidate byte for byte — and `node --test offline-cli-journey.test.mjs` on the quickstart from that installation: a normally accepted send whose usual answer is lost, one typed 429 with `Retry-After` on the bodyless retry, a fresh resume that repeats only that retry and finishes the ordinary read, and a lost trusted proof answer resumed with the bodyless proof retry and no code presented again. Separately, `http-mounted-cli-acceptance.mjs --mounted-cli`: the same installation mounted, the compiled listener and its own fresh pair, a fixed trusted response observer between them, the listener's own committed start, send and proof answers genuinely discarded, the identical start key and both bodyless retries as the only recovery, one backend-generated 429 with `Retry-After` on an ordinary retry at a real budget ceiling, a bounded wait for the next window and a fresh resume that finishes, and — in a third journey — one normal send held at the relay without being forwarded at all until the quickstart's own 60-second budget aborts it, then the saved `M`'s ordinary bodyless resume answered the definitive `409 intake_not_committed`, its committed negative tombstone with the same `K`/`C`, the contract's own fresh-input requirement and one further fresh message under a new client message id — with the application's own rows and the provider's separate pre-dedup and realised counts as independent evidence; and `http-mounted-cli-acceptance.mjs --mounted-cli-terminal`: the same installation's ordinary terminal repeat on a fresh pair, one journey with nothing dropped, held or throttled, the membership the three delivered pages returned — exact id and role, in order — compared with the ordered scoped visibility rows, so the journey's page is its own two or three row prefix at the printed length and both closed-stdin read resumes' pages are all of it, and that lane's one retained observation file created exclusively at mode 0600 with anything already at its fixed path — a file, a directory or a broken symlink — refused as `fixture root prior artifact` before the run starts and a create that loses that path at write time stopped on the same label before any observation is printed; plus `node --test child-stream-capture.test.mjs` for the streaming per-stream capture every child of those lanes is scanned with — a marker split across a chunk boundary, a marker older than the retained tail, a marker divided between the two distinct streams and found in neither, a split multi-byte character and clean drains, all in memory; plus `node --test terminal-evidence.test.mjs` for the page membership and exclusive artifact helpers those claims rest on — a two-member answer accepted as the prefix it is and the full membership accepted whole, a different order, a repeated member, a missing one, a wrong role and two look-alike non-members each rejected, a malformed member, a foreign body and an entity past the relay's byte bound refused whole, an id spelled in uppercase kept exactly as it arrived, no field of the page but the id and the role retained, an occupied path refused for every kind of entry and an exclusive create that leaves an existing file untouched and is never repeated | the first two commands read that unit's own trusted deterministic loopback peer rather than a committing service, the mounted mode covers three ordinary journeys over one disposable pair, a live journey against an operator-provisioned service and the operator-provisioned `--cli` stage stay opt-in or owed, and the broader group stays owed |

No group is **FULL** in this tree. `scope-and-bootstrap` is **PAUSED** on the stopped
session-namespace and cross-owner adversarial checks — never invoked, even when their inputs are
exported — and `proof-race` is **MISSING**. `single-turn` is mapped **PARTIAL**: one ordinary
pre-drain concurrency command, the mounted single-turn mode and the read driver's publication
interruption mode are wired, and the rest of its matrix is listed as unfinished. `intake-crashes` maps
three commands, including the mounted first-writer mode, and stays **PARTIAL**: the schedules it does
not run are listed as unfinished there. The
intentionally partial full release gate therefore exits nonzero on every run by construction. That is
the intended report, not a defect. Nothing here calls a paused or missing check, and no prior
suspended scenario is replayed.

## Ordinary subsets

`--subset` runs one documented local lane on its own; none of them changes a group's standing.

| Subset | Scope |
| --- | --- |
| `bootstrap` | the supported startup and disabled-fixture journeys that the standard HTTP driver already runs: flag off with `/v1/conversations` absent, the guard-settings publication, offline provisioning, the two ordinary startup refusals and the flag-on readiness line. It contains no stopped check and claims nothing of the paused group |
| `extra-lanes` | the HTTP driver's opt-in ordinary negative lane over `curl` and the installed SDK, needing four explicitly provisioned databases |
| `fresh-sdk` | `npm pack` plus `offline-consumer.sh`: the external consumer that the other units reuse |
| `pages` | the read driver's guarded pagination fixtures only |
| `prepared-recovery` | the opt-in select path for the mounted pre-activation predecessor: the same single command `parser-and-contract` lists, on its own app+ledger pair and its own ports, claiming nothing of that group's other obligations |
| `mounted-cli-operator` | the mounted operator progression of one installed CLI journal on its own fresh app+ledger pair: requested → claim → release → the closed read, with the ordinary operator queue, case detail, protected public State and scoped independent readback. Opt-in, one command, no group's standing moved |
| `mounted-page-append` | the mounted append boundary of one verified transcript on its own fresh app+ledger pair: `http-fixture-acceptance.mjs --mounted-page-append`. One ordinary start, one predetermined factual message proved through its hosted challenge, and the three members one admission, one issuance and one completion committed independently — receipt-linked inbound, issued prompt, guarded reply — with the released slot, one scope, one verdict and completion, and the provider's own ledger at one issue and one matched proof. Then the size-one first page and the continuation it really issues, walked once as a baseline and kept as the exact token; one distinct follow-up on the same verified conversation, whose committed inbound and guarded reply are appended after the original three, its receipt compared with the answer's own identity and instant, both turns' `CaseMessage` reply targets read on the driver's connection, every original member and proof fact preserved, the durable admission and visibility counters at exactly `2`/`5`, and the one scoped proof binding of that message held as one tuple from the settled checkpoint through the append and both walks; that old token resumed after the commit to its null end, answering exactly its original suffix and nothing appended; and a new first page with a fresh walk of the whole appended order, with the case's booking proposal and operation counts zero before and after the append and zero handoff records at the final read. One clean sequential boundary: no overlapping commit, outage, fault control, malformed, foreign or stale cursor or late attachment |
| `proof-retry-deadline` | the compiled proof service port's one missing ordinary order, on its own fresh app+ledger pair: `fixture-proof-acceptance.mjs --retry-deadline` admits one eligible customer message, prepares, issues, activates and publishes the one challenge, and counts exactly one reservation through the existing after-reservation seam — one numbered slot, its own opaque reservation and the derived submission, read against the intent that challenge was persisted on, with the occupied turn and the held link standing and the provider's ledger at zero checks and zero results. A fresh child then repeats that same exact tuple bodylessly at the challenge's immutable deadline with **no maintenance pass in between**, which is the ordering the pending and deadline-order lanes do not measure: the answer is the declared `409 verification_unavailable`, and that same retry commits the terminal settlement — the one reservation at ordinal one, terminal `unknown`, one `expired` verdict at that cutoff under the same scope, one withholding, the exact turn and held link released, the intent terminal at the cutoff on the same issue key and verification identity, no verified audit, completion, continuation or grant, and no provider check entry or result. One fresh maintenance process afterwards at that instant finds nothing to expire, and one exact bodyless repeat answers the same `409` and preserves the compared facts and counts. Exported as `CONVERSATIONS_ACCEPTANCE_PROOF_RETRY_DEADLINE_APP_DSN` with `…_LEDGER_DSN`; it needs the offline consumer like the default run, and it is wired only here — no group lists it |
| `regression` | `node tests/acceptance/run.mjs --quiet`, the repository's standard local regression |

## The tighter window and the provider-only refusal

`fixture-issuance-acceptance.mjs` carries two further modes of its own, each selected by naming one
flag, and `run.mjs` maps each to its own two slots:

| Mode | Slots | Scope |
| --- | --- | --- |
| `--tightening` (`tightening-app`, `tightening-ledger`) | `CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_TIGHTENING_APP_DSN`, `…_TIGHTENING_LEDGER_DSN` | a fresh database that admits and prepares for itself, so it needs the offline consumer like the default run: the same interrupted acceptance, then a 600-second challenge lifetime published through the compiled settings service on the normal compiled port, one ordinary pass at 599 seconds that recovers the accepted key with a generation-two application recovery claim after generation-one contact, and a provider lookup scoped to company, verification and original issue key, and writes one pending verification under that earlier cutoff, a revision restoring the default 900 that cannot lengthen the written window, after which the same occupied turn, held delivery and prompt are read back unchanged and the provider still holds one call and one effect, a settle `unavailable` at exactly 600 seconds with one withholding and the exact turn released, and a pass after the cutoff that finds no candidate. The provider ledger holds one call and one effect throughout |
| `--provider-refusal` (`provider-refusal-app`, `provider-refusal-ledger`) | `CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_PROVIDER_REFUSAL_APP_DSN`, `…_PROVIDER_REFUSAL_LEDGER_DSN` | the compiled local fixture adapter alone, at a fixed instant on a fresh initialized ledger, with its application database freshly migrated and its relevant tables counted with no tenant filter across that separate scratch store — every counted table zero before and after and every count unchanged: one well-formed issue at exactly its own deadline is the adapter's typed `out_of_date`, one scoped invocation and no realized acceptance, and its own read-only lookup of that key then answers absent. It takes no consumer, because it never admits and never needs the installed SDK. That is not the application's audited withholding of a definitive issue response: no approved seam yields a reliable rejection before the deadline, so the good-clock rejection branch stays unmeasured rather than improvised |

## The prepared and terminal lanes

Two prepared-issuance drivers are ordinary commands of this aggregate, each on its own explicitly
provisioned application database and provider ledger: `run.mjs` selects them with the group that owns
them, counts them with that group's commands and still reports each one's own `COVERAGE` line. Neither
makes its group **FULL**: `retention` and `parser-and-contract` stay `partial`, and everything else
those groups owe stays listed as unfinished.

| Driver | Mapped as | Scope |
| --- | --- | --- |
| `retention-prepared-issuance-acceptance.mjs` | one command of `retention`, on slots `prepared-app` and `prepared-ledger` | one never-contacted prepared issuance across its 24-hour deadline, composed programmatically: preparation, the disposal's terminal withholding, the compiled terminal State and one refused fresh `M`, with the provider's own ledger counted before and after |
| `http-prepared-recovery-acceptance.mjs` | one command of `parser-and-contract` on the same two slot names, and also selectable alone as the `prepared-recovery` subset | **the mounted regression of the same predecessor**: the trusted seed's own `--step start`, `--step accept` and `--step prepare` children at one recent anchor, the runtime's own expiry of that never-claimed intent through the compiled listener's cadence (no provider contact), then the exact old `M`'s `202` recovery precedence, the terminal compiled State (`expired`, no `H`/`S`) and two fresh distinct valid `M`s — one over the installed SDK and one over `curl` — each answering the route-validated `409 verification_unavailable` with its declared headers and one owned audit of its own |

The two slots of one command may not name the same database, and no database may be named by two
commands of one invocation, so `retention` and `parser-and-contract` each use further pairs of their
own when they run whole. `--list` prints the exact variable of every slot, and `prepared-recovery` names
its own two (`CONVERSATIONS_ACCEPTANCE_PREPARED_RECOVERY_APP_DSN` and `…_LEDGER_DSN`).

`http-prepared-recovery-acceptance.mjs` reuses the seed driver's steps with two variables the default
journey never sets: `WORKER_CLOCK` (one explicit instant in the recent past, so the intent's own
deadline has passed while its 24-hour cutoff has not) and `WORKER_SCOPE_CEILING` (the four approved
wire scopes, because the compiled listener refuses a ceiling that cannot serve its eight declared
operations). Its own exact prerequisites are:

```sh
pnpm build                          # apps/api/dist: the compiled listener and provisioner
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount
export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount_ledger
pnpm db:migrate:deploy              # including the Conversations HTTP budget migration
psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
  -f tests/acceptance/conversations/fixture-issuance-ledger.sql
export CONVERSATIONS_HTTP_PYTHON=/abs/python          # uvicorn, fastapi and PyYAML
export CONVERSATIONS_HTTP_CONSUMER_DIR=/abs/consumer  # an installation of @teekirol/conversations
# optional, non-secret HTTP controls
export CONVERSATIONS_PREPARED_APP_PORT=16482
export CONVERSATIONS_PREPARED_AI_PORT=16481
node tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs
```

It needs `curl`, two different literal-loopback databases, an application database that is freshly
migrated and holds no provisioned kid for its tenant, and the fixture ledger's four tables. It reads
its contract from the same **installed** artifact as the mounted HTTP driver — that package's own
`openapi/v1.yaml`, proved the checked-in candidate byte for byte — and holds every mounted answer
against that operation's declared status, required headers and closed schema. It creates no database,
applies no schema, writes no SQL of its own, starts no external endpoint and prints no text,
credential, DSN, key or row value.

## The single-turn lane

`single-turn-acceptance.mjs` is one command of `single-turn`, on its own slots `app` and `ledger`
(`CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_APP_DSN` and `…_LEDGER_DSN`). It advances that group's declared
scope and nothing else: the group stays `partial`, and the same race during held proof, the interrupted
proof resumed twice, one final reply, the winner released exactly once and the losing ID's later fresh
admission are all still owed.

It composes only the preparation-only foundation — no issuance lifecycle, no proof repair, no attached
read and no held-reply seam — so no process it starts can contact a provider; the fixture ledger is
nevertheless read before and after and must hold no invocation and no acceptance for the tenant. Its
own steps are `--step start`, `--step present` (two processes, started together, each announcing
readiness and then released together by the driver in one pass, with bounded waits on both sides) and
`--step replay`.

The two presenters carry only the default three wire scopes, so provisioning, start, admission and
replay are the whole surface. Its exact prerequisites are:

```sh
pnpm build
export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_single_turn
export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_single_turn_ledger
pnpm db:migrate:deploy
psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
  -f tests/acceptance/conversations/fixture-issuance-ledger.sql
node tests/acceptance/conversations/single-turn-acceptance.mjs
```

It creates no database, applies no schema, mounts no listener, starts no external endpoint and prints
no text, credential, DSN, key or row value.

### The held publication, stopped at its own model port

`fixture-read-acceptance.mjs --publication-interruption` is the group's third command, on its own slots
`publication-app` and `publication-ledger` (`CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_PUBLICATION_APP_DSN`
and `…_LEDGER_DSN`). It needs the same three things as that driver's other lanes and nothing else:
`pnpm build`'s compiled artifacts, a freshly migrated application database, a provider ledger carrying
`fixture-issuance-ledger.sql`, and `CONVERSATIONS_OFFLINE_CONSUMER_DIR` for the admission it reuses. It
drafts through its own in-process model port, so it reads neither
`CONVERSATIONS_LOCAL_ASSISTANT_PORT` nor `CONVERSATIONS_LOCAL_ASSISTANT_TOKEN`.

Its sequence is the ordinary one — admission, preparation, issuance, matching proof, completion — so the
case ends verified with one queued continuation, its slot held and the two committed turns. One compiled
maintenance child is then composed with that driver's own `conversationsHeldReply: { model: … }` port and
stops **inside it**, after its one dispatch and before it returns a draft: it writes one fixed
`PUBLICATION_DISPATCHED` marker synchronously and leaves its own process with exit `0`. That seam is a
flag beside the ordinary maintenance role, so no public route, no persisted fake state and no new product
seam is involved, and the stop is the child's own clean process boundary rather than a signal or a timed
kill. Because the model call precedes the publication transaction, nothing of that pass is committed:
the independent readback before and after it finds the same queued continuation, the same held slot, no
reply, the same receipt, the same one verdict, completion, identity audit and provider entry and match.

A fresh normal child then publishes the one guarded reply — the held sentence, answering that receipt —
and releases exactly that slot; one repeated pass afterwards replies nothing and changes no member,
reply, continuation, counter, invocation or effect. This is a **service-port** interruption on a local
model port, documented separately from the mounted HTTP lanes: it makes no claim about a stop inside a
database transaction, a lost final reply or a rollback, and the mounted rollback and pre-publication
seams that the composition does not wire stay explicitly unsupported. The group stays **PARTIAL** and
lists the schedules it still owes.

### The continuation queue, on its own pair

`fixture-read-acceptance.mjs --continuation-queue` is `success-audit-and-authority`'s fifth command, on
its own slots `continuation-queue-app` and `continuation-queue-ledger`
(`CONVERSATIONS_ACCEPTANCE_SUCCESS_AUDIT_AND_AUTHORITY_CONTINUATION_QUEUE_APP_DSN` and `…_LEDGER_DSN`).
It needs the same three things as that driver's other lanes and nothing else: `pnpm build`'s compiled
artifacts, the two slots above — a freshly migrated application database and a provider ledger carrying
`fixture-issuance-ledger.sql` — and `CONVERSATIONS_OFFLINE_CONSUMER_DIR` for the admission it reuses. It
mounts nothing, reads no interpreter and starts no external assistant: the thirty-three admissions are
the composition's own start and guarded send services, and the queue passes run on the compiled service
ports with the driver's own deterministic in-process model.

Thirty-three genuinely distinct conversations are admitted on the one owned synthetic subject and
credential, each with one message, and all thirty-three turns become active scoped issuance tuples with
a prompt. A matching proof then completes thirty-two of them at one instant and the last one an instant
later, the last named by its own predetermined start key rather than by anything the database generated,
so thirty-two continuations are queued at the earlier instant and one later — all of them written by the
ordinary completer. Two model-free passes at one later instant take two distinct compiled pages of up to
sixteen due rows each and pause them; the one still eligible turn is then published exactly once, its
guarded reply, transcript stamp and released hold, through two independently composed queue calls
started together with one shared model port, so exactly one draft is made between them; a fresh clean
process at that same instant finds nothing due and changes nothing; and one further model-free pass at
the next instant the rows themselves name pauses one older page again. The application's own queue,
completion, proof, scope, slot, verdict and audit rows are read on the driver's own connection and the
provider's ledger on its own, each issue and match attributed per verification and correlated with the
reservation it was counted for, and the opaque submission identities of the slots, verdicts and
completions are compared as digests derived with the compiled helper — never printed.

The two publishing calls impose no ordering of their own: nothing there proves an overlap of their
transactions or of their scans, and only the rows left behind are compared. The lane adds nothing to the
group's owed release and authority schedules, and the paused session-namespace and cross-owner checks
stay paused. The group stays **PARTIAL**.

## Environment

Every variable is a scratch **loopback** database this run only reads and writes through the
drivers; `--list` prints the exact name for each unit. Nothing is created, migrated, emptied or
dropped by `run.mjs`.

```sh
# one application database per unit and, where the unit reads the provider, one ledger
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_APP_DSN=postgresql://...@127.0.0.1:5432/conv_issuance
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EMPTY_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger_empty

# a unit with a second command names further slots of its own; `--list` prints every exact variable
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EXPIRY_APP_DSN=postgresql://...@127.0.0.1:5432/conv_issuance_expiry
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_EXPIRY_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger_expiry
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_TIGHTENING_APP_DSN=postgresql://...@127.0.0.1:5432/conv_issuance_tightening
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_TIGHTENING_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_ledger_tightening
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_PROVIDER_REFUSAL_APP_DSN=postgresql://...@127.0.0.1:5432/conv_provider_refusal
export CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_PROVIDER_REFUSAL_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_provider_refusal_ledger
export CONVERSATIONS_ACCEPTANCE_RETENTION_PREPARED_APP_DSN=postgresql://...@127.0.0.1:5432/conv_prepared
export CONVERSATIONS_ACCEPTANCE_RETENTION_PREPARED_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_prepared_ledger
export CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_APP_DSN=postgresql://...@127.0.0.1:5432/conv_single_turn
export CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_single_turn_ledger
export CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_PUBLICATION_APP_DSN=postgresql://...@127.0.0.1:5432/conv_publication
export CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_PUBLICATION_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_publication_ledger
export CONVERSATIONS_ACCEPTANCE_INTAKE_CRASHES_MOUNTED_FIRST_WRITER_APP_DSN=postgresql://...@127.0.0.1:5432/conv_first_writer
export CONVERSATIONS_ACCEPTANCE_INTAKE_CRASHES_MOUNTED_FIRST_WRITER_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_first_writer_ledger
export CONVERSATIONS_ACCEPTANCE_SUCCESS_AUDIT_AND_AUTHORITY_CONTINUATION_QUEUE_APP_DSN=postgresql://...@127.0.0.1:5432/conv_continuation_queue
export CONVERSATIONS_ACCEPTANCE_SUCCESS_AUDIT_AND_AUTHORITY_CONTINUATION_QUEUE_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_continuation_queue_ledger

# prerequisites the drivers themselves document
export CONVERSATIONS_HTTP_PYTHON=/abs/path/to/python        # http-fixture units only
export CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR=/abs/consumer  # optional: reuse an installed SDK
export CONVERSATIONS_ACCEPTANCE_CLI_INPUT=/abs/protected    # optional: 0600 stdin for the CLI stage
export TSC=/abs/path/to/tsc                                 # standalone compiler the helper must use

# independent contract lint: an offline interpreter and tooling directory, both the operator's
export CONVERSATIONS_OPENAPI_LINT_PYTHON=/abs/python           # imports openapi_spec_validator, yaml
export CONVERSATIONS_OPENAPI_LINT_PYTHONPATH=/abs/offline/tools
export CONVERSATIONS_OPENAPI_LINT_NODE=/abs/node               # optional, defaults to `node`

# optional, non-secret HTTP controls, forwarded unchanged to the driver
export CONVERSATIONS_HTTP_APP_PORT=16472
export CONVERSATIONS_HTTP_AI_PORT=16471
export CONVERSATIONS_HTTP_SECOND_APP_PORT=16473   # the second compiled listener, intake and first-writer
export CONVERSATIONS_HTTP_FIXTURE_ROOT=/abs/private/evidence
export CONVERSATIONS_PREPARED_APP_PORT=16482   # the mounted pre-activation lane's own two ports
export CONVERSATIONS_PREPARED_AI_PORT=16481

# the separately running trusted assistant: required by two of that group's three commands, no others
export CONVERSATIONS_LOCAL_ASSISTANT_PORT=16491          # the loopback port it already listens on
export CONVERSATIONS_LOCAL_ASSISTANT_TOKEN=<synthetic>   # the bearer it was started with; never printed
```

`CONVERSATIONS_LOCAL_ASSISTANT_PORT` and `CONVERSATIONS_LOCAL_ASSISTANT_TOKEN` name the trusted
deterministic loopback assistant the operator already runs. Two of that group's three commands draft
through it — `--text-first` and `--explicit-first` — so those two require the pair and refuse with the
exact missing variable before anything is spawned; the third, `--operator-progression`, drafts nothing
and is given neither value, and no other unit needs, receives or inherits them. The runner starts
nothing, probes nothing and defaults nothing, forwards the two values into those two children only,
and prints neither of them — the bearer is synthetic, private and stays out of every line this run
writes.

`CONVERSATIONS_HTTP_FIXTURE_ROOT` is how independently captured mounted evidence reaches the
review: it must already exist and be private (`0700` or stricter), and it holds the run's bounded
observation file and the named booking ledger. Nothing here creates, empties or defaults it, and it
carries no secret — the same option is documented in the HTTP driver's own header. With no root named
the booking ledger is reported unmeasured and its absence claim is skipped rather than passed. The
terminal repeat of `offline-consumer` writes its one observation file there exclusively and never
replaces one: a path already occupied — by a file, a directory or a symlink whose target does not
exist — is refused as `fixture root prior artifact` before that command starts anything.

### The shared booking fixture, measured by one group

`booking-fence` is the only group that measures a synthetic booking fixture another process owns.
Five optional variables select it, and it is all or none — a half-named set is refused by name before
anything is spawned, so a run cannot pass by measuring nothing:

```sh
export CONVERSATIONS_HTTP_BOOKING_URL=http://127.0.0.1:4519         # literal loopback origin only
export CONVERSATIONS_HTTP_BOOKING_TOKEN='<synthetic, >= 32 chars>'    # that process's own bearer
export CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN=postgresql://...@127.0.0.1:5432/conv_invocations
export CONVERSATIONS_HTTP_BOOKING_RUN_ID='<uuid>'                     # scopes this run's ledger rows
export CONVERSATIONS_HTTP_BOOKING_STATE_FILE=/abs/private/fixture/acceptance-booking-fixture-state.json
```

The fixture process itself is provisioned and started outside this repository's commands, together
with its own database and its own insert-only invocation ledger. `run.mjs` starts nothing, probes
nothing and defaults nothing: it forwards the five values into the `booking-fence` command and no
other, and `--list` prints them as that group's optional inputs.

What the driver then does:

- It composes the compiled application against that process — `CONCIERGE_SHARED_BOOKING_FIXTURE=1`
  with the origin and the bearer, and nothing else of the measurement. The recorder's DSN, its
  recording key and the auditor credential never reach a child environment.
- It refuses an auditor DSN that is not a literal loopback PostgreSQL URL, that cannot be read by the
  rule the compiled process applies to a DSN, or that names this unit's application database or its
  provider ledger. The invocation rows are read on that connection alone.
- It reads the fixture's authenticated `/readyz`, requiring `status: ready`, `recorder: ready` and this
  run's own uuid, then its authenticated ordinary booking read — sent with the adapter's own company
  header — and requires that answer to be the seeded booking itself: the pilot seed's id, this company,
  a confirmed status, revision exactly one, and its own date, start time, fee and currency.
- It reads the fixture's realized state from `..._STATE_FILE`, the fixture's own version 1 snapshot:
  its operation and charge counts, the booking's revision and the snapshot's availability revision,
  sequence and reference sequence — counts only, never a booking text, slot or charge amount. A path
  that is not there is believed only when the directory around it was really observed and the read
  above proved the seed. It never creates, seeds, empties or rewrites that file.
- It reads the application's own `ActionProposalRecord` and `Operation` counts in one statement, scoped
  three ways — this company, the sampling step's own conversation, and the case that conversation is
  bound to. The SDK lane's two samples read the SDK lane's case and the `curl` lane's three read the
  `curl` lane's own, so neither lane's case stands in for the other's and neither has to share a
  conversation. Separately from every provider measurement, and with no counts carried between
  checkpoints: each one asks its own case for zero proposals and zero operations, and a conversation
  that is not bound to a case is unreadable rather than zero.
- It does all of that once as a baseline, before any request of the run reaches the surface, and again
  after each supported step, in the order the two lanes take them: the SDK lane's held booking reply and
  its own adviser request with its idempotent replay, then the `curl` lane's ordinary verified booking
  read, the booking change this channel declined in text, and the explicit authorized handoff with its
  replay. The last sample reads both lanes' cases by name.

Each checkpoint requires the prestate the baseline read, a fixture that still answers, and its own case
at zero. The fixture's invocation ledger is this run's — scoped to its uuid and to no case — so it is
compared run-wide at every sample and reported beside the two cases rather than as a count of either.
Because the five values are supplied together, none of these reads may be reported unmeasured: a ledger
or a case count that cannot be read fails that step, and a snapshot that appears or disappears during
these read-only paths fails the state check. The run's own `booking-fixture.json` absence claim is
reported unmeasured instead: the composed provider is another process, so that file is not this run's
evidence.

The measurement is a standing claim of a **partial** group and nothing more. It observes paths that
realize no booking write, so it proves a zero delta across the SDK lane's held reply and adviser
replay and the `curl` lane's verified read, declined change and handoff; it says nothing about a
change that was applied, a charge that was taken, an operation that was reconciled, the
manual-outcome route with an eligible operator, the engine paths that would propose and execute a
change, the legacy Pilot/Team/Coach lanes or any external provider.

### The contract, and where it is read from

The mounted driver loads the contract from the **installation**, not from this checkout: it resolves
the external consumer's own `node_modules/@teekirol/conversations`, then that package's own
`openapi/v1.yaml` (both canonicalized and contained by the install), and refuses a missing, escaped or
mismatched artifact instead of falling back to the checkout's copy. Those installed bytes must be the
checked-in `packages/conversations/openapi/v1.yaml` byte for byte; the run prints the artifact's
SHA-256 as evidence, and `offline-consumer.sh` asserts the same parity as part of the install. A
second, independent gate — `openapi-lint.sh` — validates the contract as OpenAPI 3.1 with an offline
validator the operator provisions and compares the operations it declares with the operations the
compiled client actually issues, so neither the reader that drives the wire assertions nor this
repository's own Python environment is the only opinion of the document. When that tooling is absent,
the unit reports the exact missing variable through `CONVERSATIONS_OPENAPI_LINT_PYTHON` and
`CONVERSATIONS_OPENAPI_LINT_PYTHONPATH`; no lint result is claimed.

The ordinary packaging behaviour of that resolver — a matching install, a missing artifact, a
mismatched artifact, an escaped entry or artifact, a missing candidate — is covered deterministically
by `packaging-artifact-parity.test.mjs`, which needs no database, service, network or `npm`. It is one
target-specific command of `parser-and-contract` (`node --test tests/acceptance/conversations/packaging-artifact-parity.test.mjs`,
run by `run.mjs` for that one file only) and it also runs in the repository's own local suite
(`node tests/acceptance/run.mjs`, `pnpm test`); it names no slot and no precondition beyond `node`.

Both mounted drivers hold a body against the artifact through one matcher,
`lib/contract-answers.mjs`, and neither carries a walker of its own. It decides membership in the
declared JSON type union before it reads a value — a `null`-only branch accepts only `null`, an
integer is an integral finite number, an array is never an object — and then applies the constraint
that fits what arrived, `enum`/`const` on `null` included, `required` names and closed shapes,
`pattern`/`minLength`/`maxLength` in code points, `minimum`/`maximum`, `$ref`s, `allOf` intersections
and `anyOf` alternatives of which one has to hold completely. Its findings are bounded sentences
that name the place and the declared constraint and never the received value.
`contract-response-matcher.test.mjs` proves that walker in two independently runnable halves: benign
in-memory schema facts for the rules themselves, and the installed `v1.yaml` this group already
receives (`CONVERSATIONS_HTTP_CONSUMER_DIR` and `CONVERSATIONS_HTTP_PYTHON`) for `Page.nextCursor`
and the three nullable `State` members at their legitimate null and non-null answers and at a wrong
scalar or array, an empty cursor, a malformed object, an invalid enum and a missing required
property. It is a second target-specific command of `parser-and-contract`; without those two inputs
its installed half is skipped with the reason and its in-memory half still runs.

The refusal audit of that same driver is compared in the mounted lane and staged apart from it. On the
conversation the journey already owns, two requests carry the same malformed entity and differ in
exactly one rule — no credential, and a live credential that lacks the route's scope — and each
answers the artifact's own `401` or `403`: no `Retry-After` on either, the bare `Bearer` challenge on
the `401` and no challenge at all on the `403`. The tenant's own `GuardDecisionRecord` intake blocks are
counted, read only, before those two requests and after them: none of that traffic reached the writer,
which is the contract's rule that only authenticated, owned refusals are audited. The two owned shape
refusals that follow — a malformed entity on the write route, and `{}` on the bodyless read sent with no
media type, which is the documented refusal of a non-empty body there and is sent with the ordinary node
client because Fetch will not carry a `GET` body — each answer their declared `400`, and the scoped
audit is read between the two requests as well as after the second, so each request is counted as
exactly one intake block of the shape rule over the count taken immediately before it: one route can no
longer be credited with the other's row. The read that follows each request also shows the
conversation's admission and visibility counters and the tenant's conversation count untouched by that
request.

One further block of that driver is opt-in. With `--parser-contract` — passed by `run.mjs` for
`parser-and-contract`'s own command, never selected by an environment variable and never combined
with a mounted mode — the run afterwards exercises the parser once per operation, on the identifiers
the journey above has just proved: the conversation C, the issued handle H, the original submission
S, the message M and the start key K, taken from that journey's own answers and printed nowhere.
Nine answers cover the eight operations. Eight are the plain authorized shape refusals: a nonobject
`[]` on the start, `null` on the handoff, a send naming no text, a proof on the legitimate H/S whose
`code` is not a string, `{}` on the exact receipt and proof retries, `{}` on the bodyless read and
`limit=101` on the owned page, each the `400 invalid_request` its operation declares. The ninth is the
discriminator: the same missing-field send entity declared `text/plain` is that route's own
`415 unsupported_media_type`, while that same entity as `application/json` is the `400` above it, so
one DTO tells the media stage's encoding rule from the body stage's shape rule. Every answer carries
a canonical request id no other answer of the block carried, `no-store`, no `Retry-After` and no
challenge. Each is also counted as exactly one intake block over the count read immediately before
it, on the scope it owns — the case-less start under the blocks recorded before any case existed, the
other eight under this conversation's exact owned case — with the `415` on the encoding rule and the
eight `400`s on the shape rule, each leaving the other rule's count unmoved, so no case can be
credited with another's decision. The same request is also read by identity: the tenant's named intake
blocks before and after it, so what the block asserts is exactly one new row against the previous set
of ids, none of the earlier rows gone and no count jumping, naming that request's own audited identity
— derived independently from the request id the response carried, the tenant, the conversation's
session (or, for the start, the principal-derived scope of the wire grant) and the rule — its case,
none at all for the start, and that rule. Its admission and visibility counters and the tenant's
conversation count are read again unchanged. The conversation's receipt, turn, transcript, proof and case audit
facts are compared whole before and after the block, and its handoff rows, turns and transcript by
the run's own observation, so a refusal is shown to leave the settled state the journey's own
identical-key and exact bodyless replays produced exactly as it was. No dispatch is traced: a service
call that never happened leaves nothing this driver can read, so what the block claims is the durable
state such a call would have moved. It repeats no replay and touches nothing of the ordinary booking
mode.

What is **not** mounted is the writer's own outage, because no approved control stages it: nothing
supported makes the fixture's real store deny a refusal append without DDL, a permission change, a
bypass or a corrupted fixture, and all four are excluded here. So `wire-refusal-audit.test.mjs` stages
it on the compiled policy's injected ports — one stable scoped fake writer, its own transaction, and a
trusted harmless missing-field DTO that needs no proof. The first request spends its one budget and
answers the bounded `503 temporarily_unavailable` with `Retry-After`, `no-store`, its own request id
and a closed envelope; the writer records no decision and no composed service is dispatched. When the
writer's transaction throws before that verdict exists, the same bounded 503 is the answer, with no
decision claimed at all. On that same policy and those same inputs, with one fresh request id as the
only difference, the restored request answers its `400` and the writer records exactly that request's
one decision — its tenant, the conversation's session, no case, that request's own reference and the
shape rule — so the outage leaves nothing behind and the restoration is attributed to the request that
earned it. The unit needs `pnpm build` and nothing else — no database, service, socket or network —
and it proves the policy's answer, not what the fixture's real store does under a denied append; the
independent SQL reading of the refusal audit and of admission is made only on ordinary mounted
responses.

Before a unit runs: `pnpm build`, `pnpm db:migrate:deploy` against that unit's application
database, and `psql … -f tests/acceptance/conversations/fixture-issuance-ledger.sql` against each
provider ledger. Each unit needs its own fresh pair, and the slots are separate variables: two
slots of one command may not name the same database, and no database may be named by two selected
units. A database reached as `localhost`, `127.0.0.1` or `::1` is one store, so a second spelling
is refused before anything starts. The drivers still verify their own isolation at run time and
refuse a stale fixture; this file proves the slot arithmetic only. Without
`CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR` the external SDK is packed and installed once by the
checked-in offline helper, which needs `npm` and a standalone `tsc` (`TSC=/abs/path/to/tsc`) that
resolves outside this checkout.

`run.mjs` passes that compiler to the helper explicitly, as `TSC`, because `pnpm` prepends the
workspace `node_modules/.bin` to `PATH` and the `tsc` found there is this checkout's own compiler,
which the helper refuses by design. The operator's `TSC` wins when it is set and is handed over
unchanged — the helper still rejects one that resolves inside the checkout; otherwise `run.mjs`
passes the first `tsc` on `PATH` that resolves outside it. If neither exists, nothing is passed and
the helper reports the missing precondition itself. The offline isolation, the empty npm cache and
the closed registry are untouched: no workspace tooling is ever substituted for the standalone
compiler.

### The installed executable, offline

`offline-consumer.sh` can already drive the packaged quickstart against a loopback fixture an
operator provisioned (`--cli FILE`, with `TEEKIROL_URL`, `TEEKIROL_TOKEN` and `TEEKIROL_SUBJECT`).
`offline-cli-journey.test.mjs` is the check-in half of that promise: it takes the executable from the
same external installation (`CONVERSATIONS_OFFLINE_CONSUMER_DIR`, the directory the helper prints or
the operator names) and answers it from a small `node:http` responder of its own on an ephemeral
loopback port, with fixed synthetic DTOs. Nothing outside that port is contacted, no `npm`, database
or service is needed, and the responder is never started from the shell.

Two ordinary journeys are walked, each on its own journal and its own protected `0600` input. The
first commits a send and drops the usual `202` answer, so the invocation pauses with `status
commit-unknown` and exit `75` while the journal already names C and M in phase `send`; a fresh resume
repeats only the bodyless retry and is answered once with a legitimate typed `429` and integer
`Retry-After`, which pauses again with `status paused` and exit `75` and leaves the same C and M in
place; the third, fresh resume repeats that bodyless retry once, takes the receipt and reads the
page, exiting `0`. The message itself is sent exactly once and every later attempt is zero bytes. The
second journey loses the answer to a trusted proof submission, pauses in phase `proof` with C, M, H
and S journaled, and resumes with the bodyless proof retry only — the code is never presented a
second time — then settles the verdict and reads the verified page for exit `0`. Both journeys assert
their request counts and order, the same identifiers across journals, outputs and request paths, a
private `0600` journal with no temporary file beside it, and that no output line or journal field
carries the message text, the code, the bearer token or the subject. Without the installation the
unit is skipped with that reason and claims nothing; `run.mjs` refuses its command before it starts
instead, and the group stays **PARTIAL**: the responder is a synthetic peer, not the compiled service
that really commits, so a live state/resume journey against a provisioned service stays owed.

### The same installation, mounted

`http-mounted-cli-acceptance.mjs --mounted-cli` is the mounted half of that promise, and one more
ordinary command of `offline-consumer`. It needs a compiled tree, its own freshly migrated application
database and its own provider ledger with that ledger's DDL applied, an installed external consumer
and the offline interpreter the assistant and the contract reader both use. Three loopback ports are
its own and default to `16492` (the compiled listener), `16491` (the deterministic assistant) and
`16493` (the response observer), passed through as `CONVERSATIONS_CLI_APP_PORT`,
`CONVERSATIONS_CLI_AI_PORT` and `CONVERSATIONS_CLI_OBSERVER_PORT`; a port that already answers is
refused rather than shared. The two slot variables are
`CONVERSATIONS_ACCEPTANCE_OFFLINE_CONSUMER_MOUNTED_CLI_APP_DSN` and `…_LEDGER_DSN`.

The observable difference from the unit above is what answers the binary: a small `node:http` peer on
its own loopback port that forwards only this fixture's own ordinary v1 requests — the surface's normal
`Authorization: Bearer <secret>` header for this fixture's credential, its exact subject and one of the
eight declared route shapes — to the normally started compiled listener, and refuses anything else
locally. It carries a body and an entity as opaque bytes and records only a method, a path, an entity
size, the listener's own status and whether that answer was delivered.

Three ordinary journeys are walked, all with the installed binary's own protected input: the mounted SDK
fixture's approved synthetic appointment text, so the admitted turn binds a case of this composition,
its challenge issues, one proof settles against it and the verified read completes. The first loses
three *normal committed success answers* — the start's `201`, the send's `202` and the trusted proof's
`200` — each read to its last byte and then
discarded by closing the socket with nothing written, so no status is ever substituted. Each pause is
resumed by a further fresh process of the same executable: the identical start key replays the same
conversation, the accepted message is recovered by its bodyless retry only, the answerable challenge
is answered once, and that answer is recovered by the bodyless proof retry only. The second journey
is the rate-limit lane: the principal's own proof bucket is recorded at the library's real ceiling in
the window in force — one fully valid persisted budget row, with no traffic generated, no request
shaped differently and no configuration changed — so the ordinary bodyless proof retry meets the
backend's own typed `429` with `Retry-After`. The run reads the actual budget values, proves the
refusal wrote no new admission and no new proof, waits boundedly for the next normal window and
finishes the same journal with one fresh resume.

The third journey loses the transfer rather than the answer, and it is the only place this run holds a
request instead of an answer: the observer reads this fixture's own one normal send to its last byte,
confirms the credential, the subject and the route it already checks, and then neither forwards it nor
writes anything back, so nothing of it reaches the service and no status is invented in its place. The
wait is the quickstart's own 60-second invocation budget aborting that in-flight request, which is
exactly the ambiguous write it pauses on (`commit-unknown`, exit 75) with the conversation and message
id it had already saved, and the application's rows show no receipt of any kind for that id. The saved
`M` is then resumed bodylessly — the only recovery the contract documents for it — and the backend
spends it as its content-free negative tombstone and answers the definitive `409 intake_not_committed`.
The quickstart's own handling of that answer is observed, not assumed: it reads the state first,
retires `M`, saves the journal as fresh-input work under the same `K` and `C`, and exits 2 with its own
`fresh message text and a new client message ID` sentence; a resume given no value at all asks for that
input and writes nothing, and one further resume with the fresh text commits a genuinely new message
under a new client message id. The tombstone still stands afterwards, the retired id carries no
admission, scope, verdict or slot, the old body is never presented a second time and nothing is claimed
about a proof that was never taken. That lane's provider counts are scoped the same way: one entry and
one realised effect for the one admitted case issue and none at all for the refused, retired or held
message, so an unproven proof never enters the ledger.

Every identifier is compared on both sides: the journal's K, C, M, H and S against the request paths
the observer recorded and against the application's own rows (one accepted receipt, one admitted
inbound, one challenge scope naming H, one `verified` verdict and one counted slot naming S whose own
outcome is that settlement's `matched`), and the provider's ledger is read on a second connection with
its pre-dedup entry counts kept separate from its realised effect counts — one entry and one effect per
ordinary issue and per ordinary proof. Counts are scoped the same way: a request count is one exact
exchange the observer saw answered, and a durable count is one exact row the application wrote. A
stage that does not hold ends the run there, so a failed first lane never reaches the second lane's
budget row, the held-transfer lane runs last on nothing but its own journey, and a refused startup is
reported as its one fixed stage rather than as raw child output.

### The terminal repeat, and the two read resumes behind it

`http-mounted-cli-acceptance.mjs --mounted-cli-terminal` is the second mode of that same driver and a
separate command of `offline-consumer`, with its own slots
(`CONVERSATIONS_ACCEPTANCE_OFFLINE_CONSUMER_TERMINAL_CLI_APP_DSN` and `…_LEDGER_DSN`) and the same three
ports. It injects nothing: one `--state` invocation walks the ordinary journey in a single process —
the conversation commits, one receipt is accepted, the one proof settles `verified` and the verified
page ends the invocation with exit `0` on the conversation, that receipt, the verdict and the page
count. The journal it leaves is a private `0600` file of exactly `origin`, `phase`, `k`, `c` and `m`: it
names the read phase, and both proof values are already retired.

The journey's own exchanges are then read one at a time, because no loss is the claim. The provider
ledger the run begins on is asserted empty, so each provider count below is a delta of this lane's own;
the start carried the journal's `K` as its idempotency key and every later call named that one `C` in its
path; and the start, the send, the proof and the verified page were each delivered with its own ordinary
success — `201`, `202`, `200` and the page's `200` — none of them held and none refused.

The application's rows are read on their own connection: the same case carries that receipt, exactly one
`verified` verdict settled on one `matched` slot, one `completed` completion and continuation with one
published reply and no occupied turn, handoff, proposal or operation. The transcript is that
receipt's linked inbound — the one customer member, and the message the receipt itself names — the one
prompt its challenge issued and the one reply the continuation published: two assistant members, of
which exactly one is a model reply. A `CaseMessage` join, independent of that ordering, shows that reply
answering the receipt's own admitted message in that same case. The reply is the listener's own
asynchronous work, so the run waits for it boundedly; the page count the invocation itself read is
compared with that transcript member by member rather than as a number, and the two are never conflated.

The page's membership is compared and not only its length. The observer between the binary and the
listener already holds that answer as opaque bytes, and the one extraction it makes is of the terminal
repeat's own complete `200` page: a transient, allowlisted `[{messageId, role}]`, in the order the
answer returned it, with nothing else of the entity kept — no text, no instant, no header and no raw
body. An answer whose byte counter ran past the entity bound was not read whole, so it is recorded as
extracted-nothing instead of being compared on a truncated body, and a member that is not an id of the
contract's own shape under a role of the page's own enum refuses the whole extraction rather than
shortening it. An id the contract spells in uppercase is well-formed and kept exactly as it arrived,
so nothing here normalises a member into one the durable rows never wrote. The durable side is the
scoped SQL read's own exact message ids, ordered by the sequence the page is projected from, beside
their roles; the existing provenance, in-reply-to reply, count and status checks stand around it, and
the pairs are compared and dropped. The journey's page must be exactly two or three rows of that
order, at the length the binary printed, and each resume's page must be all of it. A page that ends
before the reply is durable is a valid durable prefix of that order rather than a missing member, and
nothing here measures or implies the instant at which the reply was published.

That read-phase journal is then resumed twice by fresh processes with stdin closed. Each reads only
State and the page for the journal's own `C` and nothing else, both with no request entity and both
answered `200`, and ends with exit `0` on the same conversation and the settled page count, answered the
whole durable membership in that same order and with those same roles. What the journal's own bytes,
the receipt and proof facts, the transcript and the provider's totals were before the first resume is
the baseline compared after each: all of them are unchanged — the durable member ids among them — so
the membership each resume was answered with is the same durable snapshot, and no resume is compared
with another. That lane's provider counts are one entry and one realised effect for its one ordinary
issue and for its one ordinary proof.

A private `CONVERSATIONS_HTTP_FIXTURE_ROOT`, when the operator names one, receives
`mounted-cli-terminal-observation.json` — digests, counts and booleans only, including whether the
journey's page was that prefix and whether both resumes' pages were the whole membership, never which
member either of them carried. Neither that file nor the `observation` count line is written or printed
until the whole run has held: every check of the lane, then the listener's and the assistant's own
complete close and the scan of both streams of each for the text, the code, the token and the subject. A
run that left any check failing reports exactly that and retains no sample, so an earlier run's file is
never mistaken for this one's evidence.

That file's fixed path is treated as an occupied path when anything is already there, and the run
refuses before it starts rather than writing over it: a regular file, a directory and a symlink whose
target does not exist are each the fixed `fixture root prior artifact` label, checked with `lstat` so
the entry itself is what is answered for and a broken link is never read as a free path. Nothing at
that path is read, opened, removed or replaced by the refusal. The file is then created exclusively
(`wx`, mode `0600`) in the one call that writes it, so it is private from the instant it exists — which
is why no later `chmod` is needed — and a path that appeared between the preflight and the write stops
the run on the same fixed label: it overwrites nothing, prints no `observation` count line and retains
no sample.

### The operator progression, through one journal

`http-mounted-cli-acceptance.mjs --mounted-cli-operator` is the third mode of that driver and one
command of the ordinary subset `mounted-cli-operator` — a subset, never a group, so it changes no
group's standing and no group requires it by default. It reuses everything the two modes above already
compose and adds nothing to the product: the compiled listener and provisioner, the flag-off process
and the Guardrails default publication, the offline provisioner reading a private `0600` manifest with
this fixture's synthetic principal and kid, the deterministic assistant on its own port, the flag-on
readiness line, the bounded per-stream capture of every child and the same secret scan. The one thing
it does differently is place **nothing** between the installed binary and that listener: each
invocation is given the literal listener origin, so every exchange is the binary's own request against
the real compiled route. It injects no fault — nothing dropped, held, throttled or re-statused — seeds
no budget row and reads no other lane's rows; the ordinary budgets its own requests consume accrue as
they normally would, outside what this lane compares.

```sh
pnpm build                                    # apps/api/dist: the compiled listener and provisioner
export DATABASE_URL=postgresql://...@127.0.0.1:5432/conv_cli_operator
export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_cli_operator_ledger
pnpm db:migrate:deploy                        # including the Conversations HTTP budget migration
psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
  -f tests/acceptance/conversations/fixture-issuance-ledger.sql
export CONVERSATIONS_HTTP_PYTHON=/abs/python              # uvicorn, fastapi and PyYAML
export CONVERSATIONS_OFFLINE_CONSUMER_DIR=/abs/consumer   # `bash offline-consumer.sh` prints one
node tests/acceptance/conversations/http-mounted-cli-acceptance.mjs --mounted-cli-operator

# the same command as one opt-in unit of the runner, on its own two slots
export CONVERSATIONS_ACCEPTANCE_MOUNTED_CLI_OPERATOR_APP_DSN=postgresql://...@127.0.0.1:5432/conv_cli_operator
export CONVERSATIONS_ACCEPTANCE_MOUNTED_CLI_OPERATOR_LEDGER_DSN=postgresql://...@127.0.0.1:5432/conv_cli_operator_ledger
node tests/acceptance/conversations/run.mjs --subset mounted-cli-operator
```

It needs a compiled tree, an installed external consumer, the offline interpreter, an application
database that is freshly migrated and holds no provisioned kid for this tenant, and a provider ledger
with that ledger's DDL applied; the two databases are separate and both are literal loopback. Two
ports are its own and default to `16492` and `16491`, passed through as `CONVERSATIONS_CLI_APP_PORT`
and `CONVERSATIONS_CLI_AI_PORT`; it composes no observer, so it neither binds nor checks the observer
port. Either runner or standalone form needs its own fresh pair: no database of another mode, group or
subset may be reused.

The lane is one journal walked once. One `--state` invocation sends this composition's own synthetic
adviser-request utterance with its verification code, settles its one verified turn and leaves a
read-phase journal at `0600` holding exactly `origin`, `phase`, `k`, `c` and `m`; its case carries one
`requested` transfer and the one request-only `handoff_started` audit that records it. Then, in order:

1. one fresh closed-stdin `--resume` exits `0` on `conversation <C>` and `handoff requested`;
2. the ordinary authenticated `GET /operator/cases?status=awaiting_operator&limit=5` names that same
   case as a requested transfer at claim version `1`, and one ordinary
   `POST /operator/cases/:caseId/claim` with that expected version answers `200`;
3. the protected public State — read with this fixture principal's own bearer and subject — reports the
   transfer `accepted`;
4. one further closed-stdin `--resume` exits `0` on `handoff accepted`;
5. one ordinary `GET /operator/cases/:caseId` names this operator as owner at claim version `2`, and one
   ordinary `POST …/release` with that version answers `200` with no current transfer;
6. the public State reports the transfer `completed`;
7. the same journal resumed with stdin closed exits `2` on `status assisted-recovery-required` with the
   exact closed-adviser diagnostic `assisted recovery required: the adviser request is closed` on its
   own stream.

Each phase is read independently on the driver's own connection, scoped to this tenant, this
conversation, this message and that case's own transfer: one accepted receipt for the journal's `M`,
one challenge scope, one `verified` verdict on one counted `matched` slot, one completed completion and
continuation, the receipt-linked inbound beside its one issued prompt and one model reply together with
the reply link a `CaseMessage` join proves, no occupied turn, proposal or operation and no second
transfer, and the ownership move automation `1` → authenticated operator `2` → automation `3` over that
same transfer with its acceptance and completion in that order. The optional assignee of the transfer
is read and never required. The queue entry, the claim and the detail are compared with those rows
rather than trusted on their own labels: the same case, the same transfer id, the authenticated
operator as the returned owner, `isYours` on the detail and the transfer `accepted` in both. The
provider's four record sets are read on their own connection and each
holds one entry and one realised effect, bound to that issue's verification and issue key, to the
counted reservation and to that one `matched` outcome.

The audit trail is counted in the shapes it persists. The request appends one request-only
`handoff_started` of the customer, and its actor is compared with the trusted subject actor of the
verification record that case's one verdict settled — joined through that verdict's tenant, challenge,
case and submission, never named by the driver. The claim appends exactly two linked same-actor
`handoff_started`
events of the authenticated operator: the transactional one the ownership port writes beside its
transition, and the supplementary one that names the resulting claim version. The release appends one
linked transactional `handoff_completed` beside one legitimate same-actor version supplement whose own
transfer id is `null` — the persisted form of that path, not a second completion — so the case ends
with three linked starts, one linked completion and one version supplement.

Every resume is compared with the snapshot taken before it: the journal's own bytes, its private mode
and its five fields, the scoped durable rows and the provider totals are unchanged. The normal HTTP
budgets the lane's ordinary requests accrue are outside that comparison: the fixture injects no budget
row and reads no budget, so no budget delta is measured and nothing is claimed about which budget rows a
resume moved.

What the lane does **not** claim, and nothing it prints implies: no injected fault, no held or dropped
answer, no cancellation, no controlled overlap or race, no stopped scenario, no remote or live
provider, no per-request trace of the binary's own requests (none is observed) and no request-accessible
control of any kind. It manufactures no public `cancelled` state and does not reach a paused or unmapped
scenario; the release status of every group is unchanged. Its count line — printed only once every
check of the run held, after the listener and the assistant closed with a complete capture and both
streams of each were scanned — carries fixed labels, counts, booleans and the digests of the journal's
own identifiers, and never a journal value, a case or transfer id, a token, a subject or a child's
output. A run that stops anywhere prints the fixed `observation  withheld stage=failed` line and claims
nothing.

### How those lanes read a child's output

Every child of the mounted lane — each quickstart process from its first chunk until both of its
streams have closed, the compiled provisioner, the compiled listener and the assistant — is captured
by `lib/child-stream-capture.mjs` rather than by keeping the end of each stream. Each stream is
decoded with a streaming UTF-8 decoder, so a character split across two `Buffer` chunks decodes to
itself, and scanned chunk by chunk on its own, holding one boolean per value and one per fixed
output line plus an overlap of one character less than the longest of them, which is exactly what a
value split across a chunk boundary needs. Sentinel detection is never run over the two streams
concatenated, and no whole history is kept: the only retained text is a bounded tail of each stream,
used for the fixed lines a legitimate assertion reads (`status commit-unknown`, the receipt line,
`kid=…`, the readiness line). A run is credited only after the child's stdio has closed and both
streams have drained, so a tail or a boolean is always read from a complete capture, and a failed
assertion reports a static stage, an exit status and a bounded count — never a tail, a captured line
or a value, even when the assertion that failed was the one forbidding a value.
`child-stream-capture.test.mjs` is the in-memory unit of that module: harmless synthetic markers, one
split across a chunk boundary, one older than the retained tail, one divided between the two distinct
streams and found in neither, a multi-byte character split across chunks and two clean drains. It needs
no database, service, installation or network, and it is one more command of `offline-consumer`, which
stays **PARTIAL**.

`terminal-evidence.test.mjs` is the unit of the two helpers the membership comparison and that artifact
rest on, and it needs no more than `child-stream-capture.test.mjs` does: a two-member answer accepted as
the prefix of the settled three it is, the full membership accepted whole, a different order, a repeated
member, a missing one, a right id under the wrong role and two look-alike objects that are not members
each rejected, a malformed member, a foreign body and an entity past the relay's byte bound refused
whole rather than compared short, an id the contract spells in uppercase kept exactly as it arrived, and
no field of a page other than the id and the role kept — its text and instants are asserted absent from
what the extraction returns. For the artifact it checks that an occupied path is a prior artifact of
every kind, a broken symlink included, that a refused path is left byte for byte as it was, and that a
free path is created exclusively and privately with a second create neither overwriting it nor claiming
to have written anything. It is the last command of `offline-consumer`, which stays **PARTIAL**.

No proof value, message text, token or subject is read, compared or printed.

### Egress

The one command that still depends on host-enforced egress isolation is the external consumer lane:
the packed-tarball `npm install --offline` and the standalone TypeScript compiler, run by
`offline-consumer.sh` for the `offline-consumer` group and the `fresh-sdk` subset, and reused by
every unit that needs an installed SDK. The plan requires that install to run in an environment
that permits only loopback (or an equivalent enforced egress denial); `run.mjs` neither creates such
an environment nor adds configuration for one, and it is an operator or CI responsibility. The HTTP
driver binds the literal loopback ports it checks and starts nothing external.

## The mounted intake, single-turn, first-writer, proof-bounds and page-append modes

`http-fixture-acceptance.mjs` also carries five explicit opt-in modes of its own. Each is selected by
naming exactly one of them on the command line, each writes into a fresh pair of its own, and none of
them runs the flag-off, startup-refusal, wire, size, `curl` or negative lanes the ordinary journey runs:

| Mode | What it exercises |
| --- | --- |
| `--mounted-intake` | one conversation over the compiled listener: a genuine admitted `202` read and dropped in the observing Fetch after its body; the committed receipt (server message id, acceptance instant, immutable witness digest), its checkpoint and its occupied turn read back from the driver's own connection before anything is restarted; that same `K` answered as an equal pair of concurrent calls and that same `M` as a second equal pair, one call per **real compiled listener** each, while the case is held at its challenge with no proof sent — four requests that replay rows the lane had already committed, answering the same conversation, the same instant and the same receipt with four distinct request ids and no added admission, receipt, member or fingerprint; both old listeners confirmed closed (the child exited and nothing answers on its port) before a fresh compiled process starts against the same fixture authority, after which those rows are unchanged; the identical start key replaying the same conversation and instant and the exact bodyless receipt retry answering the same message; one ordinary proof with one persisted verified verdict, one completed continuation and exactly one durable held publication with the turn released; and the ordinary read of that finalized transcript dropped and retried to the same message identities. Its provider ledger is counted on its own connection — exactly one issue entry and one proof entry, one realized acceptance under one issue key and one matched result — and its booking ledger is claimed absent only when the private run path was named and the read itself answered ENOENT, and is otherwise reported unmeasured and skipped |
| `--mounted-single-turn` | one ordinary turn held at its own stable awaiting-verification state (challenge active, no proof sent), then a distinct valid `M` of the same principal and the exact winner replay delivered together: exactly one ordinary accepted receipt, the typed `409 turn_pending`, exactly one owned `turn_pending` intake audit, no receipt, turn or fingerprint for the refused `M`, winner still the sole occupied turn; one valid proof whose committed `200` is dropped; the persisted verdict, completion, identity audit and slot read back before the actual compiled listener is restarted and again after; the exact bodyless proof retry issued twice; exactly one finalized reply, one completed grant and continuation, the slot released; and finally the previously refused `M` presented with explicit ordinary text, admitted exactly once with its own receipt — whose server message id and acceptance instant are compared with that answer — a slot that may be still its own or already released only with its publication committed in the same read, and its own ordinary publication under that receipt's message id, the first turn's members staying the ordered prefix; the provider's ledger read on its own connection immediately after the verified `200` (exactly one proof entry and one matched result, from a zero baseline) and again immediately after both retries (still exactly one entry and the same result, correlation and issuance facts), so a deduplicated extra entry fails |
| `--mounted-first-writer` | the first contention of new rows, on **two** compiled listeners and a bounded in-process arrival barrier that releases each predetermined pair only once both prepared calls have reached that local pre-Fetch checkpoint, so neither is forwarded before both have arrived: on a tenant that holds no conversation at all, one start key presented twice at once — two `201` answers naming one conversation and one created instant, each its own request with its own id, and exactly one committed start; that conversation's first message id presented twice at once — two `202` answers with one receipt and one acceptance instant, and in the committed rows one admission, one receipt with its witness and decision, its one bound checkpoint and the one occupied turn, with nothing published; a second first conversation of the same tenant whose first turn is contended by two distinct valid first messages — exactly one ordinary `202` receipt and exactly one contract-typed `409 turn_pending` carrying its own request id, exactly one owned intake block of this company, and no receipt, turn or fingerprint for the refused message; both listeners then proved closed and replaced by one ordinary compiled process, after which both start keys replay their own conversation and created instant and both admitted messages are recovered by the exact bodyless receipt retry, with the committed receipt identities, witnesses, decision and checkpoint bindings and reservation instants unchanged. One occupied turn, one issued prompt, no reply and one realized issuance per conversation, and no proof entry at all |
| `--mounted-proof-bounds` | one ordinary challenge's attempt ceiling over **one** compiled listener. One fixed conversation of this fixture's own principal: its first message admitted, its challenge read from the State the listener answers — that same answer also reports the top-level `retrySubmissionId` as null, because no slot exists yet — and no scope, verdict or slot written yet, one occupied turn, one prompt, one realized acceptance and no check. Then one ordinary mismatching submission, whose numbered slot, own `mismatched` verdict and one realized provider check are read back on the driver's own connections, keyed by that reservation and the challenge's immutable issue key. The listener is then closed, proved closed and replaced; the committed facts are unchanged across the restart, and the same authorized challenge and the exact same submission recover that verdict bodylessly — one bodyless `verify_retry` request of its own, no new slot, verdict or check. The two later ordered legitimate wrong answers follow, the third of which locks the ceiling: three sequential numbered slots and three realized checks, one per reservation and submission, one `locked` verdict, the locked State with no challenge and nothing granted, the turn released, one withholding, one prompt and no reply. A further fresh submission is then refused by the route's own declared `409 verification_unavailable`, with no slot, verdict, check, prompt, grant or issue added. Then one ordinary valid fresh message of the same principal — which a locked challenge can issue no proof for — is refused by that same declared `409` on a lane of its own: one attributed send answer whose canonical request id its envelope and its header both state, no receipt for that message id, no admission, receipt identity, replay fingerprint, turn or transcript moved, exactly one further `challenge_not_pending` guard decision over the one the proof refusal left, and the proof bounds exactly as the lock settled them. Every answer is held against the installed artifact's declared response, and the booking ledger is claimed absent only at a named private path |
| `--mounted-page-append` | the ordinary append boundary of one verified transcript over **one** compiled listener: one authorized start, one predetermined factual message proved through the challenge its own State answers, and the three members one admission, one issuance and one completion committed independently — the receipt-linked inbound, the issued prompt and the guarded reply — with the slot released, the receipt still the accepted one its `202` named, one scope, one verified verdict and one completed completion, and the provider's separate ledger read before the proof and immediately after it at exactly one issue key, one realized acceptance, one proof entry and one matched result. The size-one first page of that order delivers exactly the first durable member and issues a real continuation, which is walked once from that token as a baseline; one distinct follow-up message on the same verified conversation then commits its own inbound and guarded reply as the two rows after the original three, its receipt compared with the answer's own client message id, server message id and accepted instant, the durable admission and visibility counters at exactly `2`/`5`, every original member and proof fact preserved including the one scoped proof binding held as the same tuple from the settled checkpoint through the append and both walks, and both turns' stored `CaseMessage` reply targets read on the driver's own connection; that exact token resumed after the commit answers precisely its original suffix, in the roles it was delivered with, and then null, with no appended member; and a new first page with a genuine fresh walk delivers the whole appended order, which leaves the same counters at `2`/`5` and, at that final read, the case with zero handoff records, zero booking proposals and zero operations, while its measured audits hold exactly one `identity_verified` at the settled count and no `handoff_started` or `handoff_completed`. Every answer is held against the installed artifact's declared response |
| `--mounted-origin-rollout` | one ordinary ordered process handoff of an origin cutover, over **one** literal loopback port reused by four real processes and never two at once, each read from `/proc` — after its own readiness answer, and for the handed-over writer after the predecessor Guardrails policy revision has published — and admitted only as a distinct process of its own compiled entry before any scored legacy or SDK traffic goes through it, with no claim made about the readiness and policy requests that reach a process before that check. The approved previous fence-aware tree is named by `CONVERSATIONS_HTTP_COMPATIBLE_TREE` and resolved once at lane start: its Git HEAD is the pinned commit, its own compiled `apps/api/dist/main.js` exists, and that artifact's digest is printed beside this checkout's as a label. A flag-off process of that tree answers mounted health, starts one ordinary legacy web-chat session and reads that session's own empty conversation back under the exact `x-teekirol-chat-session` header, and answers no v1 route; it is then stopped with its own `SIGTERM`, has to still have been running when that signal was sent, has to leave on it without escalation and without a code that says it was killed, and the port it bound has to really answer `ECONNREFUSED` before anything replaces it — a probe that only times out is reported unmeasured and fails the claim, and a missing prerequisite stops the lane on one fixed diagnostic instead of being scored and then passed over. Both flag-off processes are handed one private `CONCIERGE_CHAT_SESSION_FILE` under the lane's own directory — an input both revisions already read — so the rollback opens the same session store rather than a per-child directory no other process has heard of. This checkout's principal is provisioned with no listener of the lane alive: after the old process is gone and before the enabled candidate exists. The enabled candidate of this checkout then takes that port, is proved by `/proc/<pid>/exe` and `/proc/<pid>/cmdline` to be its own compiled main, and holds one ordinary start and one ordinary send at the stable awaiting-verification state, whose committed rows and the provider's separate counts are read on the driver's connections. It stops normally; the flag-off compatible process then takes the port as a rollback and answers mounted health, no v1 route, the same legacy session resumed and fresh legacy traffic, while the held Conversations identity — receipt, witness, occupied turn, admissions and fingerprints — and the provider counts stay exactly as the candidate committed them, so nothing of that held work was drained. Finally the enabled candidate returns as a distinct process, replays the exact start key and the exact bodyless receipt retry with no further provider entry, and finishes the held turn: one ordinary proof of the exact challenge the earlier candidate issued, presented with the fixture's code, after which the driver reads one verified verdict, one completion, one published reply, the released slot and the same single receipt back on its own connections, with exactly one matched provider proof. The lane prints its three phases separately: the SQL rehearsal is a separate command and is untouched |

`--parser-contract` is not one of these modes: it selects the ordinary journey itself, and adds only
the parser block described under the refusal audit above, on that journey's own pair and listener. No
environment variable selects it, and naming it beside a mounted mode is refused.

The modes need the driver's usual prerequisites — `pnpm build`'s compiled artifacts, an
`@teekirol/conversations` installed outside the repository and named by
`CONVERSATIONS_HTTP_CONSUMER_DIR`, and the assistant/contract interpreter named by
`CONVERSATIONS_HTTP_PYTHON` — plus the pair of the selected mode, each half named together and never a
database of the journeys or of the negative lane:

| Mode | Application database | Provider ledger | Optional ports |
| --- | --- | --- | --- |
| `--mounted-intake` | `CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN` | `CONVERSATIONS_HTTP_INTAKE_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT`, `CONVERSATIONS_HTTP_SECOND_APP_PORT` |
| `--mounted-single-turn` | `CONVERSATIONS_HTTP_TURN_APPLICATION_DSN` | `CONVERSATIONS_HTTP_TURN_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT` |
| `--mounted-first-writer` | `CONVERSATIONS_HTTP_FIRST_WRITER_APPLICATION_DSN` | `CONVERSATIONS_HTTP_FIRST_WRITER_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT`, `CONVERSATIONS_HTTP_SECOND_APP_PORT` |
| `--mounted-proof-bounds` | `CONVERSATIONS_HTTP_PROOF_BOUNDS_APPLICATION_DSN` | `CONVERSATIONS_HTTP_PROOF_BOUNDS_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT` |
| `--mounted-page-append` | `CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN` | `CONVERSATIONS_HTTP_PAGE_APPEND_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT` |
| `--mounted-origin-rollout` | `CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN` | `CONVERSATIONS_HTTP_ROLLOUT_LEDGER_DSN` | `CONVERSATIONS_HTTP_APP_PORT`, `CONVERSATIONS_HTTP_AI_PORT` (plus the required `CONVERSATIONS_HTTP_COMPATIBLE_TREE`) |

The origin-rollout mode is the one mode with a required input of its own: `CONVERSATIONS_HTTP_COMPATIBLE_TREE`
names the approved previous fence-aware checkout the handoff starts from, as an absolute path that
exists. `run.mjs` passes it explicitly to that command only, lists it among that unit's needs, and
refuses the unit by name — never by value — when it is absent; the driver reads that tree's Git HEAD
once, at lane start, and refuses the lane when it is not the pinned commit. That binary is the
post-fence previous build: it is deliberately not the pre-fence SQL writer, and nothing this lane
observes stands for that writer's phase.

Under `run.mjs` those slots are exported as `CONVERSATIONS_ACCEPTANCE_INTAKE_CRASHES_MOUNTED_INTAKE_APP_DSN`
with `…_MOUNTED_INTAKE_LEDGER_DSN`, `CONVERSATIONS_ACCEPTANCE_INTAKE_CRASHES_MOUNTED_FIRST_WRITER_APP_DSN`
with `…_MOUNTED_FIRST_WRITER_LEDGER_DSN`, and `CONVERSATIONS_ACCEPTANCE_SINGLE_TURN_MOUNTED_TURN_APP_DSN`
with `…_MOUNTED_TURN_LEDGER_DSN`, and (under `issue-and-proof`) `CONVERSATIONS_ACCEPTANCE_ISSUE_AND_PROOF_MOUNTED_PROOF_BOUNDS_APP_DSN`
with `…_MOUNTED_PROOF_BOUNDS_LEDGER_DSN` beside the proof driver's `…_ORDER_APP_DSN` with `…_ORDER_LEDGER_DSN`,
and (under `origin-cutover`) `CONVERSATIONS_ACCEPTANCE_ORIGIN_CUTOVER_ORIGIN_ROLLOUT_APP_DSN` with
`…_ORIGIN_ROLLOUT_LEDGER_DSN`, and — the one such mode no group lists — the `mounted-page-append`
subset's `CONVERSATIONS_ACCEPTANCE_MOUNTED_PAGE_APPEND_APP_DSN` with `…_LEDGER_DSN`; every
application database is freshly migrated and every ledger carries
`fixture-issuance-ledger.sql`, exactly like every other pair. Each mode needs its own two fresh stores:
no database of the journeys, of the negative lane or of another mode may be reused. A private
`CONVERSATIONS_HTTP_FIXTURE_ROOT` records each mode's bounded observation file
(`mounted-intake-observation.json`, `mounted-single-turn-observation.json`,
`mounted-first-writer-observation.json`, `mounted-proof-bounds-observation.json`,
`mounted-page-append-observation.json`, `mounted-origin-rollout-observation.json`). The origin-rollout
file holds only phase labels, artifact digests, process ids, booleans and counts — no session id,
token or fixture text; the page-append file holds counts, statuses and digests of the member order,
never a message id, a token or a text.

Every group those modes belong to stays **PARTIAL**. None of their modes claims a process killed inside
an intake or proof transaction, a lost final reply, the pretrim, conflict or proof-in-text refusals, a
checkpoint rollback, a genuine pre-publication model or connector pause, a negative retry raced against a
delayed original, or any cross-owner, adversarial or malformed delivery. A dropped committed answer shows
only that committed work is recoverable through the documented retry, and the first-writer mode measures
one local pre-Fetch checkpoint in the driver: both prepared SDK calls reach it, both are released there,
and each then receives its own real answer from its own listener — no simultaneous socket arrival and no
interleaving inside the database transactions. The proof-bounds mode claims no controlled mounted
pending-proof or provider timeout, no clock moved to a challenge deadline over HTTP, no delayed provider
return past its slot, no process killed inside a proof transaction and no controlled publication or
transaction: its lock is the ordinary third wrong answer and its recovery is the documented bodyless
retry. Its post-lock fresh message says only that this lock renewed nothing — no clock reaches
a challenge deadline in these lanes, and renewal after an expiry is the prepared-recovery lane's own
observation. The proof driver's `--deadline-order` half is the deterministic service-port reservation and
timeout, and it is explicitly not mounted socket-timeout evidence; its `--retry-deadline` half is that
same compiled port once more, ordering the exact bodyless retry at the immutable deadline *before* any
maintenance pass, so the retry's own terminal settlement — not a caller-free sweep — is what the lane
reads back, and a fresh maintenance process at that same instant afterwards finds nothing to expire.
The origin-rollout mode is the
application half of a cutover and nothing else: no principal is revoked, no role is drained or made
NOLOGIN, nothing is quarantined, no writer-generation barrier moves, no in-flight mutation is drained,
no stale lease is taken over, no queued legacy operation is reconciled, and the binary it hands over from
is fence-aware rather than the pre-fence SQL writer. Its rollback observation states that a disabled
process left the committed rows and the provider counts exactly as they stood — not that it would drain
nothing under a live load. The proof it presents after the handoff is pending verification recovery
followed by an ordinary new proof of a challenge its own candidate issued, and not the reconciliation
of a preexisting pending, in-flight or unknown legacy mutation: every row it proves was committed by a
process the lane started, in front of it.
Each mode prints that distinction and lists what it leaves unproven. The page-append mode is the
exception above: no group lists it, it is wired only as the `mounted-page-append` subset, and what it
walks is one sequential boundary — the first turn settled and released before the second is sent — so
it claims no overlapping commit, no outage, no fault control, no late attachment and no malformed,
foreign or stale cursor, and its pass changes no group's standing.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | every wired command of the selection passed (a partial group or a subset says so explicitly) |
| `1` | a command failed, or a group has no runnable local evidence (paused, missing); the full gate also exits `1` whenever a group is not FULL |
| `2` | usage error (unknown flag, group or subset), or in group/subset mode a required variable is absent or invalid |

No DSN, credential, proof, message text or key is printed: a refusal names the variable only.
