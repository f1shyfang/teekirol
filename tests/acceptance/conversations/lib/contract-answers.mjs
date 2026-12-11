/**
 * One received answer, held against the answer the artifact declares for it.
 *
 * The mounted lanes of this directory answer the same question in the same way: what does the
 * contract say this operation answers, and does the answer that really arrived match it? The facts
 * are never a second table beside the artifact — they are the artifact's own, read by
 * `contract-artifact.mjs` from the package the external installation ships (and proved the checked-in
 * candidate byte for byte by `installed-artifact.mjs`). Both mounted drivers hold their bodies against
 * this one matcher; neither carries a walker of its own.
 *
 * Two facts are shared here:
 *
 *  * `declaredAnswer` names the declared success, or the response whose own inline code enum names a
 *    contract code *for that operation*. A code the operation does not declare is a finding, never a
 *    lookup that falls back to the artifact's global code map.
 *  * `contractShapeIssues` walks a real body through its own declared schema.
 *
 * The walk is strict in this order, and it never reads a value it has not first accepted:
 *
 *   1. `$ref` chains are followed inside the artifact;
 *   2. `allOf` — every branch holds, and the node's own sibling keywords still hold beside it. The
 *      first branch owns closure because it is the schema the answer really is; a later branch only
 *      adds constraints, so it may name fewer members than the answer carries — unless it closes
 *      itself with `additionalProperties: false`, which is then a constraint like any other;
 *   3. membership in the declared `type` union, before anything is read out of the value. A
 *      `null`-only branch accepts only `null`; a declared `object`, `array`, `string`, `integer`,
 *      `number` or `boolean` branch has to match that actual JSON type; an integer is an integral
 *      finite number and an array is never an object; and a value no JSON document can carry (an
 *      absent body, a function, a non-finite number) is a finding of its own;
 *   4. `anyOf` — at least one alternative has to hold completely, and a branch that only overlaps
 *      the value is not a pass;
 *   5. the constraints applicable to the value that arrived, and only to it — a nullable `object`
 *      or `array` that declares members is held by them when the value is that type and by nothing
 *      but `null` when it is `null`: `required` and closure for objects, `items` for arrays,
 *      `pattern`, `minLength` and `maxLength` in code points for strings, `minimum` and `maximum`
 *      for numbers, and `enum` and `const` for whatever arrived, `null` included.
 *
 * The keyword set is the one the pinned artifact uses for its response schemas — `$ref`, `allOf`,
 * `anyOf`, `type`, `enum`, `const`, `required`, `properties`, `items`, `pattern`, `minLength`,
 * `maxLength`, `minimum` and `maximum`. Closure is the shape a node declares: an object that states
 * its `properties` states the whole set — the case the document's own `additionalProperties: false`
 * describes at every object it closes — and an object that states `additionalProperties: false` with
 * no members declares that it carries none. Every other key the document carries is an annotation
 * (`description`, `format`, `example`, `examples`, `default`, `title`, `x-teekirol-*`) that constrains
 * no answer. The walk reports bounded findings as bounded text: the sentences name the place and the
 * declared constraint, never the received value, its content or the name of a member it does not
 * declare, so a finding can be printed by any caller. Nothing here prints, formats or decides: the
 * caller names the operation and the answer it expected and reports the findings itself.
 */

/**
 * Every JSON type a declared schema may name, in the order a finding spells them.
 *
 * A `type` union is a set of these words; anything else in a `type` is a finding about the artifact
 * rather than a branch this walker would guess at.
 */
const JSON_TYPES = Object.freeze(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

/**
 * How many departures one walk reports at most.
 *
 * A long array of wrong values must not turn one failing assertion into unbounded output: the walk
 * stops adding sentences past this bound and says so with one last bounded sentence, which carries
 * the place but no value.
 */
const MAX_ISSUES = 24;

/** Whether one value is a JSON object rather than an array, a scalar or null. */
function isContractObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One value's own JSON type, or `not-json` for a value no JSON document can carry.
 *
 * An integer is a finite number with no fractional part and a number is a finite one, so `1.5` is a
 * `number`, `2.0` is an `integer`, and `NaN` or `Infinity` is neither. An array is a type of its own
 * and can never answer an `object` branch.
 */
function jsonTypeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'not-json';
    return Number.isInteger(value) ? 'integer' : 'number';
  }
  return 'not-json';
}

/** Whether one actual JSON type is a member of the declared `type` union. */
function typeInUnion(declared, actual) {
  // `number` admits an integral value: every integer is a number, while `integer` admits only those.
  if (actual === 'integer') return declared.includes('integer') || declared.includes('number');
  return declared.includes(actual);
}

/** The declared `type` union of one node, or `null` when it names a word that is not a JSON type. */
function declaredTypes(resolved) {
  const named = Array.isArray(resolved.type)
    ? resolved.type
    : resolved.type === undefined
      ? []
      : [resolved.type];
  if (!named.every((entry) => typeof entry === 'string' && JSON_TYPES.includes(entry))) return null;
  return named;
}

/** One actual JSON type as a sentence reads it, for a finding's own wording. */
function spelledType(type) {
  if (type === 'null') return 'null';
  if (type === 'array') return 'an array';
  if (type === 'object') return 'an object';
  if (type === 'string') return 'a string';
  if (type === 'integer') return 'an integer';
  if (type === 'number') return 'a number';
  return 'a boolean';
}

/**
 * Whether two JSON values are the same value, for `enum` and `const`.
 *
 * `null`, booleans, strings and numbers compare by value; arrays and objects compare member by
 * member, so an `enum` of structured values is held exactly rather than by identity.
 */
function sameJsonValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameJsonValue(item, right[index]))
    );
  }
  if (!isContractObject(left) || !isContractObject(right)) return false;
  const leftNames = Object.keys(left);
  const rightNames = Object.keys(right);
  return (
    leftNames.length === rightNames.length &&
    leftNames.every((name) => Object.hasOwn(right, name) && sameJsonValue(left[name], right[name]))
  );
}

/** One walk's findings, cut to the bound with one last sentence that carries no value. */
function bounded(issues, where) {
  if (issues.length <= MAX_ISSUES) return issues;
  return [...issues.slice(0, MAX_ISSUES - 1), boundedTail(where)];
}

/**
 * How many detail findings one walk keeps before it states the bound rather than walking further.
 *
 * The walk stops adding sentences at this count instead of collecting every departure and cutting the
 * collection afterwards, so one long wrong array costs the bound and no more than the bound.
 */
const MAX_DETAILS = MAX_ISSUES - 1;

/** The one sentence that ends a walk which stopped at the bound; it carries the place and no value. */
function boundedTail(where) {
  return `${where} has more departures than this bound reports`;
}

/** Adds one sentence to a walk, and says whether the bound had already been reached. */
function note(issues, sentence) {
  if (issues.length >= MAX_DETAILS) return true;
  issues.push(sentence);
  return false;
}

/** Adds one child walk's findings until the bound is reached, and says whether it stopped early. */
function addFindings(issues, findings) {
  for (const finding of findings) {
    if (note(issues, finding)) return true;
  }
  return false;
}

/** One walk's findings, each sentence once, ended at the bound when it stopped early. */
function finished(issues, where, truncated) {
  const unique = [...new Set(issues)];
  return bounded(truncated ? [...unique, boundedTail(where)] : unique, where);
}

/** One resolved node without its own `allOf`, so its sibling keywords can be walked beside it. */
function siblingsOf(resolved) {
  const siblings = { ...resolved };
  delete siblings.allOf;
  return siblings;
}

/**
 * Every way one value departs from one declared schema node, in the order the artifact states them.
 *
 * @param {object} contract the facts `readContractArtifact` returned (only `resolve` is used)
 * @param {unknown} value the value that really arrived
 * @param {unknown} node the declared schema node to hold it against
 * @param {string} where the bounded name of the value being walked
 * @param {{closed: boolean}} options whether undeclared members are a finding at this node
 * @returns {string[]} one bounded sentence per departure, empty when the value matches
 */
function shapeIssues(contract, value, node, where, { closed }) {
  if (!isContractObject(node)) return [`${where} has no declared schema`];
  let resolved;
  try {
    resolved = contract.resolve(node);
  } catch {
    return [`${where} names a schema the artifact does not declare`];
  }
  if (!isContractObject(resolved)) return [`${where} names no schema object`];

  // Every branch of an intersection has to hold. The first branch is the schema the answer really
  // is, so it is walked as the closed shape it declares; a later branch only adds constraints — the
  // refusal responses intersect the closed error envelope with the codes that response allows — so
  // it may name fewer members than the answer carries and is walked as the constraint it is. A later
  // branch that states `additionalProperties: false` closes itself, and then that is its constraint.
  // The node's own `type`, `enum`, `const`, `pattern` and `required` sit beside the intersection
  // rather than inside it, so they are walked too: the intersection adds to them, it does not
  // replace them.
  if (Array.isArray(resolved.allOf)) {
    const issues = [];
    let truncated = false;
    resolved.allOf.forEach((branch, index) => {
      if (truncated) return;
      truncated = addFindings(
        issues,
        shapeIssues(contract, value, branch, where, { closed: closed && index === 0 }),
      );
    });
    // Sibling keywords are walked only for a value a JSON document can carry: a value that is no
    // JSON value has already been named once by every branch, and saying it again adds nothing.
    // They are constraints beside the shape, so they add members and bounds without closing the
    // answer — closure stays where it is, on the first branch — unless a sibling states
    // `additionalProperties: false` itself.
    if (!truncated && jsonTypeOf(value) !== 'not-json') {
      truncated = addFindings(
        issues,
        shapeIssues(contract, value, siblingsOf(resolved), where, { closed: false }),
      );
    }
    return finished(issues, where, truncated);
  }

  // Membership is decided before the value is read: a branch that declares no JSON type has no
  // membership requirement, but it can never be satisfied by a value no JSON document can carry.
  const types = declaredTypes(resolved);
  if (types === null) return [`${where} declares a type that is not a JSON type`];
  const actual = jsonTypeOf(value);
  if (actual === 'not-json') return [`${where} is not a JSON value`];
  if (types.length > 0 && !typeInUnion(types, actual)) {
    return [`${where} is ${spelledType(actual)} where the artifact declares ${types.join('|')}`];
  }

  // A passing alternative set needs one branch that holds *completely*: a branch that only overlaps
  // the value is not a pass. Every alternative is walked to its own end, so a branch that passes is
  // never mistaken for one cut short at the bound. When no branch holds, the first branch's own
  // findings are reported, so the answer stays bounded, deterministic and — for the artifact's typed
  // nullable unions — the findings name the structured alternative the value failed to be.
  if (Array.isArray(resolved.anyOf)) {
    if (resolved.anyOf.length === 0) return [`${where} declares no alternative`];
    const branches = resolved.anyOf.map((branch) => shapeIssues(contract, value, branch, where, { closed }));
    if (!branches.some((branchIssues) => branchIssues.length === 0)) return bounded(branches[0], where);
  }

  const issues = [];
  let truncated = false;

  // Only the constraints of the JSON type that really arrived apply: a nullable `object` or `array`
  // that declares members is held by them when the value is that type, and `null` is held by nothing
  // but its own membership — never by members or items it could not carry.
  if (actual === 'object') {
    const required = Array.isArray(resolved.required) ? resolved.required : [];
    const declaredShape = isContractObject(resolved.properties);
    const declaredNames = declaredShape ? Object.keys(resolved.properties) : [];
    for (const name of required) {
      if (truncated) break;
      if (!Object.hasOwn(value, name)) truncated = note(issues, `${where} misses ${name}`);
    }
    // Closure is the shape the node declares: a node that states its members states the whole set,
    // while a node that states `additionalProperties: false` declares it carries only what it names,
    // even when it names nothing. A bare `object` type with neither constrains no more than being an
    // object. The sentence names the place alone: a received key is arbitrary text and is never
    // spelled into a finding.
    const closedHere = resolved.additionalProperties === false || (closed && declaredShape);
    if (closedHere) {
      for (const name of Object.keys(value)) {
        if (truncated) break;
        if (!declaredNames.includes(name)) {
          truncated = note(issues, `${where} carries a member the artifact does not declare`);
        }
      }
    }
    for (const name of declaredNames) {
      if (truncated) break;
      if (!Object.hasOwn(value, name)) continue;
      truncated = addFindings(
        issues,
        shapeIssues(contract, value[name], resolved.properties[name], `${where}.${name}`, { closed }),
      );
    }
  }

  if (actual === 'array') {
    if (resolved.items !== undefined) {
      for (let index = 0; index < value.length && !truncated; index += 1) {
        truncated = addFindings(
          issues,
          shapeIssues(contract, value[index], resolved.items, `${where}[${index}]`, { closed }),
        );
      }
    }
  }

  if (actual === 'string' && !truncated) {
    // Length is counted in Unicode code points, so an astral character is one character. This is how
    // the artifact's own nonempty `Cursor` and its declared string bounds are held; the UTF-16
    // request bounds beside them are measured before admission and are not a response-body rule.
    const length = [...value].length;
    if (typeof resolved.minLength === 'number' && length < resolved.minLength) {
      truncated = note(issues, `${where} is shorter than the declared ${resolved.minLength} characters`);
    }
    if (!truncated && typeof resolved.maxLength === 'number' && length > resolved.maxLength) {
      truncated = note(issues, `${where} is longer than the declared ${resolved.maxLength} characters`);
    }
    if (!truncated && typeof resolved.pattern === 'string') {
      let pattern = null;
      try {
        pattern = new RegExp(resolved.pattern, 'u');
      } catch {
        truncated = note(issues, `${where} declares a pattern that cannot be read`);
      }
      if (!truncated && pattern !== null && !pattern.test(value)) {
        truncated = note(issues, `${where} does not match the declared pattern`);
      }
    }
  }

  if ((actual === 'integer' || actual === 'number') && !truncated) {
    if (typeof resolved.minimum === 'number' && value < resolved.minimum) {
      truncated = note(issues, `${where} is below the declared minimum ${resolved.minimum}`);
    }
    if (!truncated && typeof resolved.maximum === 'number' && value > resolved.maximum) {
      truncated = note(issues, `${where} is above the declared maximum ${resolved.maximum}`);
    }
  }

  // `enum` and `const` hold for the value that really arrived, so an alternative that names `null`
  // is enforced on `null` and a constant is enforced on every type it can name.
  if (
    !truncated &&
    Array.isArray(resolved.enum) &&
    !resolved.enum.some((candidate) => sameJsonValue(candidate, value))
  ) {
    truncated = note(issues, `${where} is not one of the declared values`);
  }
  if (!truncated && Object.hasOwn(resolved, 'const') && !sameJsonValue(resolved.const, value)) {
    truncated = note(issues, `${where} is not the declared constant`);
  }
  return finished(issues, where, truncated);
}

/**
 * The declared answer of one operation for one status, or for the status of one contract code.
 *
 * @param {object} contract the facts `readContractArtifact` returned
 * @param {string} operationId the published `operationId` the caller routed to
 * @param {{status?: number|null, code?: string|null}} expected the status a success lane expects, or
 *   the code a refusal exercises
 * @returns {object|null} the declared response, or null when the operation declares no such answer
 */
export function declaredAnswer(contract, operationId, { status = null, code = null } = {}) {
  if (typeof contract?.response !== 'function' || typeof operationId !== 'string') return null;
  return code === null ? contract.response(operationId, status) : contract.responseForCode(operationId, code);
}

/**
 * Every way one answer body departs from the schema the artifact declares for it.
 *
 * A required name must be there, no name may appear that the artifact does not declare for the DTO
 * (a compatible optional addition has to be published first), and every value is walked through its
 * own `$ref`, `allOf` intersection, `anyOf` alternatives, array item, `enum`, `const`, `pattern`,
 * `minLength`, `maxLength`, `minimum` and `maximum` — after its declared JSON type has been decided.
 *
 * @param {object} contract the facts `readContractArtifact` returned (only `resolve` is used)
 * @param {unknown} value the body that really arrived
 * @param {unknown} node the declared schema node to hold it against
 * @param {string} where the bounded name of the value being walked
 * @param {{closed?: boolean}} options whether undeclared members are a finding at this node
 * @returns {string[]} one bounded sentence per departure, empty when the body matches
 */
export function contractShapeIssues(contract, value, node, where = 'body', { closed = true } = {}) {
  return bounded(shapeIssues(contract, value, node, where, { closed }), where);
}

/**
 * The declared header names one response requires, in the order the artifact states them.
 *
 * A lane never carries its own list: the artifact's answer for that operation and status is the
 * whole expectation, so a header the contract stops requiring stops being demanded here too.
 *
 * @param {object|null} declared the response `declaredAnswer` returned
 * @returns {string[]} the header names that answer requires
 */
export function requiredHeaderNames(declared) {
  if (!isContractObject(declared) || !Array.isArray(declared.headers)) return [];
  return declared.headers.filter((header) => header.required).map((header) => header.name);
}
