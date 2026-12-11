/**
 * One received answer, held against the answer the artifact declares for it.
 *
 * The mounted lanes of this directory answer the same question in the same way: what does the
 * contract say this operation answers, and does the answer that really arrived match it? The facts
 * are never a second table beside the artifact — they are the artifact's own, read by
 * `contract-artifact.mjs` from the package the external installation ships (and proved the checked-in
 * candidate byte for byte by `installed-artifact.mjs`).
 *
 * Two facts are shared here:
 *
 *  * `declaredAnswer` names the declared success, or the response whose own inline code enum names a
 *    contract code *for that operation*. A code the operation does not declare is a finding, never a
 *    lookup that falls back to the artifact's global code map.
 *  * `contractShapeIssues` walks a real body through its own declared schema: required names, closed
 *    members, `$ref`s, `allOf` intersections, `anyOf` branches, array items, `enum`, `const`,
 *    `pattern` and `minLength` in code points.
 *
 * Nothing here prints, formats or decides: the caller names the operation and the answer it expected
 * and reports the findings itself.
 */

/** Whether one value is a JSON object rather than an array, a scalar or null. */
function isContractObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * own `$ref`, `allOf` intersection, `anyOf` branch, array item, `enum`, `const` and `pattern`.
 *
 * The first branch of an intersection is the schema the answer really is, so it is walked as the
 * closed shape it declares. A later branch only adds constraints — the refusal responses intersect
 * the closed error envelope with the codes that response allows — so it may name fewer members than
 * the answer carries and is walked as the constraint it is. Nothing is loosened: the envelope's own
 * closure is still enforced by the branch that states it. The walk answers bounded findings; the
 * caller decides which check reports them.
 *
 * @param {object} contract the facts `readContractArtifact` returned (only `resolve` is used)
 * @param {unknown} value the body that really arrived
 * @param {unknown} node the declared schema node to hold it against
 * @param {string} where the bounded name of the value being walked
 * @param {{closed?: boolean}} options whether undeclared members are a finding at this node
 * @returns {string[]} one bounded sentence per departure, empty when the body matches
 */
export function contractShapeIssues(contract, value, node, where = 'body', { closed = true } = {}) {
  if (!isContractObject(node)) return [`${where} has no declared schema`];
  let resolved;
  try {
    resolved = contract.resolve(node);
  } catch {
    return [`${where} names a schema the artifact does not declare`];
  }
  if (!isContractObject(resolved)) return [`${where} names no schema object`];
  if (Array.isArray(resolved.allOf)) {
    return resolved.allOf.flatMap((branch, index) =>
      contractShapeIssues(contract, value, branch, where, { closed: closed && index === 0 }),
    );
  }
  if (Array.isArray(resolved.anyOf)) {
    const branches = resolved.anyOf.map((branch) =>
      contractShapeIssues(contract, value, branch, where, { closed }),
    );
    return branches.some((issues) => issues.length === 0) ? [] : branches[0];
  }
  const types = Array.isArray(resolved.type)
    ? resolved.type
    : resolved.type === undefined
      ? []
      : [resolved.type];
  if (value === null) {
    return types.length === 0 || types.includes('null')
      ? []
      : [`${where} is null where the artifact declares ${types.join('|')}`];
  }
  if (types.includes('object') || isContractObject(resolved.properties)) {
    if (!isContractObject(value)) return [`${where} is not an object`];
    const required = Array.isArray(resolved.required) ? resolved.required : [];
    const declaredNames = isContractObject(resolved.properties) ? Object.keys(resolved.properties) : [];
    const issues = [];
    for (const name of required) {
      if (!Object.hasOwn(value, name)) issues.push(`${where} misses ${name}`);
    }
    for (const name of Object.keys(value)) {
      if (closed && !declaredNames.includes(name)) issues.push(`${where} declares no ${name}`);
    }
    for (const name of declaredNames) {
      if (!Object.hasOwn(value, name)) continue;
      issues.push(
        ...contractShapeIssues(contract, value[name], resolved.properties[name], `${where}.${name}`, {
          closed,
        }),
      );
    }
    return issues;
  }
  if (types.includes('array')) {
    if (!Array.isArray(value)) return [`${where} is not an array`];
    return value.flatMap((item, index) =>
      contractShapeIssues(contract, item, resolved.items, `${where}[${index}]`, { closed }),
    );
  }
  const issues = [];
  if (types.includes('string') && typeof value !== 'string') issues.push(`${where} is not a string`);
  if ((types.includes('integer') || types.includes('number')) && typeof value !== 'number') {
    issues.push(`${where} is not a number`);
  }
  if (types.includes('boolean') && typeof value !== 'boolean') issues.push(`${where} is not a boolean`);
  if (typeof value === 'string' && Array.isArray(resolved.enum) && !resolved.enum.includes(value)) {
    issues.push(`${where} is not one of the declared values`);
  }
  if (Object.hasOwn(resolved, 'const') && value !== resolved.const) {
    issues.push(`${where} is not the declared constant`);
  }
  if (typeof value === 'string' && typeof resolved.pattern === 'string') {
    let pattern;
    try {
      pattern = new RegExp(resolved.pattern, 'u');
    } catch {
      return [`${where} declares a pattern that cannot be read`];
    }
    if (!pattern.test(value)) issues.push(`${where} does not match the declared pattern`);
  }
  if (
    typeof value === 'string' &&
    typeof resolved.minLength === 'number' &&
    [...value].length < resolved.minLength
  ) {
    // `minLength` counts Unicode code points, so it is measured over the string's scalars rather
    // than its UTF-16 units. This is how the artifact's own nonempty `Cursor` is held.
    issues.push(`${where} is shorter than the declared ${resolved.minLength} characters`);
  }
  return issues;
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
